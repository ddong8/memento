// Keeps device lists current across ask, devices, sidebar and quota panels.
// Right after first sign-in on standalone or after switching back to the cloud server, the local
// daemon starts a moment after the page mounts: real-time SSE device_status events, desktop daemon
// IPC transitions, and a short post-mount fast-poll warmup ensure this machine flips online
// immediately even when other cloud devices are already online.

import { desktop } from "../desktop";
import { onLiveEvent } from "../live-events";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const FAST_POLL_MS = 5_000;
export const SLOW_POLL_MS = 30_000;
export const DEFAULT_WARMUP_MS = 30_000;

export interface PolledDevice {
  device_id: string;
  online?: boolean;
  last_heartbeat?: string | null;
  tools?: string[];
  acp_agents?: string[];
  agent_login?: boolean;
}

/** What changes the page's look: who is there, who is online, the last heartbeat, and detected tools/agents. */
export function devicesSignature(list: PolledDevice[]): string {
  return list
    .map((d) => {
      const tools = Array.isArray(d.tools) ? [...d.tools].sort().join(",") : "";
      const acp = Array.isArray(d.acp_agents) ? [...d.acp_agents].sort().join(",") : "";
      const login = d.agent_login ? 1 : 0;
      return `${d.device_id}:${d.online ? 1 : 0}:${d.last_heartbeat ?? ""}:${tools}:${acp}:${login}`;
    })
    .join("|");
}

/**
 * Keeps fast polling during the initial post-mount warmup window when this desktop's local device
 * (or any listed device before the local ID is known) is still offline — even if other cloud devices
 * are already online. After warmup, falls back to fast-polling only when zero devices are online.
 */
export function createDeviceWarmupGuard<D extends PolledDevice>(opts?: {
  warmupMs?: number;
  localDeviceId?: () => string | null;
  now?: () => number;
}): (list: D[]) => boolean {
  const now = opts?.now ?? (() => Date.now());
  const warmupMs = opts?.warmupMs ?? DEFAULT_WARMUP_MS;
  const startedAt = now();
  return (list: D[]) => {
    if (!list.some((d) => d.online)) return true;
    if (now() - startedAt < warmupMs) {
      const localId = opts?.localDeviceId?.();
      if (localId) return !list.some((d) => d.device_id === localId && d.online);
      return list.some((d) => !d.online);
    }
    return false;
  };
}

/**
 * Subscribes to real-time server device_status SSE pushes and desktop daemon lifecycle transitions
 * so UI surfaces refresh immediately when the local machine (or any device) comes online or drops.
 */
export function subscribeDeviceWakeups(
  onWake: () => void,
  opts?: { onLocalDeviceId?: (deviceId: string) => void },
): () => void {
  const offStatusLive = onLiveEvent("device_status", () => onWake());
  const offCapsLive = onLiveEvent("device_capabilities", () => onWake());
  const offDiscLive = onLiveEvent("device_discovery", () => onWake());
  const offLive = () => {
    offStatusLive();
    offCapsLive();
    offDiscLive();
  };
  const d = desktop();
  if (!d) return offLive;

  let disposed = false;
  let lastDaemonOnline = false;
  const recordDeviceId = (id: string | null | undefined) => {
    if (id && id !== "unknown") opts?.onLocalDeviceId?.(id);
  };

  void d.daemon
    .status()
    .then((st) => {
      if (disposed) return;
      recordDeviceId(st?.status?.deviceId);
      if (st?.status?.online) lastDaemonOnline = true;
    })
    .catch((err) => { logWebDiagIfUnexpected("device-polling:subscribeDeviceWakeups", err); });

  const offMode = d.daemon.onMode((m) => {
    if (m.mode === "running" || m.mode === "external") onWake();
  });
  const offStatus = d.daemon.onStatus((s) => {
    recordDeviceId(s.deviceId);
    const nowOnline = Boolean(s.online);
    if (nowOnline && !lastDaemonOnline) onWake();
    lastDaemonOnline = nowOnline;
  });

  return () => {
    disposed = true;
    offLive();
    offMode();
    offStatus();
  };
}

/**
 * Asks every 5 s while fast polling applies, every 30 s after, at once on visibility return or external
 * wakeups (`subscribe`); a hidden window doesn't ask. `apply` runs only when the list changed.
 * Returns the stop function.
 */
export function startDevicePolling<D extends PolledDevice>(opts: {
  fetch: () => Promise<D[]>;
  current: () => D[];
  apply: (list: D[]) => void;
  visible?: () => boolean;
  onVisibilityChange?: (fn: () => void) => () => void;
  shouldPollFast?: (list: D[]) => boolean;
  subscribe?: (trigger: () => void) => () => void;
}): () => void {
  const visible = opts.visible ?? (() => typeof document === "undefined" || document.visibilityState === "visible");
  const shouldPollFast = opts.shouldPollFast ?? ((list: D[]) => !list.some((d) => d.online));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let busy = false;
  let pendingTrigger = false;

  const tick = async () => {
    if (stopped) return;
    if (busy) {
      pendingTrigger = true;
      return;
    }
    busy = true;
    pendingTrigger = false;
    if (visible()) {
      try {
        const list = await opts.fetch();
        if (!stopped && Array.isArray(list) && devicesSignature(list) !== devicesSignature(opts.current())) opts.apply(list);
      } catch (err) {
        logWebDiagIfUnexpected("device-polling:tick", err);
      }
    }
    busy = false;
    if (stopped) return;
    if (pendingTrigger && visible()) {
      pendingTrigger = false;
      void tick();
      return;
    }
    timer = setTimeout(tick, shouldPollFast(opts.current()) ? FAST_POLL_MS : SLOW_POLL_MS);
  };

  const triggerNow = () => {
    if (stopped || !visible()) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    void tick();
  };

  timer = setTimeout(tick, FAST_POLL_MS);
  const unsubscribeVis = (opts.onVisibilityChange ?? defaultVisibility)(() => {
    if (!visible()) return;
    triggerNow();
  });
  const unsubscribeExt = opts.subscribe ? opts.subscribe(triggerNow) : () => {};
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    unsubscribeVis();
    unsubscribeExt();
  };
}

function defaultVisibility(fn: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", fn);
  window.addEventListener("memento_app_active", fn);
  window.addEventListener("memento_wake_stream", fn);
  return () => {
    document.removeEventListener("visibilitychange", fn);
    window.removeEventListener("memento_app_active", fn);
    window.removeEventListener("memento_wake_stream", fn);
  };
}
