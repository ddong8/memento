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

export function showDesktopNotification(opts: {
  staticDir: string;
  title: string;
  body: string;
  targetUrl?: string;
  onNavigate: (url: string) => void;
}): void {
  if (isDuplicateDesktopNotification(opts.title, opts.body)) return;

  if (Notification.isSupported()) {
    try {
      let icon: Electron.NativeImage | undefined;
      // macOS Notification Center already renders the official app icon on the left;
      // passing `icon` attaches a duplicate square thumbnail on the right.
      if (process.platform !== "darwin") {
        const iconCandidates = [
          join(opts.staticDir, "icon@2x.png"),
          join(opts.staticDir, "icon.png"),
          join(opts.staticDir, "tray@2x.png"),
          join(opts.staticDir, "tray.png"),
        ];
        for (const candidate of iconCandidates) {
          if (existsSync(candidate)) {
            const loaded = nativeImage.createFromPath(candidate);
            if (!loaded.isEmpty()) {
              icon = loaded;
              break;
            }
          }
        }
      }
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

  dispatchPlatformNotificationFallback(process.platform, opts.title, opts.body);
}

export async function captureDesktopSnapshot(opts: {
  getWindow: () => BrowserWindow | undefined;
  showWindow: () => void;
  navigateToAsk: () => Promise<void>;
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
    const dataUrl = picked.thumbnail.toDataURL();
    const title = picked.name || "桌面窗口";
    opts.showWindow();
    const w = opts.getWindow();
    if (w && !w.isDestroyed()) {
      void opts.navigateToAsk();
      setTimeout(() => {
        const current = opts.getWindow();
        if (current && !current.isDestroyed()) {
          current.webContents.send("desktop:snapshot", { title, dataUrl, capturedAt: Date.now() });
        }
      }, 150);
    }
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
