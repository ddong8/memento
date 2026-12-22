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
import type { MediaItem } from "./MediaInspectorContext";
import { isLocalFilePath, resolveMediaUrl, safeDecodePath, useDirectSrc } from "./media-utils";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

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
  "txt", "log", "json", "jsonl", "yaml", "yml", "xml", "toml", "ini", "conf", "env",
  "sql", "css", "scss", "html", "htm", "js", "mjs", "cjs", "jsx", "ts", "mts", "tsx",
  "py", "rb", "go", "rs", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1",
]);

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

export function OfficeDocViewer({ item }: { item: MediaItem }) {
  const resolved = resolveMediaUrl(item.url);
  const displayTitle = item.title || resolved.filename || "办公文档";
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(displayTitle)?.[1] ?? /\.([a-z0-9]{1,8})$/i.exec(resolved.filename || "")?.[1] ?? item.type).toLowerCase();
  const isLocal = isLocalFilePath(item.url);
  // A PDF on another device straight from it (lib/p2p) when a direct path exists
  const { src: pdfSrc } = useDirectSrc(resolved, ext === "pdf" || item.type === "pdf");
  // Office's online viewer fetches the file itself: only a public web address works there
  const officeOnline = /^https?:\/\//.test(item.url) && !isOwnUrl(item.url);

  const [textData, setTextData] = useState<string | null>(null);
  const [settledTextSig, setSettledTextSig] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);
  const [textCopied, setTextCopied] = useState<boolean>(false);
  const textCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewEngine, setViewEngine] = useState<"embed" | "office" | "meta">("embed");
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
    setError(null);
    setTextCopied(false);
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
      d.openExternal(resolved.downloadUrl || item.url);
    } else {
      window.open(resolved.downloadUrl || item.url, "_blank", "noopener,noreferrer");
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
          {search.trim() && <span className="text-emerald-500 font-medium">(已过滤)</span>}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => {
              setPage(1);
              triggerHapticFeedback();
            }}
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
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
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
            aria-label="上一页"
          >
            <Icon name="chevron_left" size={14} />
          </button>
          <span className="px-1.5 font-mono text-[var(--aurora-fg1)] font-medium">
            {currentPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => {
              setPage((p) => Math.min(totalPages, p + 1));
              triggerHapticFeedback();
            }}
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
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
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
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
        className="fixed inset-0 z-[999999] bg-black flex flex-col select-none overflow-hidden"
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
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white text-xs font-semibold transition-all shrink-0 cursor-pointer"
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
                  className={`px-2 py-1 rounded-md transition-all cursor-pointer ${
                    viewEngine === "embed" ? "bg-white text-neutral-950 font-semibold" : "text-white/70 hover:text-white"
                  }`}
                >
                  原生
                </button>
                {officeOnline && (
                  <button
                    type="button"
                    onClick={() => setViewEngine("office")}
                    className={`px-2 py-1 rounded-md transition-all cursor-pointer ${
                      viewEngine === "office" ? "bg-white text-neutral-950 font-semibold" : "text-white/70 hover:text-white"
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
              className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-medium transition-all cursor-pointer ${
                isDocLandscape
                  ? "bg-white text-neutral-950 font-semibold shadow-xs hover:bg-white/90"
                  : "bg-white/15 hover:bg-white/25 text-white"
              }`}
            >
              <Icon name="rotate" size={14} className={`transition-transform duration-300 ${isDocLandscape ? "rotate-90" : ""}`} />
              <span className="hidden xs:inline">{isDocLandscape ? "竖屏" : "横屏放映"}</span>
            </button>

            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1.5 rounded-lg bg-white text-neutral-950 text-xs font-semibold flex items-center gap-1 hover:bg-white/90 transition-colors cursor-pointer"
            >
              <Icon name="download" size={14} />
              <span className="hidden sm:inline">下载</span>
            </a>
          </div>
        </div>

        {/* Main Document Content Frame */}
        <div className="flex-1 w-full h-full min-h-0 bg-white relative overflow-hidden flex flex-col">
          {ext === "pdf" ? (
            <iframe
              src={pdfSrc ?? undefined}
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
          ) : viewEngine === "office" ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(resolved.playUrl)}`}
              className="w-full h-full border-0 bg-white"
              title={displayTitle}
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
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400">PREVIEW</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              aria-label="全屏沉浸阅读"
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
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
              className="px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-all cursor-pointer"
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
            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium flex items-center gap-1 transition-colors"
            >
              <Icon name="download" size={12} />
              <span>下载</span>
            </a>
          </div>
        </div>
        {!isDocFullscreen ? (
          <iframe
            src={pdfSrc ?? undefined}
            className="w-full h-[600px] rounded-xl border border-[var(--aurora-border)] bg-white shadow-inner"
            title={displayTitle}
          />
        ) : (
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-black/60 flex flex-col items-center justify-center text-white gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-white/10 text-rose-400 animate-pulse">
              <Icon name="maximize" size={20} />
            </span>
            <span className="text-white font-semibold">正在全屏放映视窗中查看</span>
            <span className="text-white/75 text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                resetDocLandscape();
              }}
              className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
            >
              退出全屏放映
            </button>
          </div>
        )}
      </div>
    );
  }

  // 2. CSV / TSV 动态交互表格
  if (["csv", "tsv"].includes(ext) && parsedTable) {
    return (
      <div className="w-full flex flex-col gap-3">
        {renderFullscreenPortal()}
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="grid" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">电子表格数据视窗</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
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
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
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
              className="px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-all cursor-pointer"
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
            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium flex items-center gap-1 transition-colors"
            >
              <Icon name="download" size={12} />
              <span>导出</span>
            </a>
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
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-black/60 flex flex-col items-center justify-center text-white gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-white/10 text-emerald-400 animate-pulse">
              <Icon name="maximize" size={20} />
            </span>
            <span className="text-white font-semibold">正在全屏数据看板中查看</span>
            <span className="text-white/75 text-[11px]">底层渲染已自动挂起以节省内存与算力</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                resetDocLandscape();
              }}
              className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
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
    return (
      <div className="w-full flex flex-col bg-[var(--aurora-surface-solid)]">
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-chip)]/35 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
              {ext.toUpperCase()}
            </span>
            <span className="text-[11px] text-[var(--aurora-fg3)] font-mono tabular-nums truncate">
              {loading ? "读取中…" : error ? "读取失败" : (plainTextStats ?? "0 行 · 0 B")}
            </span>
          </div>
          {!loading && !error && textData !== null && (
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
                  <Icon name="check" size={12} className="text-emerald-500" />
                  <span className="text-emerald-600 dark:text-emerald-400">已复制</span>
                </>
              ) : (
                <>
                  <Icon name="copy" size={12} />
                  <span>复制内容</span>
                </>
              )}
            </button>
          )}
        </div>
        {loading ? (
          <div className="w-full p-6 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs text-center">
            正在加载文件内容…
          </div>
        ) : error ? (
          <div className="w-full p-5 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] text-xs flex flex-col items-center gap-2">
            <span className="text-[var(--aurora-fg1)] font-medium">无法预览文本内容：{error}</span>
            {resolved.downloadUrl && (
              <a
                href={resolved.downloadUrl}
                download={displayTitle}
                className="px-3 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-[11px] font-medium transition-colors"
              >
                下载原件
              </a>
            )}
          </div>
        ) : (
          <pre className="w-full m-0 max-h-[min(62vh,640px)] overflow-auto px-3.5 py-3 bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] font-mono text-xs leading-relaxed select-text whitespace-pre-wrap break-words">
            {textData || "（空文件）"}
          </pre>
        )}
      </div>
    );
  }

  // 4. PPTX / XLSX / DOCX 专用工作台看板
  const isPpt = item.type === "presentation" || ["pptx", "ppt", "key", "potx"].includes(ext);
  const isXls = item.type === "spreadsheet" || ["xlsx", "xls"].includes(ext);

  const formatMeta = isPpt
    ? {
        name: "演示文稿 (Presentation)",
        appHint: "PowerPoint / Keynote / WPS 演示",
        icon: "layers" as const,
        iconBg: "bg-orange-500/15 text-orange-400",
        surfaceBg: "bg-orange-500/10",
        borderColor: "border-orange-500/30",
        badgeColor: "bg-orange-500/15 text-orange-300 border-orange-500/30",
      }
    : isXls
    ? {
        name: "电子表格 (Spreadsheet)",
        appHint: "Microsoft Excel / Numbers / WPS 表格",
        icon: "grid" as const,
        iconBg: "bg-emerald-500/15 text-emerald-400",
        surfaceBg: "bg-emerald-500/10",
        borderColor: "border-emerald-500/30",
        badgeColor: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      }
    : {
        name: "办公文档 (Word Document)",
        appHint: "Microsoft Word / Pages / WPS 文字",
        icon: "file_text" as const,
        iconBg: "bg-blue-500/15 text-blue-400",
        surfaceBg: "bg-blue-500/10",
        borderColor: "border-blue-500/30",
        badgeColor: "bg-blue-500/15 text-blue-300 border-blue-500/30",
      };

  return (
    <div className="w-full flex flex-col gap-4 p-3 sm:p-5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/90 shadow-xl text-left">
      {renderFullscreenPortal()}
      {/* Brand Header Banner */}
      <div className={`p-3.5 sm:p-4 rounded-xl border ${formatMeta.borderColor} ${formatMeta.surfaceBg} flex items-start justify-between gap-3`}>
        <div className="flex items-start gap-3 min-w-0">
          <div className={`w-10 h-10 rounded-xl ${formatMeta.iconBg} flex items-center justify-center shrink-0`}>
            <Icon name={formatMeta.icon} size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-full border ${formatMeta.badgeColor} font-semibold shrink-0`}>
                {ext.toUpperCase()} 产物
              </span>
              <span className="text-xs font-semibold text-[var(--aurora-fg1)] truncate">{formatMeta.name}</span>
            </div>
            <h3 className="text-sm sm:text-base font-bold text-[var(--aurora-fg1)] mt-1.5 break-all">
              {displayTitle}
            </h3>
            <p className="text-[11px] text-[var(--aurora-fg3)] mt-1 truncate">
              推荐配套：{formatMeta.appHint}
            </p>
          </div>
        </div>
      </div>

      {/* 视窗引擎模式切换与全屏工具栏 */}
      <div className="flex items-center justify-between px-3 py-2 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span className="font-semibold text-[var(--aurora-fg1)]">应用内视窗</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <div className="flex items-center gap-1 bg-[var(--aurora-surface-mute)] p-0.5 rounded-lg border border-[var(--aurora-border)]">
            <button
              type="button"
              onClick={() => setViewEngine("embed")}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                viewEngine === "embed"
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              原生视窗
            </button>
            {officeOnline && (
              <button
                type="button"
                onClick={() => setViewEngine("office")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                  viewEngine === "office"
                    ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-xs font-semibold"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                微软引擎
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewEngine("meta")}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                viewEngine === "meta"
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              文件详情
            </button>
          </div>

          {/* Quick Fullscreen & Landscape Triggers */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              aria-label="全屏沉浸放映"
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold transition-all cursor-pointer"
            >
              <Icon name="maximize" size={14} />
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
              className="flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium transition-all cursor-pointer"
            >
              <Icon name="rotate" size={14} />
              <span>横屏</span>
            </button>
          </div>
        </div>
      </div>

      {/* 1. 原生应用内嵌视窗 (支持 iOS QuickLook、原生多点触摸缩放) */}
      {viewEngine === "embed" && (
        <div className="w-full rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-black/80 shadow-2xl relative flex flex-col">
          {!isDocFullscreen ? (
            <div className="w-full bg-[var(--aurora-surface-solid)] p-2">
              <OfficeInline url={item.url} ext={ext} onOpenNative={resolved.localPath ? handleOpenNative : undefined} />
            </div>
          ) : (
            <div className="w-full h-[280px] flex flex-col items-center justify-center bg-black/60 text-white gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-white/10 text-white animate-pulse">
                <Icon name="maximize" size={20} />
              </span>
              <span className="text-white font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-white/75 text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  resetDocLandscape();
                }}
                className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
          <div className="px-3 py-2 bg-[var(--aurora-chip)]/90 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] flex-wrap gap-2">
            <span>支持 iOS 原生 QuickLook 翻页与触摸手势</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-semibold cursor-pointer"
              >
                <Icon name="maximize" size={14} />
                <span>全屏沉浸放映</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  setDocLandscape(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium cursor-pointer"
              >
                <Icon name="rotate" size={14} />
                <span>横屏</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. 微软官方云端 Office Web Viewer 视窗 */}
      {viewEngine === "office" && (
        <div className="w-full rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-black/80 shadow-2xl relative flex flex-col">
          {!isDocFullscreen ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(resolved.playUrl)}`}
              className="w-full h-[520px] sm:h-[620px] border-0 bg-white"
              title={displayTitle}
              allowFullScreen
            />
          ) : (
            <div className="w-full h-[280px] flex flex-col items-center justify-center bg-black/60 text-white gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-white/10 text-white animate-pulse">
                <Icon name="maximize" size={20} />
              </span>
              <span className="text-white font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-white/75 text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  resetDocLandscape();
                }}
                className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
          <div className="px-3 py-2 bg-[var(--aurora-chip)]/90 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] flex-wrap gap-2">
            <span>通过微软官方 Office Web Viewer 在线完整渲染</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-semibold cursor-pointer"
              >
                <Icon name="maximize" size={14} />
                <span>全屏放映</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  setDocLandscape(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium cursor-pointer"
              >
                <Icon name="rotate" size={14} />
                <span>横屏</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. 本地文件元数据与路径详情 */}
      {viewEngine === "meta" && (
        <>
          {resolved.localPath ? (
            <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 flex flex-col gap-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--aurora-fg3)] font-medium flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  本地物理文件已就绪
                </span>
                <button
                  type="button"
                  onClick={handleCopyPath}
                  className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 text-[11px]"
                >
                  {copied ? <Icon name="check" size={12} className="text-emerald-400" /> : <Icon name="copy" size={12} />}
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
        </>
      )}

      {/* Action Buttons */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={handleOpenNative}
          className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] active:scale-[0.98] text-[var(--aurora-send-fg)] text-xs font-semibold shadow-md transition-all cursor-pointer"
        >
          <Icon name="external_link" size={16} />
          <span>在系统默认应用中打开</span>
        </button>

        {resolved.localPath && (
          <button
            type="button"
            onClick={handleRevealFolder}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] active:scale-[0.98] text-[var(--aurora-fg1)] text-xs font-medium transition-all cursor-pointer"
          >
            <Icon name="folder" size={16} className="text-amber-400" />
            <span>在访达/资源管理器中显示</span>
          </button>
        )}

        <a
          href={resolved.downloadUrl}
          download={displayTitle}
          className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] active:scale-[0.98] text-[var(--aurora-fg1)] text-xs font-medium transition-all cursor-pointer col-span-1 sm:col-span-2"
        >
          <Icon name="download" size={16} />
          <span>下载原件并在手机 Office/WPS 打开</span>
        </a>
      </div>

      <div className="p-3 rounded-xl bg-[var(--aurora-chip)]/20 border border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
        提示：Memento 工作台已全面支持应用内直接预览 PPT、Excel、Word 与 PDF。手机端可通过 iOS QuickLook 直接翻阅幻灯片，桌面端可联动本地系统应用无损排版编辑。
      </div>
    </div>
  );
}
