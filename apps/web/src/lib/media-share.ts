"use client";

import { getApiBase } from "./api-client";
import { desktop } from "./desktop";
import { showInAppToast, triggerHapticFeedback } from "./native-notify";

export interface ShareMediaFileOptions {
  /** Remote or relative download URL (e.g. `/api/chat-attachments/...` or signed https URL). */
  url?: string;
  /** Optional local filesystem path when running inside Electron desktop. */
  localPath?: string | null;
  /** Suggested filename with extension (e.g. `demo.mp4`, `voice.mp3`, `report.pdf`). */
  filename?: string;
  /** MIME type hint (e.g. `video/mp4`, `audio/mpeg`, `application/pdf`). */
  mimeType?: string;
  /** Display title for share sheets & toasts. */
  title?: string;
  /** When true (default), prioritize direct WeChat delivery where platform permits. */
  preferWeChat?: boolean;
}

export interface ShareMediaFileResult {
  ok: boolean;
  channel: "desktop-clipboard" | "mobile-native" | "web-share-file" | "web-share-url" | "clipboard-url" | "cancelled" | "error";
  wechatOpened?: boolean;
  error?: string;
}

const MAX_BROWSER_SHARE_FILE_BYTES = 50 * 1024 * 1024; // 50MB safe ceiling for Web Share API in-memory Blob

const EXT_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  opus: "audio/opus",
};

export function inferMimeFromFilename(filename?: string, fallback = "application/octet-stream"): string {
  const clean = (filename || "").split("?")[0]!.split("#")[0]!;
  const ext = clean.split(".").pop()?.toLowerCase() || "";
  return EXT_TO_MIME[ext] || fallback;
}

export function deriveShareFilename(filename?: string, url?: string, localPath?: string | null): string {
  const raw = (filename || "").trim();
  if (raw && raw.includes(".")) return raw.replace(/[\\/]+/g, "_");
  const fromPath = (localPath || "").split(/[\\/]/).pop()?.trim();
  if (fromPath && fromPath.includes(".")) return fromPath;
  if (url) {
    try {
      const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "https://mem.ihasy.com");
      const seg = decodeURIComponent(parsed.pathname.split("/").pop() || "").trim();
      if (seg && seg.includes(".")) return seg;
    } catch {
      // ignore
    }
  }
  return raw || "memento-file";
}

export function resolveAbsoluteShareUrl(rawUrl?: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return trimmed;
  const apiBase = getApiBase();
  const rel = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (apiBase && /^https?:\/\//i.test(apiBase)) {
    return `${apiBase.replace(/\/+$/, "")}${rel}`;
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${rel}`;
  }
  return rel;
}

export function isWeChatInAppBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /MicroMessenger/i.test(navigator.userAgent || "");
}

async function copyTextFallback(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  if (typeof document !== "undefined") {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.left = "-9999px";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Return a crisp platform-appropriate label for the primary file-share button.
 */
export function getShareToWeChatLabel(): string {
  if (typeof window === "undefined") return "发给微信";
  if (desktop()?.share?.copyFileForWeChat) return "发给微信";
  if (window.ReactNativeWebView?.postMessage) return "发给微信";
  return "分享文件";
}

/**
 * Trigger native OS drag-out on Electron desktop so users can drag any file/video/audio
 * directly into a WeChat Desktop chat window.
 */
export function startDesktopFileDrag(localPath?: string | null): boolean {
  if (!localPath) return false;
  const d = desktop();
  if (!d?.share?.startFileDrag) return false;
  try {
    d.share.startFileDrag(localPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unified cross-platform real-file sharing helper:
 * 1) Desktop (Electron): stages file locally if remote, writes true OS file clipboard
 *    (`NSFilenamesPboardType` on macOS / `CF_HDROP` on Windows) and activates WeChat so user presses Cmd/Ctrl+V.
 * 2) Mobile App (iOS / Android WebView): downloads file natively via expo-file-system and invokes
 *    Android direct WeChat FileProvider intent (with chooser fallback) or iOS UIActivityViewController file URL.
 * 3) Mobile/Desktop Browser: fetches Blob (<=50MB) and invokes Web Share API Level 2 (`navigator.share({ files })`),
 *    gracefully degrading to URL share or clipboard copy.
 */
export async function shareMediaFile(options: ShareMediaFileOptions): Promise<ShareMediaFileResult> {
  triggerHapticFeedback(12);
  const preferWeChat = options.preferWeChat !== false;
  const filename = deriveShareFilename(options.filename || options.title, options.url, options.localPath);
  const mimeType = options.mimeType || inferMimeFromFilename(filename);
  const absUrl = resolveAbsoluteShareUrl(options.url);
  const title = options.title || filename;

  // 1. Desktop Electron: copy genuine file object to OS clipboard & bring WeChat forward
  const d = desktop();
  if (d?.share?.copyFileForWeChat && (options.localPath || absUrl)) {
    const isRemoteOnly = !options.localPath && Boolean(absUrl);
    if (isRemoteOnly) {
      showInAppToast("正在准备真实文件…", filename);
    }
    try {
      const res = await d.share.copyFileForWeChat({
        localPath: options.localPath || undefined,
        url: absUrl || undefined,
        filename,
        openWeChat: preferWeChat,
      });
      if (res.ok) {
        const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);
        const pasteKey = isMac ? "⌘V" : "Ctrl+V";
        showInAppToast(
          res.wechatOpened ? "已复制文件并打开微信" : "已复制真实文件到剪贴板",
          `切入任意微信聊天框按 ${pasteKey} 即可发送「${filename}」`,
        );
        return { ok: true, channel: "desktop-clipboard", wechatOpened: res.wechatOpened };
      }
      if (res.error) {
        showInAppToast("文件准备失败", res.error);
      }
    } catch (err) {
      showInAppToast("文件复制失败", err instanceof Error ? err.message : "请重试");
    }
  }

  // 2. Mobile Native App (iOS / Android via ReactNativeWebView)
  if (typeof window !== "undefined" && window.ReactNativeWebView?.postMessage && absUrl) {
    try {
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          type: "share_file",
          url: absUrl,
          filename,
          mimeType,
          title,
          preferWeChat,
        }),
      );
      showInAppToast("正在准备发送文件…", filename);
      return { ok: true, channel: "mobile-native" };
    } catch {
      // fall through
    }
  }

  // 3. Modern Mobile / Desktop Browsers (Web Share API Level 2 — real File object)
  const canUseWebShare =
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    !isWeChatInAppBrowser();

  if (canUseWebShare && absUrl && typeof navigator.canShare === "function") {
    try {
      const headers: Record<string, string> = {};
      if (typeof window !== "undefined") {
        const token = localStorage.getItem("dr_token");
        const parsed = new URL(absUrl, window.location.origin);
        if (token && parsed.origin === window.location.origin) {
          headers["Authorization"] = `Bearer ${token}`;
        }
      }
      const resp = await fetch(absUrl, { headers });
      if (resp.ok) {
        const contentLen = Number(resp.headers.get("content-length") || "0");
        if (!contentLen || contentLen <= MAX_BROWSER_SHARE_FILE_BYTES) {
          const blob = await resp.blob();
          if (blob.size > 0 && blob.size <= MAX_BROWSER_SHARE_FILE_BYTES) {
            const file = new File([blob], filename, { type: blob.type || mimeType });
            const shareData: ShareData = { files: [file], title };
            if (navigator.canShare(shareData)) {
              await navigator.share(shareData);
              return { ok: true, channel: "web-share-file" };
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { ok: false, channel: "cancelled" };
      }
      // Fall through to URL share / clipboard
    }
  }

  // 4. Web Share API Level 1 (URL fallback)
  if (canUseWebShare && absUrl) {
    try {
      await navigator.share({ title, url: absUrl });
      return { ok: true, channel: "web-share-url" };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { ok: false, channel: "cancelled" };
      }
    }
  }

  // 5. Final fallback: copy URL to clipboard
  if (absUrl) {
    const copied = await copyTextFallback(absUrl);
    if (copied) {
      showInAppToast(
        isWeChatInAppBrowser() ? "已复制文件直链" : "已复制文件链接",
        isWeChatInAppBrowser()
          ? "可在微信内直接粘贴发送，或在系统浏览器打开保存原件"
          : `可在微信中粘贴发送「${filename}」`,
      );
      return { ok: true, channel: "clipboard-url" };
    }
  }

  return { ok: false, channel: "error", error: "当前环境暂不支持分享该文件" };
}
