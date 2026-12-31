export const REMOTE_ASK_BRIDGE_EVENT = "memento_remote_ask_attach";

export interface RemoteAskBridgePayload {
  files: File[];
  text?: string;
}

let pendingPayload: RemoteAskBridgePayload | null = null;

/**
 * Hands a freshly captured Remote Desktop screenshot (+ optional contextual prompt)
 * directly to the AI Butler composer.
 *
 * Uses both a CustomEvent (instant delivery when `/ask` is already mounted in RouteKeepAlive)
 * and a module-level fallback slot (zero-race delivery when `/ask` mounts right after navigation).
 */
export function sendRemoteScreenshotToAskAi(file: File, text?: string): void {
  const payload: RemoteAskBridgePayload = {
    files: [file],
    ...(text && text.trim() ? { text: text.trim() } : {}),
  };
  pendingPayload = payload;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<RemoteAskBridgePayload>(REMOTE_ASK_BRIDGE_EVENT, {
        detail: payload,
      }),
    );
  }
}

/**
 * Consumes any pending Remote Desktop screenshot payload queued before `/ask` mounted.
 */
export function consumePendingRemoteAskPayload(): RemoteAskBridgePayload | null {
  const next = pendingPayload;
  pendingPayload = null;
  return next;
}
