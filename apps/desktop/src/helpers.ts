/**
 * The desktop app's pure helpers, kept out of main.ts (which needs Electron) so they can be tested.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { deviceFilePath } from "@memento/daemon";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { validateRemoteUrlSyntax } from "./url-safety";

/** A notification shown twice within two minutes (from the push stream and the feed poll) is dropped;
 * "任务完成：xxx" and "xxx" with the same title count as the same one. */
export function createNotificationDeduper(windowMs = 120_000, now: () => number = Date.now) {
  const recent = new Map<string, number>();
  return (title: string, body: string): boolean => {
    const t = now();
    for (const [k, ts] of recent.entries()) {
      if (t - ts > windowMs) recent.delete(k);
    }
    const cleanTitle = (title || "").trim();
    const cleanBody = (body || "").trim();
    const colonIdx = cleanBody.indexOf("：");
    const coreBody = colonIdx !== -1 ? cleanBody.slice(colonIdx + 1).trim() : cleanBody;
    const fullKey = `${cleanTitle}:${cleanBody}`;
    const coreKey = `${cleanTitle}:${coreBody}`;
    if (recent.has(fullKey) || (coreBody && recent.has(coreKey))) {
      return true;
    }
    recent.set(fullKey, t);
    if (coreBody) recent.set(coreKey, t);
    return false;
  };
}

/** The local date as YYYY-MM-DD, the key app usage is counted under. */
export function getTodayKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** The app name usage is counted under: known apps by one name, system shells dropped (""). */
export function normalizeDesktopAppName(raw: string): string {
  const norm = raw.trim();
  const lower = norm.toLowerCase();

  if (
    !norm ||
    [
      "lockapp",
      "searchhost",
      "startmenuexperiencehost",
      "shellexperiencehost",
      "textinputhost",
      "loginwindow",
      "screensaverengine",
      "notification center",
    ].includes(lower)
  ) {
    return "";
  }

  if (lower.includes("cursor")) return "Cursor";
  if (lower.includes("antigravity")) return "Antigravity";
  if (lower.includes("workbuddy")) return "WorkBuddy";
  if (lower === "code" || lower === "vscode" || lower.includes("visual studio code")) return "VS Code";
  if (lower.includes("chrome")) return "Google Chrome";
  if (lower.includes("edge")) return "Microsoft Edge";
  if (lower.includes("firefox")) return "Firefox";
  if (lower.includes("safari")) return "Safari";
  if (lower.includes("wechat") || norm === "微信") return "微信";
  if (lower.includes("feishu") || lower.includes("lark") || norm === "飞书") return "飞书";
  if (lower.includes("dingtalk") || norm === "钉钉") return "钉钉";
  if (lower.includes("memento")) return "Memento";
  if (lower.includes("devenv")) return "Visual Studio";
  if (lower.includes("idea")) return "IntelliJ IDEA";
  if (lower.includes("pycharm")) return "PyCharm";
  if (lower.includes("webstorm")) return "WebStorm";
  if (lower.includes("goland")) return "GoLand";
  if (lower.includes("clion")) return "CLion";
  if (
    lower === "windowsterminal" ||
    lower.includes("terminal") ||
    lower === "iterm2" ||
    lower === "alacritty" ||
    lower === "kitty" ||
    lower === "konsole"
  ) {
    return norm;
  }
  return norm;
}

export function getMediaMimeType(filePath: string): string {
  const ext = (filePath.split(".").pop() || "").toLowerCase();
  switch (ext) {
    case "mp4":
    case "m4v":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mov":
      return "video/quicktime";
    case "mkv":
      return "video/x-matroska";
    case "avi":
      return "video/x-msvideo";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "m4a":
      return "audio/mp4";
    case "aac":
      return "audio/aac";
    case "ogg":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "vtt":
      return "text/vtt; charset=utf-8";
    case "srt":
      return "text/plain; charset=utf-8";
    case "pdf":
      return "application/pdf";
    case "json":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

/** The file a memento-media:// URL points at, spelled the way this computer's file system wants it
 * (Git Bash's "/c/Users/..." is C:/Users/... on Windows). */
export function parseMementoMediaFilePath(rawUrl: string, platform: NodeJS.Platform): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "";
  }
  if (parsed.protocol !== "memento-media:") return "";
  let filePath: string;
  if (parsed.host === "local" || parsed.host === "") {
    filePath = decodeURIComponent(parsed.pathname);
  } else {
    // When memento-media:///Users/... is navigated, Chromium treats the first segment (e.g. "users") as the host
    filePath = "/" + decodeURIComponent(parsed.host + parsed.pathname);
  }
  return deviceFilePath(filePath, platform);
}

/**
 * Where to get a memento-media:// file that isn't on this computer (it is on another of the user's devices):
 * the server relay the page put in the URL's "remote" parameter, and only when that is a device-file route
 * of memento's own server, so a page can't make the app fetch anything else.
 */
export function mediaRemoteUrl(rawUrl: string, serverOrigins: string[]): string | null {
  const remote = new URL(rawUrl).searchParams.get("remote");
  if (!remote) return null;
  try {
    const u = new URL(remote);
    return serverOrigins.includes(u.origin) && u.pathname.startsWith("/api/devices/") ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * A single "bytes=" range of a file of `size` bytes (RFC 9110 14.1.2): null to send the whole file
 * (no or unparsable header), "unsatisfiable" for a 416. "bytes=-500" is the last 500 bytes, and an end
 * past the file is cut to its last byte, so Content-Length matches what is sent.
 */
export function parseByteRange(header: string | null | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    // suffix range: the last N bytes
    const n = Number(m[2]);
    if (n <= 0 || size <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

export interface PageMenuItem {
  id: string;
  label: string;
  type?: "separator";
  checked?: boolean;
  enabled?: boolean;
}

/**
 * When a link asks for a new window (`target="_blank"` / `window.open`), decide whether it belongs
 * inside Memento's own window (same web origin, non-API page route) instead of opening externally.
 * Returns the in-app path (`pathname + search + hash`) to navigate to, or null to open externally.
 */
export function resolveSameOriginAppPath(rawUrl: string, appOrigins: string[]): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!appOrigins.some((origin) => origin === u.origin || isSameLocalOrigin(origin, u.origin))) return null;
    if (u.pathname.startsWith("/api/") || u.pathname.startsWith("/s/")) return null;
    return u.pathname + u.search + u.hash;
  } catch {
    return null;
  }
}

export type WillNavigateAction = "allow" | "ignore" | "recover-app" | "open-external";

/**
 * Decide how the desktop window should handle a renderer-initiated `will-navigate` event.
 *
 * A stale page from a previous server origin (e.g. an in-flight 401 redirect to `/auth/login`
 * during or after a standalone <-> cloud server switch) must NEVER be handed to `shell.openExternal()`,
 * which would spawn browser tabs and trap the desktop app behind the browser on every click/focus.
 */
export function classifyWillNavigate(opts: {
  targetUrl: string;
  currentUrl?: string;
  appOrigins: string[];
  previousOrigins?: string[];
  switchingServer: boolean;
}): WillNavigateAction {
  const rawTarget = (opts.targetUrl || "").trim();
  if (!rawTarget) return "ignore";
  if (rawTarget === "about:blank") return "allow";

  let target: URL;
  try {
    target = new URL(rawTarget);
  } catch {
    return "ignore";
  }

  if (target.protocol === "file:") return "allow";

  // During an active server switch, block ALL renderer-initiated HTTP(S) navigations
  // (including same-origin 401 -> /auth/login redirects from the dying old page) so they can
  // neither open external browser tabs nor abort win.loadFile(booting.html) / win.loadURL(newUrl).
  if (opts.switchingServer) {
    return "ignore";
  }

  if (target.hostname.toLowerCase() === "github.com") return "allow";

  const matchesList = (origin: string, list: string[]) =>
    list.some((candidate) => origin === candidate || isSameLocalOrigin(origin, candidate));

  if ((target.protocol === "http:" || target.protocol === "https:") && matchesList(target.origin, opts.appOrigins)) {
    return "allow";
  }

  if (target.protocol !== "http:" && target.protocol !== "https:" && target.protocol !== "mailto:") {
    return "ignore";
  }

  if (target.protocol === "http:" || target.protocol === "https:") {
    // Late queued navigations arriving while the window is on a bundled file:// page (booting.html / offline.html)
    // must never pop an external browser tab.
    if (opts.currentUrl) {
      try {
        const cur = new URL(opts.currentUrl);
        if (cur.protocol === "file:") {
          return "ignore";
        }
        // If the window is still on a stale previous HTTP(S) origin (mismatching appOrigins), a same-origin
        // navigation within that stale page (e.g. 401 -> OLD_ORIGIN/auth/login) is not an external link:
        // recover the window onto the currently configured server instead of opening a browser tab.
        if (
          (cur.protocol === "http:" || cur.protocol === "https:") &&
          !matchesList(cur.origin, opts.appOrigins) &&
          (target.origin === cur.origin || isSameLocalOrigin(target.origin, cur.origin))
        ) {
          return "recover-app";
        }
      } catch (err) {
        logDesktopDiagIfUnexpected("navigation.parse_current_url", err);
      }
    }

    // Any lingering redirect targeting an origin we just switched away from must recover or be ignored,
    // never handed to shell.openExternal().
    if (opts.previousOrigins?.length && matchesList(target.origin, opts.previousOrigins)) {
      return "recover-app";
    }
  }

  return "open-external";
}

/** The menu items a page asked for, kept to plain labels (at most 40, 120 characters each). */
export function normalizeMenuItems(raw: unknown): PageMenuItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PageMenuItem[] = [];
  for (const r of raw.slice(0, 40)) {
    if (!r || typeof r !== "object") continue;
    const it = r as Record<string, unknown>;
    if (it.type === "separator") {
      if (out.length && out[out.length - 1]?.type !== "separator") out.push({ id: "", label: "", type: "separator" });
      continue;
    }
    const label = typeof it.label === "string" ? it.label.trim().slice(0, 120) : "";
    if (!label) continue;
    out.push({
      id: typeof it.id === "string" ? it.id.slice(0, 80) : label,
      label,
      ...(typeof it.checked === "boolean" ? { checked: it.checked } : {}),
      ...(it.enabled === false ? { enabled: false } : {}),
    });
  }
  while (out.length && out[out.length - 1]?.type === "separator") out.pop();
  return out;
}

/** True when both URLs point at the same loopback host/port (localhost, 127.0.0.1, ::1). */
export function isSameLocalOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const localHost = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]";
    return localHost(ua.hostname) && localHost(ub.hostname) && (ua.port || "80") === (ub.port || "80");
  } catch {
    return false;
  }
}

/**
 * True only when a persisted config file (JSON or legacy TOML) explicitly recorded a server URL or token.
 * An empty `{}` or unrelated file must NOT disable fresh-install standalone mode.
 */
export function hasConfiguredServer(rawText: string | undefined): boolean {
  if (!rawText || !rawText.trim()) return false;
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const hasStr = (k: string) => typeof obj[k] === "string" && (obj[k] as string).trim().length > 0;
      return hasStr("server_url") || hasStr("token") || hasStr("server_token");
    } catch {
      return false;
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if ((key === "url" || key === "server_url" || key === "token") && val.length > 0) return true;
  }
  return false;
}

export type DesktopStartupMode = "embedded-fresh" | "embedded-existing" | "server";

/**
 * Decide whether the desktop app launches into zero-Docker standalone mode or connects to a remote server.
 * New installs ALWAYS default to standalone mode unless managed IT policy or MEMENTO_SERVER_URL overrides it;
 * once the user explicitly switches to a remote server, subsequent launches stay in server mode until switched back.
 */
export function resolveStartupMode(opts: {
  embeddedAvailable: boolean;
  managedServerUrl?: string;
  hasSavedServerConfig: boolean;
  envServerUrl?: string;
  configServerUrl?: string;
  embeddedUrl: string;
}): DesktopStartupMode {
  if (!opts.embeddedAvailable || opts.managedServerUrl || opts.envServerUrl) return "server";
  if (!opts.hasSavedServerConfig) return "embedded-fresh";
  if (isSameLocalOrigin(opts.configServerUrl, opts.embeddedUrl)) return "embedded-existing";
  return "server";
}

/** Default initial route inside the desktop window: never drop unauthenticated desktop users onto the marketing landing page. */
export function resolveDefaultDesktopRoute(opts: { target?: string; lastRoute?: string; hasToken: boolean }): string {
  if (opts.target) return opts.target;
  if (!opts.hasToken) return "/auth/login";
  if (opts.lastRoute && opts.lastRoute !== "/") return opts.lastRoute;
  return "/ask";
}

/** True only when a renderer frame URL points to a bundled local file inside `staticDir` (e.g. offline.html / booting.html). */
export function isBundledStaticPage(
  frameUrl: string | undefined,
  staticDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!frameUrl || !staticDir) return false;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.protocol !== "file:") return false;
    parsed.search = "";
    parsed.hash = "";
    const target = resolve(fileURLToPath(parsed));
    const base = resolve(staticDir);
    const norm = (p: string) => (platform === "win32" ? p.toLowerCase() : p);
    const rel = relative(norm(base), norm(target));
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Explain to the user on offline.html where the unreachable server URL came from. */
export function describeServerConfigSource(opts: {
  managedServerUrl?: string;
  envServerUrl?: string;
  savedConfigFile?: string;
  isLocalStandalone?: boolean;
}): string {
  if (opts.managedServerUrl) return "由企业管控策略指定（managed.json）";
  if (opts.envServerUrl) return "由系统环境变量 MEMENTO_SERVER_URL 指定";
  if (opts.isLocalStandalone) return "本机内置单机服务（可点击重新连接重启）";
  if (opts.savedConfigFile) return `来自本机历史配置（~/.memento/${opts.savedConfigFile}）`;
  return "";
}

export type DesktopThemePreference = "light" | "dark" | "system";
export type DesktopSkin = "aurora" | "arc" | "baseline";
export type WindowBackgroundColor =
  | "#121418"
  | "#F8F8FA"
  | "#121110"
  | "#FAF8F5"
  | "#111514"
  | "#F7F9F8";

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface DesktopPrefs {
  themeSource: DesktopThemePreference;
  desktopSkin?: DesktopSkin;
  windowBounds?: WindowBounds;
  /** Normalized origin of the last server whose Chromium session completed authentication. */
  lastAuthOrigin?: string;
}

export function normalizeDesktopTheme(raw: unknown): DesktopThemePreference {
  return raw === "dark" || raw === "light" ? raw : "system";
}

export function normalizeOptionalDesktopSkin(raw: unknown): DesktopSkin | undefined {
  return raw === "aurora" || raw === "arc" || raw === "baseline" ? raw : undefined;
}

export function normalizeDesktopSkin(raw: unknown): DesktopSkin {
  return normalizeOptionalDesktopSkin(raw) ?? "aurora";
}

export function normalizeLastAuthOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    const protocol = u.protocol.toLowerCase();
    let host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "[::1]" || host === "::1") {
      host = "127.0.0.1";
    }
    const defaultPort = protocol === "https:" ? "443" : "80";
    const port = u.port && u.port !== defaultPort ? `:${u.port}` : "";
    return `${protocol}//${host}${port}`;
  } catch {
    return undefined;
  }
}

export function normalizeWindowBounds(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const width = typeof rec.width === "number" && Number.isFinite(rec.width) ? Math.round(rec.width) : NaN;
  const height = typeof rec.height === "number" && Number.isFinite(rec.height) ? Math.round(rec.height) : NaN;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 380 || height < 520 || width > 16384 || height > 16384) {
    return undefined;
  }
  const hasX = typeof rec.x === "number" && Number.isFinite(rec.x) && Math.abs(rec.x) < 100_000;
  const hasY = typeof rec.y === "number" && Number.isFinite(rec.y) && Math.abs(rec.y) < 100_000;
  if (hasX && hasY) {
    return { width, height, x: Math.round(rec.x as number), y: Math.round(rec.y as number) };
  }
  return { width, height };
}

export function resolveEffectiveDarkTheme(themeSource: DesktopThemePreference, systemDark: boolean): boolean {
  if (themeSource === "dark") return true;
  if (themeSource === "light") return false;
  return systemDark;
}

const WINDOW_BG_BY_SKIN: Record<DesktopSkin, { dark: WindowBackgroundColor; light: WindowBackgroundColor }> = {
  aurora: { dark: "#121418", light: "#F8F8FA" },
  arc: { dark: "#121110", light: "#FAF8F5" },
  baseline: { dark: "#111514", light: "#F7F9F8" },
};

export function resolveWindowBackgroundColor(
  theme: boolean | "dark" | "light",
  skin: DesktopSkin = "aurora",
): WindowBackgroundColor {
  const isDark = typeof theme === "boolean" ? theme : theme === "dark";
  const resolvedSkin = normalizeDesktopSkin(skin);
  return isDark ? WINDOW_BG_BY_SKIN[resolvedSkin].dark : WINDOW_BG_BY_SKIN[resolvedSkin].light;
}

export function loadDesktopPrefs(filePath: string): DesktopPrefs {
  if (!filePath || !existsSync(filePath)) return { themeSource: "system" };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown> | null;
    const themeSource = normalizeDesktopTheme(parsed?.themeSource);
    const desktopSkin = normalizeOptionalDesktopSkin(parsed?.desktopSkin);
    const windowBounds = normalizeWindowBounds(parsed?.windowBounds);
    const lastAuthOrigin = normalizeLastAuthOrigin(parsed?.lastAuthOrigin);
    return {
      themeSource,
      ...(desktopSkin ? { desktopSkin } : {}),
      ...(windowBounds ? { windowBounds } : {}),
      ...(lastAuthOrigin ? { lastAuthOrigin } : {}),
    };
  } catch {
    return { themeSource: "system" };
  }
}

export function saveDesktopPrefs(filePath: string, prefs: DesktopPrefs): void {
  if (!filePath) return;
  const themeSource = normalizeDesktopTheme(prefs.themeSource);
  const desktopSkin = normalizeOptionalDesktopSkin(prefs.desktopSkin);
  const windowBounds = normalizeWindowBounds(prefs.windowBounds);
  const lastAuthOrigin = normalizeLastAuthOrigin(prefs.lastAuthOrigin);
  const normalized: DesktopPrefs = {
    themeSource,
    ...(desktopSkin ? { desktopSkin } : {}),
    ...(windowBounds ? { windowBounds } : {}),
    ...(lastAuthOrigin ? { lastAuthOrigin } : {}),
  };
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

export type ContextMenuTemplateEntry =
  | { type: "separator" }
  | { label: string; role: "copy" | "cut" | "paste" | "undo" | "redo" | "selectAll" };

/**
 * Build native context menu items without duplicating "复制" when text is selected inside an editable control.
 */
export function buildContextMenuItems(params: { selectionText?: string; isEditable?: boolean }): ContextMenuTemplateEntry[] {
  const items: ContextMenuTemplateEntry[] = [];
  const hasSelection = Boolean(params.selectionText && params.selectionText.length > 0);
  if (hasSelection && !params.isEditable) {
    items.push({ label: "复制", role: "copy" });
    items.push({ type: "separator" });
  }
  if (params.isEditable) {
    items.push({ label: "撤销", role: "undo" });
    items.push({ label: "重做", role: "redo" });
    items.push({ type: "separator" });
    items.push({ label: "剪切", role: "cut" });
    items.push({ label: "复制", role: "copy" });
    items.push({ label: "粘贴", role: "paste" });
    items.push({ type: "separator" });
  }
  items.push({ label: "全选", role: "selectAll" });
  return items;
}

/**
 * Decide whether `server:set` should open a native confirmation dialog.
 * Renderer-initiated IPC calls MUST ALWAYS open the native confirmation dialog regardless of
 * any `confirmed` or `skipConfirm` flags passed by the renderer (preventing XSS silent server switch).
 * Only trusted internal main-process flows passing `source: "main"` and `confirmed: true` may skip it.
 */
export function shouldPromptNativeServerSwitchConfirm(options: {
  resetAuth?: boolean;
  confirmed?: boolean;
  skipConfirm?: boolean;
  source?: "renderer" | "main";
}): boolean {
  if (options.source === "main" && options.confirmed === true) {
    return false;
  }
  return true;
}

export function validateSwitchServerUrl(
  rawUrl: unknown,
  managedServerUrl?: string,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: "无效的服务器地址" };
  }
  const cleanUrl = rawUrl.trim().replace(/\/+$/, "");
  if (managedServerUrl && cleanUrl !== managedServerUrl) {
    return { ok: false, error: `这台电脑的管理员已指定服务器 ${managedServerUrl}，不能切换` };
  }
  if (!/^https?:\/\/[^/]/.test(cleanUrl) || !URL.canParse(cleanUrl)) {
    return { ok: false, error: "服务器地址必须以 http:// 或 https:// 开头" };
  }
  const safe = validateRemoteUrlSyntax(cleanUrl, { mode: "allow-private-server" });
  if (!safe.ok) {
    return { ok: false, error: safe.error };
  }
  return { ok: true, url: cleanUrl };
}

/** Directories whose entire contents are treated as local credentials / secrets and never exposed to renderer reads. */
const SENSITIVE_PATH_DIRS = new Set([".ssh", ".aws", ".azure", ".gnupg", ".kube", "keychains", ".password-store"]);

/** Standalone credential filenames blocked regardless of parent directory. */
const SENSITIVE_FILENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pypirc",
  ".pgpass",
  "pgpass.conf",
  ".dockercfg",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

/** Safe template `.env.*` filenames that developers routinely preview and share. */
const SAFE_ENV_TEMPLATE_FILENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

/** Sensitive files directly inside ~/.memento/ (normal logs and USER_BLUEPRINT.md remain accessible). */
const SENSITIVE_MEMENTO_FILES = new Set([
  "collector.json",
  "config.json",
  "config.toml",
  "daemon.json",
  "daemon.curl",
  "mobile-connect.json",
  "remote_exec_key",
  "server-profiles.json",
]);

/** Sensitive files/subtrees inside ~/.memento/server-data/. */
const SENSITIVE_MEMENTO_SERVER_DATA_ENTRIES = new Set([
  ".env",
  ".pgpass.tmp",
  "mobile-connect.json",
  "pg",
  "backups",
]);

/**
 * Returns true when `filePath` points at sensitive local credentials / key material that must NEVER
 * be read through `memento-media://`, `fs:read-file`, `share:*`, or `shell:*` IPCs.
 * Normalizes `..`, mixed slashes, and case across macOS, Windows, and Linux before matching.
 */
export function isSensitiveLocalPath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof filePath !== "string") return true;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) return true;

  const isWinStyle = platform === "win32" || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  const normalized = (isWinStyle ? win32.normalize(trimmed) : posix.normalize(trimmed.replace(/\\/g, "/"))).replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  if (segments.length === 0) return true;

  for (const seg of segments) {
    if (SENSITIVE_PATH_DIRS.has(seg)) return true;
  }

  const base = segments[segments.length - 1]!;
  if (SENSITIVE_FILENAMES.has(base)) return true;
  if (base.startsWith(".env.") && !SAFE_ENV_TEMPLATE_FILENAMES.has(base)) return true;

  // Unix system shadow/password/sudoers stores
  if (
    segments.length >= 2 &&
    segments[0] === "etc" &&
    (segments[1] === "shadow" || segments[1] === "gshadow" || segments[1] === "master.passwd" || segments[1] === "sudoers")
  ) {
    return true;
  }

  // Windows Registry SAM/SYSTEM/SECURITY hives
  for (let i = 0; i + 2 < segments.length; i++) {
    if (
      segments[i] === "system32" &&
      segments[i + 1] === "config" &&
      (segments[i + 2] === "sam" || segments[i + 2] === "system" || segments[i + 2] === "security")
    ) {
      return true;
    }
  }

  // ~/.docker/config.json, ~/.config/gcloud, and ~/.memento sensitive credential stores
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const next = segments[i + 1];
    if (seg === ".docker" && next === "config.json") return true;
    if (seg === ".config" && next === "gcloud") return true;
    if (seg === ".memento" && next) {
      if (SENSITIVE_MEMENTO_FILES.has(next) || next.startsWith("remote_exec_key.") || next.startsWith(".env")) {
        return true;
      }
      const next2 = segments[i + 2];
      if (next === "server-data" && next2 && (SENSITIVE_MEMENTO_SERVER_DATA_ENTRIES.has(next2) || next2.startsWith(".env"))) {
        return true;
      }
    }
  }

  return false;
}

/** True when `candidateOrigin` matches one of `allowedOrigins` (treating localhost / 127.0.0.1 / [::1] on the same port as equivalent). */
export function isAllowedAppOrigin(candidateOrigin: string | null | undefined, allowedOrigins: readonly string[]): boolean {
  if (!candidateOrigin || !allowedOrigins.length) return false;
  let parsed: URL;
  try {
    parsed = new URL(candidateOrigin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const target = parsed.origin.toLowerCase();
  return allowedOrigins.some((allowed) => {
    try {
      const a = new URL(allowed);
      return a.origin.toLowerCase() === target || isSameLocalOrigin(a.origin, parsed.origin);
    } catch {
      return false;
    }
  });
}

export interface MediaRequestAuthResult {
  allowed: boolean;
  /** Exact allowed Origin header to echo back in Access-Control-Allow-Origin, or null when no Origin was sent. */
  corsOrigin: string | null;
}

/**
 * Authorize a `memento-media://` request by validating `Origin` / `Referer` against Memento's allowed origins
 * (and verifying the active window URL when Chromium omits both headers for non-CORS renderer tags).
 */
export function authorizeMementoMediaRequest(opts: {
  originHeader?: string | null;
  refererHeader?: string | null;
  allowedOrigins: readonly string[];
  currentWindowUrl?: string | null;
}): MediaRequestAuthResult {
  const rawOrigin = (opts.originHeader ?? "").trim();
  const rawReferer = (opts.refererHeader ?? "").trim();
  let corsOrigin: string | null = null;

  if (rawOrigin) {
    if (rawOrigin.toLowerCase() === "null") {
      return { allowed: false, corsOrigin: null };
    }
    if (!isAllowedAppOrigin(rawOrigin, opts.allowedOrigins)) {
      return { allowed: false, corsOrigin: null };
    }
    try {
      corsOrigin = new URL(rawOrigin).origin;
    } catch {
      return { allowed: false, corsOrigin: null };
    }
  }

  if (rawReferer) {
    try {
      const refOrigin = new URL(rawReferer).origin;
      if (!isAllowedAppOrigin(refOrigin, opts.allowedOrigins)) {
        return { allowed: false, corsOrigin: null };
      }
    } catch {
      return { allowed: false, corsOrigin: null };
    }
  }

  if (!rawOrigin && !rawReferer) {
    // Non-CORS <video>/<img> tags under strict referrer policies omit both headers:
    // allow ONLY when the active desktop window itself is currently on an allowed Memento origin.
    if (!opts.currentWindowUrl || !isAllowedAppOrigin(opts.currentWindowUrl, opts.allowedOrigins)) {
      return { allowed: false, corsOrigin: null };
    }
  }

  return { allowed: true, corsOrigin };
}

/** Build response headers for `memento-media://` without wildcard CORS: echoes exact origin + Vary only when matched. */
export function buildMediaCorsHeaders(
  corsOrigin: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

/**
 * Notify the local daemon after OS sleep/resume so its WebSocket reconnects promptly after network transitions.
 * Carries the Bearer token from ~/.memento/daemon.json and silently ignores 404 (older daemons) or offline errors.
 */
export async function probeDaemonAfterResume(
  readInfo: () => Promise<{ port: number; token: string } | undefined>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<"ok" | "unsupported" | "skipped"> {
  try {
    const info = await readInfo();
    if (!info || !Number.isInteger(info.port) || info.port <= 0 || !info.token) {
      return "skipped";
    }
    const res = await fetchImpl(`http://127.0.0.1:${info.port}/ws/probe`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return "unsupported";
    return res.ok ? "ok" : "skipped";
  } catch {
    return "skipped";
  }
}
