import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

/**
 * What the web app can reach on the desktop: the local daemon's status, logs
 * and actions, and a few app settings. Exposed as window.mementoDesktop.
 */
const subscribe = (channel: string) => (cb: (payload: unknown) => void) => {
  const listener = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
};

const nativeGlass = process.argv.includes("--memento-native-glass");

contextBridge.exposeInMainWorld("mementoDesktop", {
  isDesktop: true,
  platform: process.platform,
  nativeGlass,
  info: () => ipcRenderer.invoke("app:info"),
  setOpenAtLogin: (on: boolean) => ipcRenderer.invoke("app:set-open-at-login", on),
  setTheme: (theme: "light" | "dark" | "system", skin?: "aurora" | "arc" | "baseline") =>
    skin !== undefined ? ipcRenderer.invoke("app:set-theme", theme, skin) : ipcRenderer.invoke("app:set-theme", theme),
  setSkin: (skin: "aurora" | "arc" | "baseline") => ipcRenderer.invoke("app:set-skin", skin),
  setGlass: (on: boolean) => ipcRenderer.invoke("app:set-glass", on),
  setOverlayDark: (active: boolean) => ipcRenderer.invoke("app:set-overlay-dark", active === true),
  popupMenu: (items: unknown[], pos?: { x: number; y: number }) => ipcRenderer.invoke("app:popup-menu", items, pos),
  checkForUpdates: () => ipcRenderer.invoke("app:check-updates"),
  onUpdateProgress: subscribe("app:update-progress"),
  captureSnapshot: () => ipcRenderer.invoke("desktop:capture-snapshot"),
  consumePendingSnapshot: () => ipcRenderer.invoke("desktop:consume-pending-snapshot"),
  notify: (options: { title: string; body: string; url?: string }) =>
    ipcRenderer.invoke("app:notify", options),
  reportSseState: (connected: boolean) => ipcRenderer.send("desktop:sse-state", connected === true),
  forwardNotification: (payload: Record<string, unknown>) =>
    ipcRenderer.send("desktop:forward-notification", payload),
  openExternal: (url: string) => ipcRenderer.invoke("shell:open-external", url),
  openPath: (path: string) => ipcRenderer.invoke("shell:open-path", path),
  showItemInFolder: (path: string) => ipcRenderer.invoke("shell:show-item-in-folder", path),
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke("dialog:pick-directory", defaultPath),
  readFile: (path: string) => ipcRenderer.invoke("fs:read-file", path),
  fetchText: (url: string) => ipcRenderer.invoke("net:fetch-text", url),
  share: {
    canSystemShareMenu: process.platform === "darwin",
    copyFileForWeChat: (options: { localPath?: string; url?: string; filename?: string; openWeChat?: boolean }) =>
      ipcRenderer.invoke("share:copy-file-for-wechat", options),
    copyTextForWeChat: (options: { title?: string; url?: string; text?: string; openWeChat?: boolean }) =>
      ipcRenderer.invoke("share:copy-text-for-wechat", options),
    ...(process.platform === "darwin"
      ? {
          openSystemShareMenu: (options: { localPath?: string; url?: string; filename?: string }) =>
            ipcRenderer.invoke("share:open-system-menu", options),
          openSystemShareLink: (options: { title?: string; url?: string; text?: string }) =>
            ipcRenderer.invoke("share:open-system-link", options),
        }
      : {}),
    startFileDrag: (localPath: string) => ipcRenderer.send("share:start-drag", localPath),
  },
  // Each segment encoded, so "#" and "?" in a file name stay part of it
  toMediaUrl: (path: string) => `memento-media://local${path.startsWith("/") ? "" : "/"}${path.split("/").map(encodeURIComponent).join("/")}`,
  // memento-media:// URLs take ?remote=<server relay URL> and fetch from there when the file isn't on this computer
  mediaFallback: true,
  server: {
    get: () => ipcRenderer.invoke("server:get"),
    set: (options: { url: string; resetAuth?: boolean }) =>
      ipcRenderer.invoke("server:set", {
        url: options?.url,
        resetAuth: options?.resetAuth,
      }),
    test: (url: string) => ipcRenderer.invoke("server:test", url),
    onOpenSwitch: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on("server:open-switch", listener);
      return () => {
        ipcRenderer.removeListener("server:open-switch", listener);
      };
    },
  },
  // 单机模式: zero-Docker embedded server or Docker personal server, plus bidirectional data migration
  localServer: {
    status: () => ipcRenderer.invoke("local-server:status"),
    start: () => ipcRenderer.invoke("local-server:start"),
    stop: () => ipcRenderer.invoke("local-server:stop"),
    migrate: (options: { direction: "to-remote" | "to-local"; remoteUrl: string; remoteEmail?: string; remotePassword?: string; remoteToken?: string }) =>
      ipcRenderer.invoke("local-server:migrate", options),
    bootRetry: () => ipcRenderer.invoke("boot:retry"),
    bootUseCloud: (url?: string) => ipcRenderer.invoke("boot:use-cloud", url),
    offlineRetry: () => ipcRenderer.invoke("offline:retry"),
    offlineUseStandalone: () => ipcRenderer.invoke("offline:use-standalone"),
    offlineSwitchServer: (url: string) => ipcRenderer.invoke("offline:switch-server", url),
    onProgress: subscribe("local-server:progress"),
  },
  // 单机模式手机连接：局域网直连 + Tailscale Serve + 无状态 HTTPS 盲隧道
  mobileConnect: {
    status: () => ipcRenderer.invoke("mobile-connect:status"),
    update: (patch: { enabled?: boolean; lanEnabled?: boolean; relayEnabled?: boolean; relayServerUrl?: string }) =>
      ipcRenderer.invoke("mobile-connect:update", patch),
    createPair: () => ipcRenderer.invoke("mobile-connect:create-pair"),
    enableTailscale: () => ipcRenderer.invoke("mobile-connect:enable-tailscale"),
    onOpen: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on("mobile-connect:open", listener);
      return () => {
        ipcRenderer.removeListener("mobile-connect:open", listener);
      };
    },
  },
  auth: {
    signedIn: (collectorToken?: string) => ipcRenderer.invoke("auth:signed-in", collectorToken),
  },
  daemon: {
    status: () => ipcRenderer.invoke("daemon:status"),
    logs: () => ipcRenderer.invoke("daemon:logs"),
    action: (name: "resync" | "rediscover" | "sync-profile") => ipcRenderer.invoke("daemon:action", name),
    onStatus: subscribe("daemon:status-event"),
    onLog: subscribe("daemon:log-event"),
    onMode: subscribe("daemon:mode-event"),
  },
});

ipcRenderer.on("server:open-switch", () => {
  window.dispatchEvent(new CustomEvent("memento:open-server-switch"));
});
ipcRenderer.on("mobile-connect:open", () => {
  window.dispatchEvent(new CustomEvent("memento:open-mobile-connect"));
});
const RECENT_SNAPSHOT_ID_TTL_MS = 30_000;
const dispatchedSnapshotIds = new Map<string, number>();

function dispatchDesktopSnapshot(payload: unknown): void {
  const rec = payload && typeof payload === "object" ? (payload as { id?: unknown; dataUrl?: unknown }) : null;
  if (!rec || typeof rec.dataUrl !== "string" || !rec.dataUrl) return;
  const now = Date.now();
  for (const [id, ts] of dispatchedSnapshotIds) {
    if (now - ts > RECENT_SNAPSHOT_ID_TTL_MS) dispatchedSnapshotIds.delete(id);
  }
  if (typeof rec.id === "string" && rec.id) {
    if (dispatchedSnapshotIds.has(rec.id)) return;
    dispatchedSnapshotIds.set(rec.id, now);
  }
  window.dispatchEvent(new CustomEvent("memento:attach-snapshot", { detail: payload }));
}

ipcRenderer.on("desktop:snapshot", (_e, payload: unknown) => {
  dispatchDesktopSnapshot(payload);
});
