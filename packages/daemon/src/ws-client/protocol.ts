import type { probeCapabilities } from "../capabilities.js";
import type { DeviceQuotasReport, probeAllQuotas } from "../quotas.js";
import type { RemoteDesktopBridge } from "../remote-desktop-bridge.js";

export type WsLog = (message: string) => void;

export interface WsHandlerContext {
  sendJson: (message: Record<string, unknown>) => void;
  log: WsLog;
  resolveAllowedPath: (path: string) => string;
}

export const PING_MS = 25_000;
/** Terminate a zombie WebSocket when no server frame or pong arrives within this window. */
export const PONG_STALE_MS = 55_000;
/** Force-terminate an old WebSocket if its close handshake stalls during reroute. */
export const REROUTE_CLOSE_GRACE_MS = 3_000;
/** How long an explicit probe waits for server activity before force-reconnecting. */
export const PROBE_TIMEOUT_MS = 4_000;
/** Re-probe and report quotas every 12 pings (~5 minutes). */
export const QUOTA_EVERY_PINGS = 12;
/** Trailing debounce window to coalesce bursts of background quota refresh callbacks. */
export const QUOTA_DEBOUNCE_MS = 200;
/** Minimum spacing between background refresh quota pushes. */
export const QUOTA_PUSH_COOLDOWN_MS = 1_500;
/** Skip identical non-explicit quota payloads within this short window (5-min heartbeats always refresh). */
export const QUOTA_DEDUP_WINDOW_MS = 30_000;
/** Bound concurrent `file_chunk_req` reads so parallel 8 MB buffers cannot spike RSS. */
export const MAX_FILE_CHUNK_CONCURRENCY = 4;
/** Cap total serialized byte weight held in offline `pendingOutbox` (never drops `task_finished`). */
export const MAX_PENDING_OUTBOX_BYTES = 16 * 1024 * 1024;
/** Ephemeral RPC responses & reconnect-refreshed snapshots that must not bloat `pendingOutbox` while offline. */
export const NON_QUEUED_OFFLINE_TYPES = new Set([
  "ping",
  "pong",
  "file_chunk_resp",
  "file_stat_resp",
  "preview_resp",
  "fs_resp",
  "p2p_answer",
  "git_resp",
  "term_open_resp",
  "agent_login_resp",
  "agent_llm_resp",
  "agent_quotas",
  "agent_capabilities",
  "rd_reply",
  "rd_ice",
  "rd_state",
  "rd_displays",
  "rd_ended",
  "rd_probe",
  "rd_offer",
  "rd_control",
  "rd_close",
]);

export interface WsTimingOptions {
  pingIntervalMs?: number;
  staleTimeoutMs?: number;
  rerouteCloseGraceMs?: number;
  probeTimeoutMs?: number;
  quotaDebounceMs?: number;
  quotaPushCooldownMs?: number;
  quotaDedupWindowMs?: number;
  probeQuotas?: typeof probeAllQuotas;
  probeCapabilities?: typeof probeCapabilities;
  remoteDesktopBridge?: RemoteDesktopBridge;
}

export interface WsProbeResult {
  ok: boolean;
  action: "alive" | "reconnecting" | "not_started" | "disposed";
  latencyMs?: number;
}

export interface TaskInputMediaPayload {
  displayText?: string;
  conversationId?: string;
  images?: string[];
  imageNames?: string[];
  attachments?: unknown[];
  displayImages?: string[];
  displayAttachments?: unknown[];
}

export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalizeValue(v);
    }
    return out;
  }
  return value;
}

export function capabilitiesPayloadSignature(capabilities: unknown): string {
  return JSON.stringify(canonicalizeValue(capabilities));
}

export function quotaPayloadSignature(report: DeviceQuotasReport): string {
  return JSON.stringify(report.tools, (key, value) => (key === "captured_at" ? undefined : value));
}

export function estimateOutboxBytes(message: Record<string, unknown>): number {
  let bytes = 64;
  for (const [k, v] of Object.entries(message)) {
    bytes += k.length + 4;
    if (typeof v === "string") bytes += v.length;
    else if (typeof v === "number" || typeof v === "boolean") bytes += 8;
    else if (v && typeof v === "object") {
      try {
        bytes += JSON.stringify(v).length;
      } catch {
        bytes += 128;
      }
    }
  }
  return bytes;
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function taskSocketUrl(serverUrl: string, deviceId: string): string {
  const base = trimTrailingSlashes(serverUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://"));
  return `${base}/api/tasks/ws/${encodeURIComponent(deviceId)}`;
}

export function maxAttachmentBytes(): number {
  const rawMb = Number(process.env.MEMENTO_MAX_ATTACHMENT_MB || 500);
  const mb = Number.isFinite(rawMb) && rawMb >= 50 ? Math.min(2048, Math.floor(rawMb)) : 500;
  // Allow 10% headroom above configured limit
  return Math.ceil(mb * 1.1) * 1024 * 1024;
}

export function parseTaskInputMedia(data: Record<string, unknown>): TaskInputMediaPayload | undefined {
  const displayText = typeof data.display_text === "string" && data.display_text ? data.display_text : undefined;
  const conversationId = typeof data.conversation_id === "string" && data.conversation_id ? data.conversation_id : undefined;
  const images = Array.isArray(data.images) ? data.images.map(String).filter(Boolean) : undefined;
  const imageNames = Array.isArray(data.image_names) ? data.image_names.map(String) : undefined;
  const attachments = Array.isArray(data.attachments) ? data.attachments : undefined;
  const displayImages = Array.isArray(data.display_images) ? data.display_images.map(String).filter(Boolean) : undefined;
  const displayAttachments = Array.isArray(data.display_attachments) ? data.display_attachments : undefined;
  const hasMedia =
    displayText !== undefined ||
    conversationId !== undefined ||
    (images !== undefined && images.length > 0) ||
    (imageNames !== undefined && imageNames.length > 0) ||
    (attachments !== undefined && attachments.length > 0) ||
    (displayImages !== undefined && displayImages.length > 0) ||
    (displayAttachments !== undefined && displayAttachments.length > 0);
  if (!hasMedia) return undefined;
  return {
    ...(displayText !== undefined ? { displayText } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(imageNames && imageNames.length > 0 ? { imageNames } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(displayImages && displayImages.length > 0 ? { displayImages } : {}),
    ...(displayAttachments && displayAttachments.length > 0 ? { displayAttachments } : {}),
  };
}
