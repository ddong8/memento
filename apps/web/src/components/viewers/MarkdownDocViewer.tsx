"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import React, { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Icon } from "@/components/aurora/Icon";
import { authFetch, getApiBase, isOwnUrl } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { deviceRelayUrl, fileDevice, onThisDevice } from "@/lib/file-devices";
import { showInAppToast } from "@/lib/native-notify";
import { directFetch, viaRelay } from "@/lib/p2p";
import { usePlugins } from "@/lib/plugins-context";
import MarkdownViewer from "./MarkdownViewer";
import { useMediaInspector, type MediaItem } from "./MediaInspectorContext";
import { dirOfPath, getFilenameFromUrl, isLocalFilePath, resolveMediaUrl, safeDecodePath } from "./media-utils";
import { fetchExternalText } from "./doc-fetch";
import type { WeChatPluginConfig } from "./WeChatPublishModal";
import { prepareMarkdownImagesForWeChat, resolveWorkbenchImageUrl } from "./wechat-images";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const WeChatPublishModal = dynamic(
  () => import("./WeChatPublishModal").then((m) => m.WeChatPublishModal),
  { ssr: false },
);

const THEME_OPTIONS = [
  { id: "tech", name: "科技蓝", color: "#0066CC", desc: "商务沉稳技术风" },
  { id: "emerald", name: "墨绿雅致", color: "#007D4F", desc: "自然清新雅致风" },
  { id: "minimalist", name: "黑白极简", color: "#1D1D1F", desc: "现代高冷极简风" },
  { id: "red", name: "中国红韵", color: "#D70015", desc: "喜庆醒目红韵风" },
];

export interface MarkdownDocViewerProps {
  item: MediaItem;
  wechatReady?: boolean;
  studioReady?: boolean;
  wechatConfig?: WeChatPluginConfig;
}

export function MarkdownDocViewer({
  item,
  wechatReady: wechatReadyProp,
  studioReady: studioReadyProp,
  wechatConfig: wechatConfigProp,
}: MarkdownDocViewerProps) {
  const inspector = useMediaInspector();
  const { isPluginReady, getPlugin } = usePlugins();
  const wechatReady = wechatReadyProp ?? isPluginReady("wechat_publish");
  const studioReady = studioReadyProp ?? isPluginReady("studio");
  const wechatConfig = wechatConfigProp ?? ((getPlugin("wechat_publish")?.config || {}) as WeChatPluginConfig);
  const wechatApiBase = (wechatConfig.api_base_url || "").trim().replace(/\/+$/, "");
  const [content, setContent] = useState<string>(item.content || "");
  const [originalContent, setOriginalContent] = useState<string>(item.content || "");
  const [settledLoadSig, setSettledLoadSig] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "mobile" | "edit">("preview");
  const [themeId, setThemeId] = useState<string>("tech");
  const [followed, setFollowed] = useState<boolean>(false);
  const [showWechatModal, setShowWechatModal] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [copyingRich, setCopyingRich] = useState<boolean>(false);
  const [reloadTick, setReloadTick] = useState<number>(0);

  const isLocal = isLocalFilePath(item.url);
  // Its relative links and pictures are next to it
  const docDir = isLocal ? dirOfPath(item.url) : null;
  const isModified = content !== originalContent;
  const isModifiedRef = useRef(false);
  const contentRef = useRef(content);
  const docContainerRef = useRef<HTMLDivElement>(null);
  /** The last load: when it finished, and whether the file wasn't there (404) — coming back to the window doesn't retry that. */
  const lastLoadRef = useRef<{ at: number; missing: boolean }>({ at: 0, missing: false });

  useEffect(() => {
    isModifiedRef.current = isModified;
  }, [isModified]);

  useEffect(() => {
    contentRef.current = content;
  }, [content]);

  const isVirtualStatic = Boolean(item.content && !isLocal && reloadTick === 0);
  const loadSig = `${item.url}\0${isLocal ? 1 : 0}\0${inspector?.refreshKey ?? 0}\0${reloadTick}\0${isVirtualStatic ? (item.content ?? "") : ""}`;
  const [prevLoadSig, setPrevLoadSig] = useState(loadSig);
  if (loadSig !== prevLoadSig) {
    setPrevLoadSig(loadSig);
    setError(null);
    if (isVirtualStatic && item.content) {
      setContent(item.content);
      setOriginalContent(item.content);
    }
  }
  const loading = !isVirtualStatic && settledLoadSig !== loadSig;

  // 章节目录快速索引提取
  const headings = useMemo(() => {
    const list: Array<{ raw: string; clean: string }> = [];
    const lines = content.split("\n");
    for (const line of lines) {
      const match = line.match(/^#{2,3}\s+(.+)$/);
      if (match) {
        const raw = match[1].trim();
        let clean = raw.replace(/^[【\[\s#]+|[】\]\s]+$/g, "").replace(/[*_~`]/g, "");
        const colonIdx = clean.search(/[：:]/);
        if (colonIdx > 1 && colonIdx <= 18) {
          clean = clean.slice(0, colonIdx).trim();
        } else if (clean.length > 18) {
          clean = clean.slice(0, 18).trim();
        }
        if (clean.length >= 1) {
          list.push({ raw, clean });
        }
      }
    }
    return list;
  }, [content]);

  const handleScrollToHeading = (clean: string) => {
    const container = docContainerRef.current;
    if (!container) return;
    const elements = container.querySelectorAll("h1, h2, h3");
    for (const el of Array.from(elements)) {
      const headingText = el.textContent?.trim() || "";
      if (
        headingText &&
        (headingText.includes(clean) || (headingText.length >= 2 && clean.includes(headingText.slice(0, 6))))
      ) {
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        break;
      }
    }
  };

  // 1. 初始化时尝试载入本地草稿缓存；若缓存缺少高清插图，一律判定为落后过期草稿直接彻底清除，防止无图旧草稿覆盖真件
  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const key = `memento_draft_${safeDecodePath(item.url)}`;
        const saved = localStorage.getItem(key);
        if (saved) {
          const hasIllustrations = /https?:\/\/[^\s)]+\/article\/memento_|!\[.*?\]\(.*?(?:memento_|article\/)/i.test(saved);
          if (!hasIllustrations) {
            localStorage.removeItem(key);
            return;
          }
          if (saved !== contentRef.current && saved.length > 20) {
            setContent(saved);
            showInAppToast("已载入本地草稿", "已为您自动恢复上次编辑的润色版本");
          }
        }
      } catch (err) {
        logWebDiagIfUnexpected("MarkdownDocViewer:MarkdownDocViewer", err);
      }
    });
    return () => {
      active = false;
    };
  }, [item.url, reloadTick]);

  // 2. 润色编辑发生变动时自动持久化到 localStorage
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isModified && content.trim()) {
      try {
        localStorage.setItem(`memento_draft_${safeDecodePath(item.url)}`, content);
      } catch (err) {
        logWebDiagIfUnexpected("MarkdownDocViewer:MarkdownDocViewer:L161", err);
      }
    }
  }, [content, isModified, item.url]);

  useEffect(() => {
    // 纯文本虚拟稿件且非本地文件时，若外部有 content 则直接使用
    if (isVirtualStatic) return;

    let active = true;

    const loadDoc = async () => {
      try {
        const rawUrl = item.url;
        // Check if it's a document uuid route like /documents/<uuid> or /api/documents/<uuid>
        const docMatch = rawUrl.match(/(?:\/api)?\/documents\/([0-9a-fA-F-]{36})/);
        if (docMatch) {
          const docId = docMatch[1];
          const res = await authFetch(`${getApiBase()}/api/documents/${docId}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (active) {
            const docText = data.content || data.title || "";
            setContent(docText);
            setOriginalContent(docText);
          }
          return;
        }

        const decoded = safeDecodePath(rawUrl);
        const filename = getFilenameFromUrl(decoded);
        const isExternalHttp = rawUrl.startsWith("http://") || rawUrl.startsWith("https://");
        let fetchUrl = rawUrl;

        let clean = "";
        if (isLocalFilePath(decoded)) {
          clean = decoded.replace(/^file:\/\//, "");
          if (/^\/[a-zA-Z]:[/\\]/.test(clean)) {
            clean = clean.slice(1);
          }
          const d = desktop();
          // 1. Direct desktop IPC file read: instantaneous, bypasses network, Chromium web security & CORS
          // (not for a file known to be on another of the user's devices)
          if (d && typeof d.readFile === "function" && onThisDevice(fileDevice(clean)) !== false) {
            try {
              const ipcRes = await d.readFile(clean);
              if (ipcRes && typeof ipcRes.content === "string") {
                if (active) {
                  setContent(ipcRes.content);
                  setOriginalContent(ipcRes.content);
                }
                return;
              }
              if (ipcRes?.error) {
                console.warn("[MarkdownDocViewer] desktop readFile returned error:", ipcRes.error);
              }
            } catch (ipcErr) {
              console.warn("[MarkdownDocViewer] desktop readFile threw:", ipcErr);
            }
          }

          // From its device: through the relay, or in the desktop app its disk falling back to the relay
          fetchUrl = resolveMediaUrl(rawUrl).playUrl;
        }
        const relayUrl = () => `${deviceRelayUrl(clean, filename, fileDevice(clean))}&_t=${Date.now()}`;

        const isIntroArticle = filename === "memento_introduction_article.md" || clean.endsWith("memento_introduction_article.md");
        // 2. Another site's document (an Apple technote, a raw GitHub file …)
        if (isExternalHttp && !isOwnUrl(rawUrl) && !isIntroArticle) {
          const text = await fetchExternalText(rawUrl);
          if (active) {
            setContent(text);
            setOriginalContent(text);
          }
          return;
        }

        if (isIntroArticle) {
          // 在生产与开发环境下均由静态根路由提供，保证跨平台秒级直达
          fetchUrl = "/article/memento_introduction_article.md";
        }

        // Another device's file straight from it over WebRTC when a direct path exists, else the relay below
        if (clean) {
          const r = resolveMediaUrl(rawUrl);
          if (viaRelay(r)) {
            const direct = await directFetch(r.relayUrl, 64 * 1024 * 1024);
            if (direct) {
              const text = new TextDecoder("utf-8").decode(direct);
              if (active) {
                setContent(text);
                setOriginalContent(text);
              }
              return;
            }
          }
        }

        let res: Response | null = null;
        try {
          const bustUrl = fetchUrl.includes("?") ? `${fetchUrl}&_t=${Date.now()}` : `${fetchUrl}?_t=${Date.now()}`;
          if (fetchUrl.startsWith("http://") || fetchUrl.startsWith("https://") || fetchUrl.startsWith("/")) {
            res = await authFetch(bustUrl);
          } else {
            res = await fetch(bustUrl, { cache: "no-store" });
          }
        } catch (fetchErr) {
          // Fallback: Local file relay via device stream API
          if (isLocalFilePath(decoded) && clean) {
            try {
              res = await authFetch(relayUrl());
            } catch (err) {
              logWebDiagIfUnexpected("MarkdownDocViewer:loadDoc", err);
            }
          }

          if (!res || !res.ok) {
            throw fetchErr;
          }
        }

        if (!res || !res.ok) {
          if (isLocalFilePath(decoded) && clean) {
            try {
              const relayRes = await authFetch(relayUrl());
              if (relayRes.ok) {
                res = relayRes;
              }
            } catch (err) {
              logWebDiagIfUnexpected("MarkdownDocViewer:loadDoc:L290", err);
            }
          }
        }

        if (!res || !res.ok) {
          throw new Error(`HTTP ${res ? res.status : 404}`);
        }

        const text = await res.text();
        lastLoadRef.current = { at: Date.now(), missing: false };
        if (active) {
          setContent(text);
          setOriginalContent(text);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        lastLoadRef.current = { at: Date.now(), missing: /\b404\b/.test(message) };
        if (active) {
          setError(message || "无法加载文档内容");
        }
      } finally {
        if (active) {
          setSettledLoadSig(loadSig);
        }
      }
    };

    void loadDoc();
    return () => {
      active = false;
    };
  }, [item.url, isVirtualStatic, loadSig]);

  useEffect(() => {
    const handleFocus = () => {
      // 窗口切回时若当前未进行本地润色修改，自动同步磁盘最新状态。文件已确认不存在时不再自动重试（每次切窗口都会
      // 经服务器去设备上白跑一趟），15 秒内刚读过的也不重复读；要读点「重试」
      const last = lastLoadRef.current;
      if (last.missing || Date.now() - last.at < 15_000) return;
      if (!isModifiedRef.current && isLocal) {
        setReloadTick((t) => t + 1);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [isLocal]);

  const wordCount = content.trim().length;
  const readingTime = Math.max(1, Math.ceil(wordCount / 400));
  const activeTheme = THEME_OPTIONS.find((t) => t.id === themeId) || THEME_OPTIONS[0];
  const effectiveViewMode = !wechatReady && viewMode === "mobile" ? "preview" : viewMode;
  const showWechatThemeRow = wechatReady || effectiveViewMode === "mobile";

  const handleCopyContent = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      showInAppToast("已复制 Markdown 全文", `${wordCount} 字`);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logWebDiagIfUnexpected("MarkdownDocViewer:handleCopyContent", err);
    }
  };

  const handleCopyRichText = async () => {
    if (!wechatReady || !wechatApiBase) {
      showInAppToast("未启用公众号分发插件", "请先前往插件市场安装并配置「公众号一键分发」插件");
      return;
    }
    try {
      setCopyingRich(true);
      const siteOrigin = (wechatConfig.official_site_url || (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");
      const normalizedContent = await prepareMarkdownImagesForWeChat(content, {
        wxApiBase: wechatApiBase,
        baseDir: docDir,
        siteOrigin,
        preferHostedUrl: true,
      });
      const res = await fetch(`${wechatApiBase}/api/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: normalizedContent, themeId, extractLinks: true }),
      });
      const data = await res.json();
      if (data.success && data.html) {
        const blob = new Blob([data.html], { type: "text/html" });
        const textBlob = new Blob([content], { type: "text/plain" });
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": blob,
            "text/plain": textBlob,
          }),
        ]);
        showInAppToast("已复制微信富文本", "可在微信公众号后台或笔记中直接 Ctrl+V 粘贴");
      } else {
        throw new Error(data.error || "富文本转换失败");
      }
    } catch (err: unknown) {
      console.warn("copy rich text fallback", err);
      await navigator.clipboard.writeText(content);
      showInAppToast("已复制 Markdown 原文", "富文本服务稍有延迟，已复制全文内容");
    } finally {
      setCopyingRich(false);
    }
  };

  const handleReset = () => {
    setContent(originalContent);
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem(`memento_draft_${safeDecodePath(item.url)}`);
      } catch (err) {
        logWebDiagIfUnexpected("MarkdownDocViewer:handleReset", err);
      }
    }
    showInAppToast("已重置", "已放弃本地草稿并恢复为最初文档内容");
  };

  if (loading) {
    return (
      <div className="p-8 text-center text-xs text-[var(--aurora-fg3)] flex flex-col items-center justify-center gap-2 min-h-[220px]">
        <div className="w-5 h-5 border-2 border-[var(--aurora-accent)] border-t-transparent rounded-full animate-spin" />
        <span>正在载入工作台文档预览...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6 text-center text-xs text-[var(--aurora-danger)] bg-[var(--aurora-danger-soft)] rounded-xl border border-[var(--aurora-danger)]/25">
        <p className="font-semibold mb-1">文档加载异常</p>
        <p className="opacity-85 font-mono text-[11px] mb-3">{error}</p>
        {item.url && (isLocal ? !!desktop()?.openPath && onThisDevice(fileDevice(safeDecodePath(item.url).replace(/^file:\/\//, ""))) !== false : /^https?:\/\//.test(item.url)) && (
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={async () => {
                const d = desktop();
                if (!isLocal) {
                  window.open(item.url, "_blank", "noopener,noreferrer");
                  return;
                }
                const clean = safeDecodePath(item.url).replace(/^file:\/\//, "");
                const err = await d?.openPath?.(clean);
                if (err) showInAppToast("打不开这个文件", err);
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--aurora-danger-soft)] hover:bg-[var(--aurora-danger)]/20 text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/30 text-[11px] font-medium transition-colors cursor-pointer"
            >
              <span>外部打开</span>
              <span>↗</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col text-left">
      {/* 工作台精细化导航与操作栏（一体化贴合外层文档卡片，消除冗余多排占用） */}
      <div className="flex flex-col gap-2 px-3 py-2 bg-[var(--aurora-thinking-header)] border-b border-[var(--aurora-border)] text-xs select-none">
        {/* 主工具栏: 模式分段条 + 字数/修改状态 + 动作按钮 */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {/* 模式选择器 (Segmented Track) */}
            <div className="memento-segmented-track shrink-0" role="tablist" aria-label="文档预览模式">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === "preview"}
                onClick={() => setViewMode("preview")}
                className="memento-segmented-pill !py-1 !px-2 !text-xs"
              >
                <Icon name="eye" size={13} />
                <span>排版</span>
              </button>
              {wechatReady && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveViewMode === "mobile"}
                  onClick={() => setViewMode("mobile")}
                  className="memento-segmented-pill !py-1 !px-2 !text-xs"
                >
                  <Icon name="smartphone" size={13} />
                  <span>真机</span>
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === "edit"}
                onClick={() => setViewMode("edit")}
                className="memento-segmented-pill !py-1 !px-2 !text-xs"
              >
                <Icon name="edit" size={13} />
                <span>润色</span>
                {isModified && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)] shrink-0" />
                )}
              </button>
            </div>

            {/* 字数、阅读时长与草稿重置紧凑聚合 */}
            <div className="flex items-center gap-2 text-[11px] text-[var(--aurora-fg3)] font-mono tabular-nums whitespace-nowrap">
              <span>{wordCount.toLocaleString()} 字 · 约 {readingTime} 分钟</span>
              {isModified && (
                <button
                  type="button"
                  onClick={handleReset}
                  aria-label="放弃修改"
                  className="text-[var(--aurora-warn)] hover:text-[var(--aurora-danger)] hover:underline transition-colors cursor-pointer font-sans font-medium"
                >
                  已修改 · 重置
                </button>
              )}
            </div>
          </div>

          {/* 动作区 */}
          <div className="flex flex-wrap items-center gap-1.5 min-w-0 ml-auto">
            <button
              type="button"
              onClick={() => {
                setReloadTick((t) => t + 1);
                showInAppToast("已刷新", "已从磁盘重新加载最新文件");
              }}
              aria-label="重新读取磁盘文件"
              className="p-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
            >
              <Icon name="refresh" size={14} className={loading ? "animate-spin text-[var(--aurora-accent)]" : undefined} />
            </button>

            <button
              type="button"
              onClick={handleCopyContent}
              aria-label="复制 Markdown 全文源码"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer text-[11.5px] font-medium whitespace-nowrap"
            >
              {copied ? <Icon name="check" size={14} className="text-[var(--aurora-success)]" /> : <Icon name="file_text" size={14} />}
              <span>{copied ? "已复制" : "源码"}</span>
            </button>

            {wechatReady && (
              <>
                <button
                  type="button"
                  onClick={handleCopyRichText}
                  disabled={copyingRich}
                  aria-label="复制微信富文本"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#07C160]/30 bg-[#07C160]/10 text-[#058240] dark:text-[#07C160] hover:bg-[#07C160]/15 transition-colors cursor-pointer text-[11.5px] font-medium disabled:opacity-50 whitespace-nowrap"
                >
                  <Icon name="copy" size={14} className={copyingRich ? "animate-spin" : undefined} />
                  <span>{copyingRich ? "编译中" : "富文本"}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowWechatModal(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#058240] hover:bg-[#046F36] text-white font-semibold text-[11.5px] shadow-xs transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Icon name="share" size={14} />
                  <span>分发</span>
                </button>
              </>
            )}

            {studioReady && (
              <Link
                href="/studio"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] hover:bg-[var(--aurora-accent)]/18 font-semibold text-[11.5px] transition-colors whitespace-nowrap"
                style={{ textDecoration: "none" }}
              >
                <Icon name="film" size={14} />
                <span>演播台</span>
              </Link>
            )}
          </div>
        </div>

        {/* Row 2: 微信主题色圆点选择器（仅启用公众号分发插件或处于真机预览时显示） */}
        {showWechatThemeRow && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-[11px] text-[var(--aurora-fg3)] pt-1.5 border-t border-[var(--aurora-border)]/50">
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] text-[var(--aurora-fg4)] whitespace-nowrap">主题色彩:</span>
              <div className="flex items-center gap-1">
                {THEME_OPTIONS.map((th) => {
                  const selected = themeId === th.id;
                  return (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => setThemeId(th.id)}
                      aria-label={th.name}
                      aria-pressed={selected}
                      className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer border ${
                        selected
                          ? "border-[var(--aurora-accent)] bg-[var(--aurora-surface-solid)]"
                          : "border-transparent hover:bg-[var(--aurora-chip)]"
                      }`}
                    >
                      <span
                        className={`rounded-full ${selected ? "w-3.5 h-3.5" : "w-3 h-3"}`}
                        style={{ backgroundColor: th.color }}
                      />
                    </button>
                  );
                })}
              </div>
              <span className="text-[10.5px] text-[var(--aurora-fg3)] ml-0.5 font-medium whitespace-nowrap">
                {activeTheme.name}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 快速章节跳转锚点胶囊导航 */}
      {effectiveViewMode !== "edit" && headings.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto py-1.5 px-3 border-b border-[var(--aurora-border)]/60 bg-[var(--aurora-surface-solid)] text-[11px] no-scrollbar shrink-0 select-none">
          <span className="text-[var(--aurora-fg4)] text-[10px] shrink-0 font-medium">快速导览:</span>
          {headings.map((h: { raw: string; clean: string }, i: number) => (
            <button
              key={i}
              type="button"
              onClick={() => handleScrollToHeading(h.clean)}
              className="px-2 py-0.5 rounded-md bg-[var(--aurora-chip)]/70 hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] border border-[var(--aurora-border)]/60 shrink-0 transition-colors cursor-pointer text-[10.5px]"
            >
              {h.clean}
            </button>
          ))}
        </div>
      )}

      {/* 主体展示区域 */}
      {effectiveViewMode === "edit" ? (
        <div className="flex flex-col gap-2 p-3 sm:p-4 bg-[var(--aurora-surface-solid)]">
          <div className="flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] px-1">
            <span>
              {wechatReady
                ? "正文实时编辑润色中，草稿已自动本地持久化；完成后可切回「排版」或「真机」检查"
                : "正文实时编辑润色中，草稿已自动本地持久化；完成后可切回「排版」检查"}
            </span>
            <span className="font-mono text-[10.5px] text-[var(--aurora-success)] shrink-0">● 实时编辑中</span>
          </div>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={22}
            placeholder="在工作台中直接调整与润色正文 Markdown..."
            className="w-full p-4 rounded-xl bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] font-mono text-[12.5px] leading-relaxed resize-y focus:outline-none focus:border-[var(--aurora-accent)] transition-colors select-text"
            style={{ minHeight: "420px" }}
          />
        </div>
      ) : effectiveViewMode === "mobile" ? (
        <div className="flex justify-center py-4 px-2 bg-[var(--aurora-surface-mute)] select-text overflow-hidden">
          {/* iPhone 16 Pro 机身模拟容器 — 强制浅色纸张 CSS 变量，避免深色模式下白纸白字 */}
          <div
            data-code-theme="light"
            className="w-full max-w-[375px] rounded-[48px] overflow-hidden border-[8px] border-[#1D1D1F] shadow-[0_25px_60px_-15px_rgba(0,0,0,0.7)] flex flex-col transition-shadow"
            style={{
              backgroundColor: "#FFFFFF",
              color: "#1D1D1F",
              "--aurora-fg1": "#1D1D1F",
              "--aurora-fg2": "#424245",
              "--aurora-fg3": "#515154",
              "--aurora-fg4": "#6E6E73",
              "--aurora-border": "rgba(0, 0, 0, 0.08)",
              "--aurora-border-strong": "rgba(0, 0, 0, 0.145)",
              "--aurora-chip": "rgba(0, 0, 0, 0.048)",
              "--aurora-surface": "#FFFFFF",
              "--aurora-surface-solid": "#FFFFFF",
              "--aurora-surface-mute": "#F5F5F7",
              "--aurora-code-surface": "#EFF0F3",
              "--aurora-code-bg": "#F5F5F7",
              "--aurora-code-fg": "#1D1D1F",
              "--aurora-success": "#007D4F",
              "--aurora-success-soft": "rgba(0, 125, 79, 0.09)",
              "--aurora-info": "#0066CC",
              "--aurora-info-soft": "rgba(0, 113, 227, 0.09)",
              "--aurora-accent": activeTheme.color,
              "--aurora-accent-soft": `${activeTheme.color}18`,
            } as CSSProperties}
          >
            {/* 顶部灵动岛与状态栏 */}
            <div className="pt-3 px-6 pb-2 bg-[var(--aurora-surface-solid)] flex items-center justify-between text-[11px] font-semibold text-[var(--aurora-fg1)] select-none shrink-0">
              <span className="font-mono">09:41</span>
              {/* 微灵动岛 */}
              <div className="w-24 h-5 bg-black rounded-full flex items-center justify-end pr-2 gap-1.5 shadow-sm">
                <span className="w-2 h-2 rounded-full bg-[#07C160]/80 animate-pulse" />
                <span className="w-2.5 h-2.5 rounded-full bg-[#1C1C1E] border border-[#2C2C2E]" />
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <span>5G</span>
                <span className="w-4 h-2 border border-black rounded-xs inline-block relative after:absolute after:inset-0.5 after:bg-black after:rounded-2xs" />
              </div>
            </div>

            {/* 微信公众号文章顶部导航栏 */}
            <div className="px-4 py-2 border-b border-[var(--aurora-border)] flex items-center justify-between text-xs text-[var(--aurora-fg1)] select-none bg-[var(--aurora-surface-solid)] shrink-0">
              <div className="flex items-center gap-1 text-[#576b95] font-medium cursor-pointer">
                <span>‹</span>
                <span>公众号</span>
              </div>
              <span className="font-semibold text-xs text-[var(--aurora-fg1)] truncate max-w-[160px]">
                Memento 心智体
              </span>
              <span className="text-[var(--aurora-fg3)] tracking-widest font-bold">•••</span>
            </div>

            {/* 文章首部：大标题、作者、发布时间、原创标识 */}
            <div className="px-5 pt-4 pb-2 bg-[var(--aurora-surface-solid)] text-left shrink-0">
              <h1 className="text-xl font-bold leading-snug tracking-tight text-[var(--aurora-fg1)]">
                {content.split("\n")[0].replace(/^[#\s]+/, "") || "公众号推文"}
              </h1>
              <div className="text-[12px] text-[var(--aurora-fg3)] flex items-center gap-2 mt-3 flex-wrap">
                <span className="font-medium text-[#576b95]">Memento</span>
                <span>•</span>
                <span>发表于北京</span>
                <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] font-medium border border-[var(--aurora-success)]/25">
                  原创
                </span>
              </div>
            </div>

            {/* 微信公众号官方名片 / 关注条 */}
            <div className="mx-5 my-2 p-2.5 rounded-xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className="w-9 h-9 rounded-full flex items-center justify-center text-white text-xs font-black shadow-sm shrink-0"
                  style={{ backgroundColor: activeTheme.color }}
                >
                  M
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-xs text-[var(--aurora-fg1)] truncate">Memento 官方</span>
                    <span className="px-1 py-0.5 rounded text-[10px] bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] font-medium border border-[var(--aurora-info)]/20">
                      认证
                    </span>
                  </div>
                  <div className="text-[10.5px] text-[var(--aurora-fg3)] truncate">
                    数字心智孪生体 · 仿生昼夜节律
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setFollowed((v) => !v);
                  showInAppToast(followed ? "已取消关注" : "已关注 Memento 官方公众号", "在真机视口中仿真关注交互");
                }}
                className="px-2.5 py-1 rounded-full text-[11px] font-semibold border text-white shadow-xs shrink-0 transition-transform active:scale-95 cursor-pointer"
                style={{
                  backgroundColor: followed ? "#6E6E73" : activeTheme.color,
                  borderColor: followed ? "#6E6E73" : activeTheme.color,
                }}
              >
                {followed ? "已关注" : "+ 关注"}
              </button>
            </div>

            {/* 2.35:1 官方首图卡片 */}
            {(() => {
              const coverMatch = content.match(/!\[.*?\]\((https?:\/\/[^\s)]+|\/article\/[^\s)]+|[^\s)]+\.(?:png|jpg|jpeg|webp))\)/i);
              const coverUrl = coverMatch ? resolveWorkbenchImageUrl(coverMatch[1], docDir) : null;
              return (
                <div
                  className="mx-5 my-2 rounded-2xl overflow-hidden shadow-md relative text-white p-4 min-h-[140px] flex flex-col justify-end shrink-0 border border-black/5"
                  style={{
                    background: coverUrl ? undefined : "#1D1D1F",
                    boxShadow: `0 10px 25px -5px ${activeTheme.color}22`,
                  }}
                >
                  {coverUrl && (
                    <img
                      src={coverUrl}
                      alt="2.35:1 官方封面"
                      className="absolute inset-0 w-full h-full object-cover brightness-[0.85] transition-transform duration-300 hover:scale-105"
                    />
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/40 to-transparent" />
                  <div className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/50 backdrop-blur-md text-[10px] text-white/90 font-mono z-10">
                    2.35:1 封面预演
                  </div>
                  <div
                    className="text-[10px] font-semibold mb-1 z-10"
                    style={{ color: activeTheme.color }}
                  >
                    MEMENTO · 深度心智特稿
                  </div>
                  <p className="text-sm font-bold text-white leading-snug drop-shadow-md line-clamp-2 z-10">
                    {content.split("\n")[0].replace(/^[#\s]+/, "") || "公众号推文"}
                  </p>
                </div>
              );
            })()}

            {/* 文章正文 (微信官方标准排版：白底深灰字，14px，1.8行高，强制浅色语义变量防暗色透白字) */}
            <div
              ref={docContainerRef}
              className="px-5 py-3 overflow-y-auto max-h-[580px] text-[14px] leading-[1.8] text-[#1D1D1F] bg-[#ffffff] font-sans select-text text-left max-w-none"
              style={{
                "--aurora-accent": activeTheme.color,
                "--aurora-accent-soft": `${activeTheme.color}18`,
                "--aurora-border": "rgba(0, 0, 0, 0.08)",
                "--aurora-border-strong": "rgba(0, 0, 0, 0.145)",
                "--aurora-surface-solid": "#FFFFFF",
                "--aurora-surface-mute": "#F5F5F7",
                "--aurora-fg1": "#1D1D1F",
                "--aurora-fg2": "#424245",
                "--aurora-fg3": "#515154",
                "--aurora-fg4": "#6E6E73",
                "--aurora-chip": "rgba(0, 0, 0, 0.048)",
              } as CSSProperties}
            >
              <MarkdownViewer content={content} baseDir={docDir} stripBoldMarkers={false} />
            </div>

            {/* 微信底部互动工具栏 */}
            <div className="px-5 py-3 border-t border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] text-[11px] text-[var(--aurora-fg3)] flex items-center justify-between select-none shrink-0">
              <span className="text-[var(--aurora-fg4)]">阅读 10万+</span>
              <div className="flex items-center gap-4 text-[var(--aurora-fg2)]">
                <span className="hover:text-[var(--aurora-success)] cursor-pointer transition-colors">分享 1,280</span>
                <span className="hover:text-[var(--aurora-success)] cursor-pointer transition-colors">赞 3,540</span>
                <span className="font-semibold text-[var(--aurora-success)] flex items-center gap-0.5 cursor-pointer">
                  <span>在看 920</span>
                </span>
              </div>
            </div>

            {/* iPhone 底部安全条 */}
            <div className="h-4 bg-[var(--aurora-surface-solid)] flex items-center justify-center shrink-0">
              <div className="w-32 h-1 bg-[var(--aurora-border-strong)] rounded-full" />
            </div>
          </div>
        </div>
      ) : (
        <div ref={docContainerRef} className="p-4 sm:p-5 bg-[var(--aurora-surface-solid)] overflow-x-hidden text-left">
          <MarkdownViewer content={content} baseDir={docDir} stripBoldMarkers={false} />
        </div>
      )}

      {/* 微信公众号官方草稿发布弹层（仅安装并配置公众号分发插件且点击打开后按需加载） */}
      {wechatReady && showWechatModal && (
        <WeChatPublishModal
          isOpen={showWechatModal}
          onClose={() => setShowWechatModal(false)}
          markdown={content}
          defaultTitle={item.title}
          initialThemeId={themeId}
          pluginConfig={wechatConfig}
          baseDir={docDir}
        />
      )}
    </div>
  );
}
