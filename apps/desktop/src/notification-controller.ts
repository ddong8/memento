/**
 * Desktop notification SSE stream (`/api/events/stream`) + fallback feed poller (`/api/notify/feed`).
 * Extracted from main.ts so server switches cleanly tear down the old SSE connection, reset dedup
 * state (`notifiedDesktopIds` / `lastSeenNotifyTime`), reconnect to the new server, and re-bind
 * focus wakeups across recreated windows.
 */

import { logDesktopDiagIfUnexpected } from "./diag-log";

export interface DesktopFeedItem {
  id: string;
  title: string;
  body: string;
  url?: string;
  created_at: string;
}

export interface DesktopNotificationControllerDeps {
  getServerOrigin: () => string;
  getAuthToken: () => Promise<string | null>;
  isWindowActive: () => boolean;
  isQuitting: () => boolean;
  showNotification: (title: string, body: string, targetUrl?: string) => void;
  fetchImpl?: typeof fetch;
  nowIso?: () => string;
  streamWatchdogMs?: number;
  noTokenRetryMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class DesktopNotificationController {
  private pollTimer: NodeJS.Timeout | null = null;
  private streamAbort: AbortController | null = null;
  private stopped = true;
  private generation = 0;
  private notifyStartedAt: string;
  private lastSeenNotifyTime: string;
  private readonly notifiedDesktopIds = new Set<string>();
  private live = false;
  private currentDelay = 10_000;

  private readonly fetchImpl: typeof fetch;
  private readonly nowIso: () => string;
  private readonly streamWatchdogMs: number;
  private readonly noTokenRetryMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  constructor(private readonly deps: DesktopNotificationControllerDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.nowIso = deps.nowIso ?? (() => new Date().toISOString());
    this.streamWatchdogMs = deps.streamWatchdogMs ?? 75_000;
    this.noTokenRetryMs = deps.noTokenRetryMs ?? 30_000;
    this.initialReconnectDelayMs = deps.initialReconnectDelayMs ?? 2_000;
    this.maxReconnectDelayMs = deps.maxReconnectDelayMs ?? 60_000;
    this.notifyStartedAt = this.nowIso();
    this.lastSeenNotifyTime = this.notifyStartedAt;
  }

  getState(): {
    running: boolean;
    live: boolean;
    notifyStartedAt: string;
    lastSeenNotifyTime: string;
    notifiedCount: number;
  } {
    return {
      running: !this.stopped,
      live: this.live,
      notifyStartedAt: this.notifyStartedAt,
      lastSeenNotifyTime: this.lastSeenNotifyTime,
      notifiedCount: this.notifiedDesktopIds.size,
    };
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.live = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
  }

  /**
   * Cleanly stop the current server's SSE stream & poller, wipe per-server dedup cursors,
   * and immediately start streaming/polling against the newly configured server.
   */
  restart(): void {
    this.stop();
    this.notifiedDesktopIds.clear();
    const freshNow = this.nowIso();
    this.notifyStartedAt = freshNow;
    this.lastSeenNotifyTime = freshNow;
    this.currentDelay = 10_000;
    if (!this.deps.isQuitting()) {
      this.start();
    }
  }

  start(): void {
    if (!this.stopped || this.deps.isQuitting()) return;
    this.stopped = false;
    const gen = ++this.generation;
    const lifecycleCtrl = new AbortController();
    this.streamAbort = lifecycleCtrl;
    this.currentDelay = 10_000;

    void this.runStreamLoop(gen, lifecycleCtrl);
    void this.poll(gen);
  }

  /** Called from EVERY BrowserWindow's `focus` listener (including recreated windows). */
  onWindowFocus(): void {
    if (this.stopped || this.deps.isQuitting() || this.live) return;
    this.currentDelay = 10_000;
    this.scheduleNext(this.generation, 150);
  }

  private showFeedItem(item: DesktopFeedItem): boolean {
    if (!item?.id || this.notifiedDesktopIds.has(item.id)) return false;
    // The stream replays its recent events on connect: those from before this session/switch were shown already
    if (item.created_at && item.created_at <= this.notifyStartedAt) return false;
    this.notifiedDesktopIds.add(item.id);
    if (this.notifiedDesktopIds.size > 500) {
      const first = this.notifiedDesktopIds.values().next().value;
      if (first) this.notifiedDesktopIds.delete(first);
    }
    if (item.created_at > this.lastSeenNotifyTime) this.lastSeenNotifyTime = item.created_at;
    this.deps.showNotification(item.title, item.body, item.url);
    return true;
  }

  private scheduleNext(gen: number, delay: number): void {
    if (this.stopped || this.generation !== gen || this.deps.isQuitting()) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(gen), delay);
    this.pollTimer.unref?.();
  }

  private async poll(gen: number): Promise<void> {
    if (this.stopped || this.generation !== gen || this.deps.isQuitting()) return;
    let hasNewItems = false;
    try {
      const jwt = await this.deps.getAuthToken();
      if (this.stopped || this.generation !== gen) return;
      if (!jwt) {
        this.scheduleNext(gen, this.noTokenRetryMs);
        return;
      }
      const base = this.deps.getServerOrigin();
      const res = await this.fetchImpl(`${base}/api/notify/feed?since=${encodeURIComponent(this.lastSeenNotifyTime)}`, {
        headers: { Authorization: `Bearer ${jwt}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (this.stopped || this.generation !== gen) return;
      if (res.ok) {
        const items = (await res.json()) as DesktopFeedItem[];
        if (Array.isArray(items)) {
          for (const item of items) {
            if (this.showFeedItem(item)) hasNewItems = true;
          }
        }
      }

      if (this.live) {
        this.currentDelay = 600_000;
      } else if (hasNewItems) {
        this.currentDelay = 5_000;
      } else if (!this.deps.isWindowActive()) {
        this.currentDelay = 60_000;
      } else {
        this.currentDelay = Math.min(30_000, this.currentDelay + 5_000);
      }
    } catch {
      this.currentDelay = 30_000;
    }
    this.scheduleNext(gen, this.currentDelay);
  }

  private async runStreamLoop(gen: number, lifecycleCtrl: AbortController): Promise<void> {
    let delay = this.initialReconnectDelayMs;
    while (!this.stopped && this.generation === gen && !lifecycleCtrl.signal.aborted && !this.deps.isQuitting()) {
      const jwt = await this.deps.getAuthToken();
      if (this.stopped || this.generation !== gen || lifecycleCtrl.signal.aborted) break;
      if (!jwt) {
        await sleepAbortable(this.noTokenRetryMs, lifecycleCtrl.signal);
        continue;
      }
      const ctrl = new AbortController();
      const onLifecycleAbort = () => ctrl.abort();
      lifecycleCtrl.signal.addEventListener("abort", onLifecycleAbort, { once: true });
      let watchdog: NodeJS.Timeout | null = null;
      const arm = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => ctrl.abort(), this.streamWatchdogMs);
        watchdog.unref?.();
      };
      try {
        arm();
        const res = await this.fetchImpl(`${this.deps.getServerOrigin()}/api/events/stream`, {
          headers: { Authorization: `Bearer ${jwt}`, Accept: "text/event-stream" },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
        delay = this.initialReconnectDelayMs;
        if (this.generation === gen && !this.stopped) {
          this.live = true;
          // Each time the stream comes (back) up, catch up on what was sent while it was down
          this.scheduleNext(gen, 0);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (!this.stopped && this.generation === gen && !ctrl.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          arm();
          buf += decoder.decode(value, { stream: true });
          let sepIdx: number;
          while ((sepIdx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, sepIdx);
            buf = buf.slice(sepIdx + 2);
            const data = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            try {
              const ev = JSON.parse(data) as { type?: string; data?: DesktopFeedItem };
              if (ev.type === "notification" && ev.data && this.generation === gen && !this.stopped) {
                this.showFeedItem(ev.data);
              }
            } catch (parseErr) {
              logDesktopDiagIfUnexpected("notify.sse_parse_event", parseErr, undefined, { ignoreSyntaxError: true });
            }
          }
        }
      } catch (streamErr) {
        logDesktopDiagIfUnexpected("notify.sse_stream", streamErr, undefined, { extraExpectedCodes: ["ECONNREFUSED"] });
      } finally {
        lifecycleCtrl.signal.removeEventListener("abort", onLifecycleAbort);
        if (watchdog) clearTimeout(watchdog);
        if (this.generation === gen) {
          this.live = false;
        }
      }
      if (this.stopped || this.generation !== gen || lifecycleCtrl.signal.aborted || this.deps.isQuitting()) break;
      delay = Math.min(delay * 2, this.maxReconnectDelayMs);
      await sleepAbortable(delay, lifecycleCtrl.signal);
    }
  }
}
