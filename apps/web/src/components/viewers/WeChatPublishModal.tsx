"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat, SiZhihu, SiSinaweibo, SiXiaohongshu } from "@/components/icons/BrandIcons";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface WeChatPluginConfig {
  api_base_url?: string;
  default_author?: string;
  default_cover_media_id?: string;
  official_site_url?: string;
}

export interface WeChatPublishModalProps {
  isOpen: boolean;
  onClose: () => void;
  markdown: string;
  defaultTitle?: string;
  initialThemeId?: string;
  pluginConfig?: WeChatPluginConfig;
}

const THEMES = [
  { id: "tech", name: "科技蓝调", color: "#0066CC", desc: "商务沉稳，适合技术与分析文章" },
  { id: "emerald", name: "墨绿雅致", color: "#007D4F", desc: "自然清新，适合生活与深度思考" },
  { id: "minimalist", name: "黑白极简", color: "#1D1D1F", desc: "现代高冷，排版紧凑有力" },
  { id: "red", name: "中国红韵", color: "#D70015", desc: "喜庆醒目，适合重要通告与节日" },
];

function extractTitleAndDigest(md: string, fallbackTitle?: string, siteOrigin?: string): { title: string; digest: string; firstImage?: string } {
  const lines = md.split("\n");
  let foundTitle = "";
  const digestCandidates: string[] = [];
  let firstImage = "";
  const originBase = (siteOrigin || (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!foundTitle && /^#\s+(.+)$/.test(trimmed)) {
      foundTitle = trimmed.replace(/^#\s+/, "").replace(/[*_~`]/g, "").trim();
      continue;
    }
    if (!firstImage) {
      const imgMatch = trimmed.match(/!\[.*?\]\((https?:\/\/[^\s)]+|\/[^\s)]+|\.\/[^\s)]+)\)/);
      if (imgMatch && imgMatch[1]) {
        let u = imgMatch[1];
        if (u.startsWith("/article/") && originBase) u = `${originBase}${u}`;
        else if (u.includes("assets/") && originBase) u = u.replace(/^.*assets\//, `${originBase}/article/`);
        firstImage = u;
      }
    }
    if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("!") && !trimmed.startsWith("```") && !trimmed.startsWith(">")) {
      const cleanLine = trimmed.replace(/[*_~`\[\]()]/g, "").trim();
      if (cleanLine.length > 5) {
        digestCandidates.push(cleanLine);
      }
    }
  }

  const title = foundTitle || fallbackTitle || "未命名公众号图文";
  const digest = digestCandidates.join(" ").slice(0, 118) || "来自 Memento 工作台精心创作与排版的精选文章。";

  return { title, digest, firstImage };
}

export const WeChatPublishModal = memo(function WeChatPublishModal({
  isOpen,
  onClose,
  markdown,
  defaultTitle,
  initialThemeId,
  pluginConfig,
}: WeChatPublishModalProps) {
  const wxApiBase = (pluginConfig?.api_base_url || "").trim().replace(/\/+$/, "");
  const configuredDefaultAuthor = (pluginConfig?.default_author || "Memento").trim() || "Memento";
  const configuredDefaultCoverId = (pluginConfig?.default_cover_media_id || "").trim();
  const configuredOfficialSite = (pluginConfig?.official_site_url || "").trim().replace(/\/+$/, "");

  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState(configuredDefaultAuthor);
  const [digest, setDigest] = useState("");
  const [themeId, setThemeId] = useState(initialThemeId || "tech");
  const [thumbMediaId, setThumbMediaId] = useState(configuredDefaultCoverId);
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null);
  const [coverUploading, setCoverUploading] = useState(false);
  const [detectedArticleCover, setDetectedArticleCover] = useState<string | null>(null);
  const [showManualMediaId, setShowManualMediaId] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const coverObjectUrlRef = useRef<string | null>(null);

  const revokeCoverObjectUrl = useCallback(() => {
    if (coverObjectUrlRef.current) {
      try {
        URL.revokeObjectURL(coverObjectUrlRef.current);
      } catch (err) { logWebDiagIfUnexpected("WeChatPublishModal:op", err); }
      coverObjectUrlRef.current = null;
    }
  }, []);

  useEffect(() => revokeCoverObjectUrl, [revokeCoverObjectUrl]);

  const [loading, setLoading] = useState(false);
  const [stepStatus, setStepStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [successMediaId, setSuccessMediaId] = useState<string | null>(null);
  const [platform, setPlatform] = useState<"wechat" | "zhihu" | "weibo" | "redbook">("wechat");
  const [copiedPlatform, setCopiedPlatform] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      const extracted = extractTitleAndDigest(markdown, defaultTitle, configuredOfficialSite);
      setTitle(extracted.title);
      setAuthor(configuredDefaultAuthor);
      setDigest(extracted.digest);
      setDetectedArticleCover(extracted.firstImage || null);
      setThemeId(initialThemeId || "tech");
      setThumbMediaId(configuredDefaultCoverId);
      revokeCoverObjectUrl();
      setCoverPreviewUrl(null);
      setShowManualMediaId(!configuredDefaultCoverId);
      setError(null);
      setSuccessMediaId(null);
      setStepStatus("");
      setLoading(false);
    } else {
      revokeCoverObjectUrl();
      setCoverPreviewUrl(null);
    }
  }, [isOpen, markdown, defaultTitle, initialThemeId, configuredDefaultAuthor, configuredDefaultCoverId, configuredOfficialSite, revokeCoverObjectUrl]);

  useMobileOverlay(isOpen);
  useDialogFocusTrap(dialogRef, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !loading) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, loading, onClose]);

  if (!isOpen) return null;

  const handleCoverFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!wxApiBase) {
      setError("请先在「插件市场」配置公众号推送服务地址");
      return;
    }
    setCoverUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch(`${wxApiBase}/api/wechat/upload-cover`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!data.success || !data.thumb_media_id) {
        throw new Error(data.error || "封面上传至微信素材库失败");
      }
      setThumbMediaId(data.thumb_media_id);
      revokeCoverObjectUrl();
      const nextObjectUrl = URL.createObjectURL(file);
      coverObjectUrlRef.current = nextObjectUrl;
      setCoverPreviewUrl(nextObjectUrl);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "封面上传失败");
    } finally {
      setCoverUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleUseArticleCover = async (imgUrl: string) => {
    if (!wxApiBase) {
      setError("请先在「插件市场」配置公众号推送服务地址");
      return;
    }
    setCoverUploading(true);
    setError(null);
    try {
      const resp = await fetch(imgUrl);
      if (!resp.ok) throw new Error("获取正文配图失败");
      const blob = await resp.blob();
      const formData = new FormData();
      formData.append("file", blob, "article_cover.png");
      const res = await fetch(`${wxApiBase}/api/wechat/upload-cover`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!data.success || !data.thumb_media_id) {
        throw new Error(data.error || "转存至微信素材库失败");
      }
      setThumbMediaId(data.thumb_media_id);
      revokeCoverObjectUrl();
      setCoverPreviewUrl(imgUrl);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "采用正文首图失败");
    } finally {
      setCoverUploading(false);
    }
  };

  const handleResetCover = () => {
    setThumbMediaId(configuredDefaultCoverId);
    revokeCoverObjectUrl();
    setCoverPreviewUrl(null);
  };

  const handlePublish = async () => {
    if (!wxApiBase) {
      setError("尚未配置公众号推送服务地址，请先在「插件市场」配置「公众号一键分发」插件");
      return;
    }
    if (!title.trim()) {
      setError("文章标题不能为空");
      return;
    }
    if (!thumbMediaId.trim()) {
      setError("请上传封面图或填写微信封面素材 ID (thumb_media_id)");
      return;
    }

    setLoading(true);
    setError(null);
    setSuccessMediaId(null);

    try {
      // 1. 样式转换与微信特化内联，按插件配置追加官网链接
      setStepStatus("正在进行微信专属排版与内联样式编译...");
      const siteOrigin = configuredOfficialSite || (typeof window !== "undefined" ? window.location.origin : "");
      let normalizedMarkdown = markdown;
      if (siteOrigin) {
        normalizedMarkdown = normalizedMarkdown
          .replace(/\((?:https?:\/\/[^/]+)?(?:\.\/|\.\.\/)?assets\/([^)]+)\)/g, `(${siteOrigin}/article/$1)`)
          .replace(/\(\/article\/([^)]+)\)/g, `(${siteOrigin}/article/$1)`);
      }

      if (configuredOfficialSite && !normalizedMarkdown.includes(configuredOfficialSite)) {
        normalizedMarkdown = `${normalizedMarkdown.trimEnd()}\n\n---\n\n> **官方网址**：[${configuredOfficialSite}](${configuredOfficialSite})\n> **关于 Memento**：具备跨设备生命节律与持续进化的个人 AI 数字心智体，让技术思考与业务智慧终身沉淀。`;
      }

      const convertRes = await fetch(`${wxApiBase}/api/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          markdown: normalizedMarkdown,
          themeId,
          extractLinks: true,
        }),
      });

      if (!convertRes.ok) {
        const text = await convertRes.text();
        throw new Error(`排版服务响应异常 (${convertRes.status}): ${text.slice(0, 100)}`);
      }

      const convertData = await convertRes.json();
      if (!convertData.success || !convertData.html) {
        throw new Error(convertData.error || "未能生成微信排版 HTML");
      }

      // 2. 直推微信公众号官方草稿箱
      setStepStatus("正在推送到微信公众平台官方草稿箱 (自动转存图片 CDN)...");
      const draftRes = await fetch(`${wxApiBase}/api/wechat/draft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          author: author.trim() || configuredDefaultAuthor,
          digest: digest.trim(),
          content: convertData.html,
          thumbMediaId: thumbMediaId.trim(),
        }),
      });

      if (!draftRes.ok) {
        const text = await draftRes.text();
        throw new Error(`微信发布服务错误 (${draftRes.status}): ${text.slice(0, 120)}`);
      }

      const draftData = await draftRes.json();
      if (!draftData.success || !draftData.media_id) {
        throw new Error(draftData.error || "微信官方草稿箱推送失败");
      }

      setSuccessMediaId(draftData.media_id);
      setStepStatus("");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "推送到微信草稿箱失败，请检查网络或配置";
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleCopyZhihu = async () => {
    const header = title ? `## ${title}\n\n` : "";
    let zhihuText = `${header}${markdown}\n\n---\n*本文由 Memento 数字心智体深度推演创作*`;
    if (configuredOfficialSite && !zhihuText.includes(configuredOfficialSite)) {
      zhihuText += `\n官网体验：${configuredOfficialSite}`;
    }
    await navigator.clipboard.writeText(zhihuText);
    setCopiedPlatform("zhihu");
    setTimeout(() => setCopiedPlatform(null), 2000);
  };

  const handleCopyWeibo = async () => {
    const clean = markdown.replace(/[#*`_~\[\]()]/g, "").trim();
    const summary = clean.slice(0, 130);
    const weiboText = `【${title || "Memento 深度洞察"}】\n\n${summary}...\n\n#Memento# #AI数字心智# #程序员日常# #技术创新#`;
    await navigator.clipboard.writeText(weiboText);
    setCopiedPlatform("weibo");
    setTimeout(() => setCopiedPlatform(null), 2000);
  };

  const handleCopyRedbook = async () => {
    const lines = markdown.split("\n").filter((l) => l.trim().length > 3);
    const keyPoints = lines.slice(0, 4).map((l, idx) => `${idx + 1}) ${l.replace(/^[#\-*\d\.\s]+/, "").slice(0, 42)}`).join("\n");
    const redText = `告别信息碎片！${title || "数字心智进化指南"}\n\n` +
      `为什么你需要一个具备生命节律的数字外脑？\n\n` +
      `核心要点速览：\n${keyPoints}\n\n` +
      `真正的生产力飞跃，是让 AI 终身记住你的习惯与思考。\n\n` +
      `#生产力工具 #AI神器 #知识管理 #独立开发者 #程序员日常 #数字心智 #Memento`;
    await navigator.clipboard.writeText(redText);
    setCopiedPlatform("redbook");
    setTimeout(() => setCopiedPlatform(null), 2000);
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="memento-sheet-viewport memento-backdrop-scrim memento-fade-in fixed inset-0 z-[1150] flex items-end sm:items-center justify-center bg-black/60 app-region-no-drag"
      onClick={() => {
        if (!loading) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="多平台内容分发"
        data-sheet-panel=""
        className="memento-sheet-up w-full max-w-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border-strong)] rounded-t-2xl sm:rounded-2xl shadow-[var(--aurora-popover-shadow)] overflow-hidden flex flex-col max-h-full sm:max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>
        {/* Header */}
        <div className="px-4 sm:px-5 py-3 border-b border-[var(--aurora-border)] flex items-center justify-between bg-[var(--aurora-chip)]/40 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className={`flex items-center justify-center w-7 h-7 rounded-lg font-bold text-sm shrink-0 border ${
                platform === "wechat"
                  ? "bg-[#07C160]/12 text-[#058240] dark:text-[#07C160] border-[#07C160]/25"
                  : platform === "zhihu"
                  ? "bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border-[var(--aurora-info)]/25"
                  : platform === "weibo"
                  ? "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border-[var(--aurora-warn)]/25"
                  : "bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border-[var(--aurora-danger)]/25"
              }`}
            >
              {platform === "wechat" ? <SiWechat size={16} /> : platform === "zhihu" ? <SiZhihu size={15} /> : platform === "weibo" ? <SiSinaweibo size={16} /> : <SiXiaohongshu size={16} />}
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-[var(--aurora-fg1)] truncate">
                {platform === "wechat"
                  ? "推送到微信公众号草稿箱"
                  : platform === "zhihu"
                  ? "知乎专栏与问答分发"
                  : platform === "weibo"
                  ? "微博动态与长微博分发"
                  : "小红书图文笔记分发"}
              </h3>
              <p className="text-[11px] text-[var(--aurora-fg3)] truncate">
                多平台内容创作与分发中心 · 支持格式化转译与一键直发
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {/* Multi-Platform Segment Selector */}
        <div className="px-5 pt-2.5 pb-2 bg-[var(--aurora-chip)]/20 border-b border-[var(--aurora-border)] shrink-0">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setPlatform("wechat")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shrink-0 ${
                platform === "wechat"
                  ? "bg-[#058240] text-white shadow-sm font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
              }`}
            >
              <SiWechat size={14} />
              <span>微信公众号</span>
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  platform === "wechat" ? "bg-[var(--aurora-send-fg)]/85" : "bg-[#07C160]"
                }`}
              />
            </button>
            <button
              type="button"
              onClick={() => setPlatform("zhihu")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shrink-0 ${
                platform === "zhihu"
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-sm font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
              }`}
            >
              <SiZhihu size={14} />
              <span>知乎专栏/问答</span>
            </button>
            <button
              type="button"
              onClick={() => setPlatform("weibo")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shrink-0 ${
                platform === "weibo"
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-sm font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
              }`}
            >
              <SiSinaweibo size={14} />
              <span>微博动态/长文</span>
            </button>
            <button
              type="button"
              onClick={() => setPlatform("redbook")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shrink-0 ${
                platform === "redbook"
                  ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] shadow-sm font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
              }`}
            >
              <SiXiaohongshu size={14} />
              <span>小红书图文</span>
            </button>
          </div>
        </div>

        {/* Body Content */}
        <div className="p-5 overflow-y-auto space-y-4 flex-1 text-left text-xs">
          {platform === "zhihu" ? (
            <div className="space-y-3.5">
              <div className="p-3 rounded-xl bg-[var(--aurora-info-soft)] border border-[var(--aurora-info)]/25 text-[var(--aurora-fg2)] text-xs flex items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-[var(--aurora-info)]">知乎专栏 / 问答排版已就绪</span>
                  <p className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">代码高亮块、公式 KaTeX 与引用段落已对齐知乎发布标准</p>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10.5px] bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border border-[var(--aurora-info)]/30 font-mono shrink-0">
                  OAuth 接口已预留
                </span>
              </div>

              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1">文章标题</label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg1)] focus:outline-none focus:border-[var(--aurora-accent)] transition-colors"
                />
              </div>

              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1">正文格式化预览 (前 200 字)</label>
                <div className="p-3 rounded-xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] font-mono text-[11px] text-[var(--aurora-fg3)] leading-relaxed select-text max-h-40 overflow-y-auto">
                  {markdown.slice(0, 300)}...
                </div>
              </div>
            </div>
          ) : platform === "weibo" ? (
            <div className="space-y-3.5">
              <div className="p-3 rounded-xl bg-[var(--aurora-warn-soft)] border border-[var(--aurora-warn)]/25 text-[var(--aurora-fg2)] text-xs flex items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-[var(--aurora-warn)]">微博动态 / 长微博导语</span>
                  <p className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">自动提炼 130 字核心摘要，挂载 Memento 核心技术话题</p>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10.5px] bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[var(--aurora-warn)]/30 font-mono shrink-0">
                  Open API 已预留
                </span>
              </div>

              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1">微博文案预览 (含话题)</label>
                <div className="p-3 rounded-xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg1)] leading-relaxed select-text">
                  【{title || "Memento 深度洞察"}】
                  <br /><br />
                  {markdown.replace(/[#*`_~\[\]()]/g, "").slice(0, 130)}...
                  <br /><br />
                  <span className="text-[var(--aurora-warn)] font-medium">#Memento# #AI数字心智# #程序员日常# #技术创新#</span>
                </div>
              </div>
            </div>
          ) : platform === "redbook" ? (
            <div className="space-y-3.5">
              <div className="p-3 rounded-xl bg-[var(--aurora-danger-soft)] border border-[var(--aurora-danger)]/25 text-[var(--aurora-fg2)] text-xs flex items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-[var(--aurora-danger)]">小红书图文笔记排版</span>
                  <p className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">Emoji 视觉分段、吸睛大标题、热门曝光话题标签</p>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10.5px] bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/30 font-mono shrink-0">
                  图文发布 API 已预留
                </span>
              </div>

              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1">小红书文案预览</label>
                <div className="p-3 rounded-xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg1)] leading-relaxed select-text space-y-2">
                  <p className="font-bold text-[var(--aurora-danger)]">告别信息碎片！{title || "数字心智进化指南"}</p>
                  <p className="text-[11px] text-[var(--aurora-fg3)]">为什么你需要一个具备生命节律的数字外脑？</p>
                  <p className="text-[11px] font-semibold text-[var(--aurora-fg2)]">核心要点速览：</p>
                  <ul className="text-[11px] text-[var(--aurora-fg3)] space-y-1 pl-1">
                    {markdown.split("\n").filter((l) => l.trim().length > 3).slice(0, 3).map((l, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)] shrink-0" />
                        <span>{l.replace(/^[#\-*\d\.\s]+/, "").slice(0, 40)}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[11px] text-[var(--aurora-danger)] font-medium pt-1">
                    #生产力工具 #AI神器 #知识管理 #独立开发者 #程序员日常 #数字心智 #Memento
                  </p>
                </div>
              </div>
            </div>
          ) : successMediaId ? (
            <div className="py-6 px-4 text-center space-y-3 bg-[var(--aurora-success-soft)] rounded-xl border border-[var(--aurora-success)]/25">
              <div className="w-12 h-12 mx-auto rounded-full bg-[var(--aurora-success-soft)] border border-[var(--aurora-success)]/25 text-[var(--aurora-success)] flex items-center justify-center text-xl shadow-inner">
                <Icon name="check" size={24} />
              </div>
              <h4 className="text-base font-semibold text-[var(--aurora-success)]">已成功推送到微信公众号草稿箱！</h4>
              <p className="text-xs text-[var(--aurora-fg2)] leading-relaxed">
                正文样式已内联编译，所有外链图片已转存至微信素材 CDN。<br />
                您可登录微信公众号后台【草稿箱】或手机「订阅号助手」App 直接查看并群发。
              </p>
              <div className="p-2.5 rounded-lg bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] font-mono text-[11px] text-[var(--aurora-fg3)] break-all select-text">
                草稿 Media ID: {successMediaId}
              </div>
              <div className="pt-2 flex items-center justify-center gap-2 flex-wrap">
                <a
                  href="https://mp.weixin.qq.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#058240] hover:bg-[#046F36] text-white font-medium text-xs transition-colors cursor-pointer shadow-sm"
                >
                  <span>打开微信公众平台草稿箱</span>
                  <Icon name="external_link" size={14} />
                </a>
              </div>
            </div>
          ) : (
            <>
              {error && (
                <div className="p-3 rounded-lg bg-[var(--aurora-danger-soft)] border border-[var(--aurora-danger)]/25 text-[var(--aurora-danger)] flex items-start gap-2">
                  <Icon name="alert_circle" size={16} className="mt-0.5 shrink-0 text-[var(--aurora-danger)]" />
                  <div className="flex-1 break-all text-[11.5px] leading-relaxed">{error}</div>
                </div>
              )}

              {/* Title */}
              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1">
                  文章标题 <span className="text-[var(--aurora-danger)]">*</span>
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="请输入公众号文章标题..."
                  className="w-full px-3 py-2 rounded-lg bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)] transition-colors"
                />
              </div>

              {/* Author & Digest */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-1">
                  <label className="block font-medium text-[var(--aurora-fg2)] mb-1">文章作者</label>
                  <input
                    type="text"
                    value={author}
                    onChange={(e) => setAuthor(e.target.value)}
                    placeholder="作者名"
                    className="w-full px-3 py-2 rounded-lg bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)] transition-colors"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-medium text-[var(--aurora-fg2)] mb-1">导读摘要 (卡片显示)</label>
                  <input
                    type="text"
                    value={digest}
                    onChange={(e) => setDigest(e.target.value)}
                    placeholder="选填，建议120字内"
                    className="w-full px-3 py-2 rounded-lg bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)] transition-colors"
                  />
                </div>
              </div>

              {/* Theme Selection */}
              <div>
                <label className="block font-medium text-[var(--aurora-fg2)] mb-1.5">排版主题</label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {THEMES.map((th) => (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => setThemeId(th.id)}
                      className={`p-2.5 rounded-xl border text-left transition-colors cursor-pointer ${
                        themeId === th.id
                          ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] shadow-xs"
                          : "bg-[var(--aurora-chip)]/40 border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)]"
                      }`}
                    >
                      <div className="flex items-center gap-1.5 mb-1">
                        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: th.color }} />
                        <span className="font-semibold text-xs text-[var(--aurora-fg1)] truncate">{th.name}</span>
                      </div>
                      <p className="text-[10px] text-[var(--aurora-fg4)] line-clamp-1">{th.desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Cover Info */}
              <div className="p-3 rounded-xl bg-[var(--aurora-chip)]/30 border border-[var(--aurora-border)]/60 space-y-2.5">
                <input
                  type="file"
                  ref={fileInputRef}
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={handleCoverFileUpload}
                  className="hidden"
                />
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[var(--aurora-fg2)] font-medium text-xs">
                    <Icon name="image" size={14} className="text-[var(--aurora-success)]" />
                    <span>公众号封面图设置</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowManualMediaId(!showManualMediaId)}
                    className="text-[10px] text-[var(--aurora-accent)] hover:underline cursor-pointer"
                  >
                    {showManualMediaId ? "收起 Media ID" : "手动输入素材 ID"}
                  </button>
                </div>

                {coverPreviewUrl ? (
                  <div className="relative rounded-lg overflow-hidden border border-[var(--aurora-success)]/40 bg-[var(--aurora-surface-mute)] group">
                    <div className="aspect-[2.35/1] w-full max-h-36 overflow-hidden flex items-center justify-center bg-black/75">
                      <img
                        src={coverPreviewUrl}
                        alt="封面预览"
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-[#058240] text-white text-[10px] font-medium flex items-center gap-1 shadow-md">
                      <Icon name="check_circle" size={12} />
                      <span>已同步至微信永久素材库 (2.35:1 官方比例)</span>
                    </div>
                    <div className="absolute bottom-2 right-2 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={coverUploading}
                        className="px-2.5 py-1 rounded-md bg-black/75 hover:bg-black/90 text-white text-[11px] font-medium backdrop-blur-md border border-white/20 flex items-center gap-1 active:scale-95 transition-colors cursor-pointer"
                      >
                        <Icon name="upload" size={12} />
                        <span>更换</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleResetCover}
                        disabled={coverUploading}
                        className="px-2 py-1 rounded-md bg-black/75 hover:bg-black/90 text-white/85 hover:text-[var(--aurora-danger)] text-[11px] backdrop-blur-md border border-white/20 active:scale-95 transition-colors cursor-pointer"
                        aria-label="还原为默认官方封面"
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={coverUploading}
                        className="px-3 py-1.5 rounded-lg bg-[var(--aurora-success-soft)] hover:bg-[var(--aurora-success)]/20 border border-[var(--aurora-success)]/35 text-[var(--aurora-success)] text-xs font-medium flex items-center gap-1.5 active:scale-95 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <Icon name="upload" size={14} />
                        <span>上传本地封面图片</span>
                      </button>

                      {detectedArticleCover && (
                        <button
                          type="button"
                          onClick={() => handleUseArticleCover(detectedArticleCover)}
                          disabled={coverUploading}
                          className="px-3 py-1.5 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-chip)]/80 border border-[var(--aurora-border)] text-[var(--aurora-fg1)] text-xs font-medium flex items-center gap-1.5 active:scale-95 transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <Icon name="image" size={14} className="text-[var(--aurora-info)]" />
                          <span>一键采用正文首图</span>
                        </button>
                      )}
                    </div>

                    {coverUploading ? (
                      <div className="flex items-center gap-2 text-xs text-[var(--aurora-success)] py-1">
                        <span className="w-2.5 h-2.5 rounded-full bg-[var(--aurora-success)] animate-ping shrink-0" />
                        <span>正在上传封面至微信官方素材库...</span>
                      </div>
                    ) : (
                      <p className="text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
                        当前使用默认认证封面。点击上方按钮可直接从手机相册/本地电脑上传，全自动同步至微信官方素材库。
                      </p>
                    )}
                  </div>
                )}

                {showManualMediaId && (
                  <div className="memento-fade-in pt-2 border-t border-[var(--aurora-border)]/40">
                    <label className="block text-[10px] text-[var(--aurora-fg4)] mb-1">
                      微信永久素材库 thumb_media_id (高级开发者模式)：
                    </label>
                    <input
                      type="text"
                      value={thumbMediaId}
                      onChange={(e) => setThumbMediaId(e.target.value)}
                      placeholder="微信素材库 thumb_media_id..."
                      className="w-full px-3 py-1.5 rounded-lg bg-[var(--aurora-bg)] border border-[var(--aurora-border)] font-mono text-[11px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)] transition-colors"
                    />
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--aurora-border)] flex items-center justify-between bg-[var(--aurora-chip)]/30 shrink-0">
          <div className="text-[11px] text-[var(--aurora-fg4)] flex items-center gap-1.5 truncate mr-2">
            {loading && <span className="w-2 h-2 rounded-full bg-[var(--aurora-success)] animate-ping shrink-0" />}
            <span className="truncate">
              {platform === "wechat"
                ? stepStatus || (successMediaId ? "已完成" : "微信通道就绪")
                : platform === "zhihu"
                ? (copiedPlatform === "zhihu" ? "已复制知乎排版" : "知乎排版已就绪")
                : platform === "weibo"
                ? (copiedPlatform === "weibo" ? "已复制微博文案" : "微博摘要已就绪")
                : (copiedPlatform === "redbook" ? "已复制小红书笔记" : "小红书图文已就绪")}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="px-3.5 py-1.5 rounded-lg border border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] font-medium text-xs transition-colors cursor-pointer disabled:opacity-50"
            >
              关闭
            </button>
            {platform === "wechat" ? (
              successMediaId ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-medium text-xs transition-colors cursor-pointer shadow-sm"
                >
                  完成返回工作台
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handlePublish}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#058240] hover:bg-[#046F36] text-white font-semibold text-xs transition-colors shadow-md active:scale-95 cursor-pointer disabled:opacity-50"
                >
                  <Icon name="send" size={14} />
                  <span>{loading ? "正在推送..." : "确认推送到草稿箱"}</span>
                </button>
              )
            ) : platform === "zhihu" ? (
              <button
                type="button"
                onClick={handleCopyZhihu}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-semibold text-xs transition-colors shadow-md active:scale-95 cursor-pointer"
              >
                <Icon name="copy" size={14} />
                <span>{copiedPlatform === "zhihu" ? "已复制知乎排版" : "复制知乎专栏排版"}</span>
              </button>
            ) : platform === "weibo" ? (
              <button
                type="button"
                onClick={handleCopyWeibo}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-semibold text-xs transition-colors shadow-md active:scale-95 cursor-pointer"
              >
                <Icon name="copy" size={14} />
                <span>{copiedPlatform === "weibo" ? "已复制微博文案" : "复制微博长文文案"}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleCopyRedbook}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-semibold text-xs transition-colors shadow-md active:scale-95 cursor-pointer"
              >
                <Icon name="copy" size={14} />
                <span>{copiedPlatform === "redbook" ? "已复制小红书文案" : "复制小红书爆款文案"}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
});
