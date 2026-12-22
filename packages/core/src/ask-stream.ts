import { coreDiagLogger } from "./diag-log.js";
import type { AskRequest, AskStreamEvent } from "./events.js";
import { resolveCoreLocale, type CoreLocale } from "./locale.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type BeforeReconnectDecision = "continue" | "stop" | "gone";

export interface AskStreamOptions {
  baseUrl: string;
  token?: string | null;
  /** Extra HTTP headers merged onto every request (e.g. custom auth or correlation headers). */
  headers?: Record<string, string>;
  /** Fetch credentials mode (e.g. "include" or "same-origin" in browsers). */
  credentials?: RequestCredentials;
  /** External AbortSignal: aborting it detaches this stream immediately. */
  signal?: AbortSignal;
  /** fetch with streaming response bodies. Browsers, Node and Electron have it; on React Native pass expo/fetch. */
  fetch?: FetchLike;
  /** Starting SSE cursor when attaching (defaults to 0). */
  initialCursor?: number;
  /** The server sends a keepalive every 8 s; this long without a byte means the connection is dead. */
  idleTimeoutMs?: number;
  /** Max time to wait for response headers when opening a connection (guards half-open sockets). */
  openTimeoutMs?: number;
  /** Max retries for the initial POST /api/ask before the server assigns a conversation_id (defaults to 3). */
  maxAskAttempts?: number;
  /** Locale for user-facing error messages (e.g. "zh", "zh-CN", "en", "en-US"; defaults to "zh"). */
  locale?: string;
  /** Called for each parsed SSE event, along with the frame's numeric event id (or null if omitted). */
  onEvent: (event: AskStreamEvent, eventId: number | null) => void;
  /** Called on every received SSE chunk/frame (including keepalives) so callers can track connection liveness. */
  onActivity?: (eventId: number | null) => void;
  /** Called when the stream enters or exits a reconnect cycle. */
  onReconnecting?: (reconnecting: boolean, attempt: number) => void;
  /** Called when an HTTP error response (409 busy, 400/401/403, 5xx) terminates the stream. */
  onHttpError?: (status: number, message: string) => void;
  /**
   * Optional probe invoked after an unexpected disconnect before sleeping and reconnecting.
   * Return "gone" if the run is no longer held by the server (triggers onRunGone),
   * "stop" to finish cleanly without retrying, or "continue" to reconnect.
   */
  beforeReconnect?: (
    conversationId: string,
    attempt: number,
    signal?: AbortSignal,
  ) => Promise<BeforeReconnectDecision>;
  /** Custom reconnect backoff delay in ms (defaults to min(2 * attempt, 15) * 1000). */
  retryDelayMs?: (attempt: number) => number;
  /** The run is no longer on the server (finished a while ago, or the server restarted). */
  onRunGone?: () => void;
  /** Called once when following stops, whatever the reason. */
  onDone?: () => void;
  /** Delay helper, replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Plain-language reason a send failed, for showing to the user. */
export class AskStreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "AskStreamError";
  }
}

function newRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Streams one ask run from the server.
 *
 * The run lives on the server independently of this connection: if the socket
 * drops (network change, app backgrounded), the run and any device task keep
 * going, and this reattaches from the last event id it saw, so nothing is sent
 * or dispatched twice. Only {@link AskStream.stop} ends the run itself.
 */
export class AskStream {
  private conversationId: string | undefined;
  private lastEventId: number;
  private readonly fetchImpl: FetchLike;
  private readonly customSleep?: (ms: number) => Promise<void>;
  private readonly idleTimeoutMs: number;
  private readonly openTimeoutMs: number;
  private readonly maxAskAttempts: number;
  private readonly locale: CoreLocale;
  private cancelled = false;
  private reconnecting = false;
  private reportedReconnecting = false;
  private request: AbortController | undefined;
  private wakeSleep: (() => void) | undefined;
  private readonly onExternalAbort: () => void;

  private constructor(
    private readonly options: AskStreamOptions,
    conversationId: string | undefined,
    lastEventId: number,
  ) {
    this.conversationId = conversationId;
    this.lastEventId = lastEventId;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.customSleep = options.sleep;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
    this.openTimeoutMs = options.openTimeoutMs ?? 15_000;
    this.maxAskAttempts = Math.max(1, options.maxAskAttempts ?? 3);
    this.locale = resolveCoreLocale(options.locale);
    this.onExternalAbort = () => this.detach();
    if (options.signal) {
      if (options.signal.aborted) {
        this.cancelled = true;
      } else {
        options.signal.addEventListener("abort", this.onExternalAbort, { once: true });
      }
    }
  }

  /** Start a run. Retries the send (with the same request id) until the server has it. */
  static ask(body: AskRequest, options: AskStreamOptions): AskStream {
    const stream = new AskStream(options, undefined, options.initialCursor ?? 0);
    void stream.runAsk({ ...body, request_id: body.request_id ?? newRequestId() });
    return stream;
  }

  /** Follow a run that's already going. `after` is the last event id already applied (0 replays it all). */
  static attach(conversationId: string, after: number, options: AskStreamOptions): AskStream {
    const stream = new AskStream(options, conversationId, after ?? options.initialCursor ?? 0);
    void stream.runFollow(true);
    return stream;
  }

  get following(): boolean {
    return !this.cancelled;
  }

  get conversation(): string | undefined {
    return this.conversationId;
  }

  get lastId(): number {
    return this.lastEventId;
  }

  /** Stop receiving; the run keeps going on the server. */
  detach(): void {
    this.cancelled = true;
    this.wakeSleep?.();
    this.request?.abort();
  }

  /** Drop the current connection and resume from the last event right away (zero backoff). */
  reconnect(): void {
    if (this.conversationId && !this.cancelled) {
      this.reconnecting = true;
      this.wakeSleep?.();
      this.request?.abort();
    }
  }

  /** Stop the run itself, including any device task it's waiting on. */
  async stop(): Promise<void> {
    const id = this.conversationId;
    this.detach();
    if (!id) return;
    const controller = typeof AbortSignal?.timeout === "function" ? undefined : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), 10_000) : undefined;
    try {
      await this.fetchImpl(`${this.base}/api/ask/conversations/${encodeURIComponent(id)}/cancel`, {
        method: "POST",
        headers: this.headers(false),
        ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
        signal: controller ? controller.signal : AbortSignal.timeout(10_000),
      });
    } catch (err) {
      // Already finished, or unreachable: nothing left to stop from here.
      coreDiagLogger.logIfUnexpected("ask-stream.stop", err, { conversationId: id });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private get base(): string {
    return this.options.baseUrl.replace(/\/+$/, "");
  }

  private headers(stream: boolean): Record<string, string> {
    return {
      ...(stream ? { Accept: "text/event-stream" } : {}),
      "Content-Type": "application/json",
      ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {}),
      ...(this.options.headers ?? {}),
    };
  }

  private setReconnecting(next: boolean, attempt: number): void {
    if (next === this.reportedReconnecting && !next) return;
    this.reportedReconnecting = next;
    this.options.onReconnecting?.(next, attempt);
  }

  private waitBackoff(ms: number): Promise<void> {
    if (this.cancelled) return Promise.resolve();
    if (this.customSleep) return this.customSleep(ms);
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wakeSleep === done) this.wakeSleep = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeSleep = done;
    });
  }

  private cleanup(): void {
    this.options.signal?.removeEventListener("abort", this.onExternalAbort);
    this.setReconnecting(false, 0);
  }

  private async runAsk(body: AskRequest): Promise<void> {
    try {
      let done = false;
      for (let attempt = 1; attempt <= this.maxAskAttempts && !this.cancelled; attempt++) {
        try {
          const response = await this.open(`${this.base}/api/ask`, { method: "POST", body: JSON.stringify(body) });
          if (response.status === 409) {
            const msg = describeBusy(this.locale);
            this.options.onHttpError?.(409, msg);
            this.options.onEvent({ type: "error", message: msg }, null);
            return;
          }
          if (!response.ok) throw new AskStreamError(describeStatus(response.status, this.locale), response.status);
          done = await this.consume(response);
          if (!done && !this.cancelled && !this.conversationId) {
            throw new AskStreamError(describePrematureEnd(this.locale), undefined, true);
          }
          break;
        } catch (e) {
          if (this.cancelled) return;
          // The run exists server-side from here on: follow it, never resend.
          if (this.conversationId) break;
          if (isRetryable(e) && attempt < this.maxAskAttempts) {
            await this.waitBackoff(1200 * attempt);
            continue;
          }
          const msg = describeError(e, this.locale);
          if (e instanceof AskStreamError && e.status !== undefined) {
            this.options.onHttpError?.(e.status, msg);
          }
          this.options.onEvent({ type: "error", message: msg }, null);
          return;
        }
      }
      if (!done && !this.cancelled && this.conversationId) await this.follow();
    } finally {
      this.cancelled = true;
      this.cleanup();
      this.options.onDone?.();
    }
  }

  private async runFollow(standalone: boolean): Promise<void> {
    try {
      await this.follow();
    } finally {
      if (standalone) {
        this.cancelled = true;
        this.cleanup();
        this.options.onDone?.();
      }
    }
  }

  /** Reattach from the last seen event until the run ends, backing off while the network is down. */
  private async follow(): Promise<void> {
    let failures = 0;
    while (!this.cancelled) {
      if (failures > 0) {
        this.setReconnecting(true, failures);
      }
      try {
        const url = `${this.base}/api/ask/conversations/${encodeURIComponent(this.conversationId!)}/stream?after=${this.lastEventId}`;
        const response = await this.open(url, { method: "GET" });
        if (response.status === 404) {
          this.setReconnecting(false, 0);
          this.options.onRunGone?.();
          return;
        }
        if (isNonRetryableStatus(response.status)) {
          this.setReconnecting(false, 0);
          const msg = describeStatus(response.status, this.locale);
          this.options.onHttpError?.(response.status, msg);
          this.options.onEvent({ type: "error", message: msg }, null);
          return;
        }
        if (!response.ok) throw new AskStreamError(describeStatus(response.status, this.locale), response.status);
        this.setReconnecting(false, 0);
        const before = this.lastEventId;
        if (await this.consume(response)) return;
        if (this.lastEventId > before) failures = 0;
      } catch (e) {
        if (this.cancelled) return;
        if (e instanceof AskStreamError && e.status !== undefined && isNonRetryableStatus(e.status)) {
          this.setReconnecting(false, 0);
          this.options.onHttpError?.(e.status, e.message);
          this.options.onEvent({ type: "error", message: e.message }, null);
          return;
        }
        if (!this.reconnecting) {
          this.setReconnecting(true, failures + 1);
        }
      }
      if (this.cancelled) return;
      if (this.reconnecting) {
        this.reconnecting = false;
        continue;
      }
      failures++;
      if (this.options.beforeReconnect && this.conversationId) {
        try {
          const decision = await this.options.beforeReconnect(this.conversationId, failures, this.options.signal);
          if (this.cancelled) return;
          if (decision === "gone") {
            this.setReconnecting(false, 0);
            this.options.onRunGone?.();
            return;
          }
          if (decision === "stop") {
            this.setReconnecting(false, 0);
            return;
          }
        } catch {
          if (this.cancelled) return;
        }
      }
      this.setReconnecting(true, failures);
      const delayMs = this.options.retryDelayMs
        ? this.options.retryDelayMs(failures)
        : Math.min(2 * failures, 15) * 1000;
      await this.waitBackoff(delayMs);
    }
  }

  private async open(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    this.request = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.openTimeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        headers: this.headers(true),
        ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
        signal: controller.signal,
      });
    } catch (e) {
      if (timedOut) {
        throw new AskStreamError(describeOpenTimeout(this.locale), undefined, true);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read one SSE response, dispatching events. Resolves true once the run is done. */
  private async consume(response: Response): Promise<boolean> {
    const reader = response.body?.getReader();
    if (!reader) throw new AskStreamError(describeEmptyStream(this.locale));
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    const controller = this.request;

    const processFrame = (frame: string) => {
      if (this.cancelled) return;
      let frameId: number | null = null;
      for (const line of frame.split("\n")) {
        if (line.startsWith("id: ")) {
          const id = Number.parseInt(line.slice(4).trim(), 10);
          if (Number.isFinite(id) && id > 0) {
            frameId = id;
          }
          continue;
        }
        if (!line.startsWith("data: ")) continue;
        const json = line.slice(6).trim();
        if (!json) continue;
        let event: AskStreamEvent;
        try {
          event = JSON.parse(json) as AskStreamEvent;
        } catch {
          continue; // a single malformed frame
        }
        // A disconnect can leave only the id line or half of the JSON body.
        // Advancing before parsing would skip that event on reconnect.
        if (frameId !== null) this.lastEventId = frameId;
        if (event.type === "conversation_id" && event.id) this.conversationId = event.id;
        if (event.type === "run_started" && event.conversation_id) this.conversationId = event.conversation_id;
        if (event.type === "done" || event.type === "cancelled" || event.type === "error") done = true;
        this.options.onActivity?.(frameId);
        this.options.onEvent(event, frameId);
        return;
      }
      if (frame.trim()) {
        this.options.onActivity?.(null);
      }
    };

    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    controller?.signal.addEventListener("abort", onAbort, { once: true });

    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        // Aborting the request alone doesn't always wake a pending read; cancel the reader too.
        controller?.abort();
        reader.cancel().catch(() => {});
      }, this.idleTimeoutMs);
    };
    try {
      this.options.onActivity?.(null);
      armIdle();
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        armIdle();
        this.options.onActivity?.(null);
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        for (const frame of frames) processFrame(frame);
        if (done) {
          try {
            await reader.cancel();
          } catch (cancelErr) {
            coreDiagLogger.logIfUnexpected("ask-stream.reader-cancel", cancelErr);
          }
          break;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processFrame(buffer);
    } finally {
      if (idle) clearTimeout(idle);
      controller?.signal.removeEventListener("abort", onAbort);
    }
    return done;
  }
}

function isNonRetryableStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403;
}

function describeBusy(locale: CoreLocale): string {
  return locale === "en"
    ? "A task is already running in this conversation. Wait for it to finish or stop it first."
    : "这个对话还有任务在运行，请等它结束或先停止";
}

function describeEmptyStream(locale: CoreLocale): string {
  return locale === "en" ? "Server did not return a data stream" : "服务器没有返回数据流";
}

function describeOpenTimeout(locale: CoreLocale): string {
  return locale === "en"
    ? "Connection to the server timed out. Please try again."
    : "连接服务器超时，请稍候重试";
}

function describePrematureEnd(locale: CoreLocale): string {
  return locale === "en"
    ? "Connection closed before the server confirmed the request. Please try again."
    : "服务器确认请求前连接意外中断，请稍候重试";
}

function describeStatus(status: number, locale: CoreLocale = "zh"): string {
  if (locale === "en") {
    if (status >= 500) return `Server is busy or restarting (HTTP ${status}), please try again shortly`;
    if (status === 401) return "Session expired, please sign in again";
    if (status === 403) return "Access denied (HTTP 403)";
    if (status === 400) return "Invalid request (HTTP 400)";
    return `Request failed (HTTP ${status})`;
  }
  if (status >= 500) return `服务端暂时繁忙或正在重启升级（HTTP ${status}），请稍候重试`;
  if (status === 401) return "登录已过期，请重新登录";
  if (status === 403) return "没有权限访问该资源（HTTP 403）";
  if (status === 400) return "请求参数有误（HTTP 400）";
  return `请求失败（HTTP ${status}）`;
}

function isRetryable(e: unknown): boolean {
  if (e instanceof AskStreamError) {
    if (e.retryable) return true;
    return e.status !== undefined && e.status >= 502 && e.status <= 504;
  }
  // fetch rejects with a TypeError when the network is down or the connection dropped.
  return e instanceof TypeError || (e instanceof Error && e.name === "AbortError");
}

function describeError(e: unknown, locale: CoreLocale = "zh"): string {
  if (e instanceof AskStreamError) return e.message;
  if (e instanceof TypeError) {
    return locale === "en"
      ? "Network unavailable. Please check your connection and try again."
      : "网络连接不可用，请检查网络后重试";
  }
  const msg = e instanceof Error ? e.message : String(e);
  return locale === "en" ? `Request error: ${msg}` : `请求异常：${msg}`;
}
