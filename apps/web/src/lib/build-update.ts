"use client";

/**
 * Long-open windows (the desktop app, the phone app) pick up a newly deployed web build by reloading.
 *
 * It compares this page's build id (the commit, inlined at build: next.config.ts) with what the server
 * runs now (/build-id). It used to look for the main-app-<hash>.js chunk in /auth/login, which Turbopack
 * builds don't have: the check quit on load and windows kept the old code until restarted (2026-10-29,
 * a desktop opened before a fix kept running without it).
 *
 * It doesn't reload over text the user is writing: then it waits for them to move to another page, or
 * for the next check with the box empty.
 *
 * It also guards against white-screen crashes from stale Webpack / Turbopack / Next.js chunks across
 * rolling deploys: global script/CSS/dynamic-import failure listeners + ErrorBoundary hooks trigger a
 * loop-safe, offline-aware automatic recovery reload after clearing the Service Worker static cache.
 */

const CHECK_EVERY_MS = 60_000;
const VISIBILITY_PROBE_COOLDOWN_MS = 30_000;
const CHUNK_RELOAD_GUARD_KEY = "memento_chunk_reload_guard";
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;
const CHUNK_RELOAD_WINDOW_MS = 120_000;
const CHUNK_RELOAD_MAX_IN_WINDOW = 2;

const CHUNK_ERROR_PATTERNS: RegExp[] = [
  /\bChunkLoadError\b/i,
  /loading\s+(?:css\s+)?chunk\b[^\n]*failed/i,
  /failed\s+to\s+fetch\s+dynamically\s+imported\s+module/i,
  /importing\s+a\s+module\s+script\s+failed/i,
  /error\s+loading\s+dynamically\s+imported\s+module/i,
  /unable\s+to\s+preload\s+css/i,
];

let stale = false;
let currentBuildId = "";
let memoryReloadTimestamps: number[] = [];
let activeProbe: Promise<BuildProbeResult> | null = null;
const newBuildListeners = new Set<() => void>();

function notifyNewBuildListeners(): void {
  for (const listener of newBuildListeners) {
    try {
      listener();
    } catch {
      // Never let a UI subscriber error break build polling.
    }
  }
}

/** True once `/build-id` reported a newer deployed web build waiting to be applied. */
export function isNewBuildAvailable(): boolean {
  return stale;
}

/** Subscribes to `isNewBuildAvailable()` transitions (compatible with `useSyncExternalStore`). */
export function subscribeNewBuildAvailable(listener: () => void): () => void {
  newBuildListeners.add(listener);
  return () => {
    newBuildListeners.delete(listener);
  };
}

/** Immediately applies a pending web build update when online (used by the gentle update pill). */
export function applyPendingBuildUpdate(): boolean {
  if (!stale || isOffline()) return false;
  return reloadWindowSafely();
}

interface BuildProbeResult {
  reachable: boolean;
  isNewBuild: boolean;
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function matchesChunkErrorText(text: string): boolean {
  if (!text) return false;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function isChunkLoadErrorAtDepth(err: unknown, depth: number): boolean {
  if (!err || depth > 3) return false;
  if (typeof err === "string") {
    return matchesChunkErrorText(err);
  }
  if (typeof err !== "object") return false;

  const rec = err as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    type?: unknown;
    cause?: unknown;
    error?: unknown;
    reason?: unknown;
  };

  if (typeof rec.name === "string" && (rec.name === "ChunkLoadError" || matchesChunkErrorText(rec.name))) {
    return true;
  }
  if (rec.code === "CSS_CHUNK_LOAD_FAILED" || rec.type === "CSS_CHUNK_LOAD_FAILED") {
    return true;
  }
  if (typeof rec.message === "string" && matchesChunkErrorText(rec.message)) {
    return true;
  }
  if (rec.cause && isChunkLoadErrorAtDepth(rec.cause, depth + 1)) {
    return true;
  }
  if (rec.error && isChunkLoadErrorAtDepth(rec.error, depth + 1)) {
    return true;
  }
  if (rec.reason && isChunkLoadErrorAtDepth(rec.reason, depth + 1)) {
    return true;
  }
  return false;
}

/**
 * Accurately detects Webpack / Turbopack / Next.js / Chrome / Firefox / Safari chunk and dynamic
 * import failures while returning false for normal application, runtime, or API network errors.
 */
export function isChunkLoadError(err: unknown): boolean {
  return isChunkLoadErrorAtDepth(err, 0);
}

const STATIC_CACHE_CLEAR_TIMEOUT_MS = 300;
const STATIC_CACHE_PREFIX = "memento-static-";

function hasAsyncStaticCacheTarget(): boolean {
  const hasCaches = typeof caches !== "undefined" && typeof caches.keys === "function";
  let hasSwController = false;
  if (typeof navigator !== "undefined") {
    try {
      hasSwController = typeof navigator.serviceWorker?.controller?.postMessage === "function";
    } catch {
      hasSwController = false;
    }
  }
  return hasCaches || hasSwController;
}

/**
 * Clears `memento-static-*` CacheStorage buckets directly and requests an acked Service Worker
 * cache clear (bounded to ~300ms) so stale chunks are deleted BEFORE `window.location.reload()`.
 */
export async function clearSwStaticCacheBeforeReload(
  timeoutMs = STATIC_CACHE_CLEAR_TIMEOUT_MS,
): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  if (typeof caches !== "undefined" && typeof caches.keys === "function") {
    tasks.push(
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((k) => k.startsWith(STATIC_CACHE_PREFIX))
              .map((k) => caches.delete(k).catch(() => false)),
          ),
        )
        .catch(() => undefined),
    );
  }

  if (typeof navigator !== "undefined") {
    try {
      const controller = navigator.serviceWorker?.controller;
      if (controller && typeof controller.postMessage === "function") {
        if (typeof MessageChannel !== "undefined") {
          const channel = new MessageChannel();
          tasks.push(
            new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(portTimer);
                channel.port1.onmessage = null;
                try {
                  channel.port1.close();
                } catch {
                  // Ignore close errors
                }
                resolve();
              };
              const portTimer = setTimeout(finish, timeoutMs);
              channel.port1.onmessage = () => finish();
              try {
                controller.postMessage({ type: "memento-clear-static-cache" }, [channel.port2]);
              } catch {
                try {
                  controller.postMessage({ type: "memento-clear-static-cache" });
                } catch {
                  // Ignore postMessage failure
                }
                finish();
              }
            }),
          );
        } else {
          controller.postMessage({ type: "memento-clear-static-cache" });
        }
      }
    } catch {
      // Ignore SW controller errors
    }
  }

  if (tasks.length === 0) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    void Promise.allSettled(tasks).then(finish);
  });
}

async function reloadWindowAfterCacheClear(): Promise<boolean> {
  if (typeof window === "undefined" || isOffline()) return false;
  await clearSwStaticCacheBeforeReload();
  if (typeof window === "undefined" || isOffline()) return false;
  window.location.reload();
  return true;
}

function reloadWindowSafely(): boolean {
  if (typeof window === "undefined" || isOffline()) return false;
  if (!hasAsyncStaticCacheTarget()) {
    window.location.reload();
    return true;
  }
  void reloadWindowAfterCacheClear();
  return true;
}

function readReloadTimestamps(now: number): number[] {
  let rawList: unknown = [];
  if (typeof window !== "undefined") {
    try {
      const storage = window.sessionStorage;
      if (storage) {
        const raw = storage.getItem(CHUNK_RELOAD_GUARD_KEY);
        rawList = raw ? JSON.parse(raw) : [];
      } else {
        rawList = memoryReloadTimestamps;
      }
    } catch {
      rawList = memoryReloadTimestamps;
    }
  }
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts))
    .filter((ts) => ts <= now + 5_000 && now - ts < CHUNK_RELOAD_WINDOW_MS)
    .sort((a, b) => a - b);
}

function canAutoReloadForChunk(now: number): boolean {
  const recent = readReloadTimestamps(now);
  if (recent.length >= CHUNK_RELOAD_MAX_IN_WINDOW) return false;
  const last = recent[recent.length - 1];
  if (last !== undefined && now - last < CHUNK_RELOAD_COOLDOWN_MS) return false;
  return true;
}

function recordChunkReload(now: number): void {
  const next = [...readReloadTimestamps(now), now].slice(-CHUNK_RELOAD_MAX_IN_WINDOW);
  memoryReloadTimestamps = next;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.setItem(CHUNK_RELOAD_GUARD_KEY, JSON.stringify(next));
    } catch {
      return;
    }
  }
}

function parseBuildProbeResponse(res: Response, current: string, text: string): BuildProbeResult {
  const contentType = (res.headers?.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/html")) return { reachable: false, isNewBuild: false };
  const latest = text.trim();
  if (latest.startsWith("<")) return { reachable: false, isNewBuild: false };
  const validBuildId = /^[\w.-]{1,64}$/.test(latest);
  if (!validBuildId && latest !== "") return { reachable: false, isNewBuild: false };
  const isNewBuild = Boolean(current && validBuildId && latest !== current);
  if (isNewBuild && !stale) {
    stale = true;
    notifyNewBuildListeners();
  }
  return { reachable: true, isNewBuild };
}

function fetchBuildProbe(current: string): Promise<BuildProbeResult> {
  if (isOffline()) return Promise.resolve({ reachable: false, isNewBuild: false });
  if (activeProbe) return activeProbe;

  const probePromise = (async (): Promise<BuildProbeResult> => {
    try {
      const res = await fetch(`/build-id?_bc=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return { reachable: false, isNewBuild: false };
      const text = await res.text();
      return parseBuildProbeResponse(res, current, text);
    } catch {
      return { reachable: false, isNewBuild: false };
    }
  })();

  activeProbe = probePromise;
  void probePromise.finally(() => {
    if (activeProbe === probePromise) {
      activeProbe = null;
    }
  });
  return probePromise;
}

async function probeBuild(current: string, opts?: { reloadNow?: boolean }): Promise<boolean> {
  if (!current || isOffline()) return false;
  if (!stale) {
    try {
      const res = await fetch(`/build-id?_bc=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return false;
      const text = await res.text();
      const probe = parseBuildProbeResponse(res, current, text);
      if (!probe.reachable) return false;
    } catch {
      return false;
    }
  }
  if (opts?.reloadNow && stale && !writing() && !isOffline()) {
    return await reloadWindowAfterCacheClear();
  }
  return false;
}

export function watchForNewBuild(current: string = process.env.MEMENTO_BUILD_ID ?? ""): () => void {
  if (typeof window === "undefined" || !current) return () => {}; // dev or a build without the commit
  currentBuildId = current;
  let lastVisibilityCheckAt = 0;
  const check = () => {
    if (document.visibilityState === "hidden") return;
    // Detect silently and mark stale + notify the gentle refresh pill instead of hard-reloading
    // right as the user switches back to the window; route switches apply smoothly via reloadIfNewBuild().
    void probeBuild(current, { reloadNow: false });
  };
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    const now = Date.now();
    if (lastVisibilityCheckAt > 0 && now - lastVisibilityCheckAt < VISIBILITY_PROBE_COOLDOWN_MS) return;
    lastVisibilityCheckAt = now;
    check();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) onVisible();
  };
  const timer = setInterval(check, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pageshow", onPageShow);
  };
}

/**
 * Check `/build-id` immediately (e.g. after a dynamic chunk fails to load across a deploy)
 * and reload the window when the server is already on a newer build and no draft is open.
 */
export function checkForNewBuildNow(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const current = currentBuildId || (process.env.MEMENTO_BUILD_ID ?? "");
  return probeBuild(current, { reloadNow: true });
}

/**
 * Loop-safe, offline-aware automatic recovery for ChunkLoadError / dynamic import failures.
 * Allows at most 1 automatic reload per 30 seconds and at most 2 within 120 seconds via sessionStorage.
 */
export async function recoverFromChunkError(
  err: unknown,
  opts?: { forceEvenIfWriting?: boolean },
): Promise<boolean> {
  if (!isChunkLoadError(err)) return false;
  if (typeof window === "undefined" || isOffline()) return false;
  if (!canAutoReloadForChunk(Date.now())) return false;

  const current = currentBuildId || (process.env.MEMENTO_BUILD_ID ?? "");
  const probe = await fetchBuildProbe(current);
  if (!probe.reachable || isOffline()) return false;
  if (writing() && opts?.forceEvenIfWriting !== true) return false;

  const reloadNow = Date.now();
  if (!canAutoReloadForChunk(reloadNow)) return false;
  recordChunkReload(reloadNow);
  return await reloadWindowAfterCacheClear();
}

function isNextChunkAssetUrl(url: string): boolean {
  if (!url) return false;
  if (url.includes("/_next/static/chunks/") || url.includes("/_next/static/css/")) return true;
  return url.includes("/_next/static/") && /\.(?:js|mjs|css)(?:[?#]|$)/i.test(url);
}

/**
 * Installs global capture-phase resource/script error and unhandledrejection listeners
 * that automatically recover from stale Next.js / Turbopack / Webpack chunk failures.
 */
export function installChunkErrorRecovery(): () => void {
  if (typeof window === "undefined") return () => {};

  const onError = (event: Event) => {
    const errEvent = event as ErrorEvent;
    if (errEvent.error && isChunkLoadError(errEvent.error)) {
      void recoverFromChunkError(errEvent.error);
      return;
    }
    if (typeof errEvent.message === "string" && isChunkLoadError(errEvent.message)) {
      void recoverFromChunkError(new Error(errEvent.message));
      return;
    }

    const target = event.target as
      | { tagName?: string; src?: string; href?: string; getAttribute?: (name: string) => string | null }
      | null;
    const tag = target?.tagName?.toUpperCase();
    if (tag === "SCRIPT") {
      const src = target?.src || target?.getAttribute?.("src") || "";
      if (isNextChunkAssetUrl(src)) {
        void recoverFromChunkError(new Error(`Loading chunk failed: ${src}`));
      }
    } else if (tag === "LINK") {
      const href = target?.href || target?.getAttribute?.("href") || "";
      if (isNextChunkAssetUrl(href)) {
        void recoverFromChunkError(new Error(`Loading CSS chunk failed: ${href}`));
      }
    }
  };

  const onRejection = (event: PromiseRejectionEvent) => {
    if (isChunkLoadError(event.reason)) {
      void recoverFromChunkError(event.reason);
    }
  };

  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

/** Called on moving to another page: a new build seen while the user was writing loads now. */
export function reloadIfNewBuild(): void {
  if (stale && !writing() && !isOffline()) {
    reloadWindowSafely();
  }
}

/** Reset module state and sessionStorage guard for deterministic unit tests. */
export function resetBuildUpdateStateForTests(): void {
  stale = false;
  currentBuildId = "";
  memoryReloadTimestamps = [];
  activeProbe = null;
  newBuildListeners.clear();
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.removeItem(CHUNK_RELOAD_GUARD_KEY);
    } catch {
      return;
    }
  }
}

/** Text in a box the user may still send or save, or an active streaming AI answer. */
function writing(): boolean {
  if (typeof document !== "undefined" && document.querySelector('[data-ask-streaming="1"]')) return true;
  const el = document.activeElement as HTMLElement | null;
  if (el?.isContentEditable && el.textContent?.trim()) return true;
  if (el instanceof HTMLInputElement && !NOT_TYPED.has(el.type) && el.value.trim()) return true;
  return Array.from(document.querySelectorAll("textarea")).some((t) => t.value.trim() !== "");
}

const NOT_TYPED = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "hidden"]);
