import { execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ManagedPolicy } from "@memento/daemon";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { guardLocalFileAccess } from "./local-file-guard";
import { validateRemoteUrlSyntax } from "./url-safety";

export const SHARE_CACHE_DIR_NAME = "memento-share-cache";
export const MAX_SHARE_FILE_BYTES = 500 * 1024 * 1024; // 500MB ceiling matching attachment limit
export const SHARE_DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_CACHED_FILES = 24;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

export interface StageShareFileOptions {
  localPath?: string;
  url?: string;
  filename?: string;
  authToken?: string;
  trustedOrigins?: string[];
  cacheDir?: string;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  maxBytes?: number;
  timeoutMs?: number;
  policy?: ManagedPolicy;
  platform?: NodeJS.Platform;
}

export interface StageShareFileResult {
  ok: boolean;
  filePath?: string;
  error?: string;
}

export interface ClipboardWriter {
  writeUriList?: (uriList: string) => Promise<void>;
}

export interface CopyFileToClipboardResult {
  ok: boolean;
  error?: string;
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Build an Apple property list XML matching `NSFilenamesPboardType` (the exact format Finder writes on Cmd+C
 * and WeChat Desktop reads on Cmd+V).
 */
export function buildMacFilenamesPlistXml(filePaths: readonly string[]): string {
  const entries = filePaths.map((p) => `    <string>${escapeXml(resolve(p))}</string>`).join("\n");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">\n` +
    `<array>\n` +
    `${entries}\n` +
    `</array>\n` +
    `</plist>\n`
  );
}

/** Sanitize a share filename so it can never escape the cache directory or fail on Windows/macOS. */
export function sanitizeShareFilename(rawName?: string, fallbackUrl?: string): string {
  let candidate = (rawName || "").trim();
  if (!candidate && fallbackUrl) {
    try {
      const parsed = new URL(fallbackUrl);
      candidate = decodeURIComponent(parsed.pathname.split("/").pop() || "");
    } catch (err) {
      logDesktopDiagIfUnexpected("file_share.parse_fallback_url", err);
    }
  }
  const base = basename(candidate.replace(/\\/g, "/"))
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!base) return "memento-file";
  if (base.length <= 120) return base;
  const ext = extname(base).slice(0, 16);
  const stem = base.slice(0, Math.max(1, 120 - ext.length));
  return `${stem}${ext}`;
}

/** Only attach the user's Bearer token when the target URL shares an exact origin with a trusted Memento server. */
export function shouldAttachAuthHeader(targetUrl: string, trustedOrigins: readonly string[] = []): boolean {
  try {
    const target = new URL(targetUrl);
    if (target.protocol !== "http:" && target.protocol !== "https:") return false;
    const targetOrigin = target.origin.toLowerCase();
    return trustedOrigins.some((origin) => {
      try {
        return new URL(origin).origin.toLowerCase() === targetOrigin;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Prune expired or excess cached share files to avoid unbounded temp directory growth. */
export function pruneShareCacheDir(
  cacheDir: string,
  maxFiles = MAX_CACHED_FILES,
  maxAgeMs = MAX_CACHE_AGE_MS,
  nowMs = Date.now(),
): void {
  try {
    if (!existsSync(cacheDir)) return;
    const entries = readdirSync(cacheDir)
      .map((name) => {
        const full = join(cacheDir, name);
        try {
          const st = statSync(full);
          return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (i >= maxFiles || nowMs - entry.mtimeMs > maxAgeMs) {
        try {
          unlinkSync(entry.full);
        } catch (err) {
          logDesktopDiagIfUnexpected("file_share.prune_unlink", err);
        }
      }
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("file_share.prune_cache_dir", err);
  }
}

/**
 * Resolve a local file path or download a remote file into a temp share cache directory.
 * Always enforces http(s)-only protocol, size ceiling, timeout, and safe filenames.
 */
export async function stageShareFile(options: StageShareFileOptions): Promise<StageShareFileResult> {
  if (options.localPath) {
    const guarded = guardLocalFileAccess(options.localPath, {
      requireFile: true,
      policy: options.policy,
      platform: options.platform,
    });
    if (guarded.ok) {
      return { ok: true, filePath: guarded.realPath };
    }
    // Never silently fall back to remote URL or bypass security errors for sensitive/policy-denied paths.
    if (guarded.code === "sensitive_path" || guarded.code === "policy_denied" || guarded.code === "invalid_path") {
      return { ok: false, error: guarded.error };
    }
    // If the file simply does not exist on this machine (e.g. lives on another device), allow remote relay URL fallback below.
  }

  let rawUrl = (options.url || "").trim();
  if (!rawUrl) {
    return { ok: false, error: "文件不存在且没有可下载的地址" };
  }

  // Unwrap `memento-media://local/...?remote=<https://...>` relay URLs when the file lives on another device.
  if (rawUrl.startsWith("memento-media://")) {
    try {
      const wrapped = new URL(rawUrl);
      const remote = wrapped.searchParams.get("remote")?.trim();
      if (remote) rawUrl = remote;
    } catch (err) {
      logDesktopDiagIfUnexpected("file_share.unwrap_media_url", err);
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: "无效的文件下载地址" };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { ok: false, error: "仅支持通过 HTTP/HTTPS 下载分享文件" };
  }
  const safeRemote = validateRemoteUrlSyntax(rawUrl, { mode: "allow-private-server" });
  if (!safeRemote.ok) {
    return { ok: false, error: safeRemote.error };
  }

  const cacheDir = options.cacheDir || join(tmpdir(), SHARE_CACHE_DIR_NAME);
  mkdirSync(cacheDir, { recursive: true });
  pruneShareCacheDir(cacheDir);

  const safeName = sanitizeShareFilename(options.filename, rawUrl);
  const targetPath = join(cacheDir, safeName);
  const partPath = `${targetPath}.${Date.now()}.part`;

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? SHARE_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_SHARE_FILE_BYTES;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {};
    if (options.authToken && shouldAttachAuthHeader(rawUrl, options.trustedOrigins)) {
      headers["Authorization"] = `Bearer ${options.authToken}`;
    }
    const fetchFn = options.fetchFn || globalThis.fetch;
    const resp = await fetchFn(rawUrl, { headers, signal: controller.signal });
    if (!resp.ok) {
      return { ok: false, error: `下载文件失败（HTTP ${resp.status}）` };
    }

    const declaredLen = Number(resp.headers.get("content-length") || "0");
    if (declaredLen > maxBytes) {
      return { ok: false, error: "文件体积超过 500MB 上限" };
    }

    if (!resp.body) {
      return { ok: false, error: "服务端返回了空文件内容" };
    }

    const reader = resp.body.getReader();
    const out = createWriteStream(partPath);
    let written = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        written += value.byteLength;
        if (written > maxBytes) {
          throw new Error("文件体积超过 500MB 上限");
        }
        if (!out.write(value)) {
          await new Promise<void>((res, rej) => {
            out.once("drain", res);
            out.once("error", rej);
          });
        }
      }
      await new Promise<void>((res, rej) => {
        out.once("finish", res);
        out.once("error", rej);
        out.end();
      });
    } catch (streamErr) {
      out.destroy();
      try {
        unlinkSync(partPath);
      } catch (unlinkErr) {
        logDesktopDiagIfUnexpected("file_share.cleanup_part_stream", unlinkErr);
      }
      throw streamErr;
    }

    if (written === 0) {
      try {
        unlinkSync(partPath);
      } catch (unlinkErr) {
        logDesktopDiagIfUnexpected("file_share.cleanup_part_empty", unlinkErr);
      }
      return { ok: false, error: "下载到的文件为空" };
    }

    renameSync(partPath, targetPath);
    return { ok: true, filePath: targetPath };
  } catch (err) {
    try {
      if (existsSync(partPath)) unlinkSync(partPath);
    } catch (unlinkErr) {
      logDesktopDiagIfUnexpected("file_share.cleanup_part_error", unlinkErr);
    }
    const msg = err instanceof Error ? (err.name === "AbortError" ? "下载文件超时，请重试" : err.message) : String(err);
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv },
  cb: (err: Error | null) => void,
) => void;

/**
 * Write a real local file onto the OS clipboard so pasting into WeChat Desktop (Cmd+V / Ctrl+V)
 * sends the actual file/video/audio attachment instead of plain text.
 * - macOS: Apple Cocoa NSPasteboard.writeObjects([NSURL.fileURLWithPath]) via osascript argv
 *   (writes both `public.file-url` and `NSFilenamesPboardType` atomically, zero shell injection).
 * - Windows: PowerShell `Set-Clipboard -LiteralPath $env:MEMENTO_CLIP_FILE` (standard `CF_HDROP`).
 * - Linux: Electron 44 `ClipboardItem` with `text/uri-list`.
 */
export async function writeFileToOsClipboard(
  filePath: string,
  platform: NodeJS.Platform,
  deps: {
    clipboard?: ClipboardWriter;
    execFileFn?: ExecFileLike;
  } = {},
): Promise<CopyFileToClipboardResult> {
  const absPath = resolve(filePath);
  const runExec: ExecFileLike = deps.execFileFn || ((file, args, opts, cb) => {
    execFile(file, [...args], opts, (err) => cb(err));
  });

  if (platform === "darwin") {
    return await new Promise<CopyFileToClipboardResult>((resolvePromise) => {
      runExec(
        "osascript",
        [
          "-e", 'use framework "AppKit"',
          "-e", 'use framework "Foundation"',
          "-e", "on run argv",
          "-e", "set pb to current application's NSPasteboard's generalPasteboard()",
          "-e", "pb's clearContents()",
          "-e", "set u to current application's NSURL's fileURLWithPath:(item 1 of argv)",
          "-e", "pb's writeObjects:{u}",
          "-e", "end run",
          absPath,
        ],
        { timeout: 8000 },
        (err) => {
          if (err) resolvePromise({ ok: false, error: err.message });
          else resolvePromise({ ok: true });
        },
      );
    });
  }

  if (platform === "win32") {
    return await new Promise<CopyFileToClipboardResult>((resolvePromise) => {
      runExec(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-STA",
          "-Command",
          "Set-Clipboard -LiteralPath $env:MEMENTO_CLIP_FILE",
        ],
        {
          timeout: 8000,
          env: { ...process.env, MEMENTO_CLIP_FILE: absPath },
        },
        (err) => {
          if (err) resolvePromise({ ok: false, error: err.message });
          else resolvePromise({ ok: true });
        },
      );
    });
  }

  // Linux (GNOME / KDE / Wayland / X11 file managers & Electron apps)
  try {
    const fileUri = pathToFileURL(absPath).href;
    if (deps.clipboard?.writeUriList) {
      await deps.clipboard.writeUriList(`${fileUri}\r\n`);
      return { ok: true };
    }
    return { ok: false, error: "当前环境不支持文件剪贴板" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Format a conversation / page link payload for direct pasting into a WeChat Desktop chat window.
 * Keeps the URL on its own line so WeChat parses it as a clickable link card.
 */
export function formatShareTextForWeChat(options: { title?: string; url?: string; text?: string }): string {
  const title = (options.title || "").trim();
  const url = (options.url || "").trim();
  const text = (options.text || "").trim();
  if (url) {
    if (text && text !== url) {
      return text.includes(url) ? text : `${text}\n${url}`;
    }
    return title ? `${title}\n${url}` : url;
  }
  if (text) return title && !text.startsWith(title) ? `${title}\n${text}` : text;
  return title;
}

/**
 * Best-effort activate WeChat Desktop so the user can immediately press Cmd+V / Ctrl+V.
 * Never throws; returns true only when WeChat was found and activated.
 */
export async function activateWeChatApp(
  platform: NodeJS.Platform,
  deps: {
    existsFn?: (p: string) => boolean;
    execFileFn?: ExecFileLike;
  } = {},
): Promise<boolean> {
  const hasPath = deps.existsFn || existsSync;
  const runExec: ExecFileLike = deps.execFileFn || ((file, args, opts, cb) => {
    execFile(file, [...args], opts, (err) => cb(err));
  });

  if (platform === "darwin") {
    const macAppPaths = [
      "/Applications/WeChat.app",
      join(homedir(), "Applications", "WeChat.app"),
    ];
    const found = macAppPaths.find((p) => hasPath(p));
    if (!found) return false;
    return await new Promise<boolean>((resolvePromise) => {
      runExec("open", ["-a", found], { timeout: 4000 }, (err) => {
        resolvePromise(!err);
      });
    });
  }

  if (platform === "win32") {
    return await new Promise<boolean>((resolvePromise) => {
      const psScript = [
        "$p = Get-Process -Name WeChat,Weixin -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1;",
        "if (-not $p) { exit 1 }",
        "$ws = New-Object -ComObject WScript.Shell;",
        "$null = $ws.AppActivate($p.Id);",
      ].join(" ");
      runExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], { timeout: 4000 }, (err) => {
        resolvePromise(!err);
      });
    });
  }

  return false;
}
