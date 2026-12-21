import { NativeModules, Platform, Share } from "react-native";

import { logMobileDiagIfUnexpected } from "./diag-log";

export interface NativeFileShareRequest {
  url: string;
  filename?: string;
  mimeType?: string;
  title?: string;
  preferWeChat?: boolean;
  serverOrigin: string;
  authToken?: string | null;
}

export interface NativeFileShareResult {
  ok: boolean;
  mode: "ios-file" | "android-wechat" | "android-chooser" | "fallback-link" | "error";
  error?: string;
}

const SHARE_CACHE_SUBDIR = "share_cache";
export const MAX_MOBILE_CACHED_FILES = 12;

/**
 * Select the oldest cache entries to evict (strictly ascending by `modificationTime`)
 * before writing a new file so the cache stays capped at `maxCachedFiles`.
 */
export function pickLruEvictionTargets<T extends { modificationTime?: number | null }>(
  entries: readonly T[],
  maxCachedFiles = MAX_MOBILE_CACHED_FILES,
): T[] {
  if (maxCachedFiles <= 0) return [...entries];
  if (entries.length < maxCachedFiles) return [];
  const sorted = [...entries].sort((a, b) => (a.modificationTime ?? 0) - (b.modificationTime ?? 0));
  return sorted.slice(0, sorted.length - maxCachedFiles + 1);
}

export function sanitizeMobileShareFilename(rawName?: string, fallbackUrl?: string): string {
  let candidate = (rawName || "").trim();
  if (!candidate && fallbackUrl) {
    try {
      const parsed = new URL(fallbackUrl);
      candidate = decodeURIComponent(parsed.pathname.split("/").pop() || "");
    } catch (err) {
      logMobileDiagIfUnexpected("file_share.parse_fallback_url", err);
    }
  }
  const base = candidate
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!base) return "memento-file";
  return base.length <= 100 ? base : base.slice(0, 100);
}

/** Attach user Bearer token strictly when download URL matches the active Memento server origin. */
export function shouldAttachMobileAuthHeader(targetUrl: string, serverOrigin: string): boolean {
  try {
    const t = new URL(targetUrl);
    const s = new URL(serverOrigin);
    if (t.protocol !== "http:" && t.protocol !== "https:") return false;
    return t.origin.toLowerCase() === s.origin.toLowerCase();
  } catch {
    return false;
  }
}

export function resolveShareableFileUrl(rawUrl: string, serverOrigin: string): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, serverOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Download a remote attachment/video/audio file into the app cache directory and launch
 * genuine native file sharing:
 * - Android: MementoFileShare native module -> FileProvider content:// URI directly to WeChat ShareImgUI
 *   (or system Sharesheet chooser fallback when WeChat is absent).
 * - iOS: React Native Share.share({ url: localFileUri }) -> UIActivityViewController with pure local file URL.
 */
export async function shareRemoteFileNatively(req: NativeFileShareRequest): Promise<NativeFileShareResult> {
  const fullUrl = resolveShareableFileUrl(req.url, req.serverOrigin);
  if (!fullUrl) {
    return { ok: false, mode: "error", error: "无效的文件下载地址" };
  }

  const filename = sanitizeMobileShareFilename(req.filename || req.title, fullUrl);
  const title = req.title || filename;
  const mimeType = (req.mimeType || "*/*").trim() || "*/*";
  const preferWeChat = req.preferWeChat !== false;

  try {
    const fsMod = await import("expo-file-system");
    const cacheDir = new fsMod.Directory(fsMod.Paths.cache, SHARE_CACHE_SUBDIR);
    try {
      cacheDir.create({ intermediates: true, idempotent: true });
    } catch (err) {
      logMobileDiagIfUnexpected("file_share.cache_dir_create", err, undefined, { extraExpectedCodes: ["EEXIST"] });
    }

    // Best-effort LRU cache cap so repeated large video shares do not exhaust device storage
    try {
      const existing = cacheDir.list().filter((entry): entry is InstanceType<typeof fsMod.File> => entry instanceof fsMod.File);
      for (const old of pickLruEvictionTargets(existing, MAX_MOBILE_CACHED_FILES)) {
        try {
          old.delete();
        } catch (err) {
          logMobileDiagIfUnexpected("file_share.cache_evict_item", err);
        }
      }
    } catch (err) {
      logMobileDiagIfUnexpected("file_share.cache_evict", err);
    }

    const destFile = new fsMod.File(cacheDir, filename);
    const headers: Record<string, string> = {};
    if (req.authToken && shouldAttachMobileAuthHeader(fullUrl, req.serverOrigin)) {
      headers["Authorization"] = `Bearer ${req.authToken}`;
    }

    const downloaded = await fsMod.File.downloadFileAsync(fullUrl, destFile, {
      headers: Object.keys(headers).length ? headers : undefined,
      idempotent: true,
    });

    if (Platform.OS === "ios") {
      // Pass ONLY the local file:// URL (no `message` string) so iOS UIActivityViewController
      // treats it as a real file item for WeChat, Files, AirDrop, and Photos.
      await Share.share({ url: downloaded.uri });
      return { ok: true, mode: "ios-file" };
    }

    if (Platform.OS === "android") {
      const nativeShare = (NativeModules as {
        MementoFileShare?: {
          shareFile: (path: string, mime: string, title: string, preferWeChat: boolean) => Promise<string>;
        };
      }).MementoFileShare;
      if (nativeShare && typeof nativeShare.shareFile === "function") {
        const mode = await nativeShare.shareFile(downloaded.uri, mimeType, title, preferWeChat);
        return { ok: true, mode: mode === "wechat" ? "android-wechat" : "android-chooser" };
      }
    }
  } catch (err) {
    // Fall back to sharing link below if file download or native share fails
    logMobileDiagIfUnexpected("file_share.native_download_fallback", err, { platform: Platform.OS });
  }

  try {
    await Share.share(
      Platform.OS === "ios"
        ? { title, url: fullUrl }
        : { title, message: `${title}\n${fullUrl}` },
    );
    return { ok: true, mode: "fallback-link" };
  } catch (err) {
    return { ok: false, mode: "error", error: err instanceof Error ? err.message : "分享失败" };
  }
}
