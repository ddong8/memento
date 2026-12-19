// SSE real-time event bus, cross-replica compatible with server/server/services/sse_service.py.
import { cluster, PREFIX } from "./cluster";
import { metrics } from "./metrics";
import { logServerDiagIfUnexpected } from "../diag-log";

export interface SseEvent {
  type: string;
  data: Record<string, unknown>;
  timestamp: number;
}

const CHANNEL = `${PREFIX}sse`;
const REPLAY_WINDOW = 10;
const MAX_CRITICAL_PER_USER = 60;
const MAX_STEP_CONVS_PER_USER = 20;
const MAX_USER_BUCKETS = 500;
const MAX_QUEUE = 100;

interface Subscriber {
  userId: string;
  push: (ev: SseEvent | null) => void;
  size: () => number;
}

interface ReplayBucket {
  /** Lifecycle and notification events (ask_run, notification, ask_conversation_synced, etc.) never evicted by high-frequency steps. */
  critical: SseEvent[];
  /** Latest transient ask_run_step per conversation_id (or generic key). */
  steps: Map<string, SseEvent>;
}

const subscribers = new Set<Subscriber>();
const globalBucket: ReplayBucket = { critical: [], steps: new Map() };
const userBuckets = new Map<string, ReplayBucket>();
let lastPublishedTs = 0;

function nextTimestamp(): number {
  const now = Date.now() / 1000;
  lastPublishedTs = now > lastPublishedTs ? now : lastPublishedTs + 0.000001;
  return lastPublishedTs;
}

function getBucket(userId: string | null): ReplayBucket {
  if (userId === null) return globalBucket;
  let bucket = userBuckets.get(userId);
  if (bucket) {
    // Touch LRU order
    userBuckets.delete(userId);
    userBuckets.set(userId, bucket);
    return bucket;
  }
  bucket = { critical: [], steps: new Map() };
  userBuckets.set(userId, bucket);
  if (userBuckets.size > MAX_USER_BUCKETS) {
    const oldest = userBuckets.keys().next().value;
    if (oldest !== undefined) userBuckets.delete(oldest);
  }
  return bucket;
}

function recordEvent(userId: string | null, event: SseEvent): void {
  const bucket = getBucket(userId);
  if (event.type === "ask_run_step") {
    const convKey = typeof event.data?.conversation_id === "string" && event.data.conversation_id ? event.data.conversation_id : "_default";
    bucket.steps.delete(convKey);
    bucket.steps.set(convKey, event);
    if (bucket.steps.size > MAX_STEP_CONVS_PER_USER) {
      const oldest = bucket.steps.keys().next().value;
      if (oldest !== undefined) bucket.steps.delete(oldest);
    }
    return;
  }
  bucket.critical.push(event);
  if (bucket.critical.length > MAX_CRITICAL_PER_USER) bucket.critical.shift();
}

function collectBacklog(userId: string, floor: number): SseEvent[] {
  const out: SseEvent[] = [];
  const collectFrom = (bucket: ReplayBucket | undefined) => {
    if (!bucket) return;
    for (const ev of bucket.critical) {
      if ((ev.timestamp ?? 0) > floor) out.push(ev);
    }
    for (const ev of bucket.steps.values()) {
      if ((ev.timestamp ?? 0) > floor) out.push(ev);
    }
  };
  collectFrom(globalBucket);
  collectFrom(userBuckets.get(userId));
  return out.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
}

function deliver(userId: string | null, event: SseEvent): void {
  recordEvent(userId, event);
  for (const sub of [...subscribers]) {
    if (userId !== null && sub.userId !== userId) continue;
    if (sub.size() >= MAX_QUEUE) {
      subscribers.delete(sub);
      metrics.setActiveEventStreams(subscribers.size);
      sub.push(null);
      continue;
    }
    sub.push(event);
  }
}

cluster.on(CHANNEL, (_ch, msg) => {
  if (msg.origin !== cluster.podId && msg.event && typeof msg.event === "object") {
    deliver((msg.user_id as string | null) ?? null, msg.event as SseEvent);
  }
});

export function publishEvent(eventType: string, data: Record<string, unknown>, userId: string | null = null): void {
  const event: SseEvent = { type: eventType, data, timestamp: nextTimestamp() };
  deliver(userId, event);
  cluster.publish(CHANNEL, { user_id: userId, event });
}

const THROTTLED_MAX_ENTRIES = 2000;
const THROTTLED_STALE_SEC = 300;
const throttled = new Map<string, { sent: number; pending: Record<string, unknown> | null; timer: NodeJS.Timeout | null }>();

function pruneThrottled(nowSec: number): void {
  for (const [k, v] of throttled) {
    if (!v.timer && nowSec - v.sent > THROTTLED_STALE_SEC) {
      throttled.delete(k);
    }
  }
  while (throttled.size >= THROTTLED_MAX_ENTRIES) {
    let evicted = false;
    for (const [k, v] of throttled) {
      if (!v.timer) {
        throttled.delete(k);
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      const oldest = throttled.keys().next().value;
      if (oldest === undefined) break;
      const cur = throttled.get(oldest);
      if (cur?.timer) clearTimeout(cur.timer);
      throttled.delete(oldest);
    }
  }
}

export function _throttledSizeForTests(): number {
  return throttled.size;
}

export function _resetThrottledForTests(): void {
  for (const v of throttled.values()) {
    if (v.timer) clearTimeout(v.timer);
  }
  throttled.clear();
}

export function publishEventThrottled(eventType: string, data: Record<string, unknown>, userId: string | null = null, intervalSec = 5): void {
  const key = `${eventType}:${userId ?? ""}`;
  const now = performance.now() / 1000;
  if (throttled.size >= 100) pruneThrottled(now);
  const st = throttled.get(key);
  if (!st || (!st.timer && now - st.sent >= intervalSec)) {
    throttled.delete(key);
    throttled.set(key, { sent: now, pending: null, timer: null });
    publishEvent(eventType, data, userId);
    return;
  }
  st.pending = data;
  if (!st.timer) {
    st.timer = setTimeout(() => {
      st.timer = null;
      const pending = st.pending;
      st.pending = null;
      if (pending) {
        st.sent = performance.now() / 1000;
        publishEvent(eventType, pending, userId);
      }
    }, Math.max(0, (intervalSec - (now - st.sent)) * 1000));
    st.timer.unref?.();
  }
}

export function formatSse(event: SseEvent): string {
  const head = event.type === "keepalive" ? "" : `id: ${(event.timestamp ?? 0).toFixed(6)}\n`;
  return `${head}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function parseEventId(value: string | null | undefined): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function closeAllSseStreams(): void {
  for (const sub of [...subscribers]) {
    subscribers.delete(sub);
    sub.push(null);
  }
  metrics.setActiveEventStreams(subscribers.size);
}

export function subscribeStream(userId: string, since: number | null, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const queue: (SseEvent | null)[] = [];
  let wake: (() => void) | null = null;
  const floor = since ?? Date.now() / 1000 - REPLAY_WINDOW;
  const backlog = collectBacklog(userId, floor);

  const sub: Subscriber = {
    userId,
    push: (ev) => {
      queue.push(ev);
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    },
    size: () => queue.length,
  };
  subscribers.add(sub);
  metrics.setActiveEventStreams(subscribers.size);

  let closed = false;
  let keepaliveTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", cleanup);
    subscribers.delete(sub);
    metrics.setActiveEventStreams(subscribers.size);
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };
  signal?.addEventListener("abort", cleanup);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: SseEvent) => {
        if (!closed) controller.enqueue(encoder.encode(formatSse(ev)));
      };
      send({ type: "keepalive", data: {}, timestamp: Date.now() / 1000 });
      for (const ev of backlog) send(ev);

      keepaliveTimer = setInterval(() => {
        if (!closed) send({ type: "keepalive", data: {}, timestamp: Date.now() / 1000 });
      }, 30_000);
      keepaliveTimer.unref?.();

      try {
        while (!closed) {
          if (!queue.length) {
            await new Promise<void>((r) => {
              wake = r;
            });
          }
          while (queue.length && !closed) {
            const ev = queue.shift()!;
            if (ev === null) {
              cleanup();
              controller.close();
              return;
            }
            send(ev);
          }
        }
        try {
          controller.close();
        } catch (diagErr) {
          logServerDiagIfUnexpected("sse.start.L278", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
        }
      } finally {
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });
}
