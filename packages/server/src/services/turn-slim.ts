// Tool steps of older turns, cut to what the page shows of them. The ask page only ever gets the last few turns'
// steps in full (sanitizeTurnsForResponse slims the rest); storing every step's full output anyway made one
// synced conversation 70 MB of JSON (60 MB of it tool output), read whole on every open (2026-12-03). The full
// outputs stay where they came from: the session's messages (conversation_messages) and the task (device_tasks).
import type { TimelineTurn } from "./session-timeline";

const OLDER_TURN_MAX_EVENTS = 60;
const OLDER_EVENT_DETAIL_CHARS = 400;
const OLDER_EVENT_OUTPUT_CHARS = 600;
const OLDER_STDOUT_CHARS = 8_000;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

/** Zero-allocation trimmed string equality (avoids copying multi-MB strings when lengths differ). */
function trimmedStringsEqual(a: string, b: string): boolean {
  let aStart = 0;
  let aEnd = a.length;
  while (aStart < aEnd && isWhitespaceCode(a.charCodeAt(aStart))) aStart++;
  while (aEnd > aStart && isWhitespaceCode(a.charCodeAt(aEnd - 1))) aEnd--;

  let bStart = 0;
  let bEnd = b.length;
  while (bStart < bEnd && isWhitespaceCode(b.charCodeAt(bStart))) bStart++;
  while (bEnd > bStart && isWhitespaceCode(b.charCodeAt(bEnd - 1))) bEnd--;

  const len = aEnd - aStart;
  if (len !== bEnd - bStart) return false;
  for (let i = 0; i < len; i++) {
    if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
  }
  return true;
}

export function slimHistoricalToolCall(tc: Record<string, unknown>, turnContent: string): Record<string, unknown> {
  const res = tc.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return tc;
  const r = res as Record<string, unknown>;
  let nextRes: Record<string, unknown> | null = null;
  const ensureRes = () => (nextRes ??= { ...r });

  if (Array.isArray(r.events) && r.events.length > 0) {
    // Scan from the tail so huge historical event arrays (>60 entries) never clone discarded older items,
    // while always keeping user mid-run `steer` follow-ups (and their images/attachments) even if they
    // occurred earlier than the trailing 60 tool events.
    const keptRev: unknown[] = [];
    let regularKept = 0;
    let eventsChanged = false;
    for (let i = r.events.length - 1; i >= 0; i--) {
      const ev = r.events[i];
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
        eventsChanged = true;
        continue;
      }
      const rec = ev as Record<string, unknown>;
      // Historical turns already carry full `turn.thinking`: skip redundant thinking events inside toolCalls
      if (rec.kind === "thinking") {
        eventsChanged = true;
        continue;
      }
      const isSteer = rec.kind === "steer";
      if (!isSteer && regularKept >= OLDER_TURN_MAX_EVENTS) {
        eventsChanged = true;
        continue;
      }
      if (!isSteer) regularKept++;
      const needDetail = typeof rec.detail === "string" && rec.detail.length > OLDER_EVENT_DETAIL_CHARS;
      const needOutput = typeof rec.output === "string" && rec.output.length > OLDER_EVENT_OUTPUT_CHARS;
      const needText = !isSteer && typeof rec.text === "string" && rec.text.length > OLDER_EVENT_OUTPUT_CHARS;
      if (needDetail || needOutput || needText) {
        const nextEv: Record<string, unknown> = { ...rec };
        if (needDetail) nextEv.detail = `${(rec.detail as string).slice(0, OLDER_EVENT_DETAIL_CHARS)}…`;
        if (needOutput) nextEv.output = (rec.output as string).slice(-OLDER_EVENT_OUTPUT_CHARS);
        if (needText) nextEv.text = `${(rec.text as string).slice(0, OLDER_EVENT_OUTPUT_CHARS)}…`;
        keptRev.push(nextEv);
        eventsChanged = true;
      } else {
        keptRev.push(rec);
      }
    }
    if (eventsChanged) {
      keptRev.reverse();
      ensureRes().events = keptRev;
    }
  }

  if (typeof r.stdout === "string" && r.stdout.length > 0) {
    if (turnContent && trimmedStringsEqual(r.stdout, turnContent)) {
      ensureRes().stdout = "";
    } else if (r.stdout.length > OLDER_STDOUT_CHARS) {
      ensureRes().stdout = r.stdout.slice(-OLDER_STDOUT_CHARS);
    }
  }
  if (typeof r.stderr === "string" && r.stderr.length > OLDER_STDOUT_CHARS) {
    ensureRes().stderr = r.stderr.slice(-OLDER_STDOUT_CHARS);
  }
  if (typeof r.content === "string" && r.content.length > OLDER_STDOUT_CHARS) {
    ensureRes().content = r.content.slice(-OLDER_STDOUT_CHARS);
  }

  return nextRes ? { ...tc, result: nextRes } : tc;
}

function stepCount(t: TimelineTurn): number {
  let n = 0;
  for (const tc of t.toolCalls ?? []) {
    const res = tc && typeof tc === "object" ? ((tc as Record<string, unknown>).result as Record<string, unknown> | undefined) : undefined;
    n += Array.isArray(res?.events) && res.events.length ? res.events.length : 1;
  }
  return n;
}

/** Turns as stored: the latest `keepRecent` untouched, older ones' tool steps cut like the page shows them. */
export function slimOlderTurnsForStorage(turns: TimelineTurn[], keepRecent = 40): { turns: TimelineTurn[]; changed: boolean } {
  const from = Math.max(0, turns.length - keepRecent);
  let changed = false;
  const out = turns.map((t, idx) => {
    if (idx >= from || !Array.isArray(t.toolCalls) || !t.toolCalls.length) return t;
    let turnChanged = false;
    const toolCalls = t.toolCalls.map((tc) => {
      if (!tc || typeof tc !== "object") return tc;
      const next = slimHistoricalToolCall(tc as Record<string, unknown>, typeof t.content === "string" ? t.content : "");
      if (next !== tc) turnChanged = true;
      return next;
    });
    if (!turnChanged) return t;
    changed = true;
    // How many steps it had: merging compares step counts, and the session's full copy must not look "better"
    return { ...t, toolCalls, steps_total: Math.max(Number(t.steps_total ?? 0), stepCount(t)) };
  });
  return { turns: changed ? out : turns, changed };
}
