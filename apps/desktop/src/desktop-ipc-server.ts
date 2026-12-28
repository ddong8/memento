import { extractApiErrorMessage } from "@memento/core";
import { app, BrowserWindow, ipcMain, net, shell } from "electron";
import { join, sep } from "node:path";
import { managedPolicy, type CollectorConfig, type ManagedPolicy } from "@memento/daemon";
import type { DaemonHost, DaemonMode } from "./daemon-host";
import { exchangeCollectorTokenForJwt, loginWithPasswordForJwt } from "./desktop-auth";
import { daemonModeLabel } from "./desktop-menus";
import { popupNativeActionMenu, runsWhenOpened, type DesktopSnapshotPayload } from "./desktop-shell-actions";
import { NATIVE_GLASS_SUPPORTED } from "./desktop-window-chrome";
import { migrateServerData, type MigrationResult } from "./embedded-server";
import { isBundledStaticPage, isSameLocalOrigin, shouldPromptNativeServerSwitchConfirm, validateSwitchServerUrl } from "./helpers";
import { guardLocalFileAccess } from "./local-file-guard";
import type { LocalServer } from "./local-server";
import type { MobileConnectManager, MobileConnectUpdate } from "./mobile-connect";
import { normalizeServerProfileKey, type ServerProfileStore } from "./server-profiles";
import { buildServerHealthUrl, fetchWithSafeRedirects, validateRemoteUrl, type DnsLookupFn, type SafeFetchLike } from "./url-safety";

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export type IpcHandleRegistrar = (
  channel: string,
  fn: (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown,
) => void;

export interface DaemonIpcDeps {
  daemon: DaemonHost;
  getWindow: () => BrowserWindow | undefined;
  refreshTray: () => void;
}

export function registerDaemonIpc(handle: IpcHandleRegistrar, deps: DaemonIpcDeps): void {
  handle("daemon:status", async () => {
    const base = { mode: deps.daemon.mode, label: daemonModeLabel(deps.daemon.mode) };
    try {
      return { ...base, status: await deps.daemon.call("GET", "/status") };
    } catch {
      return { ...base, status: null };
    }
  });
  handle("daemon:logs", async () => {
    try {
      return ((await deps.daemon.call("GET", "/logs")) as { logs: string[] }).logs;
    } catch {
      return [...deps.daemon.recentLogs];
    }
  });
  handle("daemon:action", async (_e, action: unknown) => {
    const paths: Record<string, string> = { resync: "/resync", rediscover: "/rediscover", "sync-profile": "/sync-profile" };
    const path = typeof action === "string" ? paths[action] : undefined;
    if (!path) throw new Error("unknown action");
    return deps.daemon.call("POST", path);
  });

  const forward = (channel: string) => (payload: unknown) => {
    const w = deps.getWindow();
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  };
  const forwardIfVisible = (channel: string) => (payload: unknown) => {
    const w = deps.getWindow();
    if (w && !w.isDestroyed() && w.isVisible() && !w.isMinimized()) {
      w.webContents.send(channel, payload);
    }
  };
  deps.daemon.on("status", forward("daemon:status-event"));
  // Skip live log IPC churn while hidden/minimized; DaemonHost keeps recentLogs intact so /collector reads full history via daemon:logs.
  deps.daemon.on("log", forwardIfVisible("daemon:log-event"));
  deps.daemon.on("mode", (mode: DaemonMode) => {
    deps.refreshTray();
    forward("daemon:mode-event")({ mode, label: daemonModeLabel(mode) });
  });
}

export interface AppMiscIpcDeps {
  baseDir: string;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  getOpenAtLogin: () => boolean;
  setOpenAtLogin: (open: boolean) => boolean;
  isGlassEnabled: () => boolean;
  applyWindowMaterial: () => void;
  setOverlayDark?: (active: boolean) => boolean;
  checkForUpdates: (manual: boolean) => Promise<void>;
  captureSnapshot: () => Promise<{ ok: boolean; title?: string; error?: string }>;
  consumePendingSnapshot?: () => DesktopSnapshotPayload | null;
  showNotification: (title: string, body: string, targetUrl?: string) => void;
}

export function registerAppMiscIpc(handle: IpcHandleRegistrar, deps: AppMiscIpcDeps): void {
  handle("app:info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    openAtLogin: deps.getOpenAtLogin(),
    packaged: app.isPackaged,
    nativeGlass: NATIVE_GLASS_SUPPORTED,
    glassEnabled: deps.isGlassEnabled(),
    // How AI tools start the bundled MCP server: this app's binary as Node.
    mcp: {
      command: process.execPath,
      args: [join(deps.baseDir, "mcp.mjs").replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    },
  }));
  handle("app:set-glass", async (_e, enabled: unknown) => {
    const next = enabled !== false;
    if (next === deps.isGlassEnabled()) {
      return { enabled: next, nativeGlass: NATIVE_GLASS_SUPPORTED };
    }
    const updated = { ...deps.getConfig(), glassEnabled: next };
    deps.setConfig(updated);
    deps.applyWindowMaterial();
    await deps.saveConfig(updated).catch(() => {});
    return { enabled: next, nativeGlass: NATIVE_GLASS_SUPPORTED };
  });
  handle("app:set-overlay-dark", (_e, active: unknown) => {
    const next = active === true;
    return deps.setOverlayDark ? deps.setOverlayDark(next) : next;
  });
  // The page's action menus as the system's own menu (macOS / Windows look, keyboard, accessibility):
  // resolves with the chosen item's id, null when the menu closed without one.
  handle("app:popup-menu", (e, rawItems: unknown, rawPos: unknown) => popupNativeActionMenu(e, rawItems, rawPos));
  handle("app:set-open-at-login", (_e, on: unknown) => deps.setOpenAtLogin(on === true));
  handle("app:check-updates", () => deps.checkForUpdates(true));
  handle("desktop:capture-snapshot", () => deps.captureSnapshot());
  handle("desktop:consume-pending-snapshot", () => (deps.consumePendingSnapshot ? deps.consumePendingSnapshot() : null));
  handle("app:notify", (_e, options: unknown) => {
    const opt = options as { title?: string; body?: string; url?: string } | undefined;
    if (opt?.title) {
      deps.showNotification(opt.title, opt.body || "", opt.url);
      return true;
    }
    return false;
  });
}

export interface ServerAndLocalIpcDeps {
  getConfig: () => CollectorConfig;
  defaultServerUrl: () => string;
  getWindow: () => BrowserWindow | undefined;
  showAppMessageBox: (
    options: Electron.MessageBoxOptions,
    parentWindow?: BrowserWindow | null,
  ) => Promise<Electron.MessageBoxReturnValue>;
  switchServer: (cleanUrl: string, resetAuth: boolean) => Promise<void>;
  localServer: LocalServer;
  mobileConnect: MobileConnectManager;
  getWebToken: () => Promise<string | null>;
}

export async function testMementoServerConnection(
  url: unknown,
  deps: { fetchImpl?: SafeFetchLike; dnsLookup?: DnsLookupFn; timeoutMs?: number } = {},
): Promise<{ ok: boolean; latencyMs: number; status?: number; error?: string }> {
  if (typeof url !== "string") return { ok: false, latencyMs: 0, error: "无效的 URL" };
  const start = Date.now();
  const checked = await validateRemoteUrl(url, {
    mode: "allow-private-server",
    dnsLookup: deps.dnsLookup,
  });
  if (!checked.ok) {
    return { ok: false, latencyMs: Date.now() - start, error: checked.error };
  }

  const healthUrl = buildServerHealthUrl(checked.url);
  const fetchImpl: SafeFetchLike = deps.fetchImpl ?? ((u, init) => net.fetch(u, init));
  try {
    // A memento server answers /health with {"status":"ok"}; any other site, or one that is down, doesn't.
    const fetched = await fetchWithSafeRedirects(
      healthUrl,
      fetchImpl,
      { signal: AbortSignal.timeout(deps.timeoutMs ?? 5000) },
      {
        mode: "allow-private-server",
        dnsLookup: deps.dnsLookup,
        maxRedirects: 3,
      },
    );
    const latencyMs = Date.now() - start;
    if (!fetched.ok) {
      return { ok: false, latencyMs, error: fetched.error };
    }
    const res = fetched.response;
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    if (res.ok && body?.status === "ok") return { ok: true, latencyMs, status: res.status };
    const fallbackErr = res.ok ? "不是 memento 服务器" : `HTTP ${res.status}`;
    return { ok: false, latencyMs, status: res.status, error: extractApiErrorMessage(body, fallbackErr) };
  } catch (err: unknown) {
    const latencyMs = Date.now() - start;
    const errorMsg = err instanceof Error ? err.message : "连接失败或超时";
    return { ok: false, latencyMs, error: errorMsg };
  }
}

export async function handleRendererServerSet(
  options: unknown,
  deps: {
    managedServerUrl?: string;
    confirmSwitch: (ask: Electron.MessageBoxOptions) => Promise<{ response: number }>;
    switchServer: (cleanUrl: string, resetAuth: boolean) => Promise<void>;
  },
): Promise<{ ok: boolean; error?: string }> {
  const opt = (options && typeof options === "object" ? options : {}) as {
    url?: unknown;
    resetAuth?: unknown;
  };
  const checked = validateSwitchServerUrl(opt.url, deps.managedServerUrl);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  const cleanUrl = checked.url;
  const resetAuth = opt.resetAuth !== false;

  // Renderer-originated server:set ALWAYS requires native confirmation from the main process;
  // any renderer-supplied confirmed/skipConfirm flags are intentionally ignored.
  if (shouldPromptNativeServerSwitchConfirm({ resetAuth, source: "renderer" })) {
    const ask: Electron.MessageBoxOptions = {
      type: "question",
      buttons: ["切换", "取消"],
      defaultId: 1,
      cancelId: 1,
      message: `切换到 ${cleanUrl}？`,
      detail: resetAuth
        ? "切换后需要在新服务器上重新登录，这台设备也会改为连接新服务器。"
        : "将保留当前登录：登录凭据会发给新服务器。只有新地址是同一台服务器的另一个地址时才应这样做。",
    };
    const { response } = await deps.confirmSwitch(ask);
    if (response !== 0) return { ok: false, error: "已取消切换" };
  }

  await deps.switchServer(cleanUrl, resetAuth);
  return { ok: true };
}

export function registerServerAndLocalIpc(handle: IpcHandleRegistrar, deps: ServerAndLocalIpcDeps): void {
  handle("server:get", () => {
    const cfg = deps.getConfig();
    return {
      current: cfg?.serverUrl || deps.defaultServerUrl(),
      webUrl: cfg?.webUrl,
      defaultUrl: deps.defaultServerUrl(),
      // The company's IT fixed the server: the page hides switching
      locked: !!managedPolicy().serverUrl,
    };
  });
  handle("server:test", async (_e, url: unknown) => testMementoServerConnection(url));
  handle("server:set", async (e, options: unknown) =>
    handleRendererServerSet(options, {
      managedServerUrl: managedPolicy().serverUrl,
      confirmSwitch: (ask) => {
        const parent = BrowserWindow.fromWebContents(e.sender) ?? deps.getWindow();
        return deps.showAppMessageBox(ask, parent);
      },
      switchServer: deps.switchServer,
    }),
  );

  // 单机模式: run a personal server on this computer (zero-Docker embedded or Docker compose)
  handle("local-server:status", () => deps.localServer.status());
  handle("local-server:start", async (e) => {
    const fixed = managedPolicy().serverUrl;
    if (fixed) return { ok: false, error: `这台电脑的管理员已指定服务器 ${fixed}，不能改用本机服务` };
    const parent = BrowserWindow.fromWebContents(e.sender) ?? deps.getWindow();
    const status = await deps.localServer.status();
    if (!status.installed) {
      // Asked here, natively: a script on the page can't start containers on its own
      const embedded = status.engine === "embedded";
      const ask = {
        type: "question" as const,
        buttons: ["在这台电脑上运行", "取消"],
        defaultId: 0,
        cancelId: 1,
        message: "在这台电脑上运行 Memento？",
        detail: embedded
          ? `将使用内置数据库和本机服务端（无需 Docker），数据存放在 ${status.dir}，只有本机能访问（${status.url}）。\n启动后切换到它，第一个注册的账号就是你，后续可随时迁往服务版。`
          : "会用 Docker 在本机启动一套只给你用的 Memento（数据库、对象存储、接口和网页），第一次要下载约 1.5 GB，占用约 1 GB 内存。\n" +
            `数据都存在这台电脑上，只有本机能打开（${status.url}）。启动后切换到它，第一个注册的账号就是你。`,
      };
      const { response } = await deps.showAppMessageBox(ask, parent);
      if (response !== 0) return { ok: false, code: "cancelled", error: "已取消" };
    }
    const sender = e.sender;
    const progress = (line: string) => {
      if (!sender.isDestroyed()) sender.send("local-server:progress", line);
    };
    const res = await deps.localServer.start(progress);
    if (res.ok && res.url && !isSameLocalOrigin(deps.getConfig()?.serverUrl, res.url)) {
      // A different server: its accounts aren't this one's, so sign in there afresh
      await deps.switchServer(res.url, true);
    }
    return res;
  });
  handle("local-server:stop", async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender) ?? deps.getWindow();
    const ask = {
      type: "question" as const,
      buttons: ["停止", "取消"],
      defaultId: 1,
      cancelId: 1,
      message: "停止这台电脑上的 Memento 服务？",
      detail: "数据保留，下次点「在这台电脑上运行」会接着用。停止期间连着它的网页和设备会断开。",
    };
    const { response } = await deps.showAppMessageBox(ask, parent);
    if (response !== 0) return { ok: false, error: "已取消" };
    await deps.mobileConnect.stop().catch(() => {});
    return deps.localServer.stop();
  });

  // 单机模式连接手机：局域网直连 + Tailscale Serve + 无状态 HTTPS 盲隧道
  const standaloneTarget = () => trimTrailingSlashes(deps.localServer.url());
  const isUsingStandalone = () => isSameLocalOrigin(deps.getConfig()?.serverUrl, deps.localServer.url());
  handle("mobile-connect:status", () => deps.mobileConnect.status(isUsingStandalone(), standaloneTarget()));
  handle("mobile-connect:update", (_e, patch: unknown) => {
    const opt = (patch && typeof patch === "object" ? patch : {}) as MobileConnectUpdate;
    return deps.mobileConnect.update(opt, standaloneTarget());
  });
  handle("mobile-connect:enable-tailscale", () => deps.mobileConnect.enableTailscale(standaloneTarget()));
  handle("mobile-connect:create-pair", async () => {
    const base = standaloneTarget();
    if (!isUsingStandalone()) {
      return { ok: false, error: "请先切换到单机模式后再生成手机配对码" };
    }
    let jwt = await deps.getWebToken();
    const cfg = deps.getConfig();
    if (!jwt && cfg.token) {
      jwt = await exchangeCollectorTokenForJwt(base, cfg.token, 8_000);
    }
    if (!jwt) {
      return { ok: false, error: "请先在当前窗口登录本机单机账号，然后再点击连接手机" };
    }
    return deps.mobileConnect.createPairing(base, jwt);
  });
}

export interface RecoveryIpcDeps {
  staticDir: string;
  getConfig: () => CollectorConfig;
  defaultServerUrl: () => string;
  localServer: LocalServer;
  switchServer: (cleanUrl: string, resetAuth: boolean) => Promise<void>;
  loadBootingPage: (extraQuery?: Record<string, string>) => Promise<void>;
  bootEmbeddedAndLoad: () => Promise<void>;
  loadApp: () => Promise<void>;
}

/** Registers boot/offline recovery IPC channels (excluding `offline:use-standalone` which stays anchored in main.ts). */
export function registerRecoveryIpc(deps: RecoveryIpcDeps): void {
  ipcMain.handle("boot:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, deps.staticDir)) return { ok: false };
    void deps.bootEmbeddedAndLoad();
    return { ok: true };
  });
  ipcMain.handle("boot:use-cloud", async (e, rawUrl: unknown) => {
    if (!isBundledStaticPage(e.senderFrame?.url, deps.staticDir)) return { ok: false, error: "not allowed" };
    if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
      const checked = validateSwitchServerUrl(rawUrl, managedPolicy().serverUrl);
      if (!checked.ok) return { ok: false, error: checked.error };
      await deps.switchServer(checked.url, true);
      return { ok: true };
    }
    await deps.switchServer(deps.defaultServerUrl(), true);
    return { ok: true };
  });
  ipcMain.handle("offline:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, deps.staticDir)) return { ok: false };
    if (deps.localServer.embedded.isAvailable() && isSameLocalOrigin(deps.getConfig()?.serverUrl, deps.localServer.embedded.url())) {
      await deps.loadBootingPage({ mode: "standalone" });
      void deps.bootEmbeddedAndLoad();
      return { ok: true };
    }
    await deps.loadApp();
    return { ok: true };
  });
  ipcMain.handle("offline:switch-server", async (e, rawUrl: unknown) => {
    if (!isBundledStaticPage(e.senderFrame?.url, deps.staticDir)) return { ok: false, error: "not allowed" };
    const checked = validateSwitchServerUrl(rawUrl, managedPolicy().serverUrl);
    if (!checked.ok) return { ok: false, error: checked.error };
    await deps.switchServer(checked.url, true);
    return { ok: true };
  });
}

export interface ParsedMigrationRequest {
  ok: true;
  direction: "to-remote" | "to-local";
  remoteBase: string;
  remoteEmail?: string;
  remotePassword?: string;
  remoteToken?: string;
}

export function parseMigrationRequest(raw: unknown): ParsedMigrationRequest | { ok: false; error: string } {
  const opt = (raw && typeof raw === "object" ? raw : {}) as {
    direction?: "to-remote" | "to-local";
    remoteUrl?: string;
    remoteEmail?: string;
    remotePassword?: string;
    remoteToken?: string;
  };
  const direction = opt.direction === "to-local" ? "to-local" : "to-remote";
  const remoteBase = trimTrailingSlashes(String(opt.remoteUrl || "").trim());
  if (!remoteBase) return { ok: false, error: "请填写服务版地址" };
  return {
    ok: true,
    direction,
    remoteBase,
    remoteEmail: opt.remoteEmail,
    remotePassword: opt.remotePassword,
    remoteToken: opt.remoteToken,
  };
}

export async function dispatchServerMigration(opts: {
  direction: "to-remote" | "to-local";
  localBase: string;
  remoteBase: string;
  localToken: string | null;
  remoteToken: string | null;
  onProgress: (line: string) => void;
  migrateFn?: typeof migrateServerData;
}): Promise<MigrationResult> {
  const runMigrate = opts.migrateFn ?? migrateServerData;
  if (opts.direction === "to-remote") {
    if (!opts.localToken) return { ok: false, error: "请先在当前窗口登录本机单机账号，或输入本机登录邮箱密码" };
    if (!opts.remoteToken) return { ok: false, error: "目标服务版登录失败，请检查邮箱密码或先在目标服务器注册账号" };
    return runMigrate({
      fromUrl: opts.localBase,
      fromToken: opts.localToken,
      toUrl: opts.remoteBase,
      toToken: opts.remoteToken,
      onProgress: opts.onProgress,
    });
  }
  if (!opts.remoteToken) return { ok: false, error: "源服务版登录失败，请检查邮箱密码或先切换到源服务版登录" };
  if (!opts.localToken) return { ok: false, error: "请先在单机模式下注册本机账号后再迁入数据" };
  return runMigrate({
    fromUrl: opts.remoteBase,
    fromToken: opts.remoteToken,
    toUrl: opts.localBase,
    toToken: opts.localToken,
    onProgress: opts.onProgress,
  });
}

export interface ExecuteLocalServerMigrationDeps {
  localServer: Pick<LocalServer, "url" | "healthy" | "start" | "collectorToken">;
  getConfig: () => CollectorConfig | undefined;
  getWebToken: () => Promise<string | null>;
  serverProfiles: Pick<ServerProfileStore, "get">;
  onProgress: (line: string) => void;
  /** Managed IT server URL lock (defaults to `managedPolicy().serverUrl`). */
  managedServerUrl?: string;
  /** Native main-process confirmation prompt displaying source and target origins before migrating. */
  confirmMigration: (options: Electron.MessageBoxOptions) => Promise<{ response: number }>;
  dnsLookup?: DnsLookupFn;
  exchangeFn?: (base: string, token?: string | null) => Promise<string | null>;
  loginFn?: (base: string, email?: string, password?: string) => Promise<string | null>;
  migrateFn?: typeof migrateServerData;
}

/**
 * Full `local-server:migrate` orchestration: enforces MDM `managedPolicy().serverUrl` lock,
 * validates `remoteUrl` against SSRF (`allow-private-server`), prompts a native confirmation
 * showing exact source & target origins, auto-starts local server for `to-local` when down,
 * resolves local/remote JWTs, and dispatches bidirectional migration.
 */
export async function executeLocalServerMigration(
  raw: unknown,
  deps: ExecuteLocalServerMigrationDeps,
): Promise<MigrationResult> {
  const parsed = parseMigrationRequest(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const { direction, remoteBase: rawRemoteBase, remoteEmail, remotePassword, remoteToken: presetRemote } = parsed;

  const checkedRemote = await validateRemoteUrl(rawRemoteBase, {
    mode: "allow-private-server",
    dnsLookup: deps.dnsLookup,
  });
  if (!checkedRemote.ok) {
    return { ok: false, error: checkedRemote.error };
  }
  const remoteBase = trimTrailingSlashes(checkedRemote.normalizedUrl);
  let localBase = trimTrailingSlashes(deps.localServer.url());

  const lockedServerRaw = (
    deps.managedServerUrl !== undefined ? deps.managedServerUrl : managedPolicy().serverUrl
  )?.trim();
  const lockedServer = lockedServerRaw ? trimTrailingSlashes(lockedServerRaw) : undefined;
  if (lockedServer) {
    const lockedOrigin = normalizeServerProfileKey(lockedServer);
    const remoteOriginKey = normalizeServerProfileKey(remoteBase);
    const localOriginKey = normalizeServerProfileKey(localBase);
    if (remoteOriginKey !== lockedOrigin || localOriginKey !== lockedOrigin) {
      return {
        ok: false,
        error: `这台电脑的管理员已指定服务器 ${lockedServer}，禁止跨源数据迁移`,
      };
    }
  }

  const remoteOriginDisplay = checkedRemote.url.origin;
  let localOriginDisplay = localBase;
  try {
    localOriginDisplay = new URL(localBase).origin;
  } catch {
    localOriginDisplay = localBase;
  }
  const sourceOrigin = direction === "to-remote" ? localOriginDisplay : remoteOriginDisplay;
  const targetOrigin = direction === "to-remote" ? remoteOriginDisplay : localOriginDisplay;

  if (typeof deps.confirmMigration !== "function") {
    return { ok: false, error: "缺少迁移确认对话框" };
  }
  const ask: Electron.MessageBoxOptions = {
    type: "question",
    buttons: ["开始迁移", "取消"],
    defaultId: 1,
    cancelId: 1,
    message: direction === "to-remote" ? "确认将本机数据迁移到远程服务器？" : "确认从远程服务器迁入数据到本机？",
    detail: `源服务器：${sourceOrigin}\n目标服务器：${targetOrigin}\n\n将导出源服务器账号数据（并保留本地备份）后导入目标服务器。请确认源与目标地址无误后再继续。`,
  };
  const { response } = await deps.confirmMigration(ask);
  if (response !== 0) {
    return { ok: false, error: "已取消数据迁移" };
  }

  if (direction === "to-local" && !(await deps.localServer.healthy(localBase))) {
    deps.onProgress("本机单机服务未启动，正在自动启动…");
    const started = await deps.localServer.start(deps.onProgress);
    if (!started.ok) return { ok: false, error: started.error || "无法自动启动本机单机服务" };
    localBase = trimTrailingSlashes(started.url || deps.localServer.url());
  }

  const currentUrl = trimTrailingSlashes(deps.getConfig()?.serverUrl || "");
  const currentJwt = await deps.getWebToken();
  const exchange =
    deps.exchangeFn ??
    ((base: string, tok?: string | null) => exchangeCollectorTokenForJwt(base, tok, 10_000, "/api/auth/token-exchange"));
  const login = deps.loginFn ?? loginWithPasswordForJwt;

  const onLocal = normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(localBase);
  const localToken =
    (onLocal ? currentJwt : null) ||
    (await exchange(localBase, deps.serverProfiles.get(localBase)?.token)) ||
    (await exchange(localBase, deps.localServer.collectorToken())) ||
    (await login(localBase, remoteEmail, remotePassword));
  const remoteToken =
    presetRemote ||
    (!onLocal && normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(remoteBase) ? currentJwt : null) ||
    (await exchange(remoteBase, deps.serverProfiles.get(remoteBase)?.token)) ||
    (await login(remoteBase, remoteEmail, remotePassword));

  return dispatchServerMigration({
    direction,
    localBase,
    remoteBase,
    localToken,
    remoteToken,
    onProgress: deps.onProgress,
    migrateFn: deps.migrateFn,
  });
}

export async function ensureEmbeddedServerForSwitch(opts: {
  cleanUrl: string;
  switchingToEmbedded: boolean;
  localServer: LocalServer;
  mobileConnect: MobileConnectManager;
  daemon: DaemonHost;
  getWindow: () => BrowserWindow | undefined;
}): Promise<string> {
  let targetUrl = opts.cleanUrl;
  if (opts.switchingToEmbedded) {
    if (opts.localServer.embedded.isAvailable() && !(await opts.localServer.embedded.healthy(opts.cleanUrl))) {
      const started = await opts.localServer.embedded.start((line) => {
        opts.daemon.log(`[embedded] ${line}`);
        const w = opts.getWindow();
        if (w && !w.isDestroyed()) w.webContents.send("local-server:progress", line);
      });
      if (started.ok && started.url) targetUrl = started.url;
    }
    void opts.mobileConnect.startIfEnabled(targetUrl).catch(() => {});
  } else {
    void opts.mobileConnect.stop().catch(() => {});
  }
  return targetUrl;
}

export async function openGuardedLocalPath(
  filePath: unknown,
  deps: {
    policy?: ManagedPolicy;
    platform?: NodeJS.Platform;
    runsWhenOpenedFn?: (p: string) => Promise<boolean>;
    openPathFn?: (p: string) => Promise<string>;
    showItemInFolderFn?: (p: string) => void;
  } = {},
): Promise<string> {
  const guarded = guardLocalFileAccess(filePath, {
    requireFile: false,
    policy: deps.policy,
    platform: deps.platform,
  });
  if (!guarded.ok) {
    return guarded.error;
  }
  const checkRunnable = deps.runsWhenOpenedFn ?? runsWhenOpened;
  const showInFolder = deps.showItemInFolderFn ?? ((p: string) => shell.showItemInFolder(p));
  const openPath = deps.openPathFn ?? ((p: string) => shell.openPath(p));

  // Check both the original path and the realpath target so a benignly named symlink
  // (e.g. readme.txt -> evil.command) can never bypass executable-file protection.
  if ((await checkRunnable(guarded.normalizedPath)) || (await checkRunnable(guarded.realPath))) {
    showInFolder(guarded.realPath);
    return "这是可执行文件，打开即会运行，已改为在文件夹中显示";
  }
  return openPath(guarded.realPath);
}

export function showGuardedItemInFolder(
  filePath: unknown,
  deps: {
    policy?: ManagedPolicy;
    platform?: NodeJS.Platform;
    showItemInFolderFn?: (p: string) => void;
  } = {},
): boolean {
  const guarded = guardLocalFileAccess(filePath, {
    requireFile: false,
    policy: deps.policy,
    platform: deps.platform,
  });
  if (!guarded.ok) return false;
  const showInFolder = deps.showItemInFolderFn ?? ((p: string) => shell.showItemInFolder(p));
  showInFolder(guarded.realPath);
  return true;
}

export function registerShellAuxIpc(handle: IpcHandleRegistrar): void {
  handle("shell:open-path", async (_e, filePath: unknown) => openGuardedLocalPath(filePath));
  handle("shell:show-item-in-folder", (_e, filePath: unknown) => {
    showGuardedItemInFolder(filePath);
  });
}
