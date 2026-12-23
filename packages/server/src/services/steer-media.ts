// Multi-replica correlation store for mid-run follow-up (steer) display media.
// Bridges POST /api/tasks/:id/input (which persists pasted images & attachments) with incoming
// device `agent_event` (`kind === "steer"`) and `task_finished` event logs so both updated and
// already-running legacy daemons show follow-up images/attachments live and in persisted history.
import { logServerDiagIfUnexpected } from "../diag-log";
import { normalizeSteerEventMediaForStorage } from "./ask-store/turns-format";
import type { ChatAttachment } from "./chat-attachments";
import { cluster, PREFIX } from "./cluster";

const STEER_MEDIA_TTL_SECONDS = 24 * 3600;
const MAX_ENTRIES_PER_TASK = 50;
const MAX_LOCAL_TASKS = 2000;

export interface SteerMediaRecord {
  text: string;
  images?: string[];
  attachments?: ChatAttachment[];
}

const localStore = new Map<string, { items: SteerMediaRecord[]; expiresAt: number }>();
const liveSteerCursors = new Map<string, Map<string, number>>();

function keyFor(taskId: string): string {
  return `${PREFIX}steer-media:${taskId}`;
}

function normText(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function pruneLocalStore(nowMs = Date.now()): void {
  for (const [k, v] of localStore) {
    if (v.expiresAt <= nowMs || !v.items.length) localStore.delete(k);
  }
  while (localStore.size >= MAX_LOCAL_TASKS) {
    const oldest = localStore.keys().next().value;
    if (oldest === undefined) break;
    localStore.delete(oldest);
  }
  if (liveSteerCursors.size > MAX_LOCAL_TASKS) {
    const excess = liveSteerCursors.size - MAX_LOCAL_TASKS;
    let i = 0;
    for (const k of liveSteerCursors.keys()) {
      liveSteerCursors.delete(k);
      if (++i >= excess) break;
    }
  }
}

function parseRecord(raw: string): SteerMediaRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SteerMediaRecord>;
    if (!parsed || typeof parsed !== "object") return null;
    const images = Array.isArray(parsed.images) ? parsed.images.filter((x): x is string => typeof x === "string" && Boolean(x)) : undefined;
    const attachments = Array.isArray(parsed.attachments)
      ? (parsed.attachments.filter((x) => Boolean(x && typeof x === "object")) as ChatAttachment[])
      : undefined;
    if (!images?.length && !attachments?.length) return null;
    return {
      text: normText(parsed.text),
      ...(images?.length ? { images } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };
  } catch (diagErr) {
    logServerDiagIfUnexpected("steer-media.parseRecord", diagErr, undefined, { ignoreSyntaxError: true });
    return null;
  }
}

async function listSteerMedia(taskId: string): Promise<SteerMediaRecord[]> {
  if (!taskId) return [];
  const key = keyFor(taskId);
  const r = cluster.redis;
  if (!r) {
    const entry = localStore.get(key);
    if (!entry) return [];
    if (entry.expiresAt <= Date.now()) {
      localStore.delete(key);
      return [];
    }
    return entry.items;
  }
  try {
    const raw = await r.lrange(key, 0, -1);
    return raw.map(parseRecord).filter((x): x is SteerMediaRecord => x !== null);
  } catch (diagErr) {
    logServerDiagIfUnexpected("steer-media.listSteerMedia", diagErr);
    return [];
  }
}

export async function rememberSteerMedia(taskId: string, entry: SteerMediaRecord): Promise<void> {
  if (!taskId) return;
  const images = Array.isArray(entry.images) ? entry.images.filter((x): x is string => typeof x === "string" && Boolean(x)) : [];
  const attachments = Array.isArray(entry.attachments) ? entry.attachments.filter((x) => Boolean(x && typeof x === "object")) : [];
  if (!images.length && !attachments.length) return;

  const normalized = normalizeSteerEventMediaForStorage({
    kind: "steer",
    ...(images.length ? { images } : {}),
    ...(attachments.length ? { attachments } : {}),
  });
  const cleanImages = Array.isArray(normalized.images) ? (normalized.images as string[]) : undefined;
  const cleanAtts = Array.isArray(normalized.attachments) ? (normalized.attachments as ChatAttachment[]) : undefined;
  if (!cleanImages?.length && !cleanAtts?.length) return;

  const record: SteerMediaRecord = {
    text: normText(entry.text),
    ...(cleanImages?.length ? { images: cleanImages } : {}),
    ...(cleanAtts?.length ? { attachments: cleanAtts } : {}),
  };

  const key = keyFor(taskId);
  const r = cluster.redis;
  if (!r) {
    const now = Date.now();
    if (!localStore.has(key) && localStore.size >= MAX_LOCAL_TASKS) pruneLocalStore(now);
    const existing = localStore.get(key);
    const items = existing && existing.expiresAt > now ? [...existing.items] : [];
    if (items.length >= MAX_ENTRIES_PER_TASK) items.shift();
    items.push(record);
    localStore.delete(key);
    localStore.set(key, { items, expiresAt: now + STEER_MEDIA_TTL_SECONDS * 1000 });
    return;
  }

  try {
    const pipe = r.multi();
    pipe.rpush(key, JSON.stringify(record));
    pipe.ltrim(key, -MAX_ENTRIES_PER_TASK, -1);
    pipe.expire(key, STEER_MEDIA_TTL_SECONDS);
    await pipe.exec();
  } catch (diagErr) {
    logServerDiagIfUnexpected("steer-media.rememberSteerMedia", diagErr);
  }
}

function eventHasMedia(ev: Record<string, unknown>): boolean {
  return (
    (Array.isArray(ev.images) && ev.images.length > 0) ||
    (Array.isArray(ev.attachments) && ev.attachments.length > 0)
  );
}

function matchKeyForRecord(rec: SteerMediaRecord, eventText: string): boolean {
  if (rec.text === eventText) return true;
  // Pure-media follow-up when a legacy emitter sent an empty `text`
  if (!eventText && (rec.text.startsWith("[图片") || rec.text.startsWith("[附件"))) return true;
  return false;
}

/**
 * Enriches an incoming live `agent_event` (`kind === "steer"`) with canonical unsigned media
 * when the sending daemon did not attach `images`/`attachments` itself.
 */
export async function enrichLiveSteerEvent(taskId: string, ev: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (ev.kind !== "steer" || ev.status !== "sent") return ev;
  const text = normText(ev.text);
  let textMap = liveSteerCursors.get(taskId);
  if (!textMap) {
    textMap = new Map<string, number>();
    liveSteerCursors.set(taskId, textMap);
  }
  const occurrenceIdx = textMap.get(text) ?? 0;
  textMap.set(text, occurrenceIdx + 1);

  if (eventHasMedia(ev)) {
    return normalizeSteerEventMediaForStorage(ev);
  }

  const records = await listSteerMedia(taskId);
  if (!records.length) return ev;

  let seenMatches = 0;
  let matched: SteerMediaRecord | null = null;
  for (const rec of records) {
    if (!matchKeyForRecord(rec, text)) continue;
    if (seenMatches === occurrenceIdx) {
      matched = rec;
      break;
    }
    seenMatches++;
  }
  if (!matched) return ev;

  return {
    ...ev,
    ...(matched.images?.length ? { images: matched.images } : {}),
    ...(matched.attachments?.length ? { attachments: matched.attachments } : {}),
  };
}

/**
 * Enriches a finished/cancelled task's full event array in chronological order so persisted
 * `device_tasks.events` and final `tool_result` frames always retain steer media even for legacy daemons.
 */
export async function enrichFinishedSteerEvents(
  taskId: string,
  events: unknown,
  opts?: { cleanup?: boolean },
): Promise<unknown> {
  if (opts?.cleanup) liveSteerCursors.delete(taskId);
  if (!Array.isArray(events) || !events.length) return events;

  const hasSteerSent = events.some(
    (ev) => Boolean(ev && typeof ev === "object" && !Array.isArray(ev) && (ev as Record<string, unknown>).kind === "steer" && (ev as Record<string, unknown>).status === "sent"),
  );
  if (!hasSteerSent) return events;

  const records = await listSteerMedia(taskId);
  const used = new Set<number>();
  let changed = false;

  const nextEvents = events.map((rawEv) => {
    if (!rawEv || typeof rawEv !== "object" || Array.isArray(rawEv)) return rawEv;
    const ev = rawEv as Record<string, unknown>;
    if (ev.kind !== "steer" || ev.status !== "sent") return rawEv;

    const text = normText(ev.text);
    const matchIdx = records.findIndex((rec, idx) => !used.has(idx) && matchKeyForRecord(rec, text));
    if (matchIdx >= 0) used.add(matchIdx);

    if (eventHasMedia(ev)) {
      const normalized = normalizeSteerEventMediaForStorage(ev);
      if (normalized !== ev) changed = true;
      return normalized;
    }

    if (matchIdx < 0) return rawEv;
    const matched = records[matchIdx]!;
    changed = true;
    return {
      ...ev,
      ...(matched.images?.length ? { images: matched.images } : {}),
      ...(matched.attachments?.length ? { attachments: matched.attachments } : {}),
    };
  });

  return changed ? nextEvents : events;
}

export function clearSteerMediaForTests(): void {
  localStore.clear();
  liveSteerCursors.clear();
}
