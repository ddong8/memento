// Keeps the ask page's device list current. It used to be read once when the page opened: right after the
// first sign-in on 单机模式 the daemon is only starting (first heartbeat, tool scan), so the page showed the
// device offline until a reload (the user, 2026-12-03: "单机版的第一次登录时显示设备离线").

export const FAST_POLL_MS = 5_000;
export const SLOW_POLL_MS = 30_000;

export interface PolledDevice {
  device_id: string;
  online?: boolean;
  last_heartbeat?: string | null;
}

/** What changes the page's look: who is there, who is online, the last heartbeat. */
export function devicesSignature(list: PolledDevice[]): string {
  return list.map((d) => `${d.device_id}:${d.online ? 1 : 0}:${d.last_heartbeat ?? ""}`).join("|");
}

/**
 * Asks every 5 s while nothing is online, every 30 s after, at once when the window comes back; a hidden
 * window doesn't ask. `apply` runs only when the list changed. Returns the stop function.
 */
export function startDevicePolling<D extends PolledDevice>(opts: {
  fetch: () => Promise<D[]>;
  current: () => D[];
  apply: (list: D[]) => void;
  visible?: () => boolean;
  onVisibilityChange?: (fn: () => void) => () => void;
}): () => void {
  const visible = opts.visible ?? (() => typeof document === "undefined" || document.visibilityState === "visible");
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let busy = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    if (visible()) {
      try {
        const list = await opts.fetch();
        if (!stopped && Array.isArray(list) && devicesSignature(list) !== devicesSignature(opts.current())) opts.apply(list);
      } catch {
        /* keep the last list */
      }
    }
    busy = false;
    if (stopped) return;
    timer = setTimeout(tick, opts.current().some((d) => d.online) ? SLOW_POLL_MS : FAST_POLL_MS);
  };
  timer = setTimeout(tick, FAST_POLL_MS);
  const unsubscribe = (opts.onVisibilityChange ?? defaultVisibility)(() => {
    if (!visible()) return;
    if (timer) clearTimeout(timer);
    void tick();
  });
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
  };
}

function defaultVisibility(fn: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", fn);
  return () => document.removeEventListener("visibilitychange", fn);
}
