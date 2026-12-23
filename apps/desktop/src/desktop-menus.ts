import { app, BrowserWindow, globalShortcut, Menu, nativeImage } from "electron";
import { join } from "node:path";
import type { DaemonMode } from "./daemon-host";

export interface DesktopNavItem {
  readonly label: string;
  readonly path: string;
  readonly accelerator: string;
  readonly inDock: boolean;
  readonly inTray: boolean;
}

export const SWITCH_SERVER_MENU_LABEL = "切换运行模式 / 服务器…";

export const DESKTOP_NAV_ITEMS: readonly DesktopNavItem[] = [
  { label: "AI 执事", path: "/ask", accelerator: "CmdOrCtrl+1", inDock: true, inTray: false },
  { label: "长期记忆", path: "/memory", accelerator: "CmdOrCtrl+2", inDock: true, inTray: true },
  { label: "作息节律", path: "/daily", accelerator: "CmdOrCtrl+3", inDock: true, inTray: true },
  { label: "工作待办", path: "/inbox", accelerator: "CmdOrCtrl+4", inDock: true, inTray: true },
  { label: "全景总览", path: "/app", accelerator: "CmdOrCtrl+5", inDock: false, inTray: false },
];

export function daemonModeLabel(mode: DaemonMode): string {
  switch (mode) {
    case "running":
      return "采集运行中";
    case "external":
      return "采集运行中（独立守护进程）";
    case "starting":
      return "采集启动中…";
    case "no-token":
      return "登录后开始采集";
    case "crashed":
      return "采集异常，正在重启";
    default:
      return "采集已停止";
  }
}

export function installDockMenu(
  navItems: readonly DesktopNavItem[],
  navigateApp: (path: string) => Promise<void>,
): void {
  if (process.platform === "darwin" && app.dock) {
    const dockMenu = Menu.buildFromTemplate([
      ...navItems
        .filter((item) => item.inDock)
        .map((item) => ({
          label: item.label,
          click: () => void navigateApp(item.path),
        })),
      { type: "separator" },
      { label: "本机采集", click: () => void navigateApp("/collector") },
    ]);
    app.dock.setMenu(dockMenu);
  }
}

export interface InstallAppMenuOpts {
  navItems: readonly DesktopNavItem[];
  switchServerLabel: string;
  navigateApp: (path: string) => Promise<void>;
  openServerSwitch: () => void;
  toggleButler: () => void;
  getWindow: () => BrowserWindow | undefined;
  onQuit: () => void;
}

export function installAppMenu(opts: InstallAppMenuOpts): void {
  const isMac = process.platform === "darwin";
  if (isMac) {
    app.setAboutPanelOptions({
      applicationName: "Memento",
      applicationVersion: app.getVersion(),
      copyright: `Copyright © ${new Date().getFullYear()} Memento`,
    });
  }
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Memento",
            submenu: [
              { role: "about" as const, label: "关于 Memento" },
              { type: "separator" as const },
              { label: "设置…", accelerator: "CmdOrCtrl+,", click: () => void opts.navigateApp("/profile") },
              {
                label: opts.switchServerLabel,
                accelerator: "CmdOrCtrl+Alt+S",
                click: () => opts.openServerSwitch(),
              },
              { type: "separator" as const },
              { role: "services" as const, label: "服务" },
              { type: "separator" as const },
              { role: "hide" as const, label: "隐藏 Memento" },
              { role: "hideOthers" as const, label: "隐藏其他" },
              { role: "unhide" as const, label: "显示全部" },
              { type: "separator" as const },
              {
                label: "退出 Memento",
                accelerator: "CmdOrCtrl+Q",
                click: () => opts.onQuit(),
              },
            ],
          },
        ]
      : [
          {
            label: "文件",
            submenu: [
              { label: "设置…", accelerator: "Ctrl+,", click: () => void opts.navigateApp("/profile") },
              {
                label: opts.switchServerLabel,
                accelerator: "Ctrl+Alt+S",
                click: () => opts.openServerSwitch(),
              },
              { type: "separator" as const },
              {
                label: "退出 Memento",
                accelerator: "Ctrl+Q",
                click: () => opts.onQuit(),
              },
            ],
          },
        ]),
    {
      label: "编辑",
      submenu: [
        { role: "undo" as const, label: "撤销" },
        { role: "redo" as const, label: "重做" },
        { type: "separator" as const },
        { role: "cut" as const, label: "剪切" },
        { role: "copy" as const, label: "复制" },
        { role: "paste" as const, label: "粘贴" },
        { role: "pasteAndMatchStyle" as const, label: "粘贴并匹配样式" },
        { role: "selectAll" as const, label: "全选" },
      ],
    },
    {
      label: "执事与导航",
      submenu: [
        ...opts.navItems.map((item) => ({
          label: item.label,
          accelerator: item.accelerator,
          click: () => void opts.navigateApp(item.path),
        })),
        { type: "separator" as const },
        {
          label: "呼出 / 隐藏 AI 执事（全局快捷键）",
          accelerator: "CmdOrCtrl+Shift+A",
          click: () => opts.toggleButler(),
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload" as const, label: "重新载入" },
        {
          label: "强制重新载入（清空缓存）",
          accelerator: "CmdOrCtrl+Shift+R",
          click: async () => {
            const w = opts.getWindow();
            if (w && !w.isDestroyed()) {
              const session = w.webContents.session;
              await Promise.allSettled([
                session.clearCache(),
                ...(typeof session.clearStorageData === "function"
                  ? [session.clearStorageData({ storages: ["cachestorage"] })]
                  : []),
              ]);
              if (!w.isDestroyed()) {
                w.webContents.reloadIgnoringCache();
              }
            }
          },
        },
        { role: "toggleDevTools" as const, label: "开发者工具" },
        { type: "separator" as const },
        { role: "resetZoom" as const, label: "实际大小" },
        { role: "zoomIn" as const, label: "放大" },
        { role: "zoomOut" as const, label: "缩小" },
        { type: "separator" as const },
        { role: "togglefullscreen" as const, label: "切换全屏" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize" as const, label: "最小化" },
        { role: "zoom" as const, label: "缩放" },
        ...(isMac
          ? [
              { role: "close" as const, label: "关闭窗口" },
              { type: "separator" as const },
              { role: "front" as const, label: "前置所有窗口" },
            ]
          : [{ role: "close" as const, label: "关闭" }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function createTrayIcon(staticDir: string): Electron.NativeImage {
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  // macOS menu bar standard: native 18x18 pt Template image (*Template.png + @2x).
  // Windows system tray: multi-DPI .ico; Linux: high-DPI colored brand icon.
  const name = isMac ? "trayTemplate.png" : isWin ? "icon.ico" : "icon.png";
  const iconPath = join(staticDir, name);
  let icon = nativeImage.createFromPath(iconPath);
  let usedMacFallback = false;
  if (icon.isEmpty()) {
    icon = nativeImage.createFromPath(join(staticDir, "tray.png"));
    usedMacFallback = isMac;
  }
  if (isMac && !icon.isEmpty()) {
    // Preserve multi-representation @2x Retina sharpness for trayTemplate.png;
    // only resize if falling back to the oversized 32px colored tray.png.
    if (usedMacFallback) {
      icon = icon.resize({ width: 18, height: 18, quality: "best" });
    }
    icon.setTemplateImage(true);
  } else if (!isMac && !isWin && !icon.isEmpty()) {
    icon = icon.resize({ width: 32, height: 32, quality: "best" });
  }
  return icon.isEmpty() ? nativeImage.createEmpty() : icon;
}

type DarwinLoginItemSettings = Electron.Settings & { openAsHidden?: boolean };
type DarwinLoginItemResult = Electron.LoginItemSettings & { wasOpenedAsHidden?: boolean };

export function isMacOpenedSilentlyAtLogin(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  try {
    const settings = app.getLoginItemSettings() as DarwinLoginItemResult;
    return Boolean(settings.wasOpenedAtLogin || settings.wasOpenedAsHidden);
  } catch {
    return false;
  }
}

export function getOpenAtLoginSetting(hiddenArg: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "linux") return false;
  if (platform === "win32") {
    return app.getLoginItemSettings({
      path: process.execPath,
      args: [hiddenArg],
    }).openAtLogin;
  }
  return app.getLoginItemSettings().openAtLogin;
}

export function setOpenAtLoginSetting(
  open: boolean,
  hiddenArg: string,
  onUpdated: () => void,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") return false;
  if (platform === "darwin") {
    const macSettings: DarwinLoginItemSettings = {
      openAtLogin: open,
      openAsHidden: true,
    };
    app.setLoginItemSettings(macSettings);
  } else {
    app.setLoginItemSettings({
      openAtLogin: open,
      path: process.execPath,
      args: [hiddenArg],
    });
  }
  onUpdated();
  return getOpenAtLoginSetting(hiddenArg, platform);
}

export function registerDesktopGlobalShortcuts(opts: {
  toggleButler: () => void;
  captureSnapshot: () => Promise<unknown>;
}): void {
  try {
    if (!globalShortcut.isRegistered("CommandOrControl+Shift+A")) {
      globalShortcut.register("CommandOrControl+Shift+A", () => opts.toggleButler());
    }
  } catch (e) {
    console.warn("Failed to register shortcut CommandOrControl+Shift+A", e);
  }
  // Avoid hijacking Windows/Linux system window menu shortcut (Alt+Space); only opt in on macOS when unclaimed.
  if (process.platform === "darwin") {
    try {
      if (!globalShortcut.isRegistered("Alt+Space")) {
        globalShortcut.register("Alt+Space", () => opts.toggleButler());
      }
    } catch (e) {
      console.warn("Failed to register shortcut Alt+Space", e);
    }
  }
  try {
    if (!globalShortcut.isRegistered("CommandOrControl+Shift+9")) {
      globalShortcut.register("CommandOrControl+Shift+9", () => void opts.captureSnapshot());
    }
  } catch (e) {
    console.warn("Failed to register shortcut CommandOrControl+Shift+9", e);
  }
}

export interface BuildTrayMenuOpts {
  navItems: readonly DesktopNavItem[];
  daemonMode: DaemonMode;
  onLocal: boolean;
  embeddedAvailable: boolean;
  managedLocked: boolean;
  openAtLogin: boolean;
  packaged: boolean;
  pendingUpdate: { version: string; install: () => Promise<void> } | null;
  butlerItem: Electron.MenuItemConstructorOptions;
  snapshotItem: Electron.MenuItemConstructorOptions;
  mobileConnectItem: Electron.MenuItemConstructorOptions;
  switchServerItem: Electron.MenuItemConstructorOptions;
  showWindow: () => void;
  navigateApp: (path: string) => Promise<void>;
  syncProfile: () => void;
  switchToStandalone: () => void;
  setOpenAtLogin: (checked: boolean) => void;
  checkForUpdates: () => void;
  onQuit: () => void;
}

export function buildTrayContextMenu(opts: BuildTrayMenuOpts): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: "打开 Memento", click: () => opts.showWindow() },
    opts.butlerItem,
    opts.snapshotItem,
    ...opts.navItems
      .filter((item) => item.inTray)
      .map((item) => ({
        label: item.label,
        click: () => void opts.navigateApp(item.path),
      })),
    { type: "separator" },
    { label: daemonModeLabel(opts.daemonMode), enabled: false },
    { label: "本机采集", click: () => void opts.navigateApp("/collector") },
    {
      label: "立即同步画像和技能",
      enabled: opts.daemonMode === "running" || opts.daemonMode === "external",
      click: () => opts.syncProfile(),
    },
    { type: "separator" },
    { label: opts.onLocal ? "当前：单机模式（本机）" : "当前：服务端模式", enabled: false },
    ...(opts.onLocal ? [opts.mobileConnectItem] : []),
    ...(opts.embeddedAvailable && !opts.onLocal && !opts.managedLocked
      ? [
          {
            label: "切换到单机模式（本机运行）",
            click: () => opts.switchToStandalone(),
          },
        ]
      : []),
    opts.switchServerItem,
    ...(process.platform !== "linux"
      ? [
          {
            label: "开机自动启动",
            type: "checkbox" as const,
            checked: opts.openAtLogin,
            click: (item: Electron.MenuItem) => {
              opts.setOpenAtLogin(item.checked);
            },
          },
        ]
      : []),
    ...(opts.pendingUpdate
      ? [{ label: `立即重启并更新到 ${opts.pendingUpdate.version}`, click: () => void opts.pendingUpdate?.install() }]
      : []),
    { label: "检查更新", enabled: opts.packaged, click: () => opts.checkForUpdates() },
    { type: "separator" },
    {
      label: "退出 Memento",
      click: () => opts.onQuit(),
    },
  ]);
}
