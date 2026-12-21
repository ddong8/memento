import type { AskConversationSummary } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface MobileConversationSnapshotItem {
  id: string;
  title: string;
  time?: string;
}

const DEFAULT_SNAPSHOT_LIMIT = 10;
const DEFAULT_THROTTLE_MS = 5_000;

let lastPostedAt = 0;
let lastPostedSig = "";
let lastPostedBridge: unknown = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPayload: { sig: string; items: MobileConversationSnapshotItem[] } | null = null;

function formatSnapshotTime(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

/**
 * Projects Ask conversations to the compact offline snapshot schema expected by
 * `apps/mobile/src/app/index.tsx` (`{ id, title, time? }`).
 */
export function buildMobileConversationsSnapshot(
  conversations: readonly AskConversationSummary[],
  limit = DEFAULT_SNAPSHOT_LIMIT,
): MobileConversationSnapshotItem[] {
  const out: MobileConversationSnapshotItem[] = [];
  for (const conv of conversations) {
    if (!conv?.id) continue;
    const title = (conv.title || "").replace(/\s+/g, " ").trim().slice(0, 80) || "未命名会话";
    const time = formatSnapshotTime(conv.updated_at || conv.created_at);
    out.push(time ? { id: conv.id, title, time } : { id: conv.id, title });
    if (out.length >= limit) break;
  }
  return out;
}

function flushNow(
  bridge: { postMessage: (msg: string) => void },
  sig: string,
  items: MobileConversationSnapshotItem[],
): boolean {
  try {
    bridge.postMessage(JSON.stringify({ type: "snapshot", conversations: items }));
    lastPostedAt = Date.now();
    lastPostedSig = sig;
    lastPostedBridge = bridge;
    return true;
  } catch (err) {
    logWebDiagIfUnexpected("mobile-snapshot:post", err);
    return false;
  }
}

/**
 * Posts top-10 Ask conversations to the Mobile WebView bridge (`type: "snapshot"`)
 * with signature deduplication and trailing throttling so offline fallback always has
 * fresh conversation metadata without flooding postMessage.
 */
export function postMobileConversationsSnapshot(
  conversations: readonly AskConversationSummary[],
  opts?: { throttleMs?: number; limit?: number },
): boolean {
  if (typeof window === "undefined") return false;
  const bridge = window.ReactNativeWebView;
  if (!bridge || typeof bridge.postMessage !== "function") return false;

  const items = buildMobileConversationsSnapshot(conversations, opts?.limit ?? DEFAULT_SNAPSHOT_LIMIT);
  const sig = JSON.stringify(items);
  if (bridge === lastPostedBridge && sig === lastPostedSig) {
    return false;
  }

  const throttleMs = opts?.throttleMs ?? DEFAULT_THROTTLE_MS;
  const elapsed = Date.now() - lastPostedAt;
  if (bridge !== lastPostedBridge || lastPostedAt === 0 || elapsed >= throttleMs) {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      pendingPayload = null;
    }
    return flushNow(bridge, sig, items);
  }

  pendingPayload = { sig, items };
  if (!pendingTimer) {
    const remaining = Math.max(0, throttleMs - elapsed);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      const queued = pendingPayload;
      pendingPayload = null;
      if (!queued || typeof window === "undefined") return;
      const activeBridge = window.ReactNativeWebView;
      if (!activeBridge || typeof activeBridge.postMessage !== "function") return;
      if (activeBridge === lastPostedBridge && queued.sig === lastPostedSig) return;
      flushNow(activeBridge, queued.sig, queued.items);
    }, remaining);
  }
  return false;
}

export function resetMobileSnapshotBridgeForTests(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingPayload = null;
  lastPostedAt = 0;
  lastPostedSig = "";
  lastPostedBridge = null;
}
