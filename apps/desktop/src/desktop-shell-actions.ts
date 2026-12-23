import { BrowserWindow, desktopCapturer, dialog, Menu, nativeImage, Notification, powerMonitor } from "electron";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { CollectorConfig } from "@memento/daemon";
import { AppUsageTracker } from "./app-usage";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { getFrontmostAppName } from "./frontmost-app";
import { createNotificationDeduper, isBundledStaticPage, normalizeMenuItems } from "./helpers";
import { dispatchPlatformNotificationFallback } from "./media-and-notify";

const isDuplicateDesktopNotification = createNotificationDeduper();
const notificationIconCache = new Map<string, Electron.NativeImage | null>();

export const PENDING_SNAPSHOT_TTL_MS = 15_000;
export const SNAPSHOT_READY_TIMEOUT_MS = 8_000;

export interface DesktopSnapshotPayload {
  id: string;
  title: string;
  dataUrl: string;
  capturedAt: number;
}

/**
 * Buffers the latest captured desktop snapshot in main process with a short TTL so cold launches
 * or lazy `/ask` mounts never silently drop a screenshot. Both push (after `/ask` mounts) and pull
 * (`desktop:consume-pending-snapshot`) drain atomically from this store to prevent duplicates.
 */
export class PendingSnapshotBuffer {
  private entry: DesktopSnapshotPayload | null = null;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? PENDING_SNAPSHOT_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  private pruneIfExpired(): void {
    if (!this.entry) return;
    if (this.now() - this.entry.capturedAt > this.ttlMs) {
      this.entry = null;
    }
  }

  set(payload: DesktopSnapshotPayload): void {
    this.entry = payload;
  }

  peek(): DesktopSnapshotPayload | null {
    this.pruneIfExpired();
    return this.entry;
  }

  consume(): DesktopSnapshotPayload | null {
    this.pruneIfExpired();
    const current = this.entry;
    this.entry = null;
    return current;
  }

  consumeById(id: string): DesktopSnapshotPayload | null {
    this.pruneIfExpired();
    if (!this.entry || this.entry.id !== id) return null;
    const current = this.entry;
    this.entry = null;
    return current;
  }

  clear(): void {
    this.entry = null;
  }
}

const defaultPendingSnapshotBuffer = new PendingSnapshotBuffer();
let snapshotSeq = 0;

/** Clears the cached Windows/Linux notification icon map (primarily for unit tests). */
export function clearDesktopNotificationIconCache(): void {
  notificationIconCache.clear();
}

/**
 * Resolves and caches the NativeImage icon for Windows/Linux desktop notifications per `staticDir`
 * so repeated notifications never invoke synchronous `fs.existsSync` or disk reads.
 * Always returns `undefined` on macOS where Notification Center renders the app icon natively.
 */
export function resolveDesktopNotificationIcon(
  staticDir: string,
  platform: NodeJS.Platform = process.platform,
): Electron.NativeImage | undefined {
  if (platform === "darwin") return undefined;
  if (notificationIconCache.has(staticDir)) {
    return notificationIconCache.get(staticDir) ?? undefined;
  }
  const iconCandidates = [
    join(staticDir, "icon@2x.png"),
    join(staticDir, "icon.png"),
    join(staticDir, "tray@2x.png"),
    join(staticDir, "tray.png"),
  ];
  let resolved: Electron.NativeImage | null = null;
  for (const candidate of iconCandidates) {
    if (existsSync(candidate)) {
      const loaded = nativeImage.createFromPath(candidate);
      if (!loaded.isEmpty()) {
        resolved = loaded;
        break;
      }
    }
  }
  notificationIconCache.set(staticDir, resolved);
  return resolved ?? undefined;
}

export function showDesktopNotification(opts: {
  staticDir: string;
  title: string;
  body: string;
  targetUrl?: string;
  onNavigate: (url: string) => void;
  platform?: NodeJS.Platform;
}): void {
  if (isDuplicateDesktopNotification(opts.title, opts.body)) return;

  const platform = opts.platform ?? process.platform;
  if (Notification.isSupported()) {
    try {
      // macOS Notification Center already renders the official app icon on the left;
      // passing `icon` attaches a duplicate square thumbnail on the right.
      const icon = resolveDesktopNotificationIcon(opts.staticDir, platform);
      const notification = new Notification({
        title: opts.title || "Memento · AI 执事",
        body: opts.body,
        ...(icon ? { icon } : {}),
      });
      notification.on("click", () => {
        opts.onNavigate(opts.targetUrl || "/ask");
      });
      notification.show();
      return;
    } catch (err) {
      // fall through to platform CLI fallback
      logDesktopDiagIfUnexpected("notify.electron_native", err);
    }
  }

  dispatchPlatformNotificationFallback(platform, opts.title, opts.body);
}

/**
 * In-page readiness probe used after navigating to `/ask`: waits until a visible, non-dormant
 * `/ask` composer textarea is mounted and yields one animation frame so React's `useEffect`
 * (`memento:attach-snapshot` listener) has attached.
 */
export function buildAskReadyWaitScript(timeoutMs: number): string {
  const safeTimeout = Math.max(50, Math.min(PENDING_SNAPSHOT_TTL_MS, Math.floor(timeoutMs)));
  return `(() => new Promise((resolve) => {
    const isAskMounted = () => {
      const selectors = [
        '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea.ask-composer-textarea',
        'textarea.ask-composer-textarea',
        '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea',
      ];
      for (const sel of selectors) {
        const list = document.querySelectorAll(sel);
        for (const el of list) {
          if (!el || el.disabled) continue;
          if (typeof el.closest === "function" && el.closest('[data-memento-dormant="true"], [aria-hidden="true"], [hidden], [inert]')) {
            continue;
          }
          if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
            const st = window.getComputedStyle(el);
            if (st && (st.display === "none" || st.visibility === "hidden")) continue;
          }
          const hasRects = typeof el.getClientRects === "function" && el.getClientRects().length > 0;
          if (el.offsetParent != null || hasRects) return true;
        }
      }
      return false;
    };

    let done = false;
    let observer = null;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (observer) {
        try { observer.disconnect(); } catch { /* ignore */ }
        observer = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (ok && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => resolve(true));
      } else {
        resolve(ok);
      }
    };

    if (isAskMounted()) {
      finish(true);
      return;
    }

    timer = setTimeout(() => finish(isAskMounted()), ${safeTimeout});
    if (typeof MutationObserver === "function" && document.documentElement) {
      observer = new MutationObserver(() => {
        if (isAskMounted()) finish(true);
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-memento-dormant", "style", "class", "hidden", "aria-hidden"],
      });
    }
  }))()`;
}

function isLoginRouteUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl).pathname === "/auth/login";
  } catch {
    return false;
  }
}

async function waitForWindowLoadIfLoading(w: BrowserWindow, timeoutMs: number): Promise<void> {
  if (w.isDestroyed() || !w.webContents || w.webContents.isDestroyed?.()) return;
  const isLoading = typeof w.webContents.isLoading === "function" ? w.webContents.isLoading() : false;
  if (!isLoading) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      w.webContents.removeListener?.("did-finish-load", done);
      w.webContents.removeListener?.("did-fail-load", done);
      w.webContents.removeListener?.("destroyed", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(50, timeoutMs));
    timer.unref?.();
    w.webContents.once?.("did-finish-load", done);
    w.webContents.once?.("did-fail-load", done);
    w.webContents.once?.("destroyed", done);
  });
}

async function waitForAskViewReady(
  getWindow: () => BrowserWindow | undefined,
  timeoutMs: number,
  now: () => number,
): Promise<boolean> {
  const deadline = now() + Math.max(50, timeoutMs);
  while (now() < deadline) {
    const current = getWindow();
    if (!current || current.isDestroyed()) return false;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    await waitForWindowLoadIfLoading(current, remaining);
    const afterLoad = getWindow();
    if (!afterLoad || afterLoad.isDestroyed()) return false;
    if (isLoginRouteUrl(afterLoad.webContents.getURL?.())) return false;
    if (typeof afterLoad.webContents.executeJavaScript !== "function") return true;
    const scriptTimeout = deadline - now();
    if (scriptTimeout <= 0) return false;
    try {
      const ready = await afterLoad.webContents.executeJavaScript(buildAskReadyWaitScript(scriptTimeout), true);
      return Boolean(ready);
    } catch {
      // A full-page redirect (e.g. /auth/handoff -> /ask) aborts executeJavaScript; retry until deadline.
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return false;
}

/**
 * Delivers an unexpired buffered snapshot to the renderer once `/ask` is mounted, atomically draining
 * it from `buffer` so push delivery and explicit pull (`consumePendingSnapshot`) can never duplicate.
 */
export async function deliverPendingSnapshot(opts: {
  snapshotId: string;
  getWindow: () => BrowserWindow | undefined;
  pendingSnapshots: PendingSnapshotBuffer;
  readyTimeoutMs?: number;
  now?: () => number;
  waitForAskReady?: (timeoutMs: number) => Promise<boolean>;
}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const readyTimeoutMs = opts.readyTimeoutMs ?? SNAPSHOT_READY_TIMEOUT_MS;
  const initial = opts.getWindow();
  if (!initial || initial.isDestroyed()) return false;
  if (isLoginRouteUrl(initial.webContents.getURL?.())) return false;

  const ready = opts.waitForAskReady
    ? await opts.waitForAskReady(readyTimeoutMs)
    : await waitForAskViewReady(opts.getWindow, readyTimeoutMs, now);
  if (!ready) return false;

  const pending = opts.pendingSnapshots.consumeById(opts.snapshotId);
  if (!pending) return false;
  const target = opts.getWindow();
  if (!target || target.isDestroyed()) return false;
  target.webContents.send("desktop:snapshot", pending);
  return true;
}

export async function captureDesktopSnapshot(opts: {
  getWindow: () => BrowserWindow | undefined;
  showWindow?: () => void;
  navigateToAsk: () => Promise<void>;
  pendingSnapshots?: PendingSnapshotBuffer;
  readyTimeoutMs?: number;
  now?: () => number;
  waitForAskReady?: (timeoutMs: number) => Promise<boolean>;
}): Promise<{ ok: boolean; title?: string; error?: string }> {
  try {
    const sources = await desktopCapturer.getSources({
      types: ["window", "screen"],
      thumbnailSize: { width: 1440, height: 900 },
      fetchWindowIcons: false,
    });
    const picked =
      sources.find((s) => s.id.startsWith("window:") && s.name && !/^Memento\b/i.test(s.name) && !s.thumbnail.isEmpty()) ??
      sources.find((s) => s.id.startsWith("screen:") && !s.thumbnail.isEmpty()) ??
      sources.find((s) => !s.thumbnail.isEmpty());
    if (!picked) return { ok: false, error: "未捕获到可用屏幕或窗口（macOS 请在系统设置中允许 Memento 录屏权限）" };
    const now = opts.now ?? Date.now;
    const capturedAt = now();
    const dataUrl = picked.thumbnail.toDataURL();
    const title = picked.name || "桌面窗口";
    const payload: DesktopSnapshotPayload = {
      id: `snap_${capturedAt}_${++snapshotSeq}`,
      title,
      dataUrl,
      capturedAt,
    };
    const buffer = opts.pendingSnapshots ?? defaultPendingSnapshotBuffer;
    buffer.set(payload);

    // Navigate directly to /ask (which creates/shows/focuses the window with deferLoad: true on cold launch
    // and avoids racing a default loadApp() or dropping the snapshot during a hardcoded 150ms sleep).
    await opts.navigateToAsk();
    await deliverPendingSnapshot({
      snapshotId: payload.id,
      getWindow: opts.getWindow,
      pendingSnapshots: buffer,
      readyTimeoutMs: opts.readyTimeoutMs,
      now,
      waitForAskReady: opts.waitForAskReady,
    });
    return { ok: true, title };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function openMobileConnectFromTrayFlow(opts: {
  getWindow: () => BrowserWindow | undefined;
  showWindow: () => void;
  showMessageBox: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>;
  staticDir: string;
  isCurrentServerUrl: (url: string) => boolean;
  getWebToken: () => Promise<string | null>;
  hasConfigToken: () => boolean;
}): Promise<void> {
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    opts.showWindow();
    await opts.showMessageBox({
      type: "info",
      buttons: ["好"],
      message: "请等待窗口加载完成后再连接手机",
      detail: "待本机单机服务就绪并完成登录后，即可在托盘或页面中打开「连接手机 App」生成扫码配对码。",
    });
    return;
  }
  opts.showWindow();
  const curUrl = w.webContents.getURL();
  if (isBundledStaticPage(curUrl, opts.staticDir)) {
    const onBooting = curUrl.includes("booting.html");
    await opts.showMessageBox({
      type: "info",
      buttons: ["好"],
      message: onBooting ? "请等待本机服务启动完成后再连接手机" : "当前尚未连接到本机服务",
      detail: onBooting
        ? "当前正在启动或切换服务，待服务就绪并登录本机单机账号后，即可生成手机扫码配对码。"
        : "请先重新连接或启动本机单机服务并登录账号后，再打开手机配对。",
    });
    return;
  }
  let isAuthPage = false;
  try {
    isAuthPage = new URL(curUrl).pathname.startsWith("/auth/");
  } catch {
    isAuthPage = false;
  }
  const hasWebJwt = Boolean(await opts.getWebToken());
  if (!opts.isCurrentServerUrl(curUrl) || isAuthPage || (!hasWebJwt && !opts.hasConfigToken())) {
    await opts.showMessageBox({
      type: "info",
      buttons: ["好"],
      message: "请先登录本机单机账号",
      detail: "在当前窗口完成登录后，即可在单机模式下打开「连接手机 App」生成扫码配对码。",
    });
    return;
  }
  w.webContents.send("mobile-connect:open");
}

export async function pickDirectoryWithDialog(
  e: Electron.IpcMainInvokeEvent,
  fallbackWin: BrowserWindow | undefined,
  rawDefaultPath: unknown,
): Promise<string | null> {
  const owner = BrowserWindow.fromWebContents(e.sender) ?? fallbackWin ?? undefined;
  const candidate = typeof rawDefaultPath === "string" ? rawDefaultPath.trim() : "";
  const defaultPath = candidate && existsSync(candidate) ? candidate : undefined;
  const opts: Electron.OpenDialogOptions = {
    title: "选择项目目录",
    ...(defaultPath ? { defaultPath } : {}),
    properties: ["openDirectory", "createDirectory"],
  };
  const res = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
  return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
}

export function popupNativeActionMenu(
  e: Electron.IpcMainInvokeEvent,
  rawItems: unknown,
  rawPos: unknown,
): Promise<string | null> | null {
  const items = normalizeMenuItems(rawItems);
  const owner = BrowserWindow.fromWebContents(e.sender);
  if (!items.length || !owner) return null;
  const pos = (rawPos ?? {}) as { x?: unknown; y?: unknown };
  return new Promise<string | null>((resolve) => {
    const menu = Menu.buildFromTemplate(
      items.map((it) =>
        it.type === "separator"
          ? { type: "separator" as const }
          : {
              label: it.label,
              type: it.checked === undefined ? ("normal" as const) : ("checkbox" as const),
              checked: it.checked,
              enabled: it.enabled !== false,
              click: () => resolve(it.id),
            },
      ),
    );
    menu.popup({
      window: owner,
      ...(Number.isFinite(pos.x) && Number.isFinite(pos.y) ? { x: Math.round(Number(pos.x)), y: Math.round(Number(pos.y)) } : {}),
      // Closed: the click handler can still come right after this (the order differs between systems),
      // so "nothing chosen" only a moment later; a promise settles once, the click wins
      callback: () => setTimeout(() => resolve(null), 200),
    });
  });
}

/** Files that run when opened with their default app (scripts, installers, app bundles, shortcuts). */
const RUNNABLE =
  /\.(app|command|tool|terminal|sh|bash|zsh|csh|ksh|fish|py|rb|pl|php|scpt|scptd|applescript|workflow|pkg|mpkg|exe|bat|cmd|com|msi|msp|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|reg|scr|cpl|msc|jar|appimage|desktop|run|bin)$/i;

export async function runsWhenOpened(filePath: string): Promise<boolean> {
  const clean = filePath.replace(/[\\/]+$/, "");
  if (RUNNABLE.test(clean)) return true;
  // With an extension the type decides (media on exFAT/NTFS drives carries the executable bit too).
  if (process.platform === "win32" || /\.[^\\/.]+$/.test(clean)) return false;
  try {
    // A bare Unix executable opens in a terminal and runs.
    const st = await stat(filePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function createDesktopAppUsageTracker(deps: {
  getWebToken: () => Promise<string | null>;
  getConfig: () => CollectorConfig | undefined;
  getServerOrigin: () => string;
}): AppUsageTracker {
  return new AppUsageTracker({
    frontmostApp: () => getFrontmostAppName(),
    idleSeconds: () => (powerMonitor && typeof powerMonitor.getSystemIdleTime === "function" ? powerMonitor.getSystemIdleTime() : 0),
    endpoint: async () => {
      const jwt = await deps.getWebToken();
      const cfg = deps.getConfig();
      const headers: Record<string, string> = jwt ? { Authorization: `Bearer ${jwt}` } : cfg?.token ? { "X-Collector-Token": cfg.token } : {};
      if (!Object.keys(headers).length) return null;
      return { base: cfg?.serverUrl || deps.getServerOrigin(), headers };
    },
  });
}
