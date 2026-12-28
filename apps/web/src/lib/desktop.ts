/** How collection is going (packages/daemon/src/watcher.ts CollectStats); null before v1.0.95. */
export interface CollectStats {
  files: number;
  queued: number;
  urgent: number;
  failing: number;
  backoff_until: string | null;
  uploads: number;
  bytes: number;
  conflicts: number;
  reconciled: number;
  resent: number;
  last_upload_at: string | null;
  last_reconcile_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  started_at: string;
}

/** What the Memento desktop app exposes to the web UI (apps/desktop/src/preload.ts). */
interface DaemonStatus {
  running: boolean;
  online: boolean;
  deviceName: string;
  deviceId: string;
  serverUrl: string;
  tools: Record<string, { root?: string; projects?: { name: string; path: string }[] } & Record<string, unknown>>;
  runningTasks: string[];
  startedAt: string | null;
  collect?: CollectStats | null;
}

export interface DaemonState {
  mode: "starting" | "running" | "external" | "stopped" | "no-token" | "crashed";
  label: string;
  status: DaemonStatus | null;
}

export interface DesktopInfo {
  version: string;
  platform: string;
  openAtLogin: boolean;
  packaged: boolean;
  nativeGlass?: boolean;
  glassEnabled?: boolean;
  /** How AI tools start the MCP server bundled with the app. */
  mcp?: { command: string; args: string[]; env: Record<string, string> };
}

/** Ready-to-paste MCP setup for the common AI tools. */
export function mcpSnippets(mcp: NonNullable<DesktopInfo["mcp"]>): {
  claude: string;
  codex: string;
  json: string;
  claudeDesktop: string;
  geminiCli: string;
} {
  const q = (v: string) => JSON.stringify(v);
  const envFlags = Object.entries(mcp.env).map(([k, v]) => `-e ${k}=${v}`).join(" ");
  const mcpServer = { command: mcp.command, args: mcp.args, env: mcp.env };
  const json = JSON.stringify({ mcpServers: { "memento-memory": mcpServer } }, null, 2);
  return {
    claude: `claude mcp add memento-memory -s user ${envFlags} -- ${[mcp.command, ...mcp.args].map(q).join(" ")}`,
    codex: [
      "[mcp_servers.memento-memory]",
      `command = ${q(mcp.command)}`,
      `args = [${mcp.args.map(q).join(", ")}]`,
      `env = { ${Object.entries(mcp.env).map(([k, v]) => `${k} = ${q(v)}`).join(", ")} }`,
    ].join("\n"),
    json,
    claudeDesktop: json,
    geminiCli: json,
  };
}

export interface ServerInfo {
  current: string;
  webUrl?: string;
  defaultUrl: string;
  /** The company's IT fixed the server on this computer (managed policy): switching is refused */
  locked?: boolean;
}

export interface ServerTestResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: string;
}

/** 单机模式: a personal server on this computer (zero-Docker embedded or Docker, desktop src/local-server.ts). */
export interface LocalServerStatus {
  engine?: "embedded" | "docker";
  docker: "missing" | "stopped" | "ready";
  installed: boolean;
  running: boolean;
  url: string;
  dir: string;
}

export interface LocalServerResult {
  ok: boolean;
  url?: string;
  error?: string;
  code?: string;
}

export interface LocalServerMigrateResult {
  ok: boolean;
  backupPath?: string;
  counts?: Record<string, number>;
  warnings?: string[];
  error?: string;
}

export interface TailscaleServeInfo {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  serveUrl: string | null;
}

export interface MobileConnectStatus {
  isStandalone: boolean;
  enabled: boolean;
  lanEnabled: boolean;
  lanRunning: boolean;
  lanPort: number | null;
  lanUrls: string[];
  relayEnabled: boolean;
  relayServerUrl: string;
  relayState: "off" | "connecting" | "connected" | "error";
  relayApiUrl: string | null;
  relayError: string | null;
  tailscale: TailscaleServeInfo;
  deviceName: string;
}

export interface MobilePairResult {
  ok: boolean;
  pairUrl?: string;
  expiresIn?: number;
  status?: MobileConnectStatus;
  error?: string;
}

export interface DesktopUpdateProgress {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "error";
  version?: string;
  percent?: number;
  message?: string;
}

export interface MementoDesktop {
  isDesktop: true;
  /** Desktop 1.0.209+: synchronous process.platform ("darwin" | "win32" | "linux"). */
  platform?: string;
  /** v1.0.156+: true when macOS vibrancy or Windows 11 Mica native backdrop is supported by this window. */
  nativeGlass?: boolean;
  info(): Promise<DesktopInfo>;
  setOpenAtLogin(on: boolean): Promise<boolean>;
  /** v1.0.126+: what the system draws (title bar, scroll bars, menus) follows the page's light/dark. */
  setTheme?(theme: "light" | "dark" | "system", skin?: "aurora" | "arc" | "baseline"): Promise<string>;
  /** v1.0.236+: persist active skin (aurora/arc/baseline) so desktop launch & static pages never flash wrong chrome. */
  setSkin?(skin: "aurora" | "arc" | "baseline"): Promise<string>;
  /** v1.0.156+: toggle native window frosted glass material (macOS vibrancy / Windows 11 Mica). */
  setGlass?(on: boolean): Promise<{ enabled: boolean; nativeGlass: boolean }>;
  /** Sync native window chrome dark state when a fullscreen dark media overlay is active. */
  setOverlayDark?(active: boolean): Promise<boolean | void> | void;
  /** v1.0.128+: an action menu as the system's menu; the chosen item's id, null when closed without one. */
  popupMenu?(items: unknown[], pos?: { x: number; y: number }): Promise<string | null>;
  checkForUpdates(): Promise<void>;
  /** v1.0.212+: subscribe to live auto-updater status & download progress from main process. */
  onUpdateProgress?(cb: (progress: DesktopUpdateProgress) => void): () => void;
  notify?(options: { title: string; body: string; url?: string }): Promise<boolean>;
  /** Report renderer live SSE connection state so desktop main can pause its duplicate SSE stream. */
  reportSseState?(connected: boolean): void | Promise<void>;
  /** Forward an incoming SSE notification payload from renderer to desktop main for native OS popup. */
  forwardNotification?(payload: Record<string, unknown>): void | Promise<void>;
  openExternal?(url: string): Promise<void>;
  openPath?(path: string): Promise<string>;
  showItemInFolder?(path: string): Promise<void>;
  /** v1.0.192+: native OS folder picker so users can pick any project directory directly. */
  pickDirectory?(defaultPath?: string): Promise<string | null>;
  readFile?(path: string): Promise<{ content?: string; error?: string }>;
  /** Desktop 1.0.206+: copy genuine file or link to OS clipboard + activate WeChat, open macOS ShareMenu, or native drag-out to WeChat. */
  share?: {
    /** Desktop 1.0.209+: true only on macOS where Electron ShareMenu is natively supported. */
    canSystemShareMenu?: boolean;
    copyFileForWeChat(options: {
      localPath?: string | null;
      url?: string;
      filename?: string;
      openWeChat?: boolean;
    }): Promise<{ ok: boolean; filePath?: string; wechatOpened?: boolean; error?: string }>;
    copyTextForWeChat?(options: {
      title?: string;
      url?: string;
      text?: string;
      openWeChat?: boolean;
    }): Promise<{ ok: boolean; wechatOpened?: boolean; error?: string }>;
    openSystemShareMenu?(options: {
      localPath?: string | null;
      url?: string;
      filename?: string;
    }): Promise<{ ok: boolean; filePath?: string; unsupported?: boolean; error?: string }>;
    openSystemShareLink?(options: {
      title?: string;
      url?: string;
      text?: string;
    }): Promise<{ ok: boolean; unsupported?: boolean; error?: string }>;
    startFileDrag?(localPath: string): void;
  };
  toMediaUrl?(path: string): string;
  /** v1.0.103+: memento-media:// URLs take ?remote=<server relay URL>, used when the file isn't on this computer. */
  mediaFallback?: boolean;
  server?: {
    get(): Promise<ServerInfo>;
    set(options: { url: string; resetAuth?: boolean }): Promise<{ ok: boolean; error?: string }>;
    test(url: string): Promise<ServerTestResult>;
    onOpenSwitch?(cb: () => void): () => void;
  };
  /** Desktop 1.0.167+ */
  localServer?: {
    status: () => Promise<LocalServerStatus>;
    start: () => Promise<LocalServerResult>;
    stop: () => Promise<{ ok: boolean; error?: string }>;
    migrate?: (options: {
      direction: "to-remote" | "to-local";
      remoteUrl: string;
      remoteEmail?: string;
      remotePassword?: string;
      remoteToken?: string;
    }) => Promise<LocalServerMigrateResult>;
    onProgress: (cb: (line: unknown) => void) => () => void;
  };
  /** Desktop 1.0.173+: standalone mobile pairing (LAN direct + Tailscale Serve + stateless HTTPS blind relay) */
  mobileConnect?: {
    status: () => Promise<MobileConnectStatus>;
    update: (patch: { enabled?: boolean; lanEnabled?: boolean; relayEnabled?: boolean; relayServerUrl?: string }) => Promise<MobileConnectStatus>;
    createPair: () => Promise<MobilePairResult>;
    enableTailscale: () => Promise<{ ok: boolean; status: MobileConnectStatus; error?: string }>;
    onOpen?: (cb: () => void) => () => void;
  };
  /** Desktop 1.0.184+: notify Electron main immediately after login so the local daemon starts before /ask mounts. */
  auth?: {
    signedIn(collectorToken?: string): Promise<{ ok: boolean }>;
  };
  daemon: {
    status(): Promise<DaemonState>;
    logs(): Promise<string[]>;
    action(name: "resync" | "rediscover" | "sync-profile"): Promise<unknown>;
    onStatus(cb: (s: DaemonStatus) => void): () => void;
    onLog(cb: (line: string) => void): () => void;
    onMode(cb: (m: { mode: DaemonState["mode"]; label: string }) => void): () => void;
  };
}

/** The desktop bridge, or null in a plain browser. */
export function desktop(): MementoDesktop | null {
  if (typeof window === "undefined") return null;
  const d = window.mementoDesktop;
  return d?.isDesktop ? d : null;
}
