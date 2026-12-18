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

export interface DesktopUpdateProgress {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "error";
  version?: string;
  percent?: number;
  message?: string;
}

export interface DownloadedUpdateInfo {
  version: string;
  downloadedFile?: string;
  releaseNotes?: string | UpdateReleaseNoteEntry[] | null;
}

const MAX_RELEASE_NOTES_LENGTH = 1_200;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

/**
 * Strip HTML tags and raw Markdown syntax from GitHub / electron-updater release notes
 * so native OS message boxes display crisp, readable plain text.
 */
export function formatReleaseNotesPlainText(notes: string | UpdateReleaseNoteEntry[] | null | undefined): string {
  const raw =
    typeof notes === "string"
      ? notes
      : Array.isArray(notes)
        ? notes
            .map((entry) => (typeof entry?.note === "string" ? entry.note : ""))
            .filter(Boolean)
            .join("\n\n")
        : "";
  if (!raw.trim()) return "";

  let text = raw.replace(/\r\n?/g, "\n");

  // 1) Strip HTML structure into clean line breaks and bullets before decoding entities
  text = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/(p|div|section|article|h[1-6]|blockquote|tr|ul|ol|pre)>/gi, "\n\n")
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "");

  text = decodeHtmlEntities(text);

  // 2) Strip raw Markdown syntax line by line
  const lines = text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) return "";
    if (/^([-*_])\1{2,}$/.test(trimmed)) return "";
    let out = line;
    out = out.replace(/^\s*#{1,6}\s+/, "");
    out = out.replace(/^\s*>\s?/, "");
    out = out.replace(/^\s*[-*+]\s+/, "• ");
    out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    out = out.replace(/`([^`]+)`/g, "$1");
    out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
    out = out.replace(/__([^_]+)__/g, "$1");
    out = out.replace(/~~([^~]+)~~/g, "$1");
    out = out.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s.,!?;:)）]|$)/g, "$1$2");
    out = out.replace(/\*\*|###+|`/g, "");
    return out.replace(/[ \t]+$/g, "");
  });

  let cleaned = lines
    .join("\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length > MAX_RELEASE_NOTES_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_RELEASE_NOTES_LENGTH).trimEnd()}…`;
  }
  return cleaned;
}

/**
 * Translate raw electron-updater / Node / Chromium network errors into friendly Chinese copy,
 * keeping a concise technical code inside full-width parentheses for troubleshooting.
 */
export function formatUpdaterError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err || "")).trim();
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || "";
  const upper = raw.toUpperCase();

  const netCodeMatch = raw.match(/\b(?:net::)?(ERR_[A-Z0-9_]+)\b/);
  const sysCodeMatch = raw.match(/\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOSPC|EACCES|EPERM|EPIPE|ESOCKETTIMEDOUT)\b/);
  const httpCodeMatch = raw.match(/\b(?:HTTP|HttpError:?|status(?: code)?)\s*[:=]?\s*([45]\d{2})\b/i);

  const code = netCodeMatch?.[1] || sysCodeMatch?.[1] || (httpCodeMatch?.[1] ? `HTTP ${httpCodeMatch[1]}` : "");

  if (upper.includes("ERR_INTERNET_DISCONNECTED") || upper.includes("ENETUNREACH") || upper.includes("EHOSTUNREACH")) {
    return `网络未连接，请检查网络后重试（${code || "OFFLINE"}）`;
  }
  if (upper.includes("ERR_NAME_NOT_RESOLVED") || upper.includes("ENOTFOUND") || upper.includes("EAI_AGAIN")) {
    return `无法解析更新服务器域名，请检查网络或 DNS 设置（${code || "DNS"}）`;
  }
  if (upper.includes("ERR_PROXY_CONNECTION_FAILED") || upper.includes("ERR_TUNNEL_CONNECTION_FAILED")) {
    return `代理连接失败，请检查系统网络代理设置（${code || "PROXY"}）`;
  }
  if (upper.includes("ETIMEDOUT") || upper.includes("ERR_TIMED_OUT") || upper.includes("ERR_CONNECTION_TIMED_OUT") || upper.includes("ESOCKETTIMEDOUT") || /\btimeout\b|timed out/i.test(raw)) {
    return `连接更新服务器超时，请稍后重试（${code || "TIMEOUT"}）`;
  }
  if (upper.includes("ECONNRESET") || upper.includes("ERR_CONNECTION_RESET") || upper.includes("ERR_CONNECTION_CLOSED") || upper.includes("ERR_CONNECTION_ABORTED")) {
    return `网络连接意外中断，请稍后重试（${code || "ECONNRESET"}）`;
  }
  if (upper.includes("ECONNREFUSED") || upper.includes("ERR_CONNECTION_REFUSED")) {
    return `更新服务器拒绝连接，请检查网络或代理设置（${code || "ECONNREFUSED"}）`;
  }
  if (upper.includes("ERR_CERT_") || upper.includes("CERT_") || upper.includes("UNABLE_TO_VERIFY_LEAF_SIGNATURE") || upper.includes("SELF_SIGNED_CERT") || upper.includes("ERR_SSL_")) {
    return `安全证书校验失败，请检查系统时间或网络环境（${code || "TLS"}）`;
  }
  if (httpCodeMatch?.[1] === "404" || /cannot find latest/i.test(raw)) {
    return "更新清单暂不可用，可能正在发布中，请稍后重试（HTTP 404）";
  }
  if (httpCodeMatch?.[1] === "403" || httpCodeMatch?.[1] === "429" || /rate limit/i.test(raw)) {
    return `请求更新过于频繁或暂时受限，请稍后重试（${code || "RATE_LIMIT"}）`;
  }
  if (httpCodeMatch?.[1] && /^5\d{2}$/.test(httpCodeMatch[1])) {
    return `更新服务器暂时不可用，请稍后重试（HTTP ${httpCodeMatch[1]}）`;
  }
  if (/sha512|checksum|integrity|mismatch/i.test(raw)) {
    return "更新包完整性校验未通过，建议重新下载（CHECKSUM）";
  }
  if (upper.includes("ENOSPC") || /no space left/i.test(raw)) {
    return "磁盘空间不足，请清理空间后重试（ENOSPC）";
  }
  if (upper.includes("EACCES") || upper.includes("EPERM")) {
    return `缺少写入更新目录的权限，请检查系统权限设置（${code || "EACCES"}）`;
  }
  if (netCodeMatch?.[1]) {
    return `网络连接异常，请检查网络或代理设置（${netCodeMatch[1]}）`;
  }
  if (/[\u4e00-\u9fa5]/.test(firstLine) && !/HttpError:|Error:|at\s+\S+\s+\(/.test(firstLine)) {
    return firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
  }
  return code ? `检查或下载更新遇到异常，请稍后重试（${code}）` : "检查或下载更新遇到异常，请稍后重试";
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
 * Uses atomic bundle staging (`${TARGET_APP}.new` -> verify -> `${TARGET_APP}.bak` -> swap -> rollback on error)
 * in both unprivileged and `osascript` elevated branches, passing paths via AppleScript `on run argv` + `quoted form of`
 * so quotes, spaces, or shell metacharacters in app bundle paths can never break or inject commands.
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

SWAP_OK=0
if [ -n "$SRC_APP" ] && [ -d "$SRC_APP" ] && [ -n "$TARGET_APP" ]; then
    PARENT_DIR=$(dirname "$TARGET_APP")
    NEW_APP="\${TARGET_APP}.new"
    BAK_APP="\${TARGET_APP}.bak"
    if [ ! -w "$PARENT_DIR" ] || ( [ -e "$TARGET_APP" ] && [ ! -w "$TARGET_APP" ] ); then
        # Use osascript argv + quoted form of to avoid shell/AppleScript escaping vulnerabilities.
        osascript - "$SRC_APP" "$TARGET_APP" <<'APPLESCRIPT' 2>/dev/null &
on run argv
  set srcApp to item 1 of argv
  set targetApp to item 2 of argv
  set newApp to targetApp & ".new"
  set bakApp to targetApp & ".bak"
  set qSrc to quoted form of srcApp
  set qTarget to quoted form of targetApp
  set qNew to quoted form of newApp
  set qBak to quoted form of bakApp
  set cmd to "rm -rf " & qNew & " && (ditto " & qSrc & " " & qNew & " || cp -a " & qSrc & " " & qNew & ") && test -d " & qNew & "/Contents/MacOS && test -f " & qNew & "/Contents/Info.plist && (if [ -e " & qTarget & " ]; then rm -rf " & qBak & " && mv " & qTarget & " " & qBak & "; fi) && (mv " & qNew & " " & qTarget & " || { if [ -e " & qBak & " ]; then mv " & qBak & " " & qTarget & " 2>/dev/null || true; fi; rm -rf " & qNew & "; exit 1; }) && (xattr -cr " & qTarget & " 2>/dev/null || true) && rm -rf " & qBak
  do shell script cmd with administrator privileges
end run
APPLESCRIPT
        OSA_PID=$!
        WAIT_COUNT=0
        TIMED_OUT=0
        while kill -0 "$OSA_PID" 2>/dev/null; do
            sleep 1
            WAIT_COUNT=$((WAIT_COUNT + 1))
            if [ "$WAIT_COUNT" -ge 120 ]; then
                TIMED_OUT=1
                kill -9 "$OSA_PID" 2>/dev/null
                break
            fi
        done
        if [ "$TIMED_OUT" -eq 0 ] && wait "$OSA_PID" 2>/dev/null; then
            SWAP_OK=1
        fi
    else
        (
            rm -rf "$NEW_APP"
            (ditto "$SRC_APP" "$NEW_APP" || cp -a "$SRC_APP" "$NEW_APP") || { rm -rf "$NEW_APP"; exit 1; }
            if [ ! -d "$NEW_APP/Contents/MacOS" ] || [ ! -f "$NEW_APP/Contents/Info.plist" ]; then
                rm -rf "$NEW_APP"
                exit 1
            fi
            HAD_ORIG=0
            if [ -e "$TARGET_APP" ]; then
                rm -rf "$BAK_APP"
                mv "$TARGET_APP" "$BAK_APP" || { rm -rf "$NEW_APP"; exit 1; }
                HAD_ORIG=1
            fi
            if ! mv "$NEW_APP" "$TARGET_APP"; then
                if [ "$HAD_ORIG" -eq 1 ] && [ -e "$BAK_APP" ]; then
                    mv "$BAK_APP" "$TARGET_APP" 2>/dev/null || true
                fi
                rm -rf "$NEW_APP"
                exit 1
            fi
            xattr -cr "$TARGET_APP" 2>/dev/null || true
            if [ "$HAD_ORIG" -eq 1 ]; then
                rm -rf "$BAK_APP"
            fi
        ) && SWAP_OK=1
    fi
    # An ad-hoc build gets its stable designated requirement back; one signed with a Developer ID keeps that signature
    if [ "$SWAP_OK" -eq 1 ] && [ -d "$TARGET_APP" ]; then
        if ! codesign -dv "$TARGET_APP" 2>&1 | grep -q "${developerIdAuthority}"; then
            codesign --force --deep -s - -r='designated => identifier "com.ihasy.memento.desktop"' "$TARGET_APP" 2>/dev/null || true
        fi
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
  onProgress?: (progress: DesktopUpdateProgress) => void;
}

/**
 * Coordinates desktop update checks, standalone-safe update feeds, idle/post-task restarts,
 * repeated manual prompts after "Later", and reliable macOS quit-time installation.
 */
export class DesktopUpdateController {
  private downloadedInfo: DownloadedUpdateInfo | null = null;
  private downloadingVersion: string | null = null;
  private lastDownloadPercent = 0;
  private checkingFeeds = false;
  private manualUpdateCheck = false;
  private downloadAsked = false;
  private installInProgress = false;
  private updateWhenIdleTimer: NodeJS.Timeout | null = null;
  private periodicCheckTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: UpdateControllerDeps) {}

  private emitProgress(progress: DesktopUpdateProgress): void {
    this.deps.onProgress?.(progress);
  }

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
      const percent = Math.max(0, Math.min(100, Math.round(progress?.percent || 0)));
      this.lastDownloadPercent = percent;
      this.deps.setProgressBar(percent / 100);
      this.deps.setTrayTooltip(`Memento · 正在下载更新 ${percent}%`);
      this.emitProgress({
        status: "downloading",
        ...(this.downloadingVersion ? { version: this.downloadingVersion } : {}),
        percent,
      });
    });

    autoUpdater.on("error", (err) => {
      console.error("autoUpdater error:", err);
      const failedVersion = this.downloadingVersion ?? undefined;
      this.downloadingVersion = null;
      this.lastDownloadPercent = 0;
      this.deps.setProgressBar(-1);
      this.deps.refreshTray();
      if (!this.checkingFeeds) {
        this.emitProgress({
          status: "error",
          ...(failedVersion ? { version: failedVersion } : {}),
          message: formatUpdaterError(err),
        });
      }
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
    if (!this.deps.isPackaged()) {
      this.emitProgress({ status: "idle" });
      return;
    }

    // If an update was already downloaded and the user previously chose "Later", re-prompt immediately.
    if (manual && this.downloadedInfo) {
      this.emitProgress({ status: "downloaded", version: String(this.downloadedInfo.version), percent: 100 });
      await this.promptInstallDownloaded(this.downloadedInfo);
      return;
    }

    if (manual && this.downloadingVersion) {
      this.emitProgress({ status: "downloading", version: this.downloadingVersion, percent: this.lastDownloadPercent });
      await this.deps.showMessageBox({
        type: "info",
        buttons: ["好"],
        defaultId: 0,
        message: `正在下载 Memento ${this.downloadingVersion}`,
        detail: "更新包正在后台下载中，完成后会自动提醒你安装。",
      });
      return;
    }

    this.manualUpdateCheck = manual;
    this.emitProgress({ status: "checking" });
    const feeds = resolveUpdateFeeds(this.deps.getServerUrl(), this.deps.getOfficialServerUrl());
    let lastError: unknown = null;

    this.checkingFeeds = true;
    try {
      for (const feed of feeds) {
        try {
          this.deps.autoUpdater.setFeedURL(feed);
          const result = await this.deps.autoUpdater.checkForUpdates();
          if (!result?.isUpdateAvailable) {
            this.emitProgress({ status: "idle" });
            if (manual) {
              await this.deps.showMessageBox({
                type: "info",
                buttons: ["好"],
                defaultId: 0,
                message: "已是最新版本",
                detail: `当前已是最新版 Memento ${this.deps.getVersion()}。`,
              });
            }
          }
          return;
        } catch (err) {
          lastError = err;
        }
      }
    } finally {
      this.checkingFeeds = false;
    }

    if (lastError) {
      const friendly = formatUpdaterError(lastError);
      this.emitProgress({ status: "error", message: friendly });
      if (manual) {
        await this.deps.showMessageBox({
          type: "warning",
          buttons: ["好"],
          defaultId: 0,
          message: "检查更新失败",
          detail: friendly,
        });
      }
    }
  }

  async installDownloadedUpdate(opts: { relaunch?: boolean } = {}): Promise<void> {
    if (!this.downloadedInfo || this.installInProgress) return;
    this.installInProgress = true;
    this.clearIdleTimer();
    this.deps.markQuitting();
    const info = this.downloadedInfo;
    const relaunch = opts.relaunch !== false;
    this.emitProgress({ status: "installing", version: String(info.version) });
    if (this.deps.platform === "darwin") {
      await this.deps.installMac(info);
    } else {
      await runWithTimeout(this.deps.prepareForExit, INSTALL_SHUTDOWN_TIMEOUT_MS);
      this.deps.autoUpdater.quitAndInstall(true, relaunch);
    }
  }

  /**
   * Called from app's before-quit handler BEFORE quitting flag blocks quit-time installation.
   * Returns true if this controller intercepted quit to install a pending downloaded update
   * (macOS in-place swap; Windows/Linux silent install on exit without relaunching).
   */
  handleBeforeQuit(preventDefault: () => void): boolean {
    if (!this.downloadedInfo || this.installInProgress) {
      return false;
    }
    if (this.deps.platform === "darwin") {
      preventDefault();
      void this.installDownloadedUpdate({ relaunch: true });
      return true;
    }
    if (this.deps.platform === "win32" || this.deps.platform === "linux") {
      preventDefault();
      void this.installDownloadedUpdate({ relaunch: false });
      return true;
    }
    return false;
  }

  private clearIdleTimer(): void {
    if (this.updateWhenIdleTimer) {
      clearInterval(this.updateWhenIdleTimer);
      this.updateWhenIdleTimer = null;
    }
  }

  private async handleUpdateAvailable(info: DownloadedUpdateInfo): Promise<void> {
    const version = String(info.version);
    if (this.downloadedInfo?.version === info.version) {
      this.emitProgress({ status: "downloaded", version, percent: 100 });
      if (this.manualUpdateCheck) {
        await this.promptInstallDownloaded(this.downloadedInfo);
      }
      return;
    }
    if (this.downloadingVersion === version) {
      return;
    }

    this.emitProgress({ status: "available", version });

    if (!this.manualUpdateCheck) {
      this.downloadingVersion = version;
      this.lastDownloadPercent = 0;
      this.downloadAsked = false;
      this.emitProgress({ status: "downloading", version, percent: 0 });
      void this.deps.autoUpdater.downloadUpdate().catch((err) => {
        this.downloadingVersion = null;
        this.lastDownloadPercent = 0;
        this.deps.setProgressBar(-1);
        this.deps.refreshTray();
        this.emitProgress({ status: "error", version, message: formatUpdaterError(err) });
        console.warn("Background update download failed; the next check tries again:", err);
      });
      return;
    }

    this.downloadAsked = true;
    const releaseNotesText = formatReleaseNotesPlainText(info.releaseNotes);
    const detailMsg = releaseNotesText
      ? `${releaseNotesText}\n\n是否立即开始下载更新？`
      : "点击立即下载以获取最新功能与稳定性修复。";

    const { response } = await this.deps.showMessageBox({
      type: "info",
      buttons: ["立即下载", "稍后提醒"],
      defaultId: 0,
      cancelId: 1,
      message: `发现新版本 Memento ${version}`,
      detail: detailMsg,
    });

    if (response === 0) {
      this.downloadingVersion = version;
      this.lastDownloadPercent = 0;
      this.emitProgress({ status: "downloading", version, percent: 0 });
      this.deps.showNotification("开始下载更新", `正在下载 Memento ${version}…`);
      void this.deps.autoUpdater.downloadUpdate().catch(async (err) => {
        this.downloadingVersion = null;
        this.lastDownloadPercent = 0;
        this.deps.setProgressBar(-1);
        this.deps.refreshTray();
        const friendly = formatUpdaterError(err);
        this.emitProgress({ status: "error", version, message: friendly });
        const { response: errResp } = await this.deps.showMessageBox({
          type: "warning",
          buttons: ["在浏览器中下载", "稍后重试"],
          defaultId: 0,
          cancelId: 1,
          message: "更新包下载未完成",
          detail: `${friendly}\n建议直接通过官网或 GitHub Releases 下载完整安装包。`,
        });
        if (errResp === 0) {
          const fallbackUrl = resolveFallbackDownloadUrl(this.deps.getServerUrl(), this.deps.getOfficialServerUrl());
          void this.deps.openExternal(fallbackUrl);
        }
      });
    } else {
      this.emitProgress({ status: "available", version });
    }
  }

  private async handleUpdateDownloaded(info: DownloadedUpdateInfo): Promise<void> {
    const version = String(info.version);
    this.downloadedInfo = info;
    this.downloadingVersion = null;
    this.lastDownloadPercent = 100;
    this.deps.setProgressBar(-1);
    const install = () => this.installDownloadedUpdate();
    this.deps.onPendingUpdateChange({ version, install });
    this.deps.refreshTray();
    this.emitProgress({ status: "downloaded", version, percent: 100 });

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
