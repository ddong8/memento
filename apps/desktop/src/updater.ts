import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GITHUB_RELEASE_OWNER = "ddong8";
export const GITHUB_RELEASE_REPO = "memento";
export const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_RELEASE_OWNER}/${GITHUB_RELEASE_REPO}/releases/latest`;
export const DEFAULT_OFFICIAL_SERVER_URL = "https://mem.ihasy.com";
export const INSTALL_SHUTDOWN_TIMEOUT_MS = 8_000;

export interface UpdateReleaseNoteEntry {
  note?: string | null;
}

export interface DownloadedUpdateInfo {
  version: string;
  downloadedFile?: string;
  releaseNotes?: string | UpdateReleaseNoteEntry[] | null;
}

export type UpdateFeedOption =
  | { provider: "generic"; url: string }
  | { provider: "github"; owner: string; repo: string };

/** True when a URL points at the local loopback interface (standalone embedded/Docker server). */
export function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Resolve ordered update feeds for electron-updater.
 * When the desktop app is in standalone mode (127.0.0.1 / localhost), prefer the official server
 * update endpoint first (avoiding local server 404s) with GitHub Releases as a fallback.
 */
export function resolveUpdateFeeds(
  serverUrl: string | undefined,
  officialServerUrl: string = DEFAULT_OFFICIAL_SERVER_URL,
): UpdateFeedOption[] {
  const cleanServer = (serverUrl || "").trim().replace(/\/+$/, "");
  const cleanOfficial = (officialServerUrl || DEFAULT_OFFICIAL_SERVER_URL).trim().replace(/\/+$/, "");
  const feeds: UpdateFeedOption[] = [];

  if (cleanServer && !isLoopbackUrl(cleanServer)) {
    feeds.push({ provider: "generic", url: `${cleanServer}/api/system/update` });
  } else if (cleanOfficial && !isLoopbackUrl(cleanOfficial)) {
    feeds.push({ provider: "generic", url: `${cleanOfficial}/api/system/update` });
  } else {
    feeds.push({ provider: "generic", url: `${DEFAULT_OFFICIAL_SERVER_URL}/api/system/update` });
  }

  feeds.push({
    provider: "github",
    owner: GITHUB_RELEASE_OWNER,
    repo: GITHUB_RELEASE_REPO,
  });

  return feeds;
}

/**
 * Browser fallback download URL when auto-download fails.
 * Never sends standalone users to a non-existent http://127.0.0.1:8770/download page.
 */
export function resolveFallbackDownloadUrl(
  serverUrl: string | undefined,
  officialServerUrl?: string,
): string {
  const cleanServer = (serverUrl || "").trim().replace(/\/+$/, "");
  if (cleanServer && !isLoopbackUrl(cleanServer)) {
    return `${cleanServer}/download`;
  }
  const cleanOfficial = (officialServerUrl || "").trim().replace(/\/+$/, "");
  if (cleanOfficial && !isLoopbackUrl(cleanOfficial) && cleanOfficial !== DEFAULT_OFFICIAL_SERVER_URL) {
    return `${cleanOfficial}/download`;
  }
  return GITHUB_RELEASES_LATEST_URL;
}

/**
 * Generate the detached macOS swap-and-relaunch shell script.
 * Passes paths via AppleScript `on run argv` + `quoted form of` so quotes, spaces,
 * or shell metacharacters in app bundle paths can never break or inject commands.
 */
export function buildMacUpdaterScript(developerIdAuthority: string): string {
  return `#!/bin/sh
TARGET_PID="$1"
SRC_APP="$2"
TARGET_APP="$3"
TEMP_DIR="$4"

COUNT=0
while kill -0 "$TARGET_PID" 2>/dev/null; do
    sleep 0.5
    COUNT=$((COUNT + 1))
    if [ "$COUNT" -ge 20 ]; then
        kill -9 "$TARGET_PID" 2>/dev/null
        break
    fi
done
sleep 1

if [ -n "$SRC_APP" ] && [ -d "$SRC_APP" ] && [ -n "$TARGET_APP" ]; then
    PARENT_DIR=$(dirname "$TARGET_APP")
    if [ ! -w "$PARENT_DIR" ] || ( [ -e "$TARGET_APP" ] && [ ! -w "$TARGET_APP" ] ); then
        # Use osascript argv + quoted form of to avoid shell/AppleScript escaping vulnerabilities.
        osascript - "$SRC_APP" "$TARGET_APP" <<'APPLESCRIPT' 2>/dev/null &
on run argv
  set srcApp to item 1 of argv
  set targetApp to item 2 of argv
  set cmd to "rm -rf " & quoted form of targetApp & " && cp -R " & quoted form of srcApp & " " & quoted form of targetApp & " && xattr -cr " & quoted form of targetApp
  do shell script cmd with administrator privileges
end run
APPLESCRIPT
        OSA_PID=$!
        WAIT_COUNT=0
        while kill -0 "$OSA_PID" 2>/dev/null; do
            sleep 1
            WAIT_COUNT=$((WAIT_COUNT + 1))
            if [ "$WAIT_COUNT" -ge 45 ]; then
                kill -9 "$OSA_PID" 2>/dev/null
                break
            fi
        done
    else
        rm -rf "$TARGET_APP"
        cp -R "$SRC_APP" "$TARGET_APP"
        xattr -cr "$TARGET_APP" 2>/dev/null || true
    fi
    # An ad-hoc build gets its stable designated requirement back; one signed with a Developer ID keeps that signature
    if ! codesign -dv "$TARGET_APP" 2>&1 | grep -q "${developerIdAuthority}"; then
        codesign --force --deep -s - -r='designated => identifier "com.ihasy.memento.desktop"' "$TARGET_APP" 2>/dev/null || true
    fi
fi

if [ -n "$TEMP_DIR" ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
fi

open "$TARGET_APP" || open -n "$TARGET_APP"
rm -f "$0"
`;
}

/** Run async shutdown hooks with an upper timeout bound so install/quit never hangs forever. */
export async function runWithTimeout(task: () => Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = await Promise.race<boolean>([
      Promise.resolve()
        .then(task)
        .then(() => false)
        .catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface InstallMacUpdateDeps {
  homeDir: string;
  tempDir: string;
  execPath: string;
  pid: number;
  developerIdAuthority: string;
  prepareForExit: () => Promise<void>;
  shutdownTimeoutMs?: number;
  quitAndInstallFallback: () => void;
  exitProcess: (code: number) => void;
  unzipFn?: (zipPath: string, extractDir: string) => Promise<void>;
  spawnFn?: typeof spawn;
}

export async function performMacUpdateInstall(
  info: DownloadedUpdateInfo | null | undefined,
  deps: InstallMacUpdateDeps,
): Promise<boolean> {
  const downloadedZip = info?.downloadedFile || join(deps.homeDir, "Library/Caches/@mementodesktop-updater/update.zip");
  if (!existsSync(downloadedZip)) {
    await runWithTimeout(deps.prepareForExit, deps.shutdownTimeoutMs ?? INSTALL_SHUTDOWN_TIMEOUT_MS);
    deps.quitAndInstallFallback();
    return false;
  }

  const targetApp = deps.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, "");
  const tempExtractDir = join(deps.tempDir, `memento-update-${Date.now()}`);
  mkdirSync(tempExtractDir, { recursive: true });

  const unzipFn =
    deps.unzipFn ??
    (async (zipPath: string, extractDir: string) => {
      await execFileAsync("unzip", ["-q", zipPath, "-d", extractDir], { timeout: 120_000 });
    });

  try {
    await unzipFn(downloadedZip, tempExtractDir);

    let srcApp = join(tempExtractDir, "Memento.app");
    if (!existsSync(srcApp)) {
      const entries = readdirSync(tempExtractDir);
      const appEntry = entries.find((e) => e.endsWith(".app"));
      if (appEntry) srcApp = join(tempExtractDir, appEntry);
    }

    if (!existsSync(srcApp)) {
      throw new Error(`Extracted update does not contain .app bundle: ${tempExtractDir}`);
    }

    const shPath = join(tempExtractDir, "updater.sh");
    const shContent = buildMacUpdaterScript(deps.developerIdAuthority);
    writeFileSync(shPath, shContent, { mode: 0o755 });

    // Gracefully stop embedded Postgres, local servers, and daemon before exiting and swapping the bundle.
    await runWithTimeout(deps.prepareForExit, deps.shutdownTimeoutMs ?? INSTALL_SHUTDOWN_TIMEOUT_MS);

    const spawnImpl = deps.spawnFn ?? spawn;
    const child = spawnImpl("/bin/sh", [shPath, deps.pid.toString(), srcApp, targetApp, tempExtractDir], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    deps.exitProcess(0);
    return true;
  } catch (err) {
    console.error("Failed to perform in-place Mac update, falling back to quitAndInstall:", err);
    await runWithTimeout(deps.prepareForExit, deps.shutdownTimeoutMs ?? INSTALL_SHUTDOWN_TIMEOUT_MS);
    deps.quitAndInstallFallback();
    return false;
  }
}

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  setFeedURL: (options: UpdateFeedOption) => void;
  checkForUpdates: () => Promise<{ isUpdateAvailable?: boolean } | null | undefined>;
  downloadUpdate: () => Promise<unknown>;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
  on(event: "update-available", listener: (info: DownloadedUpdateInfo) => void): unknown;
  on(event: "download-progress", listener: (progress: { percent?: number }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "update-downloaded", listener: (info: DownloadedUpdateInfo) => void): unknown;
}

export interface UpdateDialogOptions {
  type?: "none" | "info" | "error" | "question" | "warning";
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
  message: string;
  detail?: string;
}

export interface UpdateControllerDeps {
  platform: NodeJS.Platform;
  isPackaged: () => boolean;
  getVersion: () => string;
  getServerUrl: () => string | undefined;
  getOfficialServerUrl: () => string;
  autoUpdater: AutoUpdaterLike;
  showMessageBox: (options: UpdateDialogOptions) => Promise<{ response: number }>;
  showNotification: (title: string, body: string) => void;
  openExternal: (url: string) => Promise<void> | void;
  setProgressBar: (progress: number) => void;
  setTrayTooltip: (text: string) => void;
  refreshTray: () => void;
  runningAgentTasks: () => Promise<number>;
  getSystemIdleTime: () => number;
  isWindowFocused: () => boolean;
  idleInstallSeconds: number;
  isQuitting: () => boolean;
  markQuitting: () => void;
  prepareForExit: () => Promise<void>;
  installMac: (info: DownloadedUpdateInfo) => Promise<void>;
  onPendingUpdateChange: (pending: { version: string; install: () => Promise<void> } | null) => void;
}

/**
 * Coordinates desktop update checks, standalone-safe update feeds, idle/post-task restarts,
 * repeated manual prompts after "Later", and reliable macOS quit-time installation.
 */
export class DesktopUpdateController {
  private downloadedInfo: DownloadedUpdateInfo | null = null;
  private downloadingVersion: string | null = null;
  private manualUpdateCheck = false;
  private downloadAsked = false;
  private installInProgress = false;
  private updateWhenIdleTimer: NodeJS.Timeout | null = null;
  private periodicCheckTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: UpdateControllerDeps) {}

  get hasDownloadedUpdate(): boolean {
    return Boolean(this.downloadedInfo);
  }

  get isInstalling(): boolean {
    return this.installInProgress;
  }

  init(periodicCheckMs: number): void {
    const { autoUpdater } = this.deps;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;

    autoUpdater.on("update-available", (info) => {
      void this.handleUpdateAvailable(info);
    });

    autoUpdater.on("download-progress", (progress) => {
      this.deps.setProgressBar(Math.max(0, Math.min(1, (progress?.percent || 0) / 100)));
      this.deps.setTrayTooltip(`Memento - 正在下载更新 ${Math.round(progress?.percent || 0)}%`);
    });

    autoUpdater.on("error", (err) => {
      console.error("autoUpdater error:", err);
      this.downloadingVersion = null;
      this.deps.setProgressBar(-1);
      this.deps.refreshTray();
    });

    autoUpdater.on("update-downloaded", (info) => {
      void this.handleUpdateDownloaded(info);
    });

    void this.checkForUpdates(false);
    if (periodicCheckMs > 0) {
      this.periodicCheckTimer = setInterval(() => void this.checkForUpdates(false), periodicCheckMs);
      this.periodicCheckTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.updateWhenIdleTimer) {
      clearInterval(this.updateWhenIdleTimer);
      this.updateWhenIdleTimer = null;
    }
    if (this.periodicCheckTimer) {
      clearInterval(this.periodicCheckTimer);
      this.periodicCheckTimer = null;
    }
  }

  async checkForUpdates(manual: boolean): Promise<void> {
    if (!this.deps.isPackaged()) return;

    // If an update was already downloaded and the user previously chose "Later", re-prompt immediately.
    if (manual && this.downloadedInfo) {
      await this.promptInstallDownloaded(this.downloadedInfo);
      return;
    }

    if (manual && this.downloadingVersion) {
      await this.deps.showMessageBox({
        type: "info",
        message: `正在下载 Memento ${this.downloadingVersion}`,
        detail: "更新包正在后台下载中，完成后会自动提醒你安装。",
      });
      return;
    }

    this.manualUpdateCheck = manual;
    const feeds = resolveUpdateFeeds(this.deps.getServerUrl(), this.deps.getOfficialServerUrl());
    let lastError: unknown = null;

    for (const feed of feeds) {
      try {
        this.deps.autoUpdater.setFeedURL(feed);
        const result = await this.deps.autoUpdater.checkForUpdates();
        if (manual && !result?.isUpdateAvailable) {
          await this.deps.showMessageBox({
            message: "已是最新版本",
            detail: `Memento ${this.deps.getVersion()}`,
          });
        }
        return;
      } catch (err) {
        lastError = err;
      }
    }

    if (manual && lastError) {
      await this.deps.showMessageBox({
        type: "warning",
        message: "检查更新失败",
        detail: lastError instanceof Error ? lastError.message : String(lastError),
      });
    }
  }

  async installDownloadedUpdate(): Promise<void> {
    if (!this.downloadedInfo || this.installInProgress) return;
    this.installInProgress = true;
    this.clearIdleTimer();
    this.deps.markQuitting();
    const info = this.downloadedInfo;
    if (this.deps.platform === "darwin") {
      await this.deps.installMac(info);
    } else {
      await runWithTimeout(this.deps.prepareForExit, INSTALL_SHUTDOWN_TIMEOUT_MS);
      this.deps.autoUpdater.quitAndInstall(true, true);
    }
  }

  /**
   * Called from app's before-quit handler BEFORE quitting flag blocks quit-time installation.
   * Returns true if this controller intercepted quit to install a pending macOS update.
   */
  handleBeforeQuit(preventDefault: () => void): boolean {
    if (!this.downloadedInfo || this.deps.platform !== "darwin" || this.installInProgress) {
      return false;
    }
    preventDefault();
    void this.installDownloadedUpdate();
    return true;
  }

  private clearIdleTimer(): void {
    if (this.updateWhenIdleTimer) {
      clearInterval(this.updateWhenIdleTimer);
      this.updateWhenIdleTimer = null;
    }
  }

  private async handleUpdateAvailable(info: DownloadedUpdateInfo): Promise<void> {
    if (this.downloadedInfo?.version === info.version) {
      if (this.manualUpdateCheck) {
        await this.promptInstallDownloaded(this.downloadedInfo);
      }
      return;
    }
    if (this.downloadingVersion === info.version) {
      return;
    }

    if (!this.manualUpdateCheck) {
      this.downloadingVersion = info.version;
      this.downloadAsked = false;
      void this.deps.autoUpdater.downloadUpdate().catch((err) => {
        this.downloadingVersion = null;
        console.warn("Background update download failed; the next check tries again:", err);
      });
      return;
    }

    this.downloadAsked = true;
    const releaseNotesText =
      typeof info.releaseNotes === "string"
        ? info.releaseNotes
        : Array.isArray(info.releaseNotes)
          ? info.releaseNotes
              .map((n) => n?.note || "")
              .filter(Boolean)
              .join("\n")
          : "";
    const detailMsg = releaseNotesText
      ? `${releaseNotesText}\n\n是否立即开始下载更新？`
      : "点击立即下载以获取最新功能与稳定性修复。";

    const { response } = await this.deps.showMessageBox({
      type: "info",
      buttons: ["立即下载", "稍后提醒"],
      defaultId: 0,
      cancelId: 1,
      message: `发现新版本 Memento ${info.version}`,
      detail: detailMsg,
    });

    if (response === 0) {
      this.downloadingVersion = info.version;
      this.deps.showNotification("开始下载更新", `正在下载 Memento ${info.version}...`);
      void this.deps.autoUpdater.downloadUpdate().catch(async (err) => {
        this.downloadingVersion = null;
        this.deps.setProgressBar(-1);
        this.deps.refreshTray();
        const { response: errResp } = await this.deps.showMessageBox({
          type: "warning",
          buttons: ["在浏览器中下载", "稍后重试"],
          defaultId: 0,
          cancelId: 1,
          message: "更新包下载未完成",
          detail: `下载遇到网络阻断或超时：${err instanceof Error ? err.message : String(err)}\n建议直接通过官网或 GitHub Releases 下载完整安装包。`,
        });
        if (errResp === 0) {
          const fallbackUrl = resolveFallbackDownloadUrl(this.deps.getServerUrl(), this.deps.getOfficialServerUrl());
          void this.deps.openExternal(fallbackUrl);
        }
      });
    }
  }

  private async handleUpdateDownloaded(info: DownloadedUpdateInfo): Promise<void> {
    this.downloadedInfo = info;
    this.downloadingVersion = null;
    this.deps.setProgressBar(-1);
    const install = () => this.installDownloadedUpdate();
    this.deps.onPendingUpdateChange({ version: String(info.version), install });
    this.deps.refreshTray();

    if (!this.downloadAsked) {
      this.deps.showNotification(
        `Memento ${info.version} 已下载`,
        "会在没有任务运行、电脑空闲时自动安装；也可以在托盘菜单里立即重启更新。",
      );
      this.clearIdleTimer();
      this.updateWhenIdleTimer = setInterval(() => {
        if (this.deps.isQuitting() || this.installInProgress) return;
        const idle = this.deps.getSystemIdleTime();
        const focused = this.deps.isWindowFocused();
        if (idle < this.deps.idleInstallSeconds || focused) return;
        void this.deps.runningAgentTasks().then((n) => {
          if (n !== 0 || this.deps.isQuitting() || this.installInProgress) return;
          this.clearIdleTimer();
          void install();
        });
      }, 60_000);
      this.updateWhenIdleTimer.unref?.();
      return;
    }

    await this.promptInstallDownloaded(info);
  }

  async promptInstallDownloaded(info: DownloadedUpdateInfo): Promise<void> {
    const running = await this.deps.runningAgentTasks();
    if (running === 0) {
      const { response } = await this.deps.showMessageBox({
        type: "info",
        buttons: ["现在重启", "稍后"],
        defaultId: 0,
        cancelId: 1,
        message: `Memento ${info.version} 已下载`,
        detail: "重启后生效；也可以稍后退出时自动安装。",
      });
      if (response === 0) await this.installDownloadedUpdate();
      return;
    }

    const { response } = await this.deps.showMessageBox({
      type: "info",
      buttons: ["任务结束后重启", "立即重启", "稍后"],
      defaultId: 0,
      cancelId: 2,
      message: `Memento ${info.version} 已下载`,
      detail: `本机还有 ${running} 个智能体任务在运行，现在重启会中断它们的回复。选“任务结束后重启”会在它们都结束后自动重启到新版本。`,
    });

    if (response === 1) {
      await this.installDownloadedUpdate();
    } else if (response === 0) {
      this.deps.showNotification("任务结束后自动更新", `还有 ${running} 个任务在运行，结束后重启到 Memento ${info.version}`);
      this.clearIdleTimer();
      this.updateWhenIdleTimer = setInterval(() => {
        void this.deps.runningAgentTasks().then((n) => {
          if (n !== 0 || this.deps.isQuitting() || this.installInProgress) return;
          this.clearIdleTimer();
          void this.installDownloadedUpdate();
        });
      }, 15_000);
      this.updateWhenIdleTimer.unref?.();
    }
  }
}
