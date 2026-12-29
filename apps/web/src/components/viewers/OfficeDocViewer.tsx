"use client";

import dynamic from "next/dynamic";
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { useLandscapeFullscreen } from "@/hooks/useLandscapeFullscreen";
import { authFetch, isOwnUrl } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { fileDevice, onThisDevice } from "@/lib/file-devices";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { officeKind } from "@/lib/office-kind";
import { directFetch, viaRelay } from "@/lib/p2p";
import { openSafeUrlInNewTab, sanitizeSafeHref } from "@/lib/safe-url";
import type { MediaItem } from "./MediaInspectorContext";
import { isLocalFilePath, resolveMediaUrl, safeDecodePath } from "./media-utils";
import { useDirectSrc } from "./use-direct-src";
import { tokenizeCodeToLines, type CodeLineToken } from "./markdown/highlight";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

/**
 * Minimal sandbox capability set required for Microsoft Office Online Viewer
 * (`view.officeapps.live.com`) to render cross-origin Word/Excel/PowerPoint previews
 * while blocking top-level navigation hijacks and modal traps.
 */
export const OFFICE_ONLINE_IFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups";

const OfficePreview = dynamic(
  () => import("./OfficePreview").then((m) => m.OfficePreview),
  { ssr: false },
);

/**
 * The file itself in the workbench: Word / PowerPoint / Excel read in the page; the older binary formats
 * (doc, ppt, xls, key …) can't be, and say so. Never an iframe on the file: a browser downloads what it
 * can't show, which in the desktop app popped up a save dialog by itself.
 */
function OfficeInline({ url, ext, fullscreen = false, onOpenNative }: { url: string; ext: string; fullscreen?: boolean; onOpenNative?: () => void }) {
  if (officeKind(ext) !== null) return <OfficePreview url={url} ext={ext} fullscreen={fullscreen} />;
  return (
    <div className="p-6 text-center text-xs text-[var(--aurora-fg3)] flex flex-col items-center gap-2">
      <p className="font-semibold text-[var(--aurora-fg1)]">{ext.toUpperCase()} 是旧版二进制格式，不能在应用内预览</p>
      <p>可以用系统应用打开或下载；另存为 {ext === "doc" || ext === "rtf" ? "docx" : ext === "xls" ? "xlsx" : "pptx"} 后就能直接在这里看。</p>
      {onOpenNative && (
        <button
          type="button"
          onClick={onOpenNative}
          className="mt-1 px-3 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium transition-colors cursor-pointer"
        >
          用系统应用打开
        </button>
      )}
    </div>
  );
}

const PLAIN_TEXT_EXTS = new Set([
  "txt", "log", "json", "jsonl", "jsonc", "yaml", "yml", "xml", "toml", "ini", "conf", "cfg", "env",
  "sql", "css", "scss", "html", "htm", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "py", "rb", "go", "rs", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "php",
  "sh", "bash", "zsh", "ps1", "diff", "patch", "dockerfile",
]);

const INITIAL_VISIBLE_CODE_LINES = 1500;

function renderHighlightedLine(
  lineText: string,
  tokens: CodeLineToken[] | null,
  lowerNeedle: string,
  lineIdx: number,
): React.ReactNode {
  const effectiveTokens: CodeLineToken[] =
    tokens && tokens.length > 0 ? tokens : lineText ? [{ text: lineText }] : [];
  if (effectiveTokens.length === 0) return "\u00A0";

  if (!lowerNeedle) {
    return effectiveTokens.map((tok, idx) =>
      tok.className ? (
        <span key={`${lineIdx}-${idx}`} className={tok.className}>
          {tok.text}
        </span>
      ) : (
        <React.Fragment key={`${lineIdx}-${idx}`}>{tok.text}</React.Fragment>
      ),
    );
  }

  const lowerLine = lineText.toLowerCase();
  const needleLen = lowerNeedle.length;
  const ranges: Array<[number, number]> = [];
  let searchPos = 0;
  while ((searchPos = lowerLine.indexOf(lowerNeedle, searchPos)) !== -1) {
    ranges.push([searchPos, searchPos + needleLen]);
    searchPos += needleLen;
  }

  if (ranges.length === 0) {
    return effectiveTokens.map((tok, idx) =>
      tok.className ? (
        <span key={`${lineIdx}-${idx}`} className={tok.className}>
          {tok.text}
        </span>
      ) : (
        <React.Fragment key={`${lineIdx}-${idx}`}>{tok.text}</React.Fragment>
      ),
    );
  }

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let rangeIdx = 0;
  let partKey = 0;

  for (const tok of effectiveTokens) {
    const tokStart = cursor;
    const tokEnd = tokStart + tok.text.length;
    let pos = tokStart;

    while (rangeIdx < ranges.length && ranges[rangeIdx]![1] <= pos) {
      rangeIdx++;
    }

    while (pos < tokEnd) {
      const currentRange = rangeIdx < ranges.length ? ranges[rangeIdx]! : null;
      if (!currentRange || currentRange[0] >= tokEnd) {
        const seg = tok.text.slice(pos - tokStart);
        nodes.push(
          tok.className ? (
            <span key={`${lineIdx}-${partKey++}`} className={tok.className}>
              {seg}
            </span>
          ) : (
            <React.Fragment key={`${lineIdx}-${partKey++}`}>{seg}</React.Fragment>
          ),
        );
        pos = tokEnd;
      } else if (pos < currentRange[0]) {
        const end = Math.min(currentRange[0], tokEnd);
        const seg = tok.text.slice(pos - tokStart, end - tokStart);
        nodes.push(
          tok.className ? (
            <span key={`${lineIdx}-${partKey++}`} className={tok.className}>
              {seg}
            </span>
          ) : (
            <React.Fragment key={`${lineIdx}-${partKey++}`}>{seg}</React.Fragment>
          ),
        );
        pos = end;
      } else {
        const end = Math.min(currentRange[1], tokEnd);
        const seg = tok.text.slice(pos - tokStart, end - tokStart);
        nodes.push(
          <mark
            key={`${lineIdx}-${partKey++}`}
            className="rounded-[2px] bg-[var(--aurora-warn-soft)] text-[var(--aurora-fg1)] ring-1 ring-[var(--aurora-warn)]/45 px-0.5"
          >
            {tok.className ? <span className={tok.className}>{seg}</span> : seg}
          </mark>,
        );
        pos = end;
        if (pos >= currentRange[1]) {
          rangeIdx++;
        }
      }
    }

    cursor = tokEnd;
  }

  return nodes;
}

function isPlainTextPreviewExt(ext: string): boolean {
  return PLAIN_TEXT_EXTS.has(ext);
}

function isTextFetchExt(ext: string): boolean {
  return ext === "csv" || ext === "tsv" || isPlainTextPreviewExt(ext);
}

function formatPlainTextSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getPlainTextStats(text: string): string {
  const lineCount = text.length === 0 ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
  const bytes = new TextEncoder().encode(text).length;
  return `${lineCount} 行 · ${formatPlainTextSize(bytes)}`;
}

const subscribeNoop = () => () => {};
const getClientMounted = () => true;
const getServerMounted = () => false;

const PRIVATE_OR_LOOPBACK_HOST_RE =
  /^(?:localhost|.*\.localhost|.*\.local|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|0\.0\.0\.0|\[?::1\]?|\[?fe80:.*\]?|\[?fc[0-9a-f]{2}:.*\]?|\[?fd[0-9a-f]{2}:.*\]?)$/i;

function isPrivateOrInternalOfficeUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  if (parsed.username || parsed.password) return true;
  if (PRIVATE_OR_LOOPBACK_HOST_RE.test(parsed.hostname)) return true;
  if (/^\/api\/(?:devices|media)\//i.test(parsed.pathname)) return true;
  if (
    parsed.searchParams.has("ticket") ||
    parsed.searchParams.has("token") ||
    parsed.searchParams.has("access_token")
  ) {
    return true;
  }
  return false;
}

/**
 * Strict allowlist deciding whether a document URL may be sent to Microsoft's
 * public cloud viewer (`view.officeapps.live.com`).
 *
 * Local device files (`C:\...`, `file:///...`, `/Users/...`), Memento server
 * relay URLs (`/api/devices/...`, `/api/media/...`), URLs bearing auth tickets
 * or credentials, and loopback/LAN hosts must NEVER be sent to a third-party viewer.
 */
export function canUseOfficeOnlineViewer(opts: {
  rawUrl: string;
  safePlayHref: string;
  isLocal: boolean;
  localPath?: string | null;
  relayUrl?: string | null;
}): boolean {
  if (opts.isLocal || opts.localPath || opts.relayUrl) return false;
  const raw = opts.rawUrl.trim();
  if (!/^https?:\/\//i.test(raw)) return false;
  if (!/^https?:\/\//i.test(opts.safePlayHref)) return false;
  if (isOwnUrl(raw) || isOwnUrl(opts.safePlayHref)) return false;
  if (isPrivateOrInternalOfficeUrl(raw) || isPrivateOrInternalOfficeUrl(opts.safePlayHref)) return false;
  return true;
}

export function OfficeDocViewer({ item }: { item: MediaItem }) {
  const resolved = resolveMediaUrl(item.url);
  const safeDownloadHref = sanitizeSafeHref(resolved.downloadUrl);
  const safePlayHref = sanitizeSafeHref(resolved.playUrl);
  const safeExternalHref = sanitizeSafeHref(resolved.downloadUrl || item.url);
  const displayTitle = item.title || resolved.filename || "办公文档";
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(displayTitle)?.[1] ?? /\.([a-z0-9]{1,8})$/i.exec(resolved.filename || "")?.[1] ?? item.type).toLowerCase();
  const isLocal = isLocalFilePath(item.url);
  // A PDF on another device straight from it (lib/p2p) when a direct path exists
  const { src: pdfSrc } = useDirectSrc(resolved, ext === "pdf" || item.type === "pdf");
  const safePdfSrc = pdfSrc ? sanitizeSafeHref(pdfSrc) : "";
  // Office's online viewer fetches the file itself: only a public external web address works there
  const officeOnline = canUseOfficeOnlineViewer({
    rawUrl: item.url,
    safePlayHref,
    isLocal,
    localPath: resolved.localPath,
    relayUrl: resolved.relayUrl,
  });

  const [textData, setTextData] = useState<string | null>(null);
  const [settledTextSig, setSettledTextSig] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);
  const [textCopied, setTextCopied] = useState<boolean>(false);
  const textCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lineNumbersPref, setLineNumbersPref] = useState<boolean | null>(null);
  const [wordWrap, setWordWrap] = useState<boolean>(true);
  const [findOpen, setFindOpen] = useState<boolean>(false);
  const [findQuery, setFindQuery] = useState<string>("");
  const [onlyMatchingLines, setOnlyMatchingLines] = useState<boolean>(false);
  const [visibleCodeLimit, setVisibleCodeLimit] = useState<number>(INITIAL_VISIBLE_CODE_LINES);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [viewEngine, setViewEngine] = useState<"embed" | "office" | "meta">("embed");
  const [prevItemUrl, setPrevItemUrl] = useState<string>(item.url);
  if (item.url !== prevItemUrl) {
    setPrevItemUrl(item.url);
    if (viewEngine !== "embed") {
      setViewEngine("embed");
    }
  }
  const activeViewEngine: "embed" | "office" | "meta" =
    viewEngine === "office" && !officeOnline ? "embed" : viewEngine;
  const [isDocFullscreen, setIsDocFullscreen] = useState<boolean>(false);
  const mounted = useSyncExternalStore(subscribeNoop, getClientMounted, getServerMounted);

  const {
    isLandscape: isDocLandscape,
    setLandscape: setDocLandscape,
    toggleLandscape: toggleDocLandscape,
    resetLandscape: resetDocLandscape,
    landscapeStyle: docLandscapeStyle,
  } = useLandscapeFullscreen({
    zIndex: 999999,
    onToggle: (next) => showInAppToast(next ? "已切换为横屏放映" : "已切换为竖屏模式", "16:9 幻灯片满屏放映"),
  });

  useMobileOverlay(isDocFullscreen, { bg: "#000000" });

  useEffect(() => {
    if (isDocFullscreen) {
      const orig = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = orig;
      };
    }
  }, [isDocFullscreen]);

  const resolvedPlayUrl = resolved.playUrl;
  const resolvedRelayUrl = resolved.relayUrl;
  const shouldUseRelay = viaRelay(resolved);
  const textFetchSig = isTextFetchExt(ext) ? `${item.url}\0${ext}\0${isLocal ? 1 : 0}\0${resolvedPlayUrl}` : "";
  const [prevTextFetchSig, setPrevTextFetchSig] = useState(textFetchSig);
  if (textFetchSig !== prevTextFetchSig) {
    setPrevTextFetchSig(textFetchSig);
    setTextData(null);
    setError(null);
    setSearch("");
    setTextCopied(false);
    setLineNumbersPref(null);
    setFindOpen(false);
    setFindQuery("");
    setOnlyMatchingLines(false);
    setVisibleCodeLimit(INITIAL_VISIBLE_CODE_LINES);
  }
  const loading = Boolean(textFetchSig) && settledTextSig !== textFetchSig;

  useEffect(() => {
    return () => {
      if (textCopyTimerRef.current) clearTimeout(textCopyTimerRef.current);
    };
  }, []);

  const plainTextStats = useMemo(
    () => (textData !== null && isPlainTextPreviewExt(ext) ? getPlainTextStats(textData) : null),
    [textData, ext],
  );

  const normalizedPlainText = useMemo(() => {
    if (textData === null || !isPlainTextPreviewExt(ext)) return "";
    return textData.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  }, [textData, ext]);

  const plainLines = useMemo(() => {
    if (!normalizedPlainText) return [] as string[];
    return normalizedPlainText.split("\n");
  }, [normalizedPlainText]);

  const highlightedLines = useMemo(() => {
    if (!normalizedPlainText || !isPlainTextPreviewExt(ext)) return null;
    const tokenized = tokenizeCodeToLines(normalizedPlainText, ext);
    if (!tokenized || tokenized.length !== plainLines.length) return null;
    return tokenized;
  }, [normalizedPlainText, ext, plainLines.length]);

  const trimmedFindQuery = findQuery.trim();
  const lowerFindQuery = trimmedFindQuery.toLowerCase();

  const textSearchMeta = useMemo(() => {
    if (!lowerFindQuery || plainLines.length === 0) {
      return { totalMatches: 0, matchedIndices: null as Set<number> | null };
    }
    let totalMatches = 0;
    const matchedIndices = new Set<number>();
    const qLen = lowerFindQuery.length;
    for (let i = 0; i < plainLines.length; i++) {
      const lowerLine = plainLines[i]!.toLowerCase();
      let pos = 0;
      let lineHits = 0;
      while ((pos = lowerLine.indexOf(lowerFindQuery, pos)) !== -1) {
        lineHits++;
        pos += qLen;
      }
      if (lineHits > 0) {
        totalMatches += lineHits;
        matchedIndices.add(i);
      }
    }
    return { totalMatches, matchedIndices };
  }, [plainLines, lowerFindQuery]);

  useEffect(() => {
    if (!textFetchSig) return;
    let active = true;

    const loadText = async () => {
      try {
        const decoded = safeDecodePath(item.url);
        let clean = decoded.replace(/^file:\/\//, "");
        if (/^\/[a-zA-Z]:[/\\]/.test(clean)) {
          clean = clean.slice(1);
        }
        const d = desktop();
        if (d && typeof d.readFile === "function" && isLocal && onThisDevice(fileDevice(clean)) !== false) {
          const res = await d.readFile(clean);
          if (res && typeof res.content === "string") {
            if (active) setTextData(res.content);
            return;
          }
        }
        if (shouldUseRelay && resolvedRelayUrl) {
          const direct = await directFetch(resolvedRelayUrl, 64 * 1024 * 1024);
          if (direct) {
            if (active) setTextData(new TextDecoder("utf-8").decode(direct));
            return;
          }
        }
        let res = await authFetch(resolvedPlayUrl).catch(() => null);
        if ((!res || !res.ok) && resolvedRelayUrl && resolvedPlayUrl !== resolvedRelayUrl) {
          // not on this computer: from its device through the relay
          res = await authFetch(resolvedRelayUrl);
        }
        if (!res) throw new Error("无法读取文本内容");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const txt = await res.text();
        if (active) setTextData(txt);
      } catch (e) {
        if (active) {
          setError((e instanceof Error && e.message) || "无法读取文本内容");
        }
      } finally {
        if (active) setSettledTextSig(textFetchSig);
      }
    };

    void loadText();
    return () => {
      active = false;
    };
  }, [item.url, isLocal, resolvedPlayUrl, resolvedRelayUrl, shouldUseRelay, textFetchSig]);

  const handleOpenNative = async () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.openPath === "function") {
      try {
        const err = await d.openPath(resolved.localPath);
        if (!err) {
          showInAppToast("已在本地系统程序中打开", displayTitle);
          return;
        }
      } catch (e) {
        console.warn("openPath failed", e);
      }
    }
    if (d && typeof d.openExternal === "function") {
      if (safeExternalHref) {
        d.openExternal(safeExternalHref);
      }
    } else if (safeExternalHref) {
      openSafeUrlInNewTab(safeExternalHref);
    }
  };

  const handleRevealFolder = () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.showItemInFolder === "function") {
      d.showItemInFolder(resolved.localPath);
      showInAppToast("已在访达/资源管理器中显示", displayTitle);
    }
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(resolved.localPath || item.url);
      setCopied(true);
      showInAppToast("已复制路径", resolved.localPath || item.url);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logWebDiagIfUnexpected("OfficeDocViewer:handleCopyPath", err);
    }
  };

  // CSV / TSV 结构化解析：第一阶段——行与单元格基础解析（缓存，仅依赖 textData 与 ext）
  const rawTable = useMemo(() => {
    if (!textData || !["csv", "tsv"].includes(ext)) return null;
    const delimiter = ext === "tsv" ? "\t" : ",";
    const lines = textData.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return null;

    const parseLine = (line: string) => {
      const row: string[] = [];
      let inQuotes = false;
      let current = "";
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"' && (i === 0 || line[i - 1] !== "\\")) {
          inQuotes = !inQuotes;
        } else if (char === delimiter && !inQuotes) {
          row.push(current.trim());
          current = "";
        } else {
          current += char;
        }
      }
      row.push(current.trim());
      return row;
    };

    const headers = parseLine(lines[0]);
    const rawRows = lines.slice(1).map(parseLine);
    return { headers, rawRows };
  }, [textData, ext]);

  // CSV / TSV 结构化解析：第二阶段——关键字轻量过滤（依赖 rawTable 与 search）
  const filteredRows = useMemo(() => {
    if (!rawTable) return [];
    const q = search.trim().toLowerCase();
    if (!q) return rawTable.rawRows;
    return rawTable.rawRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)));
  }, [rawTable, search]);

  const [page, setPage] = useState<number>(1);
  const PAGE_SIZE = 100;

  // 搜索关键字或数据源发生变动时重置回第一页
  const [prevPageReset, setPrevPageReset] = useState<{ search: string; textData: string | null }>({ search, textData });
  if (prevPageReset.search !== search || prevPageReset.textData !== textData) {
    setPrevPageReset({ search, textData });
    setPage(1);
  }

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  // CSV / TSV 结构化解析：第三阶段——分页切片，使单次渲染 DOM 节点控制在 100 行内
  const pagedRows = useMemo(() => {
    const start = (currentPage - 1) * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, currentPage]);

  const parsedTable = useMemo(() => {
    if (!rawTable) return null;
    return {
      headers: rawTable.headers,
      rows: pagedRows,
      totalRows: rawTable.rawRows.length,
      filteredCount: filteredRows.length,
    };
  }, [rawTable, pagedRows, filteredRows.length]);

  const renderPaginationBar = () => {
    if (!parsedTable || filteredRows.length <= PAGE_SIZE) return null;
    return (
      <div className="flex items-center justify-between px-3 py-2 bg-[var(--aurora-chip)]/40 border-t border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] select-none shrink-0">
        <div className="flex items-center gap-1.5">
          <span>
            显示第 {(currentPage - 1) * PAGE_SIZE + 1} - {Math.min(currentPage * PAGE_SIZE, filteredRows.length)} 行
          </span>
          <span className="text-[var(--aurora-fg4)]">/</span>
          <span>共 {filteredRows.length} 条</span>
          {search.trim() && <span className="text-[var(--aurora-success)] font-medium">(已过滤)</span>}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => {
              setPage(1);
              triggerHapticFeedback();
            }}
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            首页
          </button>
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => {
              setPage((p) => Math.max(1, p - 1));
              triggerHapticFeedback();
            }}
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
            aria-label="上一页"
          >
            <Icon name="chevron_left" size={14} />
          </button>
          <span className="px-1.5 font-mono tabular-nums text-[var(--aurora-fg1)] font-medium">
            {currentPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => {
              setPage((p) => Math.min(totalPages, p + 1));
              triggerHapticFeedback();
            }}
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
            aria-label="下一页"
          >
            <Icon name="chevron_right" size={14} />
          </button>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => {
              setPage(totalPages);
              triggerHapticFeedback();
            }}
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            末页
          </button>
        </div>
      </div>
    );
  };

  const renderFullscreenPortal = () => {
    if (!isDocFullscreen || !mounted || typeof document === "undefined") return null;

    return createPortal(
      <div
        className="memento-fade-in fixed inset-0 z-[999999] bg-black flex flex-col select-none overflow-hidden"
        style={docLandscapeStyle}
      >
        {/* Top Control Bar */}
        <div className="flex items-center justify-between px-3 sm:px-4 py-2 bg-black/85 border-b border-white/10 text-white shrink-0 backdrop-blur-md pt-[max(0.6rem,env(safe-area-inset-top))] gap-2">
          <div className="flex items-center gap-2 min-w-0 pr-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                resetDocLandscape();
                triggerHapticFeedback();
              }}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white text-xs font-semibold transition-colors shrink-0 cursor-pointer"
            >
              <Icon name="minimize" size={16} />
              <span>退出全屏</span>
            </button>
            <span className="text-xs font-semibold truncate max-w-[180px] sm:max-w-md">
              {displayTitle}
            </span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/70 uppercase shrink-0">
              {ext}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* View Engine Toggle inside Fullscreen */}
            {!isTextFetchExt(ext) && (
              <div className="flex items-center gap-0.5 bg-white/10 p-0.5 rounded-lg text-[11px]">
                <button
                  type="button"
                  onClick={() => setViewEngine("embed")}
                  className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                    activeViewEngine === "embed" ? "bg-white text-black font-semibold" : "text-white/70 hover:text-white"
                  }`}
                >
                  原生
                </button>
                {officeOnline && (
                  <button
                    type="button"
                    onClick={() => setViewEngine("office")}
                    className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                      activeViewEngine === "office" ? "bg-white text-black font-semibold" : "text-white/70 hover:text-white"
                    }`}
                  >
                    微软
                  </button>
                )}
              </div>
            )}

            {/* Landscape Rotation Toggle */}
            <button
              type="button"
              onClick={toggleDocLandscape}
              aria-label={isDocLandscape ? "切换回竖屏" : "横屏满屏放映"}
              className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-medium transition-colors cursor-pointer ${
                isDocLandscape
                  ? "bg-white text-black font-semibold shadow-xs hover:bg-white/90"
                  : "bg-white/15 hover:bg-white/25 text-white"
              }`}
            >
              <Icon name="rotate" size={14} className={`transition-transform duration-300 ${isDocLandscape ? "rotate-90" : ""}`} />
              <span className="hidden xs:inline">{isDocLandscape ? "竖屏" : "横屏放映"}</span>
            </button>

            {safeDownloadHref && (
              <a
                href={safeDownloadHref}
                download={displayTitle}
                className="px-2.5 py-1.5 rounded-lg bg-white text-black text-xs font-semibold flex items-center gap-1 hover:bg-white/90 transition-colors cursor-pointer"
              >
                <Icon name="download" size={14} />
                <span className="hidden sm:inline">下载</span>
              </a>
            )}
          </div>
        </div>

        {/* Main Document Content Frame */}
        <div className="flex-1 w-full h-full min-h-0 bg-[var(--aurora-surface-solid)] relative overflow-hidden flex flex-col">
          {ext === "pdf" ? (
            <iframe
              src={safePdfSrc || undefined}
              className="w-full h-full border-0 bg-white"
              title={displayTitle}
              allowFullScreen
            />
          ) : ["csv", "tsv"].includes(ext) && parsedTable ? (
            <div className="w-full h-full overflow-hidden bg-[var(--aurora-surface-solid)] p-3 text-xs flex flex-col">
              <div className="relative mb-2 shrink-0">
                <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--aurora-fg3)]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索表格数据内容..."
                  className="w-full pl-8 pr-3 py-1.5 bg-[var(--aurora-chip)]/40 border border-[var(--aurora-border)] rounded-lg text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)]"
                />
              </div>
              <div className="flex-1 overflow-hidden border border-[var(--aurora-border)] rounded-xl flex flex-col min-h-0 bg-[var(--aurora-surface-solid)]">
                <div className="flex-1 overflow-auto">
                  <table className="w-full border-collapse text-left">
                    <thead className="sticky top-0 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] z-10 shadow-xs">
                      <tr>
                        <th className="p-2 font-mono text-[10px] text-[var(--aurora-fg3)] border-r border-[var(--aurora-border)] w-10 text-center">#</th>
                        {parsedTable.headers.map((h, i) => (
                          <th key={i} className="p-2 font-semibold text-[var(--aurora-fg1)] border-r border-[var(--aurora-border)] whitespace-nowrap">
                            {h || `列 ${i + 1}`}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsedTable.rows.map((row, rIdx) => {
                        const rowNumber = (currentPage - 1) * PAGE_SIZE + rIdx + 1;
                        return (
                          <tr key={rowNumber} className="border-b border-[var(--aurora-border)]/50 hover:bg-[var(--aurora-chip)]/30 transition-colors">
                            <td className="p-2 font-mono text-[10px] text-[var(--aurora-fg4)] border-r border-[var(--aurora-border)]/50 text-center select-none">{rowNumber}</td>
                            {parsedTable.headers.map((_, cIdx) => (
                              <td key={cIdx} className="p-2 text-[var(--aurora-fg2)] border-r border-[var(--aurora-border)]/50 whitespace-pre-wrap max-w-xs break-words">
                                {row[cIdx] || ""}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {renderPaginationBar()}
              </div>
            </div>
          ) : activeViewEngine === "office" && officeOnline && safePlayHref ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(safePlayHref)}`}
              className="w-full h-full border-0 bg-white"
              title={displayTitle}
              referrerPolicy="no-referrer"
              sandbox={OFFICE_ONLINE_IFRAME_SANDBOX}
              allowFullScreen
            />
          ) : (
            <div className="w-full h-full overflow-hidden bg-[var(--aurora-surface-solid)] p-2">
              <OfficeInline url={item.url} ext={ext} fullscreen onOpenNative={resolved.localPath ? handleOpenNative : undefined} />
            </div>
          )}
        </div>

        {/* Bottom Fullscreen Hint */}
        <div className="px-3 py-1.5 bg-black/90 border-t border-white/10 flex items-center justify-between text-[11px] text-white/70 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <span>支持双指触摸缩放与翻页手势；点击右上角横屏即可 16:9 沉浸放映幻灯片</span>
          {resolved.localPath && (
            <button
              type="button"
              onClick={handleOpenNative}
              className="text-white hover:text-white/80 hover:underline flex items-center gap-1 font-medium cursor-pointer"
            >
              <Icon name="external_link" size={12} />
              <span>系统应用打开</span>
            </button>
          )}
        </div>
      </div>,
      document.body
    );
  };

  // 1. PDF 原生视窗
  if (ext === "pdf" || item.type === "pdf") {
    return (
      <div className="w-full flex flex-col gap-3">
        {renderFullscreenPortal()}
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="book" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">PDF 文档视窗</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/25">PREVIEW</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              aria-label="全屏沉浸阅读"
              className="px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Icon name="maximize" size={12} />
              <span>全屏</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setDocLandscape(true);
                triggerHapticFeedback();
              }}
              aria-label="横屏满屏阅读"
              className="px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Icon name="rotate" size={12} />
              <span>横屏</span>
            </button>
            {resolved.localPath && (
              <button
                type="button"
                onClick={handleOpenNative}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
              >
                <Icon name="external_link" size={12} />
                <span className="hidden sm:inline">系统预览打开</span>
              </button>
            )}
            {safeDownloadHref && (
              <a
                href={safeDownloadHref}
                download={displayTitle}
                className="px-2.5 py-1 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium flex items-center gap-1 transition-colors"
              >
                <Icon name="download" size={12} />
                <span>下载</span>
              </a>
            )}
          </div>
        </div>
        {!isDocFullscreen ? (
          <iframe
            src={safePdfSrc || undefined}
            className="w-full h-[600px] rounded-xl border border-[var(--aurora-border)] bg-white shadow-inner"
            title={displayTitle}
          />
        ) : (
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex flex-col items-center justify-center text-[var(--aurora-fg2)] gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] animate-pulse">
              <Icon name="maximize" size={20} />
            </span>
            <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏放映视窗中查看</span>
            <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                resetDocLandscape();
              }}
              className="mt-1 px-3 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
            >
              退出全屏放映
            </button>
          </div>
        )}
      </div>
    );
  }

  // 2. CSV / TSV 动态交互表格（切文件加载中占位，杜绝闪现旧文件内容或跌入二进制 Office 提示）
  if (["csv", "tsv"].includes(ext) && loading && !parsedTable) {
    return (
      <div className="w-full p-6 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs text-center">
        正在加载表格内容…
      </div>
    );
  }
  if (["csv", "tsv"].includes(ext) && parsedTable) {
    return (
      <div className="w-full flex flex-col gap-3">
        {renderFullscreenPortal()}
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="grid" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">电子表格数据视窗</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/25">
              {parsedTable.totalRows} 行数据
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              aria-label="全屏数据看板"
              className="px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Icon name="maximize" size={12} />
              <span>全屏</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setDocLandscape(true);
                triggerHapticFeedback();
              }}
              aria-label="横屏满屏查看"
              className="px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Icon name="rotate" size={12} />
              <span>横屏</span>
            </button>
            {resolved.localPath && (
              <button
                type="button"
                onClick={handleOpenNative}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
              >
                <Icon name="external_link" size={12} />
                <span className="hidden sm:inline">用 Excel 打开</span>
              </button>
            )}
            {safeDownloadHref && (
              <a
                href={safeDownloadHref}
                download={displayTitle}
                className="px-2.5 py-1 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium flex items-center gap-1 transition-colors"
              >
                <Icon name="download" size={12} />
                <span>导出</span>
              </a>
            )}
          </div>
        </div>

        {!isDocFullscreen ? (
          <>
            {/* Search Filter */}
            <div className="relative">
              <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--aurora-fg3)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索表格数据内容..."
                className="w-full pl-8 pr-3 py-1.5 bg-[var(--aurora-chip)]/40 border border-[var(--aurora-border)] rounded-lg text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)]"
              />
            </div>

            {/* Data Table */}
            <div className="w-full max-h-[480px] overflow-hidden rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-xs flex flex-col">
              <div className="flex-1 overflow-auto">
                <table className="w-full border-collapse text-left">
                  <thead className="sticky top-0 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] shadow-xs z-10">
                    <tr>
                      <th className="p-2 font-mono text-[10px] text-[var(--aurora-fg3)] border-r border-[var(--aurora-border)] w-10 text-center">
                        #
                      </th>
                      {parsedTable.headers.map((h, i) => (
                        <th key={i} className="p-2 font-semibold text-[var(--aurora-fg1)] border-r border-[var(--aurora-border)] whitespace-nowrap">
                          {h || `列 ${i + 1}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {parsedTable.rows.map((row, rIdx) => {
                      const rowNumber = (currentPage - 1) * PAGE_SIZE + rIdx + 1;
                      return (
                        <tr key={rowNumber} className="border-b border-[var(--aurora-border)]/50 hover:bg-[var(--aurora-chip)]/30 transition-colors">
                          <td className="p-2 font-mono text-[10px] text-[var(--aurora-fg4)] border-r border-[var(--aurora-border)]/50 text-center select-none">
                            {rowNumber}
                          </td>
                          {parsedTable.headers.map((_, cIdx) => (
                            <td key={cIdx} className="p-2 text-[var(--aurora-fg2)] border-r border-[var(--aurora-border)]/50 whitespace-pre-wrap max-w-xs break-words">
                              {row[cIdx] || ""}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {renderPaginationBar()}
            </div>
          </>
        ) : (
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex flex-col items-center justify-center text-[var(--aurora-fg2)] gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] animate-pulse">
              <Icon name="maximize" size={20} />
            </span>
            <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏数据看板中查看</span>
            <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与算力</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                resetDocLandscape();
              }}
              className="mt-1 px-3 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
            >
              退出全屏数据看板
            </button>
          </div>
        )}
      </div>
    );
  }

  // 3. 纯文本 / 日志 / 代码视窗（避免加载中或空文件跌入旧版二进制 Office 提示）
  if (isPlainTextPreviewExt(ext)) {
    const effectiveLineNumbers = lineNumbersPref ?? (plainLines.length > 1 || highlightedLines !== null);
    const filterActive = Boolean(onlyMatchingLines && trimmedFindQuery);
    const displayIndices: number[] = [];
    for (let i = 0; i < plainLines.length; i++) {
      if (!filterActive || textSearchMeta.matchedIndices?.has(i)) {
        displayIndices.push(i);
      }
    }
    const visibleIndices = displayIndices.slice(0, visibleCodeLimit);
    const remainingLineCount = Math.max(0, displayIndices.length - visibleIndices.length);
    const isCodeSurface = highlightedLines !== null;

    return (
      <div className="w-full flex flex-col bg-[var(--aurora-surface-solid)]">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-1.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-chip)]/35 text-xs select-none">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
              {ext.toUpperCase()}
            </span>
            <span className="text-[11px] text-[var(--aurora-fg3)] font-mono tabular-nums truncate">
              {loading ? "读取中…" : error ? "读取失败" : (plainTextStats ?? "0 行 · 0 B")}
            </span>
          </div>
          {!loading && !error && textData !== null && (
            <div className="flex items-center gap-1 shrink-0 ml-auto">
              <button
                type="button"
                onClick={() => setLineNumbersPref(!effectiveLineNumbers)}
                aria-pressed={effectiveLineNumbers}
                aria-label={effectiveLineNumbers ? "隐藏行号" : "显示行号"}
                className={`inline-flex items-center px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer shrink-0 ${
                  effectiveLineNumbers
                    ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border-[var(--aurora-border-strong)] font-medium"
                    : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <span>行号</span>
              </button>

              <button
                type="button"
                onClick={() => setWordWrap((v) => !v)}
                aria-pressed={wordWrap}
                aria-label={wordWrap ? "切换为单行横向滚动" : "切换为自动换行"}
                className={`inline-flex items-center px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer shrink-0 ${
                  wordWrap
                    ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border-[var(--aurora-border-strong)] font-medium"
                    : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <span>{wordWrap ? "换行" : "单行"}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFindOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      queueMicrotask(() => findInputRef.current?.focus());
                    }
                    return next;
                  });
                }}
                aria-pressed={findOpen}
                aria-label={findOpen ? "关闭文件内查找" : "在文件内查找"}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer shrink-0 ${
                  findOpen
                    ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border-[var(--aurora-border-strong)] font-medium"
                    : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <Icon name="search" size={12} />
                <span>查找</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  navigator.clipboard
                    .writeText(textData)
                    .then(() => {
                      setTextCopied(true);
                      if (textCopyTimerRef.current) clearTimeout(textCopyTimerRef.current);
                      textCopyTimerRef.current = setTimeout(() => setTextCopied(false), 2000);
                      showInAppToast("已复制", "文本内容已复制到剪贴板");
                    })
                    .catch((err) => {
                      logWebDiagIfUnexpected("OfficeDocViewer:copyText", err);
                    });
                }}
                aria-label={textCopied ? "已复制文本内容" : "复制文本内容"}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11.5px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
              >
                {textCopied ? (
                  <>
                    <Icon name="check" size={12} className="text-[var(--aurora-success)]" />
                    <span className="text-[var(--aurora-success)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Icon name="copy" size={12} />
                    <span>复制内容</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        {/* 文件内紧凑查找条 */}
        {findOpen && !loading && !error && textData !== null && (
          <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/70 text-xs">
            <div
              className="flex-1 min-w-[140px] flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] focus-within:border-[var(--aurora-accent)] transition-colors"
              style={{ boxShadow: "var(--aurora-inset-shadow)" }}
            >
              <Icon name="search" size={12} className="text-[var(--aurora-fg3)] shrink-0" />
              <input
                ref={findInputRef}
                type="text"
                data-compact-filter="1"
                value={findQuery}
                onChange={(e) => setFindQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setFindQuery("");
                    setOnlyMatchingLines(false);
                    setFindOpen(false);
                  }
                }}
                placeholder="在文件内查找关键字…"
                aria-label="在文件内查找关键字"
                className="flex-1 min-w-0 bg-transparent text-[11.5px] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-none"
              />
              {findQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setFindQuery("");
                    findInputRef.current?.focus();
                  }}
                  aria-label="清空查找词"
                  className="p-0.5 rounded text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer"
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </div>

            <span
              data-testid="code-find-count"
              className={`text-[11px] font-mono tabular-nums px-1 shrink-0 ${
                trimmedFindQuery
                  ? textSearchMeta.totalMatches > 0
                    ? "text-[var(--aurora-fg2)]"
                    : "text-[var(--aurora-danger)]"
                  : "text-[var(--aurora-fg4)]"
              }`}
            >
              {trimmedFindQuery ? `${textSearchMeta.totalMatches} 处匹配` : "0 处匹配"}
            </span>

            <button
              type="button"
              onClick={() => setOnlyMatchingLines((v) => !v)}
              aria-pressed={onlyMatchingLines}
              disabled={!trimmedFindQuery}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] transition-colors cursor-pointer shrink-0 disabled:opacity-40 disabled:pointer-events-none ${
                onlyMatchingLines && trimmedFindQuery
                  ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] text-[var(--aurora-accent)] font-semibold"
                  : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
              }`}
            >
              <span>仅看匹配行</span>
            </button>
          </div>
        )}

        {loading ? (
          <div className="w-full p-6 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs text-center">
            正在加载文件内容…
          </div>
        ) : error ? (
          <div className="w-full p-5 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs flex flex-col items-center gap-2">
            <span className="text-[var(--aurora-fg1)] font-medium">无法预览文本内容：{error}</span>
            {safeDownloadHref && (
              <a
                href={safeDownloadHref}
                download={displayTitle}
                className="px-3 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium transition-colors"
              >
                下载原件
              </a>
            )}
          </div>
        ) : plainLines.length === 0 ? (
          <pre className="w-full m-0 px-3.5 py-3 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] font-mono text-xs leading-relaxed select-text">
            （空文件）
          </pre>
        ) : filterActive && visibleIndices.length === 0 ? (
          <div className="w-full p-6 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs flex flex-col items-center gap-2">
            <span>未找到包含「{trimmedFindQuery}」的行</span>
            <button
              type="button"
              onClick={() => setOnlyMatchingLines(false)}
              className="px-2.5 py-1 rounded-md border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] text-[11px] transition-colors cursor-pointer"
            >
              显示全部行
            </button>
          </div>
        ) : (
          <div
            className={`w-full max-h-[min(62vh,640px)] overflow-auto font-mono text-xs leading-[1.6] select-text ${
              isCodeSurface
                ? "hljs bg-[var(--aurora-code-bg)] text-[var(--aurora-code-fg)]"
                : "bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)]"
            }`}
          >
            <div className={`py-2 ${wordWrap ? "w-full" : "w-fit min-w-full"}`}>
              {visibleIndices.map((lineIdx) => {
                const lineText = plainLines[lineIdx]!;
                const lineTokens = highlightedLines ? highlightedLines[lineIdx]! : null;
                const isMatchedRow = Boolean(lowerFindQuery && textSearchMeta.matchedIndices?.has(lineIdx));
                return (
                  <div
                    key={lineIdx}
                    data-code-line={lineIdx + 1}
                    className={`flex items-start ${
                      isMatchedRow ? "bg-[var(--aurora-warn-soft)]/40" : "hover:bg-[var(--aurora-chip)]/35"
                    }`}
                  >
                    {effectiveLineNumbers && (
                      <span
                        aria-hidden="true"
                        data-line-number={lineIdx + 1}
                        className={`select-none tabular-nums text-[var(--aurora-fg4)] text-right pr-2.5 pl-3 shrink-0 border-r border-[var(--aurora-border)]/50 min-w-[2.75rem] ${
                          !wordWrap
                            ? isCodeSurface
                              ? "sticky left-0 bg-[var(--aurora-code-bg)]"
                              : "sticky left-0 bg-[var(--aurora-surface-solid)]"
                            : ""
                        }`}
                      >
                        {lineIdx + 1}
                      </span>
                    )}
                    <span
                      className={`flex-1 min-w-0 pr-3.5 ${effectiveLineNumbers ? "pl-3" : "pl-3.5"} ${
                        wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                      }`}
                    >
                      {renderHighlightedLine(lineText, lineTokens, lowerFindQuery, lineIdx)}
                    </span>
                  </div>
                );
              })}
              {remainingLineCount > 0 && (
                <div className="px-3 pt-2 pb-1">
                  <button
                    type="button"
                    onClick={() => setVisibleCodeLimit((n) => n + INITIAL_VISIBLE_CODE_LINES)}
                    className="w-full py-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] text-[11px] font-sans transition-colors cursor-pointer"
                  >
                    展开更多行（剩余 {remainingLineCount.toLocaleString()} 行）
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // 4. PPTX / XLSX / DOCX 专用工作台看板（一体化贴合外层工作台视窗，去除三层套壳）
  const isPpt = item.type === "presentation" || ["pptx", "ppt", "key", "potx"].includes(ext);
  const isXls = item.type === "spreadsheet" || ["xlsx", "xls"].includes(ext);

  const formatMeta = isPpt
    ? {
        shortName: "演示文稿",
        appHint: "PowerPoint / Keynote / WPS 演示",
        icon: "layers" as const,
        badgeClass: "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border-[var(--aurora-warn)]/30",
      }
    : isXls
    ? {
        shortName: "电子表格",
        appHint: "Microsoft Excel / Numbers / WPS 表格",
        icon: "grid" as const,
        badgeClass: "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border-[var(--aurora-success)]/30",
      }
    : {
        shortName: "办公文档",
        appHint: "Microsoft Word / Pages / WPS 文字",
        icon: "file_text" as const,
        badgeClass: "bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border-[var(--aurora-info)]/30",
      };

  return (
    <div className="w-full flex flex-col bg-[var(--aurora-surface-solid)] text-left">
      {renderFullscreenPortal()}

      {/* 一体化贴合视窗顶部的紧凑 Office 工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/65 px-3 py-2 text-xs select-none">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`inline-flex items-center gap-1 text-[10.5px] font-mono uppercase px-1.5 py-0.5 rounded-md border font-semibold shrink-0 ${formatMeta.badgeClass}`}
          >
            <Icon name={formatMeta.icon} size={12} />
            <span>{ext.toUpperCase()}</span>
          </span>
          <span className="text-xs font-semibold text-[var(--aurora-fg1)] truncate">
            {formatMeta.shortName}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0 ml-auto">
          <div className="memento-segmented-track" role="tablist" aria-label="文档预览引擎">
            <button
              type="button"
              role="tab"
              aria-selected={activeViewEngine === "embed"}
              onClick={() => setViewEngine("embed")}
              className="memento-segmented-pill !py-1 !px-2 !text-[11px]"
            >
              原生视窗
            </button>
            {officeOnline && (
              <button
                type="button"
                role="tab"
                aria-selected={activeViewEngine === "office"}
                onClick={() => setViewEngine("office")}
                className="memento-segmented-pill !py-1 !px-2 !text-[11px]"
              >
                微软引擎
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeViewEngine === "meta"}
              onClick={() => setViewEngine("meta")}
              className="memento-segmented-pill !py-1 !px-2 !text-[11px]"
            >
              文件详情
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              aria-label="全屏沉浸放映"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
            >
              <Icon name="maximize" size={13} />
              <span>全屏放映</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setDocLandscape(true);
                triggerHapticFeedback();
              }}
              aria-label="横屏满屏放映"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
            >
              <Icon name="rotate" size={13} />
              <span>横屏</span>
            </button>
          </div>
        </div>
      </div>

      {/* 1. 原生应用内嵌视窗（自然铺满工作台视窗，去除冗余黑框与双层圆角） */}
      {activeViewEngine === "embed" && (
        <div className="w-full flex flex-col bg-[var(--aurora-surface-solid)]">
          {!isDocFullscreen ? (
            <div className="w-full p-2">
              <OfficeInline url={item.url} ext={ext} onOpenNative={resolved.localPath ? handleOpenNative : undefined} />
            </div>
          ) : (
            <div className="w-full h-[260px] flex flex-col items-center justify-center bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg2)] gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg1)]">
                <Icon name="maximize" size={20} />
              </span>
              <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  resetDocLandscape();
                }}
                className="mt-1 px-3 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
        </div>
      )}

      {/* 2. 微软官方云端 Office Web Viewer 视窗 */}
      {activeViewEngine === "office" && officeOnline && safePlayHref && (
        <div className="w-full flex flex-col bg-[var(--aurora-surface-solid)]">
          {!isDocFullscreen ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(safePlayHref)}`}
              className="w-full h-[560px] sm:h-[640px] border-0 bg-white"
              title={displayTitle}
              referrerPolicy="no-referrer"
              sandbox={OFFICE_ONLINE_IFRAME_SANDBOX}
              allowFullScreen
            />
          ) : (
            <div className="w-full h-[260px] flex flex-col items-center justify-center bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg2)] gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg1)]">
                <Icon name="maximize" size={20} />
              </span>
              <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  resetDocLandscape();
                }}
                className="mt-1 px-3 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] text-[11px] font-medium transition-colors cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. 本地文件元数据与路径详情 */}
      {activeViewEngine === "meta" && (
        <div className="p-3 flex flex-col gap-2.5">
          {resolved.localPath ? (
            <div className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 flex flex-col gap-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--aurora-fg3)] font-medium flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-[var(--aurora-success)]" />
                  本地物理文件已就绪
                </span>
                <button
                  type="button"
                  onClick={handleCopyPath}
                  className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 text-[11px] cursor-pointer"
                >
                  {copied ? <Icon name="check" size={12} className="text-[var(--aurora-success)]" /> : <Icon name="copy" size={12} />}
                  <span>{copied ? "已复制" : "复制绝对路径"}</span>
                </button>
              </div>
              <div className="p-2 rounded-lg bg-[var(--aurora-code-bg)] border border-[var(--aurora-border)] font-mono text-[11px] text-[var(--aurora-code-fg)] break-all select-all">
                {resolved.localPath}
              </div>
            </div>
          ) : (
            <div className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/30 text-xs text-[var(--aurora-fg3)]">
              网络远端设备文件直连隧道流
            </div>
          )}
          <div className="text-[11px] text-[var(--aurora-fg3)] leading-relaxed px-0.5">
            推荐配套应用：{formatMeta.appHint}。应用内支持直接预览与全屏/横屏沉浸放映，桌面端可一键调用本地系统应用无损编辑。
          </div>
        </div>
      )}

      {/* 底部系统应用打开快捷条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-t border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/45 text-[11px]">
        <span className="text-[var(--aurora-fg3)] truncate">
          配套应用：{formatMeta.appHint}
        </span>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0 ml-auto">
          <button
            type="button"
            onClick={handleOpenNative}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-medium transition-colors cursor-pointer"
          >
            <Icon name="external_link" size={12} />
            <span>系统应用打开</span>
          </button>
          {resolved.localPath && (
            <button
              type="button"
              onClick={handleRevealFolder}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] font-medium transition-colors cursor-pointer"
            >
              <Icon name="folder" size={12} />
              <span>显示位置</span>
            </button>
          )}
          {safeDownloadHref && (
            <a
              href={safeDownloadHref}
              download={displayTitle}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] font-medium transition-colors cursor-pointer"
            >
              <Icon name="download" size={12} />
              <span>下载原件</span>
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
