"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { desktop } from "@/lib/desktop";
import { shouldAutoOpenInspector } from "@/lib/ask/layout-budget";
import { deviceOfCall, rememberFileDevice, setLocalDeviceName, type FileDevice } from "@/lib/file-devices";
import { detectMediaType, dirOfPath, getFilenameFromUrl, hasWildcard, isLocalFilePath, resolveRelativeLink, safeDecodePath, type MediaType } from "./media-utils";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

/** The device a local path in a chat belongs to, so the workbench opens it from there. */
function rememberPathDevice(url: string, device: FileDevice | undefined) {
  if (device && isLocalFilePath(url)) rememberFileDevice(safeDecodePath(url.replace(/^file:\/\//, "")), device);
}

export interface MediaItem {
  id: string;
  url: string;
  title: string;
  type: MediaType;
  localPath?: string | null;
  content?: string | null;
}

export interface MediaInspectorActions {
  openMedia: (item: MediaItem) => void;
  /** `device`: the device the file is on (a task's device), when known. */
  openMediaByUrl: (url: string, title?: string, content?: string | null, device?: FileDevice) => void;
  closeInspector: () => void;
  toggleInspector: () => void;
  selectIndex: (index: number) => void;
  nextMedia: () => void;
  prevMedia: () => void;
  registerMedia: (item: { url: string; title?: string; type?: MediaType; localPath?: string | null; id?: string; content?: string | null }) => void;
  syncTurnsMedia: (turns: Array<{ content?: string | null; role?: string | null; toolCalls?: unknown[]; thinking?: string | null; attachments?: Array<{ id?: string; name?: string; url?: string; kind?: string }> }>) => void;
  refreshActiveMedia: () => void;
}

interface MediaInspectorContextType extends MediaInspectorActions {
  mediaList: MediaItem[];
  activeMedia: MediaItem | null;
  isOpen: boolean;
  refreshKey: number;
}

const MediaInspectorContext = createContext<MediaInspectorContextType | null>(null);
const MediaInspectorActionsContext = createContext<MediaInspectorActions | null>(null);
const MediaInspectorOpenContext = createContext<boolean>(false);

/**
 * Scan Markdown string to discover media links (video, audio, image, pdf, markdown).
 * `baseDir`: the folder of the file the text is from, for its relative links; without it they are left
 * out (they'd open nothing).
 */
/**
 * Whether a link found in a reply names something the workbench can open: not a pattern (`*.png`) and not
 * a site-root path of some web page the agent read (`/assets/third-parties/azure.png`), which is neither a
 * file on the user's devices nor on memento's server. Those showed as "file missing or offline".
 */
export function openableMediaLink(url: string): boolean {
  const u = safeDecodePath(url.trim());
  if (hasWildcard(u)) return false;
  if (u.startsWith("/") && !u.startsWith("//") && !isLocalFilePath(u) && !/^\/(api|artifacts|documents|article)\//.test(u)) return false;
  return true;
}

export function extractMediaFromMarkdown(text: string, baseDir?: string | null): Array<{ url: string; title: string; type: MediaType }> {
  const list: Array<{ url: string; title: string; type: MediaType }> = [];
  if (!text) return list;

  const seenUrls = new Set<string>();

  // 1. Markdown link / image syntax: [title](url) or ![alt](url)
  const linkRegex = /!?\[([^\]]*)\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(text)) !== null) {
    const rawTitle = match[1]?.trim();
    const rawUrl = match[2]?.trim();
    if (!rawUrl) continue;
    const cleanUrl = resolveRelativeLink(rawUrl.split(" ")[0], baseDir); // handle possible markdown titles like (url "title")
    if (!cleanUrl || !openableMediaLink(cleanUrl)) continue;
    const type = detectMediaType(cleanUrl);
    if (type !== "unknown" && !seenUrls.has(cleanUrl)) {
      seenUrls.add(cleanUrl);
      const decodedTitle = safeDecodePath(rawTitle || getFilenameFromUrl(cleanUrl));
      list.push({ url: cleanUrl, title: decodedTitle || "media-file", type });
    }
  }

  // 2. Direct absolute path or file:// occurrences on a line (handles bare paths, quotes, backticks or brackets)
  const pathRegex = /(?:^|[\s`"'\(<\[])((\/|file:\/\/|[a-zA-Z]:[/\\])[^\s"'`>\)\]]+\.(mp4|webm|mov|mkv|m4v|mp3|wav|m4a|png|jpg|jpeg|gif|webp|pdf|md|markdown|srt|vtt|pptx|ppt|key|potx|xlsx|xls|csv|tsv|ods|docx|doc|rtf|txt|log))(?=[\s`"'\)>\]]|$)/gi;
  while ((match = pathRegex.exec(text)) !== null) {
    const rawUrl = match[1]?.trim();
    if (rawUrl && !seenUrls.has(rawUrl) && openableMediaLink(rawUrl)) {
      const type = detectMediaType(rawUrl);
      if (type !== "unknown") {
        seenUrls.add(rawUrl);
        list.push({ url: rawUrl, title: safeDecodePath(getFilenameFromUrl(rawUrl)), type });
      }
    }
  }

  return list;
}

export function MediaInspectorProvider({ children }: { children: React.ReactNode }) {
  const [mediaList, setMediaList] = useState<MediaItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [refreshKey, setRefreshKey] = useState<number>(0);

  const mediaListRef = useRef<MediaItem[]>(mediaList);
  const activeIdRef = useRef<string | null>(activeId);
  const isOpenRef = useRef<boolean>(isOpen);

  const refreshActiveMedia = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);

  const userManuallyClosedRef = useRef<boolean>(false);

  // In the desktop app: which device this computer is, so its own files are read from disk
  useEffect(() => {
    const d = desktop();
    if (!d) return;
    void d.daemon
      .status()
      .then((s) => setLocalDeviceName(s.status?.deviceName))
      .catch((err) => { logWebDiagIfUnexpected("MediaInspectorContext:MediaInspectorProvider", err); });
    return typeof d.daemon.onStatus === "function" ? d.daemon.onStatus((s) => setLocalDeviceName(s.deviceName)) : undefined;
  }, []);

  const activeMedia = useMemo(() => {
    if (!activeId) return mediaList[mediaList.length - 1] || null;
    return mediaList.find((m) => m.id === activeId) || mediaList[mediaList.length - 1] || null;
  }, [mediaList, activeId]);

  const registerMedia = useCallback(
    (item: { url: string; title?: string; type?: MediaType; localPath?: string | null; id?: string; content?: string | null }) => {
      const prev = mediaListRef.current;
      const cleanUrl = safeDecodePath(item.url);
      if (prev.some((m) => safeDecodePath(m.url) === cleanUrl)) {
        return; // 引用不变，杜绝无意义重渲染
      }
      const newItem: MediaItem = {
        id: item.id || `media-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        url: item.url,
        title: item.title || getFilenameFromUrl(item.url),
        type: item.type || detectMediaType(item.url),
        localPath: isLocalFilePath(item.url) ? safeDecodePath(item.url.replace(/^file:\/\//, "")) : null,
        content: item.content || null,
      };
      const next = [...prev, newItem];
      mediaListRef.current = next;
      setMediaList(next);
    },
    []
  );

  const openMedia = useCallback((item: MediaItem) => {
    userManuallyClosedRef.current = false;
    setRefreshKey((k) => k + 1);
    const prev = mediaListRef.current;
    const cleanUrl = safeDecodePath(item.url);
    const existing = prev.find((m) => safeDecodePath(m.url) === cleanUrl);
    if (existing) {
      activeIdRef.current = existing.id;
      setActiveId(existing.id);
    } else {
      const next = [...prev, item];
      mediaListRef.current = next;
      setMediaList(next);
      activeIdRef.current = item.id;
      setActiveId(item.id);
    }
    isOpenRef.current = true;
    setIsOpen(true);
  }, []);

  const openMediaByUrl = useCallback((url: string, title?: string, content?: string | null, device?: FileDevice) => {
    rememberPathDevice(url, device);
    userManuallyClosedRef.current = false;
    setRefreshKey((k) => k + 1);
    const cleanUrl = safeDecodePath(url);
    const prev = mediaListRef.current;
    const existingIdx = prev.findIndex((m) => safeDecodePath(m.url) === cleanUrl);
    if (existingIdx >= 0) {
      const existing = prev[existingIdx]!;
      if (content && content !== existing.content) {
        const updatedItem: MediaItem = { ...existing, content };
        const next = [...prev.slice(0, existingIdx), updatedItem, ...prev.slice(existingIdx + 1)];
        mediaListRef.current = next;
        setMediaList(next);
      }
      activeIdRef.current = existing.id;
      setActiveId(existing.id);
      isOpenRef.current = true;
      setIsOpen(true);
      return;
    }
    const typeFromUrl = detectMediaType(url);
    const typeFromTitle = typeFromUrl !== "unknown" ? typeFromUrl : detectMediaType(title);
    // Uploaded user text/code attachments (/api/media/file/...) open in the plain-text viewer even when their
    // extension (.json/.ts/.py) is intentionally excluded from automatic task-step workbench scanning.
    const type: MediaType =
      typeFromTitle !== "unknown"
        ? typeFromTitle
        : url.includes("/api/media/file/")
          ? "document"
          : "unknown";
    const newItem: MediaItem = {
      id: `media-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      url,
      title: title || safeDecodePath(getFilenameFromUrl(url)),
      type,
      localPath: isLocalFilePath(url) ? safeDecodePath(url.replace(/^file:\/\//, "")) : null,
      content: content || null,
    };
    const next = [...prev, newItem];
    mediaListRef.current = next;
    setMediaList(next);
    activeIdRef.current = newItem.id;
    setActiveId(newItem.id);
    isOpenRef.current = true;
    setIsOpen(true);
  }, []);

  const closeInspector = useCallback(() => {
    userManuallyClosedRef.current = true;
    isOpenRef.current = false;
    setIsOpen(false);
  }, []);

  const toggleInspector = useCallback(() => {
    const next = !isOpenRef.current;
    userManuallyClosedRef.current = !next;
    isOpenRef.current = next;
    setIsOpen(next);
  }, []);

  const selectIndex = useCallback((index: number) => {
    userManuallyClosedRef.current = false;
    const list = mediaListRef.current;
    if (index >= 0 && index < list.length) {
      const targetId = list[index]!.id;
      activeIdRef.current = targetId;
      setActiveId(targetId);
      isOpenRef.current = true;
      setIsOpen(true);
    }
  }, []);

  const nextMedia = useCallback(() => {
    const list = mediaListRef.current;
    if (list.length === 0) return;
    const currId = activeIdRef.current;
    const idx = currId ? list.findIndex((m) => m.id === currId) : list.length - 1;
    const safeIdx = idx >= 0 ? idx : 0;
    const nextId = list[(safeIdx + 1) % list.length]!.id;
    activeIdRef.current = nextId;
    setActiveId(nextId);
  }, []);

  const prevMedia = useCallback(() => {
    const list = mediaListRef.current;
    if (list.length === 0) return;
    const currId = activeIdRef.current;
    const idx = currId ? list.findIndex((m) => m.id === currId) : list.length - 1;
    const safeIdx = idx >= 0 ? idx : 0;
    const prevId = list[(safeIdx - 1 + list.length) % list.length]!.id;
    activeIdRef.current = prevId;
    setActiveId(prevId);
  }, []);

  const syncTurnsMedia = useCallback((turns: Array<{ content?: string | null; role?: string | null; toolCalls?: unknown[]; thinking?: string | null; attachments?: Array<{ id?: string; name?: string; url?: string; kind?: string }> }>) => {
    const discovered: MediaItem[] = [];
    const seen = new Set<string>();

    // `device`: the device of the task whose call this text is in (its files are on it)
    // `baseDir`: the folder of the file the text was read from (an agent's Read of a Markdown file)
    const scanAndAdd = (text?: string | null, device?: FileDevice, baseDir?: string) => {
      if (!text || typeof text !== "string") return;
      const extracted = extractMediaFromMarkdown(text, baseDir);
      for (const item of extracted) {
        rememberPathDevice(item.url, device);
        const key = safeDecodePath(item.url);
        if (!seen.has(key)) {
          seen.add(key);
          discovered.push({
            id: `media-turn-${key}`,
            url: item.url,
            title: item.title,
            type: item.type,
            localPath: isLocalFilePath(item.url) ? safeDecodePath(item.url.replace(/^file:\/\//, "")) : null,
          });
        }
      }
    };

    const scanDeep = (obj: unknown, device?: FileDevice, baseDir?: string) => {
      if (!obj) return;
      if (typeof obj === "string") {
        scanAndAdd(obj, device, baseDir);
      } else if (Array.isArray(obj)) {
        for (const item of obj) scanDeep(item, device, baseDir);
      } else if (typeof obj === "object") {
        const step = obj as { kind?: unknown; detail?: unknown };
        const own = deviceOfCall(obj) ?? device;
        // A step of an agent run on a file ({kind: "tool", detail: <its path>, output}): links in what it
        // printed are relative to that file's folder
        const base = step.kind === "tool" && typeof step.detail === "string" && isLocalFilePath(step.detail) ? dirOfPath(step.detail) : baseDir;
        for (const [k, val] of Object.entries(obj)) {
          if (k === "image_base64" || k === "bytes") continue;
          scanDeep(val, own, base);
        }
      }
    };

    const registerAttachment = (att: { id?: string; name?: string; url?: string; kind?: string }) => {
      if (!att?.url) return;
      const key = safeDecodePath(att.url);
      if (seen.has(key)) return;
      const detected = detectMediaType(att.name || att.url);
      const mappedType: MediaType =
        detected !== "unknown"
          ? detected
          : att.kind === "audio"
            ? "audio"
            : att.kind === "video"
              ? "video"
              : att.kind === "image"
                ? "image"
                : att.kind === "document" || att.kind === "text"
                  ? "document"
                  : "unknown";
      if (mappedType === "unknown") return;
      seen.add(key);
      discovered.push({
        id: `media-att-${att.id || key}`,
        url: att.url,
        title: att.name || safeDecodePath(getFilenameFromUrl(att.url)),
        type: mappedType,
        localPath: null,
      });
    };

    for (const turn of turns) {
      if (Array.isArray(turn.attachments)) {
        for (const att of turn.attachments) registerAttachment(att);
      }
      if (Array.isArray(turn.toolCalls)) {
        for (const tc of turn.toolCalls) {
          const events = (tc as { result?: { events?: unknown[] } })?.result?.events;
          if (!Array.isArray(events)) continue;
          for (const ev of events) {
            if (!ev || typeof ev !== "object") continue;
            const rec = ev as { kind?: unknown; attachments?: Array<{ id?: string; name?: string; url?: string; kind?: string }> };
            if (rec.kind === "steer" && Array.isArray(rec.attachments)) {
              for (const att of rec.attachments) registerAttachment(att);
            }
          }
        }
      }
      scanDeep(turn.content);
      scanDeep(turn.thinking);
      if (turn.toolCalls) {
        scanDeep(turn.toolCalls);
      }
    }

    const prev = mediaListRef.current;
    // 深度比对 discovered 和 prev 是否相同，若完全相同则返回原 prev 引用，彻底杜绝死循环
    let isSame = prev.length === discovered.length;
    if (isSame) {
      for (let i = 0; i < prev.length; i++) {
        if (safeDecodePath(prev[i]!.url) !== safeDecodePath(discovered[i]!.url)) {
          isSame = false;
          break;
        }
      }
    }

    // 如果有媒体，且用户未在当前会话显式关闭，自动展开为第三栏视窗 (仅在 >= 1280px 宽桌面自动停靠，1024-1279px 与移动端不主动挤占主对话)
    if (discovered.length > 0) {
      if (!userManuallyClosedRef.current) {
        const isDesktopLarge = typeof window !== "undefined" ? shouldAutoOpenInspector(window.innerWidth) : true;
        if (isDesktopLarge && !isOpenRef.current) {
          isOpenRef.current = true;
          setIsOpen(true);
        }
      }
    } else {
      // 当前对话无媒体，重置手动关闭状态并收起第三栏
      userManuallyClosedRef.current = false;
      if (isOpenRef.current) {
        isOpenRef.current = false;
        setIsOpen(false);
      }
    }

    if (!isSame) {
      mediaListRef.current = discovered;
      setMediaList(discovered);
    }
  }, []);

  const actions = useMemo<MediaInspectorActions>(
    () => ({
      openMedia,
      openMediaByUrl,
      closeInspector,
      toggleInspector,
      selectIndex,
      nextMedia,
      prevMedia,
      registerMedia,
      syncTurnsMedia,
      refreshActiveMedia,
    }),
    [
      openMedia,
      openMediaByUrl,
      closeInspector,
      toggleInspector,
      selectIndex,
      nextMedia,
      prevMedia,
      registerMedia,
      syncTurnsMedia,
      refreshActiveMedia,
    ]
  );

  const value = useMemo<MediaInspectorContextType>(
    () => ({
      mediaList,
      activeMedia,
      isOpen,
      refreshKey,
      ...actions,
    }),
    [mediaList, activeMedia, isOpen, refreshKey, actions]
  );

  return (
    <MediaInspectorActionsContext.Provider value={actions}>
      <MediaInspectorOpenContext.Provider value={isOpen}>
        <MediaInspectorContext.Provider value={value}>{children}</MediaInspectorContext.Provider>
      </MediaInspectorOpenContext.Provider>
    </MediaInspectorActionsContext.Provider>
  );
}

export function useMediaInspector() {
  return useContext(MediaInspectorContext);
}

/** Stable action callbacks only: never triggers re-renders when mediaList/activeMedia/isOpen changes. */
export function useMediaInspectorActions() {
  return useContext(MediaInspectorActionsContext);
}

/** Only subscribes to the boolean open/closed state of the inspector drawer. */
export function useMediaInspectorOpen() {
  return useContext(MediaInspectorOpenContext);
}
