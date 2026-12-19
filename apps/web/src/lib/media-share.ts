"use client";

import { getApiBase } from "./api-client";
import { desktop } from "./desktop";
import { showInAppToast, triggerHapticFeedback } from "./native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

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
    } catch (err) {
      logWebDiagIfUnexpected("media-share:deriveShareFilename", err);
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

function isMacOsEnv(): boolean {
  const d = desktop();
  if (d?.platform) return d.platform === "darwin";
  if (typeof document !== "undefined" && document.documentElement?.dataset?.os) {
    return document.documentElement.dataset.os === "macos";
  }
  if (typeof navigator !== "undefined") {
    return /Mac/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

/**
 * Electron's native `ShareMenu` is strictly macOS-only (`process.platform === "darwin"`).
 * Hide it completely on Windows/Linux (even against older v1.0.208 shells that exposed the IPC stub)
 * so users never see a redundant/silent-noop "系统分享菜单" next to "发给微信".
 */
export function canUseDesktopSystemShareMenu(): boolean {
  const d = desktop();
  if (!d?.share) return false;
  if (d.share.canSystemShareMenu === false) return false;
  if (!isMacOsEnv()) return false;
  return typeof d.share.openSystemShareMenu === "function";
}

export interface ConversationShareCapabilities {
  /** True when the client exposes a single OS/browser share sheet (iOS/Android App or Web Share API) that already includes WeChat. */
  useUnifiedSystemShare: boolean;
  /** True on Desktop Electron or desktop browsers without Web Share API: show 1-click "发给微信". */
  showWeChatQuickShare: boolean;
  /** True ONLY on macOS Desktop Electron when native ShareMenu for links is available alongside WeChat quick share. */
  showDesktopSystemShare: boolean;
  /** True on macOS for shortcut key hints (⌘V vs Ctrl+V). */
  isMac: boolean;
}

/**
 * Determine non-overlapping conversation share buttons for the current platform:
 * - iOS/Android App & Web Share browsers: single "系统分享（微信等）" button (no duplicate WeChat button).
 * - Windows/Linux Desktop: single "发给微信" button (copies link + activates WeChat; no broken system share menu).
 * - macOS Desktop: primary "发给微信" + secondary "系统分享" (native macOS ShareMenu with AirDrop/WeChat/Mail).
 */
export function getConversationShareCapabilities(): ConversationShareCapabilities {
  const isMac = isMacOsEnv();
  if (typeof window === "undefined") {
    return { useUnifiedSystemShare: false, showWeChatQuickShare: true, showDesktopSystemShare: false, isMac };
  }
  const d = desktop();
  if (d) {
    const canMacLinkMenu =
      isMac &&
      d.share?.canSystemShareMenu !== false &&
      typeof d.share?.openSystemShareLink === "function";
    return {
      useUnifiedSystemShare: false,
      showWeChatQuickShare: true,
      showDesktopSystemShare: canMacLinkMenu,
      isMac,
    };
  }
  if (window.ReactNativeWebView?.postMessage) {
    return { useUnifiedSystemShare: true, showWeChatQuickShare: false, showDesktopSystemShare: false, isMac };
  }
  const hasWebShare =
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    !isWeChatInAppBrowser();
  if (hasWebShare) {
    return { useUnifiedSystemShare: true, showWeChatQuickShare: false, showDesktopSystemShare: false, isMac };
  }
  return { useUnifiedSystemShare: false, showWeChatQuickShare: true, showDesktopSystemShare: false, isMac };
}

async function copyTextFallback(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      logWebDiagIfUnexpected("media-share:copyTextFallback", err);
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
  let desktopFailureReason: string | undefined;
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
      desktopFailureReason = res.error;
    } catch (err) {
      desktopFailureReason = err instanceof Error ? err.message : "请重试";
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
    } catch (err) {
      logWebDiagIfUnexpected("media-share:shareMediaFile", err);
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
        desktopFailureReason
          ? "原件拉取失败，已改为复制文件链接"
          : isWeChatInAppBrowser()
            ? "已复制文件直链"
            : "已复制文件链接",
        desktopFailureReason
          ? `${desktopFailureReason}；可在微信中粘贴发送「${filename}」`
          : isWeChatInAppBrowser()
            ? "可在微信内直接粘贴发送，或在系统浏览器打开保存原件"
            : `可在微信中粘贴发送「${filename}」`,
      );
      return { ok: true, channel: "clipboard-url" };
    }
  }

  if (desktopFailureReason) {
    showInAppToast("文件准备失败", desktopFailureReason);
  }
  return { ok: false, channel: "error", error: desktopFailureReason || "当前环境暂不支持分享该文件" };
}

/**
 * Invoke macOS native ShareMenu (AirDrop, WeChat share extension, Mail, Messages) for a file.
 * Surfaces clear error feedback instead of failing silently.
 */
export async function openSystemShareForFile(options: {
  localPath?: string | null;
  url?: string;
  filename?: string;
  title?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const d = desktop();
  if (!canUseDesktopSystemShareMenu() || !d?.share?.openSystemShareMenu) {
    showInAppToast("当前系统暂不支持系统分享菜单", "请直接点击「发给微信」发送文件");
    return { ok: false, error: "unsupported" };
  }
  const filename = deriveShareFilename(options.filename || options.title, options.url, options.localPath);
  const absUrl = resolveAbsoluteShareUrl(options.url);
  try {
    const res = await d.share.openSystemShareMenu({
      localPath: options.localPath || undefined,
      url: absUrl || undefined,
      filename,
    });
    if (!res.ok) {
      showInAppToast("系统分享打开失败", res.error || "请重试");
      return { ok: false, error: res.error };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "请重试";
    showInAppToast("系统分享打开失败", msg);
    return { ok: false, error: msg };
  }
}

export interface ShareLinkOptions {
  url: string;
  title?: string;
  text?: string;
}

export interface ShareLinkResult {
  ok: boolean;
  channel: "desktop-wechat" | "desktop-system-menu" | "mobile-native" | "web-share" | "clipboard" | "cancelled" | "error";
  wechatOpened?: boolean;
  error?: string;
}

function buildLinkShareCopyPayload(options: ShareLinkOptions): string {
  const title = (options.title || "").trim();
  const url = (options.url || "").trim();
  const text = (options.text || "").trim();
  if (text && url) return text.includes(url) ? text : `${text}\n${url}`;
  if (title && url) return `${title}\n${url}`;
  return url || text || title;
}

/**
 * Send a conversation / page share link straight to WeChat (Desktop: copy + activate WeChat;
 * Mobile App / Web Share browser: invoke OS native share sheet where WeChat sits directly).
 */
export async function shareLinkToWeChat(options: ShareLinkOptions): Promise<ShareLinkResult> {
  triggerHapticFeedback(12);
  const url = (options.url || "").trim();
  const title = (options.title || "Memento").trim();
  if (!url) return { ok: false, channel: "error", error: "无效的分享链接" };

  const d = desktop();
  const pasteKey = isMacOsEnv() ? "⌘V" : "Ctrl+V";
  if (d) {
    if (typeof d.share?.copyTextForWeChat === "function") {
      try {
        const res = await d.share.copyTextForWeChat({
          title,
          url,
          text: options.text,
          openWeChat: true,
        });
        if (res.ok) {
          showInAppToast(
            res.wechatOpened ? "已复制链接并打开微信" : "已复制对话分享链接",
            `切入任意微信聊天框按 ${pasteKey} 即可发送`,
          );
          return { ok: true, channel: "desktop-wechat", wechatOpened: res.wechatOpened };
        }
      } catch (err) {
        logWebDiagIfUnexpected("media-share:shareLinkToWeChat", err);
      }
    }
    const copied = await copyTextFallback(buildLinkShareCopyPayload({ url, title, text: options.text }));
    if (copied) {
      showInAppToast("已复制对话分享链接", `切入微信聊天框按 ${pasteKey} 即可发送`);
      return { ok: true, channel: "clipboard" };
    }
    return { ok: false, channel: "error", error: "复制分享链接失败" };
  }

  return await openSystemShareForLink({ url, title, text: options.text });
}

/**
 * Invoke native OS system share sheet for a conversation / page link:
 * - Mobile App (iOS UIActivityViewController / Android Sharesheet): includes WeChat directly.
 * - macOS Desktop (Electron ShareMenu): AirDrop, WeChat share extension, Mail, Messages.
 * - Mobile/Modern Browsers: Web Share API (`navigator.share`).
 * - Fallback: copies URL to clipboard with toast.
 */
export async function openSystemShareForLink(options: ShareLinkOptions): Promise<ShareLinkResult> {
  triggerHapticFeedback(12);
  const url = (options.url || "").trim();
  const title = (options.title || "Memento").trim();
  if (!url) return { ok: false, channel: "error", error: "无效的分享链接" };

  // 1. Mobile Native App (iOS / Android via ReactNativeWebView)
  if (typeof window !== "undefined" && window.ReactNativeWebView?.postMessage) {
    await copyTextFallback(url);
    try {
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          type: "share",
          url,
          title,
          text: options.text || undefined,
        }),
      );
      return { ok: true, channel: "mobile-native" };
    } catch (err) {
      logWebDiagIfUnexpected("media-share:openSystemShareForLink", err);
    }
  }

  // 2. macOS Desktop Electron native ShareMenu
  const d = desktop();
  if (d && isMacOsEnv() && typeof d.share?.openSystemShareLink === "function") {
    try {
      const res = await d.share.openSystemShareLink({ title, url, text: options.text });
      if (res.ok) {
        return { ok: true, channel: "desktop-system-menu" };
      }
      if (res.error && !res.unsupported) {
        showInAppToast("系统分享打开失败", res.error);
      }
    } catch (err) {
      showInAppToast("系统分享打开失败", err instanceof Error ? err.message : "请重试");
    }
  }

  // 3. Web Share API (iOS Safari, Android Chrome, macOS Safari, Edge)
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    !isWeChatInAppBrowser()
  ) {
    try {
      await navigator.share({
        title,
        url,
        ...(options.text ? { text: options.text } : {}),
      });
      return { ok: true, channel: "web-share" };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { ok: false, channel: "cancelled" };
      }
    }
  }

  // 4. Guaranteed clipboard fallback
  const copied = await copyTextFallback(buildLinkShareCopyPayload({ url, title, text: options.text }));
  if (copied) {
    const pasteKey = isMacOsEnv() ? "⌘V" : "Ctrl+V";
    showInAppToast("已复制对话分享链接", `切入微信聊天框按 ${pasteKey} 即可发送`);
    return { ok: true, channel: "clipboard" };
  }
  return { ok: false, channel: "error", error: "当前环境暂不支持系统分享" };
}
