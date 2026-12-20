// Turn & tool-call compaction, sanitization, thinking extraction, device task synthesis, and inline image storage.
import type { Settings } from "../../config";
import { deviceTasks } from "../../db/pulled/schema";
import { markUsageLimit } from "../agent-limits";
import { MEDIA_IMAGE_PREFIX, storeImageB64 } from "../storage";

const MAX_TASK_EVENTS = 800;
const STORED_TASK_EVENTS = 200;
const STORED_EVENT_FIELD_CHARS = 4_000;
const STORED_OUTPUT_CHARS = 40_000;
const SLIM_OUTPUT_CHARS = 20_000;
export const RICH_RECENT_TURNS = 40;
export const RECENT_FULL_TURNS = 6;
const MAX_CHECKED_TASK_IDS = 30;

/** An image still inline (data: URI, storage was down when it was pasted) is kept up to this size. */
export const MAX_INLINE_IMAGE_CHARS = 512 * 1024;

export function keepInline(img: string): boolean {
  return !img.startsWith("data:") || img.length <= MAX_INLINE_IMAGE_CHARS;
}

export function mergeCheckedTaskIds(existing: unknown, added: Iterable<string>): string[] {
  const prev = Array.isArray(existing) ? existing.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  const next = [...prev];
  const seen = new Set(prev);
  for (const id of added) {
    if (id && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next.slice(-MAX_CHECKED_TASK_IDS);
}

function capEventRecord(ev: unknown): unknown {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ev as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > STORED_EVENT_FIELD_CHARS) {
      out[k] = `${v.slice(0, STORED_EVENT_FIELD_CHARS)}…[truncated]`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

const ATTACHMENT_ALLOWED_KEYS = new Set(["id", "name", "disk_name", "mime", "size", "kind"]);

function isAlreadySanitizedAttachment(item: unknown): boolean {
  if (!item || typeof item !== "object") return true;
  if (Array.isArray(item)) return false;
  for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
    if (!ATTACHMENT_ALLOWED_KEYS.has(k)) return false;
    if (k === "size" ? typeof v !== "number" : !v) return false;
  }
  return true;
}

export function sanitizeToolCallEntry(tc: Record<string, unknown>): Record<string, unknown> {
  const rawArgs = tc.args;
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return tc;
  const origArgs = rawArgs as Record<string, unknown>;
  const hasImages = "images" in origArgs;
  const hasAttachments = "attachments" in origArgs;
  if (!hasImages && !hasAttachments) return tc;

  const imagesAlreadyClean =
    !hasImages ||
    (Array.isArray(origArgs.images) &&
      origArgs.images.every((v, i) => v === `<image attachment ${i + 1}>`));
  const attachmentsAlreadyClean =
    !hasAttachments ||
    (Array.isArray(origArgs.attachments) && origArgs.attachments.every(isAlreadySanitizedAttachment));
  if (imagesAlreadyClean && attachmentsAlreadyClean) return tc;

  const args = { ...origArgs };
  if (hasImages && !imagesAlreadyClean) {
    if (Array.isArray(args.images)) {
      args.images = args.images.map((_, i) => `<image attachment ${i + 1}>`);
    } else {
      delete args.images;
    }
  }
  if (hasAttachments && !attachmentsAlreadyClean) {
    if (Array.isArray(args.attachments)) {
      args.attachments = args.attachments.map((item) => {
        if (!item || typeof item !== "object") return item;
        const a = item as Record<string, unknown>;
        return {
          ...(a.id ? { id: a.id } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(a.disk_name ? { disk_name: a.disk_name } : {}),
          ...(a.mime ? { mime: a.mime } : {}),
          ...(typeof a.size === "number" ? { size: a.size } : {}),
          ...(a.kind ? { kind: a.kind } : {}),
        };
      });
    } else {
      delete args.attachments;
    }
  }
  return { ...tc, args };
}

export function compactToolCallForStorage(tc: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeToolCallEntry(tc);
  const res = sanitized.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return sanitized;
  const nextRes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(res as Record<string, unknown>)) {
    if (k === "events" && Array.isArray(v)) {
      nextRes[k] = v.slice(-STORED_TASK_EVENTS).map(capEventRecord);
    } else if ((k === "stdout" || k === "stderr" || k === "content") && typeof v === "string" && v.length > STORED_OUTPUT_CHARS) {
      nextRes[k] = v.slice(-STORED_OUTPUT_CHARS);
    } else {
      nextRes[k] = v;
    }
  }
  return { ...sanitized, result: nextRes };
}

export function slimToolCallEntry(tc: Record<string, unknown>): Record<string, unknown> {
  const res = tc.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return tc;
  const slimRes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(res as Record<string, unknown>)) {
    if (k === "events") continue;
    if ((k === "stdout" || k === "stderr") && typeof v === "string" && v.length > SLIM_OUTPUT_CHARS) {
      slimRes[k] = v.slice(-SLIM_OUTPUT_CHARS);
    } else {
      slimRes[k] = v;
    }
  }
  return { ...tc, result: slimRes };
}

export function extractThinkingFromEvents(events: unknown): string {
  if (!Array.isArray(events) || !events.length) return "";
  const parts: string[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    if (rec.kind === "thinking" && typeof rec.text === "string" && rec.text) {
      if (parts.length && parts[parts.length - 1] === rec.text) continue;
      parts.push(rec.text);
    }
  }
  if (!parts.length) return "";
  const allSeparateParagraphs = parts.length > 1 && parts.every((p) => !p.endsWith("\n") && p.length > 24);
  return (allSeparateParagraphs ? parts.join("\n\n") : parts.join("")).trim();
}

export function buildToolCallFromDeviceTask(
  task: typeof deviceTasks.$inferSelect,
  deviceName?: string | null,
): { toolCall: Record<string, unknown>; thinking: string } {
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const cleanPl: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pl)) {
    if (k === "images" || k === "system_prompt_append") continue;
    cleanPl[k] = v;
  }
  const callId = `direct_${String(task.id).replaceAll("-", "").slice(0, 8)}`;
  const events = Array.isArray(task.events) ? task.events.slice(-MAX_TASK_EVENTS) : [];
  const devDisplay = deviceName || task.deviceId || "auto";
  const result = markUsageLimit({
    task_id: String(task.id),
    device_id: task.deviceId,
    device_name: devDisplay,
    action: task.action,
    ...(typeof pl.binary === "string" && pl.binary ? { binary: pl.binary } : {}),
    status: task.status,
    exit_code: task.exitCode,
    stdout: task.stdout || "",
    stderr: task.stderr || "",
    error: task.error,
    session_id: task.sessionId,
    alerts: Array.isArray(task.alerts) ? task.alerts : [],
    events,
  });
  const toolCall: Record<string, unknown> = {
    id: callId,
    tool_call_id: callId,
    name: "run_on_device",
    device_name: devDisplay,
    args: cleanPl,
    action: task.action,
    ...(typeof pl.binary === "string" && pl.binary ? { binary: pl.binary } : {}),
    status: result.status === "succeeded" || result.status === "still_running" ? "executed" : "failed",
    result,
  };
  return { toolCall, thinking: extractThinkingFromEvents(events) };
}

export function extractRealAssistantContent(rawStdout: string | null | undefined, events?: unknown[]): string {
  const stdout = (rawStdout || "").trim();
  if (stdout) return stdout;
  if (!Array.isArray(events) || !events.length) return "";
  const texts: string[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    const t = String(rec.type ?? "");
    if ((t === "text" || t === "delta" || t === "assistant" || t === "message" || t === "result") && typeof rec.text === "string" && rec.text.trim()) {
      texts.push(rec.text.trim());
    } else if (typeof rec.content === "string" && (t === "assistant" || t === "message") && rec.content.trim()) {
      texts.push(rec.content.trim());
    }
  }
  return texts.join("\n\n").trim();
}

/**
 * Pasted images as stored /api/media/image links (matching Python ask_store.store_images).
 * One that cannot be stored stays as its original data URI so the caller/UI does not lose it.
 */
export async function storeImages(settings: Settings, images: string[] | null | undefined): Promise<string[]> {
  if (!images?.length) return [];
  const out: string[] = [];
  for (const img of images) {
    if (typeof img !== "string" || !img) continue;
    if (img.startsWith("data:image")) {
      const stored = await storeImageB64(settings, img);
      if (keepInline(stored)) out.push(stored);
    } else if (img.startsWith(MEDIA_IMAGE_PREFIX)) {
      out.push(img.split("?", 1)[0]!);
    } else {
      out.push(img);
    }
  }
  return out;
}
