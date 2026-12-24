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
  /** Optional hook invoked when SSE or feed polling receives 401/403 so callers can invalidate cached JWTs. */
  onAuthRejected?: () => void;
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
  private activeStreamAbort: AbortController | null = null;
  private stopped = true;
  private generation = 0;
  private notifyStartedAt: string;
  private lastSeenNotifyTime: string;
  private lastEventId: string | null = null;
  private readonly notifiedDesktopIds = new Set<string>();
  private live = false;
  private rendererSseActive = false;
  private authPaused = false;
  private wakeStreamWait: (() => void) | null = null;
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
    rendererSseActive: boolean;
    authPaused: boolean;
    lastEventId: string | null;
    notifyStartedAt: string;
    lastSeenNotifyTime: string;
    notifiedCount: number;
  } {
    return {
      running: !this.stopped,
      live: this.live,
      rendererSseActive: this.rendererSseActive,
      authPaused: this.authPaused,
      lastEventId: this.lastEventId,
      notifyStartedAt: this.notifyStartedAt,
      lastSeenNotifyTime: this.lastSeenNotifyTime,
      notifiedCount: this.notifiedDesktopIds.size,
    };
  }

  private triggerStreamWake(): void {
    const wake = this.wakeStreamWait;
    this.wakeStreamWait = null;
    wake?.();
  }

  private waitUntilStreamAllowed(signal: AbortSignal): Promise<void> {
    if (signal.aborted || (!this.authPaused && !this.rendererSseActive)) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        if (this.wakeStreamWait === finish) this.wakeStreamWait = null;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      this.wakeStreamWait = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private sleepWakeable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (this.wakeStreamWait === finish) this.wakeStreamWait = null;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.wakeStreamWait = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private pauseForAuthRejection(): void {
    if (!this.authPaused) {
      this.authPaused = true;
      this.deps.onAuthRejected?.();
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Called when `auth:signed-in` or a fresh JWT update arrives from the renderer.
   * Resumes SSE streaming and feed polling immediately after a 401/403 pause or initial signed-out wait.
   */
  notifyAuthUpdated(): void {
    const wasPaused = this.authPaused;
    this.authPaused = false;
    this.triggerStreamWake();
    if (this.stopped || this.deps.isQuitting()) return;
    if (wasPaused || (!this.live && !this.rendererSseActive)) {
      this.currentDelay = 10_000;
      this.scheduleNext(this.generation, 0);
    }
  }

  /**
   * Track whether the alive renderer window currently holds an active `/api/events/stream` SSE connection.
   * When active, main pauses its own duplicate SSE stream and receives forwarded notifications via
   * {@link handleForwardedNotification}. When the window closes, crashes, or SSE drops, main immediately
   * wakes up and resumes its direct SSE connection + a catch-up feed poll so background notifications never drop.
   */
  setRendererSseActive(active: boolean): void {
    const next = active === true;
    if (this.rendererSseActive === next) return;
    this.rendererSseActive = next;
    if (next) {
      this.live = false;
      if (this.activeStreamAbort) {
        this.activeStreamAbort.abort();
        this.activeStreamAbort = null;
      }
      if (!this.stopped && !this.deps.isQuitting() && !this.authPaused) {
        this.currentDelay = 600_000;
        this.scheduleNext(this.generation, this.currentDelay);
      }
      return;
    }
    this.triggerStreamWake();
    if (!this.stopped && !this.deps.isQuitting() && !this.authPaused) {
      this.currentDelay = 10_000;
      this.scheduleNext(this.generation, 0);
    }
  }

  /**
   * Handle a notification event forwarded from the renderer's active SSE connection.
   * Accepts either a `{ type: "notification", data: DesktopFeedItem }` envelope or a direct
   * notification object, reusing the exact deduplication, cursor, and click-to-focus notification path.
   */
  handleForwardedNotification(event: unknown): boolean {
    if (this.stopped || this.deps.isQuitting() || !event || typeof event !== "object") return false;
    const rec = event as Record<string, unknown>;
    let raw: Record<string, unknown> = rec;
    if (rec.type !== undefined) {
      if (rec.type !== "notification") return false;
      if (!rec.data || typeof rec.data !== "object" || Array.isArray(rec.data)) return false;
      raw = rec.data as Record<string, unknown>;
    } else if (rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) && typeof rec.title !== "string") {
      raw = rec.data as Record<string, unknown>;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const title = typeof raw.title === "string" ? raw.title : "";
    if (!id || !title) return false;
    const item: DesktopFeedItem = {
      id,
      title,
      body: typeof raw.body === "string" ? raw.body : "",
      url: typeof raw.url === "string" ? raw.url : undefined,
      created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    };
    return this.showFeedItem(item);
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.live = false;
    this.rendererSseActive = false;
    this.authPaused = false;
    this.triggerStreamWake();
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeStreamAbort) {
      this.activeStreamAbort.abort();
      this.activeStreamAbort = null;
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
    this.lastEventId = null;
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
    this.authPaused = false;
    const gen = ++this.generation;
    const lifecycleCtrl = new AbortController();
    this.streamAbort = lifecycleCtrl;
    this.currentDelay = 10_000;

    void this.runStreamLoop(gen, lifecycleCtrl);
    void this.poll(gen);
  }

  /** Called from EVERY BrowserWindow's `focus` listener (including recreated windows). */
  onWindowFocus(): void {
    if (this.stopped || this.deps.isQuitting() || this.live || this.rendererSseActive || this.authPaused) return;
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
    if (this.stopped || this.generation !== gen || this.deps.isQuitting() || this.authPaused) return;
    let hasNewItems = false;
    try {
      const jwt = await this.deps.getAuthToken();
      if (this.stopped || this.generation !== gen || this.authPaused) return;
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
      if (res.status === 401 || res.status === 403) {
        this.pauseForAuthRejection();
        return;
      }
      if (res.ok) {
        const items = (await res.json()) as DesktopFeedItem[];
        if (Array.isArray(items)) {
          for (const item of items) {
            if (this.showFeedItem(item)) hasNewItems = true;
          }
        }
      }

      if (this.live || this.rendererSseActive) {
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
    if (!this.authPaused) {
      this.scheduleNext(gen, this.currentDelay);
    }
  }

  private async runStreamLoop(gen: number, lifecycleCtrl: AbortController): Promise<void> {
    let delay = this.initialReconnectDelayMs;
    while (!this.stopped && this.generation === gen && !lifecycleCtrl.signal.aborted && !this.deps.isQuitting()) {
      if (this.authPaused || this.rendererSseActive) {
        await this.waitUntilStreamAllowed(lifecycleCtrl.signal);
        delay = this.initialReconnectDelayMs;
        continue;
      }
      const jwt = await this.deps.getAuthToken();
      if (this.stopped || this.generation !== gen || lifecycleCtrl.signal.aborted) break;
      if (this.authPaused || this.rendererSseActive) continue;
      if (!jwt) {
        await this.sleepWakeable(this.noTokenRetryMs, lifecycleCtrl.signal);
        continue;
      }
      const ctrl = new AbortController();
      this.activeStreamAbort = ctrl;
      const onLifecycleAbort = () => ctrl.abort();
      lifecycleCtrl.signal.addEventListener("abort", onLifecycleAbort, { once: true });
      let watchdog: NodeJS.Timeout | null = null;
      const arm = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => ctrl.abort(), this.streamWatchdogMs);
        watchdog.unref?.();
      };
      let authRejected = false;
      try {
        arm();
        const headers: Record<string, string> = {
          Authorization: `Bearer ${jwt}`,
          Accept: "text/event-stream",
        };
        if (this.lastEventId) {
          headers["Last-Event-ID"] = this.lastEventId;
        }
        const res = await this.fetchImpl(`${this.deps.getServerOrigin()}/api/events/stream`, {
          headers,
          signal: ctrl.signal,
        });
        if (res.status === 401 || res.status === 403) {
          authRejected = true;
          this.pauseForAuthRejection();
        } else if (!res.ok || !res.body) {
          throw new Error(`events ${res.status}`);
        } else {
          delay = this.initialReconnectDelayMs;
          if (this.generation === gen && !this.stopped && !this.rendererSseActive) {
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
              let blockEventId: string | null = null;
              const dataLines: string[] = [];
              for (const rawLine of block.split("\n")) {
                const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
                if (line.startsWith("id:")) {
                  const candidate = line.slice(3).trim();
                  if (candidate && !candidate.includes("\0")) blockEventId = candidate;
                } else if (line.startsWith("data:")) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
              if (blockEventId) {
                this.lastEventId = blockEventId;
              }
              const data = dataLines.join("\n");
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
        }
      } catch (streamErr) {
        const expectedHandoverAbort =
          ctrl.signal.aborted && (this.rendererSseActive || this.stopped || lifecycleCtrl.signal.aborted);
        if (!expectedHandoverAbort) {
          logDesktopDiagIfUnexpected("notify.sse_stream", streamErr, undefined, { extraExpectedCodes: ["ECONNREFUSED"] });
        }
      } finally {
        lifecycleCtrl.signal.removeEventListener("abort", onLifecycleAbort);
        if (watchdog) clearTimeout(watchdog);
        if (this.activeStreamAbort === ctrl) {
          this.activeStreamAbort = null;
        }
        if (this.generation === gen) {
          this.live = false;
        }
      }
      if (this.stopped || this.generation !== gen || lifecycleCtrl.signal.aborted || this.deps.isQuitting()) break;
      if (authRejected || this.authPaused || this.rendererSseActive) {
        delay = this.initialReconnectDelayMs;
        continue;
      }
      delay = Math.min(delay * 2, this.maxReconnectDelayMs);
      await sleepAbortable(delay, lifecycleCtrl.signal);
    }
  }
}
