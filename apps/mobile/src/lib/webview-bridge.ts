import { fetchWithTimeout, type FetchLike } from "./api";
import { normalizeDeepLinkTarget } from "./deeplink";

export interface OfflineSnapshotItem {
  id: string;
  title: string;
  time?: string;
}

export type WebViewBridgeMessageType =
  | "alert"
  | "notify"
  | "share"
  | "share_file"
  | "live_activity"
  | "route"
  | "server:switch"
  | "haptic"
  | "theme"
  | "glass"
  | "overlay"
  | "orientation"
  | "snapshot"
  | "sse_status"
  | "pong"
  | "scroll_activity";

export interface WebViewBridgeMessage {
  type?: WebViewBridgeMessageType | (string & {});
  id?: string | number;
  bg?: string;
  pageBg?: string;
  surface?: string;
  border?: string;
  accent?: string;
  accentSoft?: string;
  fg?: string;
  dark?: boolean;
  glass?: boolean;
  enabled?: boolean;
  connected?: boolean;
  active?: boolean;
  dimmed?: boolean;
  visible?: boolean;
  open?: boolean;
  immersive?: boolean;
  mode?: string;
  backdrop?: string;
  topBarBg?: string;
  statusBarStyle?: "light" | "dark";
  path?: string;
  href?: string;
  style?: string;
  title?: string;
  body?: string;
  url?: string;
  text?: string;
  filename?: string;
  mimeType?: string;
  preferWeChat?: boolean;
  server?: string;
  resetAuth?: boolean;
  key?: string;
  data?: Record<string, unknown> | OfflineSnapshotItem[];
  conversations?: OfflineSnapshotItem[];
  action?: string;
  conversationId?: string;
  engine?: string;
  deviceName?: string;
  status?: string;
  currentStep?: string;
  stepCount?: number;
  toolName?: string;
  startedAtEpoch?: number;
  [extra: string]: unknown;
}

export const PRIVILEGED_BRIDGE_TYPES = new Set<string>([
  "alert",
  "notify",
  "share",
  "share_file",
  "live_activity",
  "route",
  "server:switch",
  "haptic",
  "theme",
  "glass",
  "overlay",
  "orientation",
  "snapshot",
  "sse_status",
  "pong",
  "scroll_activity",
]);

export type OrientationMode = "portrait" | "landscape" | "auto";

const REMOTE_DESKTOP_PATH_RE = /^\/devices\/[^/]+\/remote(?:\/|$)/;

/** Match `/devices/:id/remote` safely on full URLs or relative paths (ignoring query/hash). */
export function isRemoteDesktopPath(pathOrUrl: string): boolean {
  if (typeof pathOrUrl !== "string") return false;
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return false;
  let pathname = trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      pathname = parsed.pathname;
    } catch {
      return false;
    }
  } else {
    pathname = trimmed.split(/[?#]/)[0] ?? "";
    if (!pathname.startsWith("/")) return false;
  }
  return REMOTE_DESKTOP_PATH_RE.test(pathname);
}

/** Validate and normalize native screen orientation bridge commands (defaults safely to portrait). */
export function normalizeOrientationMode(raw: unknown): OrientationMode {
  if (typeof raw !== "string") return "portrait";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "landscape" || normalized === "auto") return normalized;
  return "portrait";
}

export type MobileTabId = "ask" | "memory" | "daily" | "inbox" | "profile";

export const MOBILE_TAB_ROUTES: ReadonlyArray<{ id: MobileTabId; path: string }> = [
  { id: "ask", path: "/ask" },
  { id: "memory", path: "/memory" },
  { id: "daily", path: "/daily" },
  { id: "inbox", path: "/inbox" },
  { id: "profile", path: "/profile" },
];

const TAB_SUBROUTE_MAP: ReadonlyArray<{ prefix: string; tab: MobileTabId }> = [
  // Primary & secondary routes for AI 执事 (Main Console)
  { prefix: "/ask", tab: "ask" },
  { prefix: "/app", tab: "ask" },
  { prefix: "/conversations", tab: "ask" },
  { prefix: "/studio", tab: "ask" },
  // Primary & secondary routes for 认知大脑 (Memory & Knowledge)
  { prefix: "/memory", tab: "memory" },
  { prefix: "/skills", tab: "memory" },
  { prefix: "/search", tab: "memory" },
  { prefix: "/documents", tab: "memory" },
  { prefix: "/tools", tab: "memory" },
  // Primary route for 作息节律 (Daily Rhythm)
  { prefix: "/daily", tab: "daily" },
  // Primary & secondary routes for 工作待办 (Workspace Tasks & Assets)
  { prefix: "/inbox", tab: "inbox" },
  { prefix: "/tasks", tab: "inbox" },
  { prefix: "/plans", tab: "inbox" },
  { prefix: "/projects", tab: "inbox" },
  { prefix: "/plugins", tab: "inbox" },
  // Primary & secondary routes for 个人中心 (Profile, Devices & System)
  { prefix: "/profile", tab: "profile" },
  { prefix: "/devices", tab: "profile" },
  { prefix: "/collector", tab: "profile" },
  { prefix: "/status", tab: "profile" },
  { prefix: "/admin", tab: "profile" },
];

/** Map any web route path (including secondary pages like /plans, /projects, /studio, /admin) to its parent bottom tab. */
export function matchTabForPath(path: string): MobileTabId | null {
  const clean = (path || "").split(/[?#]/)[0]?.replace(/\/+$/, "") || "";
  if (!clean) return null;
  for (const entry of TAB_SUBROUTE_MAP) {
    if (clean === entry.prefix || clean.startsWith(`${entry.prefix}/`)) {
      return entry.tab;
    }
  }
  return null;
}

export interface PersistedThemeSnapshot {
  bg: string;
  pageBg?: string;
  surface?: string;
  topBarBg?: string;
  border?: string;
  accent?: string;
  accentSoft?: string;
  fg?: string;
  dark: boolean;
  glass?: boolean;
}

const TRANSPARENT_CSS_COLOR_RE = /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)|^transparent$/i;
const RN_SAFE_COLOR_RE =
  /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*[\d.\s,%/-]+\))$/i;

/**
 * Accept only color literals React Native (`View`, `Text`, `react-native-svg`) can parse natively.
 * Rejects CSS Color 4 functions like `oklch(...)`, `lab(...)`, `color(...)`, and `color-mix(...)`
 * so Display P3 overrides on iOS never cause native SVG icons to disappear or labels to turn black.
 */
function sanitizeCssToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || TRANSPARENT_CSS_COLOR_RE.test(trimmed)) return undefined;
  if (!RN_SAFE_COLOR_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Validate and normalize a persisted or live Web theme snapshot so corrupt storage never breaks native rendering. */
export function normalizeThemeSnapshot(raw: unknown): PersistedThemeSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const bg = sanitizeCssToken(rec.bg);
  if (!bg || typeof rec.dark !== "boolean") return null;

  const snapshot: PersistedThemeSnapshot = {
    bg,
    dark: rec.dark,
  };
  const pageBg = sanitizeCssToken(rec.pageBg);
  if (pageBg) snapshot.pageBg = pageBg;
  const surface = sanitizeCssToken(rec.surface);
  if (surface) snapshot.surface = surface;
  const topBarBg = sanitizeCssToken(rec.topBarBg);
  if (topBarBg) snapshot.topBarBg = topBarBg;
  const border = sanitizeCssToken(rec.border);
  if (border) snapshot.border = border;
  const accent = sanitizeCssToken(rec.accent);
  if (accent) snapshot.accent = accent;
  const accentSoft = sanitizeCssToken(rec.accentSoft);
  if (accentSoft) snapshot.accentSoft = accentSoft;
  const fg = sanitizeCssToken(rec.fg);
  if (fg) snapshot.fg = fg;
  if (typeof rec.glass === "boolean") snapshot.glass = rec.glass;
  return snapshot;
}

/** Shallow equality check for persisted Web theme snapshots to avoid redundant disk writes. */
export function areThemeSnapshotsEqual(
  a: PersistedThemeSnapshot | null | undefined,
  b: PersistedThemeSnapshot | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.bg === b.bg &&
    a.pageBg === b.pageBg &&
    a.surface === b.surface &&
    a.topBarBg === b.topBarBg &&
    a.border === b.border &&
    a.accent === b.accent &&
    a.accentSoft === b.accentSoft &&
    a.fg === b.fg &&
    a.dark === b.dark &&
    a.glass === b.glass
  );
}

/**
 * Shared static props passed to `react-native-webview` in `app/index.tsx`.
 * Extracted so unit tests validate exact runtime prop types (arrays/numbers, never strings for C++ Fabric props)
 * and security settings (`mediaCapturePermissionGrantType: "prompt"`) directly against the native spec.
 */
export const MEMENTO_WEBVIEW_STATIC_PROPS = {
  startInLoadingState: true,
  allowsBackForwardNavigationGestures: true,
  pullToRefreshEnabled: true,
  bounces: true,
  overScrollMode: "never" as const,
  showsHorizontalScrollIndicator: false,
  showsVerticalScrollIndicator: false,
  // Array and number, not "none"/"normal": only the iOS wrapper converts those strings; Android
  // hands them to the native props parser as is and the app crashes when the web view mounts.
  dataDetectorTypes: ["none"] as Array<"none">,
  decelerationRate: 0.998,
  textZoom: 100,
  automaticallyAdjustContentInsets: false,
  contentInsetAdjustmentBehavior: "never" as const,
  keyboardDisplayRequiresUserAction: false,
  hideKeyboardAccessoryView: true,
  allowsInlineMediaPlayback: true,
  mediaPlaybackRequiresUserAction: false,
  cacheEnabled: true,
  domStorageEnabled: true,
  injectedJavaScriptBeforeContentLoadedForMainFrameOnly: true,
  mediaCapturePermissionGrantType: "prompt" as const,
};

/** Full floating tab bar height (60pt), matching iOS floating dock geometry with 50pt touch targets. */
export const FULL_TAB_BAR_HEIGHT = 60;

/** Breathing gap (8pt) reserved above the floating tab bar; Web Ask footer subtracts 2px to keep a crisp 6px visual gap. */
export const TAB_BAR_TOP_CLEARANCE = 8;

/**
 * Compute floating tab bar bottom offset per platform:
 * - iOS: leave safe clearance above the Home Indicator on Face ID iPhones (`max(16, round(inset * 0.56))`)
 *   and 10pt on non-bezel devices, preventing accidental overlap without creating a 34pt dead zone.
 * - Android: honor the OS gesture / 3-button navigation inset plus +6dp breathing room so tabs never crowd system controls.
 */
export function computeTabBarBottom(insetBottom: number, platform: string = "ios"): number {
  if (platform === "ios") {
    return insetBottom > 0 ? Math.max(16, Math.round(insetBottom * 0.56)) : 10;
  }
  return insetBottom > 0 ? Math.max(insetBottom + 6, 12) : 8;
}

/**
 * Normalize an iOS/Android keyboard event duration (ms) for native-driver UI transitions
 * (e.g. FloatingTabBar hide/show) so chrome glides in lockstep with the OS keyboard without
 * ever using Fabric-incompatible `LayoutAnimation` or JS-driven `useNativeDriver: false`.
 */
export function resolveKeyboardTransitionDurationMs(duration?: number, fallback = 220): number {
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(duration), 150), 340);
}

/**
 * Decide whether the floating native bottom TabBar should be hidden.
 * Hidden whenever the software keyboard is open, the WebView error screen is active,
 * or a Web overlay / fullscreen viewer / modal sheet is covering the viewport (`overlayActive`).
 */
export function isTabBarHidden(opts: {
  keyboardVisible: boolean;
  webViewErrored: boolean;
  overlayActive?: boolean;
}): boolean {
  return Boolean(opts.keyboardVisible || opts.webViewErrored || opts.overlayActive);
}

/**
 * Compute the exact bottom inset (`--memento-tabbar-inset`) injected into the WebView:
 * 0 when hidden (keyboard open, offline error screen, or active Web overlay), otherwise
 * `tabBarHeight + tabBarBottom + TAB_BAR_TOP_CLEARANCE` so the Ask composer (`padding-bottom: inset - 2px`)
 * always sits cleanly 6px above the floating tab bar.
 */
export function computeTabBarInset(opts: {
  insetBottom: number;
  keyboardVisible: boolean;
  hidden?: boolean;
  overlayActive?: boolean;
  tabBarHeight?: number;
  platform?: string;
}): number {
  if (opts.keyboardVisible || opts.hidden || opts.overlayActive) return 0;
  const height = opts.tabBarHeight ?? FULL_TAB_BAR_HEIGHT;
  return height + computeTabBarBottom(opts.insetBottom, opts.platform) + TAB_BAR_TOP_CLEARANCE;
}

/** Parse `#RGB`, `#RRGGBB`, or `rgb()/rgba()` CSS color strings into an `[r, g, b]` tuple. */
export function parseCssRgbColor(color: string): [number, number, number] | null {
  const c = (color || "").trim();
  const hex3 = /^#([0-9a-f]{3})$/i.exec(c);
  if (hex3) {
    const [r, g, b] = hex3[1].split("").map((ch) => parseInt(ch + ch, 16));
    return [r!, g!, b!];
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(c);
  if (hex6) {
    const n = parseInt(hex6[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

/**
 * Blend a CSS color (`#RGB`, `#RRGGBB`, `rgb()`, `rgba()`) with black by `ratio` (0..1)
 * so the native status-bar safe area dims in sync when a WebView modal/drawer backdrop opens.
 */
export function blendColorWithBlack(color: string, ratio = 0.55): string {
  const factor = Math.max(0, Math.min(1, 1 - ratio));
  const parsed = parseCssRgbColor(color);
  if (!parsed) {
    return "#111113";
  }
  const [r, g, b] = parsed;
  const toHex = (v: number) => Math.round(Math.max(0, Math.min(255, v * factor))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Resolve the top safe-area status-bar spacer background and status-bar icon polarity:
 * when a Web overlay is active, prefer its explicit `bg` (e.g. `#000000` for fullscreen media viewers),
 * otherwise smoothly dim the current surface color in sync with the modal backdrop.
 */
export function resolveStatusBarSpacerBg(opts: {
  baseTopBarBg: string;
  dark: boolean;
  overlayState?: { active: boolean; bg?: string; dark?: boolean } | null;
}): { bg: string; statusBarIsLight: boolean } {
  if (opts.overlayState?.active) {
    const explicitBg = sanitizeCssToken(opts.overlayState.bg);
    return {
      bg: explicitBg ?? blendColorWithBlack(opts.baseTopBarBg, opts.dark ? 0.45 : 0.55),
      statusBarIsLight: opts.overlayState.dark ?? true,
    };
  }
  return {
    bg: opts.baseTopBarBg,
    statusBarIsLight: opts.dark,
  };
}

/**
 * Generate a strictly monotonic epoch-backed sequence number for iOS Live Activity commands.
 * Using `Date.now() * 1000` guarantees that WebShell remounts, JS reloads, or server switches
 * never reset `seq` below Swift's `lastHandledCmdSeq`, while `Math.max(lastSeq + 1, ...)`
 * preserves strict ordering for bursts within the same millisecond (safe integer until year 2255).
 */
export function nextMonotonicLiveActivitySeq(lastSeq: number, nowMs = Date.now()): number {
  const epochSeq = Math.floor(nowMs) * 1000;
  return Math.max(Math.floor(lastSeq) + 1, epochSeq);
}

export const FOREGROUND_FEED_POLL_HEALTHY_MS = 300_000;
export const FOREGROUND_FEED_POLL_FALLBACK_MS = 15_000;

/**
 * Compute the native `/api/notify/feed` polling interval.
 * Widen from 15s fallback to 300s (5 min) when the foreground WebView is loaded and its SSE stream is confirmed healthy;
 * immediately resume fallback polling if SSE becomes unhealthy, and stop polling entirely while backgrounded.
 */
export function resolveNotifyFeedPollIntervalMs(opts: {
  appState: string;
  webViewLoaded: boolean;
  webViewErrored: boolean;
  webSseHealthy?: boolean;
}): number | null {
  if (opts.appState !== "active") return null;
  if (opts.webViewLoaded && !opts.webViewErrored && opts.webSseHealthy === true) {
    return FOREGROUND_FEED_POLL_HEALTHY_MS;
  }
  return FOREGROUND_FEED_POLL_FALLBACK_MS;
}

export const MAX_FAST_RECOVERY_ATTEMPTS = 3;
export const FAST_RECOVERY_BASE_MS = 2_500;
export const OFFLINE_PROBE_INTERVAL_MS = 15_000;
export const OFFLINE_PROBE_TIMEOUT_MS = 4_000;
export const LIVENESS_PROBE_MIN_AWAY_MS = 15_000;
export const LIVENESS_PROBE_TIMEOUT_MS = 3_500;

const UNTRACKABLE_AUTH_PATH_RE = /^\/auth\/(?:login|register|handoff)(?:\/|$)/i;

/**
 * Validate whether a candidate URL is a same-origin app route suitable for persisting as `lastKnownUrl`
 * (excludes cross-origin URLs, non-http(s) schemes, and `/auth/login` / `/auth/register` / `/auth/handoff`).
 */
export function isTrackableLastKnownUrl(
  rawUrl: string | null | undefined,
  expectedOrigin: string,
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const expected = new URL(expectedOrigin.trim().replace(/\/+$/, ""));
    if (expected.protocol !== "http:" && expected.protocol !== "https:") return false;
    const parsed = trimmed.startsWith("/") && !trimmed.startsWith("//")
      ? new URL(trimmed, expected.origin)
      : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.origin.toLowerCase() !== expected.origin.toLowerCase()) return false;
    if (UNTRACKABLE_AUTH_PATH_RE.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Compute the exact same-origin URL to restore after WKWebView / Android WebView process termination:
 * - Preserves valid same-origin routes including query params (e.g. `/ask?id=conv-123`).
 * - For `/ask?id=...` routes missing `scroll=bottom`, appends `scroll=bottom` so recovery lands on the latest answer.
 * - Rejects empty, malformed, cross-origin, non-http(s), or `/auth/{login,register,handoff}` URLs, falling back to `${origin}/ask`.
 */
export function buildProcessRecoveryRestoreUrl(
  lastKnownUrl: string | null | undefined,
  origin: string,
): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, "");
  const fallback = `${cleanOrigin}/ask`;
  if (!lastKnownUrl || typeof lastKnownUrl !== "string") return fallback;
  const trimmed = lastKnownUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return fallback;
  try {
    const expected = new URL(cleanOrigin);
    if (expected.protocol !== "http:" && expected.protocol !== "https:") return fallback;
    const parsed = trimmed.startsWith("/") && !trimmed.startsWith("//")
      ? new URL(trimmed, expected.origin)
      : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallback;
    if (parsed.origin.toLowerCase() !== expected.origin.toLowerCase()) return fallback;
    if (UNTRACKABLE_AUTH_PATH_RE.test(parsed.pathname)) return fallback;

    const normPath = parsed.pathname.replace(/\/+$/, "") || "/";
    const convId = parsed.searchParams.get("id")?.trim();
    if (normPath === "/ask" && convId && parsed.searchParams.get("scroll") !== "bottom") {
      parsed.searchParams.set("scroll", "bottom");
    }
    return parsed.toString();
  } catch {
    return fallback;
  }
}

/**
 * Lightweight reachability check (`GET <origin>/health`, `cache: "no-store"`, 4s timeout)
 * used after fast offline retries exhaust so returning from an elevator or subway auto-recovers
 * without requiring a manual tap.
 */
export async function probeOriginReachable(
  origin: string,
  opts: { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<boolean> {
  const base = origin.trim().replace(/\/+$/, "");
  if (!base) return false;
  const timeoutMs = opts.timeoutMs ?? OFFLINE_PROBE_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchWithTimeout(
      `${base}/health`,
      { method: "GET", cache: "no-store" },
      timeoutMs,
      fetchImpl,
    );
    return res.ok;
  } catch {
    return false;
  }
}

export interface WebShellForegroundResumeOptions {
  pendingProcessRecovery: boolean;
  webViewErrored: boolean;
  currentOrigin: string;
  nextRouteWebOrigin?: string | null;
  clearPendingProcessRecovery: () => void;
  recoverWebViewProcess: () => void;
  resetRecoveryAttempts: () => void;
  reconnect: () => void;
}

export type WebShellForegroundResumeResult =
  | "process-recovered"
  | "reconnected"
  | "origin-switched"
  | "noop";

/**
 * Coordinate WebView recovery when the app returns to foreground:
 * - If the OS terminated the WebView process while backgrounded, recover it (unless route probe already switched origin).
 * - If the WebView is sitting on the offline error screen, reset fast-retry backoff to 0 and immediately trigger reconnect
 *   so returning from >18s offline never deadlocks on the error page.
 */
export function handleWebShellForegroundResume(
  opts: WebShellForegroundResumeOptions,
): WebShellForegroundResumeResult {
  const nextOrigin = opts.nextRouteWebOrigin
    ? (opts.nextRouteWebOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? opts.nextRouteWebOrigin)
    : opts.currentOrigin;

  if (opts.pendingProcessRecovery) {
    opts.resetRecoveryAttempts();
    if (nextOrigin !== opts.currentOrigin) {
      opts.clearPendingProcessRecovery();
      return "origin-switched";
    }
    opts.recoverWebViewProcess();
    return "process-recovered";
  }

  if (opts.webViewErrored) {
    opts.resetRecoveryAttempts();
    if (nextOrigin !== opts.currentOrigin) {
      return "origin-switched";
    }
    opts.reconnect();
    return "reconnected";
  }

  return "noop";
}

export interface OfflineRecoveryTimerOptions {
  getRecoveryAttempts: () => number;
  incrementRecoveryAttempts: () => void;
  resetRecoveryAttempts: () => void;
  isForegroundActive: () => boolean;
  isErrored: () => boolean;
  isRecovering: () => boolean;
  probeReachable: () => Promise<boolean>;
  reconnect: () => void;
  fastBaseMs?: number;
  maxFastAttempts?: number;
  probeIntervalMs?: number;
}

/**
 * Manage foreground-only offline recovery while the WebView error screen is active:
 * 1) Fast exponential retries (2.5s -> 5s -> 10s) for transient drops.
 * 2) Once the 3 fast retries exhaust, schedule a gentle 15s reachability probe (`GET /health`)
 *    ONLY while foregrounded & errored; once reachable, reset backoff and trigger reconnect.
 * Returns a cleanup function that cancels any pending timer immediately (call on background / unmount / recovery).
 */
export function startOfflineRecoveryTimer(opts: OfflineRecoveryTimerOptions): () => void {
  const maxFast = opts.maxFastAttempts ?? MAX_FAST_RECOVERY_ATTEMPTS;
  const fastBaseMs = opts.fastBaseMs ?? FAST_RECOVERY_BASE_MS;
  const probeIntervalMs = opts.probeIntervalMs ?? OFFLINE_PROBE_INTERVAL_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (!opts.isForegroundActive() || !opts.isErrored()) {
    return stop;
  }

  const attempts = opts.getRecoveryAttempts();
  if (attempts < maxFast) {
    timer = setTimeout(() => {
      timer = null;
      if (stopped || !opts.isForegroundActive() || !opts.isErrored() || opts.isRecovering()) return;
      opts.incrementRecoveryAttempts();
      opts.reconnect();
    }, fastBaseMs * 2 ** attempts);
    return stop;
  }

  const scheduleProbe = () => {
    if (stopped || !opts.isForegroundActive() || !opts.isErrored()) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || !opts.isForegroundActive() || !opts.isErrored() || opts.isRecovering()) return;
      void opts
        .probeReachable()
        .then((reachable) => {
          if (stopped || !opts.isForegroundActive() || !opts.isErrored() || opts.isRecovering()) return;
          if (reachable) {
            opts.resetRecoveryAttempts();
            opts.reconnect();
          } else {
            scheduleProbe();
          }
        })
        .catch(() => {
          if (!stopped && opts.isForegroundActive() && opts.isErrored()) {
            scheduleProbe();
          }
        });
    }, probeIntervalMs);
  };

  scheduleProbe();
  return stop;
}

/** Strict URL scheme allowlist for cross-origin external links handed to `Linking.openURL`. */
export const SAFE_EXTERNAL_SCHEMES = new Set<string>(["https:", "http:", "mailto:", "tel:"]);

/**
 * Validate whether a non-same-origin URL may be opened via `Linking.openURL`.
 * Only permits safe schemes (`https:`, `http:`, `mailto:`, `tel:`) and rejects high-risk schemes
 * (`javascript:`, `file:`, `intent:`, `data:`, `vbscript:`, `content:`, `itms-services:`, etc.).
 */
export function isAllowedExternalUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_EXTERNAL_SCHEMES.has(parsed.protocol)) {
      return false;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === "mailto:") {
      const target = parsed.pathname.trim();
      return target.length > 0 && target.includes("@");
    }
    if (parsed.protocol === "tel:") {
      const digits = parsed.pathname.trim();
      return /^[+0-9#*().\-\s]{2,32}$/.test(digits);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Allow built-in non-network top-frame loads strictly for `about:blank` or same-origin `blob:` URLs.
 * Never permits top-frame `data:` navigation (e.g. `data:text/html,<script>...`).
 */
export function isAllowedTopFrameBuiltInUrl(rawUrl: string | undefined | null, expectedOrigin: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (trimmed.toLowerCase() === "about:blank") return true;
  if (/^blob:/i.test(trimmed)) {
    try {
      const inner = new URL(trimmed.slice(5));
      const expected = new URL(expectedOrigin);
      return (
        (inner.protocol === "http:" || inner.protocol === "https:") &&
        inner.origin.toLowerCase() === expected.origin.toLowerCase()
      );
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Built-in read-only application bundle file:// path matchers (Android `/android_asset/*.html`
 * and iOS `.app/*.html` read-only bundle paths). Never matches user-writable storage (`/tmp`, `/Documents`,
 * `/Caches`, `/sdcard`, `/Download`) or arbitrary filesystem locations.
 */
const IOS_APP_BUNDLE_HTML_RE =
  /^\/(?:private\/)?(?:var\/containers\/Bundle\/Application\/[0-9a-f-]+\/|Applications\/)[^/]+\.app\/(?:.+\/)?[^/]+\.html?$/i;
const ANDROID_ASSET_HTML_RE = /^\/android_asset\/(?:.+\/)?[^/]+\.html?$/i;

function isTrustedBundledFileUrl(
  parsedSource: URL,
  allowedFilePrefixes?: readonly string[],
): boolean {
  if (parsedSource.host && parsedSource.host.toLowerCase() !== "localhost") {
    return false;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsedSource.pathname);
  } catch {
    return false;
  }
  if (!decodedPath || decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return false;
  }
  const segments = decodedPath.split("/");
  if (segments.some((seg) => seg === ".." || seg === ".")) {
    return false;
  }

  if (allowedFilePrefixes && allowedFilePrefixes.length > 0) {
    const lowerPath = decodedPath.toLowerCase();
    return allowedFilePrefixes.some((rawPrefix) => {
      if (!rawPrefix) return false;
      let prefixPath = rawPrefix.trim();
      if (/^file:\/\//i.test(prefixPath)) {
        try {
          prefixPath = decodeURIComponent(new URL(prefixPath).pathname);
        } catch {
          return false;
        }
      }
      if (!prefixPath || prefixPath.includes("..") || prefixPath.includes("\\")) return false;
      const normalized = (prefixPath.endsWith("/") ? prefixPath : `${prefixPath}/`).toLowerCase();
      return lowerPath.startsWith(normalized);
    });
  }

  return ANDROID_ASSET_HTML_RE.test(decodedPath) || IOS_APP_BUNDLE_HTML_RE.test(decodedPath);
}

/**
 * Validate that a WebView postMessage event came from the currently configured server origin
 * or a strictly controlled bundled app offline page (never from third-party websites,
 * lookalike subdomains, empty URLs, or arbitrary writable `file://` locations).
 */
export function isTrustedWebViewOrigin(
  sourceUrl: string | undefined | null,
  expectedOrigin: string,
  opts: { allowedFilePrefixes?: readonly string[] } = {},
): boolean {
  if (!sourceUrl || typeof sourceUrl !== "string") return false;
  const cleanSource = sourceUrl.trim();
  if (!cleanSource) return false;
  try {
    const parsedSource = new URL(cleanSource);
    if (parsedSource.protocol === "file:") {
      return isTrustedBundledFileUrl(parsedSource, opts.allowedFilePrefixes);
    }
    if (parsedSource.protocol !== "http:" && parsedSource.protocol !== "https:") {
      return false;
    }
    const parsedExpected = new URL(expectedOrigin);
    if (parsedExpected.protocol !== "http:" && parsedExpected.protocol !== "https:") {
      return false;
    }
    return parsedSource.origin.toLowerCase() === parsedExpected.origin.toLowerCase();
  } catch {
    return false;
  }
}

export interface ParsedDeepLinkNav {
  fullUrl: string;
  pathname: string;
}

/**
 * Safely parse a deep-link target into an in-app URL + pathname.
 * Wraps URL parsing in try/catch so malformed deep links never crash the mobile app,
 * and rejects cross-origin http(s) links.
 */
export function parseDeepLinkNavigation(
  rawTarget: string | null | undefined,
  expectedOrigin: string,
): ParsedDeepLinkNav | null {
  const target = normalizeDeepLinkTarget(rawTarget);
  if (!target || target === "/") return null;
  try {
    const originUrl = new URL(expectedOrigin);
    if (/^https?:\/\//i.test(target)) {
      const parsed = new URL(target);
      if (parsed.origin.toLowerCase() !== originUrl.origin.toLowerCase()) {
        return null;
      }
      return {
        fullUrl: parsed.toString(),
        pathname: parsed.pathname || "/",
      };
    }
    const rel = target.startsWith("/") ? target : `/${target}`;
    const parsed = new URL(rel, originUrl.origin);
    if (parsed.origin.toLowerCase() !== originUrl.origin.toLowerCase()) {
      return null;
    }
    return {
      fullUrl: parsed.toString(),
      pathname: parsed.pathname || "/",
    };
  } catch {
    return null;
  }
}

/**
 * Single-channel navigation script injected into a loaded WebView.
 * Avoids firing both injectJavaScript and postMessage concurrently for the same deep link.
 */
export function buildSinglePathNavigationScript(fullUrl: string): string {
  const encoded = JSON.stringify(fullUrl);
  return `
    (function() {
      if (typeof window.__memento_navigate === 'function') {
        window.__memento_navigate(${encoded});
      } else {
        window.location.assign(${encoded});
      }
    })();
    true;
  `;
}

export interface ServerFeedItem {
  id: string;
  title: string;
  body: string;
  url?: string;
  created_at: string;
}

/**
 * Advance the notification polling cursor exclusively using server-issued `created_at` timestamps
 * rather than the client's local wall clock (which may skew ahead of the server).
 */
export function advanceFeedCursor(
  currentCursor: string | null,
  items: ReadonlyArray<{ created_at?: string }>,
): string | null {
  let next = currentCursor;
  for (const item of items) {
    const createdAt = typeof item.created_at === "string" ? item.created_at.trim() : "";
    if (!createdAt) continue;
    if (!next || createdAt > next) {
      next = createdAt;
    }
  }
  return next;
}

/** Safely extract an optional URL string from a notification content payload without `as any`. */
export function extractNotificationTargetUrl(content: {
  data?: Record<string, unknown> | null;
  url?: unknown;
}): string | undefined {
  const fromData = content.data?.url;
  if (typeof fromData === "string" && fromData.trim()) return fromData;
  if (typeof content.url === "string" && content.url.trim()) return content.url;
  return undefined;
}

export interface WebViewErrorLike {
  code?: number;
  domain?: string;
  description?: string;
  url?: string;
  canGoBack?: boolean;
  loading?: boolean;
}

export interface WebViewErrorContext {
  expectedOrigin: string;
  /** Latest top-level navigation URL (from `start`, `onLoadStart`, or `onNavigationStateChange`). */
  mainNavigationUrl?: string | null;
  /** Whether the WebView has already completed an initial load on this origin. */
  initialLoaded?: boolean;
}

const SUBRESOURCE_PATH_RE =
  /(?:^\/(?:_next|api)\/|\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|m4a|wasm|json)$)/i;

function normalizePathnameForCompare(pathname: string): string {
  const clean = pathname.replace(/\/+$/, "");
  return clean || "/";
}

function normalizeUrlWithoutHash(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const path = normalizePathnameForCompare(parsed.pathname);
    return `${parsed.origin.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return trimmed.split("#")[0]?.replace(/\/+$/, "") || null;
  }
}

/**
 * Filter non-fatal WebView `onError` events so cancelled navigations and sub-frame / third-party failures
 * never replace a healthy screen with the full-screen native offline overlay:
 * - iOS `NSURLErrorCancelled` (`code === -999`)
 * - iOS `WebKitErrorDomain` benign policy / plug-in interruptions (`code === 102` or `204`)
 * - Non-http(s) URLs (`mailto:`, `tel:`, `blob:`, `data:`, custom schemes) and cross-origin sub-frames
 * - Same-origin static assets / `/api/` / `/_next/` sub-resources
 * - Same-origin non-main-frame errors whose pathname does not match `mainNavigationUrl` once loaded or navigable
 */
export function shouldIgnoreWebViewError(
  event: WebViewErrorLike | null | undefined,
  context: WebViewErrorContext,
): boolean {
  if (!event) return true;
  if (event.code === -999) return true;
  if (event.domain === "WebKitErrorDomain" && (event.code === 102 || event.code === 204)) {
    return true;
  }

  const rawUrl = typeof event.url === "string" ? event.url.trim() : "";
  if (!rawUrl) {
    // Some Android WebView offline failures omit `url`; treat as real main-frame error.
    return false;
  }

  let parsedUrl: URL;
  let parsedExpected: URL;
  try {
    parsedUrl = new URL(rawUrl);
    parsedExpected = new URL(context.expectedOrigin);
  } catch {
    return false;
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return true;
  }
  if (parsedUrl.origin.toLowerCase() !== parsedExpected.origin.toLowerCase()) {
    return true;
  }
  if (SUBRESOURCE_PATH_RE.test(parsedUrl.pathname)) {
    return true;
  }

  if ((context.initialLoaded || event.canGoBack) && context.mainNavigationUrl) {
    try {
      const parsedMain = new URL(context.mainNavigationUrl);
      if (
        parsedMain.origin.toLowerCase() === parsedUrl.origin.toLowerCase() &&
        normalizePathnameForCompare(parsedMain.pathname) !== normalizePathnameForCompare(parsedUrl.pathname)
      ) {
        return true;
      }
    } catch {
      // Fall through if mainNavigationUrl is unparseable
    }
  }

  return false;
}

export interface WebViewHttpErrorLike {
  statusCode?: number;
  url?: string;
}

export interface WebViewHttpErrorContext {
  startUrl?: string | null;
  mainNavigationUrl?: string | null;
  initialLoaded: boolean;
  mainFrameLoading?: boolean;
}

/**
 * Decide whether a WebView `onHttpError` event represents a fatal top-level HTTP 5xx document failure
 * (e.g. cold-start or reload 502/503/504 from proxy/origin) that should display the native recovery overlay,
 * while ignoring 4xx responses and `/api/*` / `?_rsc=` sub-resource failures.
 */
export function shouldTreatHttpErrorAsFatal(
  event: WebViewHttpErrorLike | null | undefined,
  context: WebViewHttpErrorContext,
): boolean {
  if (!event || (event.statusCode ?? 0) < 500) return false;
  if (context.initialLoaded && !context.mainFrameLoading) return false;

  const errorUrl = normalizeUrlWithoutHash(event.url);
  if (!errorUrl) return false;

  const candidates = [
    normalizeUrlWithoutHash(context.mainNavigationUrl),
    normalizeUrlWithoutHash(context.startUrl),
  ].filter((u): u is string => Boolean(u));

  return candidates.includes(errorUrl);
}

/**
 * Compute visible iOS keyboard height from `keyboardWillShow` / `keyboardWillChangeFrame` coordinates.
 * Uses `windowHeight - endCoordinates.screenY` when `screenY` is provided so dismissing keyboards
 * (where iOS still reports non-zero `endCoordinates.height` while `screenY >= windowHeight`) cleanly resolve to `0`,
 * and switching emoji / Chinese candidate bar / 3rd-party keyboards tracks height deltas smoothly in real time.
 */
export function computeIosKeyboardHeight(
  endCoordinates: { height?: number; screenY?: number } | null | undefined,
  windowHeight: number,
): number {
  if (!endCoordinates) return 0;
  const rawHeight =
    typeof endCoordinates.height === "number" && Number.isFinite(endCoordinates.height)
      ? endCoordinates.height
      : 0;
  if (
    typeof endCoordinates.screenY === "number" &&
    Number.isFinite(endCoordinates.screenY) &&
    windowHeight > 0 &&
    endCoordinates.screenY > 0
  ) {
    const overlap = Math.max(0, windowHeight - endCoordinates.screenY);
    if (overlap <= 0) return 0;
    return Math.round(rawHeight > 0 ? Math.min(rawHeight, overlap) : overlap);
  }
  return Math.max(0, Math.round(rawHeight));
}
