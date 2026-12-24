"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { requestI18nNamespace, useI18n } from "@/lib/i18n";
import { authFetch, getApiBase } from "@/lib/api-client";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import { useMediaInspector, extractMediaFromMarkdown } from "./viewers/MediaInspectorContext";
import {
  getConversationShareCapabilities,
  openSystemShareForLink,
  shareLinkToWeChat,
} from "@/lib/media-share";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { SiWechat, SiZhihu, SiSinaweibo, SiXiaohongshu } from "@/components/icons/BrandIcons";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface CreatedShare {
  token: string;
  expires_at: string | null;
  created_at: string;
  target_user_id: string | null;
  target_user_label: string | null;
}

interface ViewRow {
  id: number;
  ip: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  user_agent: string;
  viewed_at: string;
}

interface Recipient {
  id: string;
  email: string;
  name: string | null;
  role: string;
  label: string;
}

export interface ShareModalProps {
  open: boolean;
  onClose: () => void;
  kind: "timeline" | "daily" | "memory" | "conversation";
  targetId: string;   // project UUID for timeline; YYYY-MM-DD for daily; "all" for memory; conv UUID(s) for conversation
  title?: string;     // human-readable label shown in modal header
  content?: string;   // markdown content to distribute
  initialTab?: "link" | "publish";
}

type Audience = "public" | "user";

export function ShareModal({ open, onClose, kind, targetId, title, content, initialTab }: ShareModalProps) {
  const { t } = useI18n();
  const inspector = useMediaInspector?.() || null;
  const defaultTab: "publish" | "link" = initialTab || (content && content.length > 50 ? "publish" : "link");
  const [activeTab, setActiveTab] = useState<"publish" | "link">(defaultTab);
  const [copiedPlatform, setCopiedPlatform] = useState<string | null>(null);
  const [existing, setExisting] = useState<CreatedShare | null>(null);
  const [expiresDays, setExpiresDays] = useState<number | "">(7);
  const [audience, setAudience] = useState<Audience>("public");
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [recipientsAvailable, setRecipientsAvailable] = useState(true);
  const [targetUserId, setTargetUserId] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [viewCount, setViewCount] = useState(0);
  const [views, setViews] = useState<ViewRow[]>([]);
  const [showViews, setShowViews] = useState(false);
  const [notice, setNotice] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(open);
  useDialogFocusTrap(dialogRef, open);

  useEffect(() => {
    if (open) requestI18nNamespace("studio");
  }, [open]);

  const openSig = open ? `${defaultTab}:${content ?? ""}` : "";
  const [prevOpenSig, setPrevOpenSig] = useState(openSig);
  if (openSig !== prevOpenSig) {
    setPrevOpenSig(openSig);
    if (open) {
      setActiveTab(defaultTab);
      setCopiedPlatform(null);
    }
  }

  const targetSig = open ? `${kind}:${targetId}` : "";
  const [prevTargetSig, setPrevTargetSig] = useState(targetSig);
  if (targetSig !== prevTargetSig) {
    setPrevTargetSig(targetSig);
    if (open) {
      setExisting(null);
      setViewCount(0);
      setViews([]);
      setShowViews(false);
      setNotice("");
    }
  }

  // Look for an existing share on this target when modal opens (reset stale share when target changes).
  useEffect(() => {
    if (!open) return;
    let alive = true;
    authFetch(`${getApiBase()}/api/share`)
      .then((r) => r.json())
      .then((rows: Array<CreatedShare & { kind: string; target_id: string; revoked_at: string | null; view_count: number }>) => {
        if (!alive) return;
        const hit = rows.find((r) => r.kind === kind && r.target_id === targetId && !r.revoked_at);
        if (hit) {
          setExisting({
            token: hit.token,
            expires_at: hit.expires_at,
            created_at: hit.created_at,
            target_user_id: hit.target_user_id,
            target_user_label: hit.target_user_label,
          });
          setViewCount(hit.view_count || 0);
        }
      })
      .catch((err) => { logWebDiagIfUnexpected("ShareModal:ShareModal", err); });
    return () => { alive = false; };
  }, [open, kind, targetId]);

  const recipientsFetchedRef = useRef(false);
  const targetUserIdRef = useRef(targetUserId);
  useEffect(() => {
    targetUserIdRef.current = targetUserId;
  }, [targetUserId]);

  // Lazy-load recipients the first time the user picks "user" audience.
  // /api/share/recipients is admin/owner-only — for other roles we silently
  // hide the user-mode option.
  useEffect(() => {
    if (!open || audience !== "user" || recipientsFetchedRef.current) return;
    let alive = true;
    authFetch(`${getApiBase()}/api/share/recipients`)
      .then(async (r) => {
        if (!alive) return;
        recipientsFetchedRef.current = true;
        if (!r.ok) {
          setRecipientsAvailable(false);
          setAudience("public");
          return;
        }
        const data: Recipient[] = await r.json();
        if (!alive) return;
        setRecipients(data);
        if (data.length > 0 && !targetUserIdRef.current) setTargetUserId(data[0].id);
      })
      .catch(() => {
        if (!alive) return;
        recipientsFetchedRef.current = true;
        setRecipientsAvailable(false);
        setAudience("public");
      });
    return () => { alive = false; };
  }, [open, audience]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const publicUrl = existing ? `${origin}/s/${existing.token}` : "";
  const isDirected = !!existing?.target_user_id;
  const shareCaps = getConversationShareCapabilities();

  const createShareLink = async (): Promise<string | null> => {
    if (audience === "user" && !targetUserId) {
      setNotice(t.share.pickRecipient);
      return null;
    }
    setLoading(true);
    setNotice("");
    try {
      const r = await authFetch(`${getApiBase()}/api/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind, target_id: targetId, title,
          expires_in_days: expiresDays === "" ? null : Number(expiresDays),
          target_user_id: audience === "user" ? targetUserId : null,
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      const data = await r.json();
      setExisting({
        token: data.token,
        expires_at: data.expires_at,
        created_at: data.created_at,
        target_user_id: data.target_user_id,
        target_user_label: data.target_user_label,
      });
      setViewCount(0);
      return `${origin}/s/${data.token}`;
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "create failed");
      return null;
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async () => {
    await createShareLink();
  };

  const ensureShareUrl = async (): Promise<string | null> => {
    if (publicUrl) return publicUrl;
    return await createShareLink();
  };

  const handleRevoke = async () => {
    if (!existing) return;
    const ok = await confirmDialog({
      title: t.share.revoke || "撤销分享链接",
      message: t.share.revokeConfirm,
      confirmLabel: t.share.revoke || "确认撤销",
      tone: "danger",
    });
    if (!ok) return;
    setLoading(true);
    try {
      await authFetch(`${getApiBase()}/api/share/${existing.token}`, { method: "DELETE" });
      setExisting(null);
      setViewCount(0);
      setViews([]);
      setShowViews(false);
    } finally {
      setLoading(false);
    }
  };

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) { logWebDiagIfUnexpected("ShareModal:copyTextToClipboard", err); }
  }
  if (typeof document !== "undefined") {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.left = "-9999px";
      el.style.top = "-9999px";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      if (ok) return true;
    } catch (err) { logWebDiagIfUnexpected("ShareModal:copyTextToClipboard:L261", err); }
  }
  return false;
}

  const handleCopy = async () => {
    if (!publicUrl) return;
    const ok = await copyTextToClipboard(publicUrl);
    if (typeof window !== "undefined" && window.__memento_haptic) {
      try { window.__memento_haptic("selection"); } catch (err) { logWebDiagIfUnexpected("ShareModal:handleCopy", err); }
    }
    if (ok) {
      setNotice(t.share.copied);
      setTimeout(() => setNotice(""), 1500);
    } else {
      setNotice(t.share.copyFail);
    }
  };

  const handleWeChatShare = async () => {
    const url = await ensureShareUrl();
    if (!url) return;
    const res = await shareLinkToWeChat({ url, title: title || "Memento" });
    if (res.ok) {
      const pasteKey = shareCaps.isMac ? "⌘V" : "Ctrl+V";
      setNotice(
        res.channel === "desktop-wechat" && res.wechatOpened
          ? `已复制链接并打开微信，切入聊天框按 ${pasteKey} 即可发送`
          : res.channel === "mobile-native" || res.channel === "web-share"
            ? (t.share.systemShareTriggered || "已发起分享（链接已复制到剪贴板）")
            : `已复制分享链接，切入微信聊天框按 ${pasteKey} 即可发送`,
      );
      setTimeout(() => setNotice(""), 3000);
    }
  };

  const handleSystemShare = async () => {
    const url = await ensureShareUrl();
    if (!url) return;
    const res = await openSystemShareForLink({ url, title: title || "Memento" });
    if (res.ok) {
      if (res.channel === "mobile-native") {
        setNotice(t.share.systemShareTriggered || "已发起系统分享（可在面板中直接选择微信）");
        setTimeout(() => setNotice(""), 3000);
      } else if (res.channel === "clipboard") {
        setNotice(t.share.copied);
        setTimeout(() => setNotice(""), 1500);
      }
    }
  };

  const handleLoadViews = async () => {
    if (!existing) return;
    setShowViews(true);
    try {
      const r = await authFetch(`${getApiBase()}/api/share/${existing.token}/views`);
      const data = await r.json();
      setViews(data);
    } catch {
      setNotice(t.share.viewsLoadFail);
    }
  };

  const handleOpenWechatWorkbench = () => {
    triggerHapticFeedback(12);
    if (inspector && content) {
      const medias = extractMediaFromMarkdown(content);
      const linkedMd = medias.find((m) => m.type === "markdown");
      if (linkedMd) {
        inspector.openMediaByUrl(linkedMd.url, linkedMd.title, content);
      } else {
        inspector.openMediaByUrl(
          `workbench://${Date.now()}.md`,
          title || "公众号推文稿件",
          content
        );
      }
    }
    onClose();
    showInAppToast("已打开创作工作台", "可在右侧工作台中润色并一键推送到微信公众号草稿箱");
  };

  const handleCopyZhihu = async () => {
    if (!content) return;
    triggerHapticFeedback(10);
    const header = title ? `## ${title}\n\n` : "";
    const zhihuText = `${header}${content}\n\n---\n*本文由 Memento 数字心智体深度推演创作*`;
    const ok = await copyTextToClipboard(zhihuText);
    if (ok) {
      setCopiedPlatform("zhihu");
      showInAppToast("已复制知乎排版", "可在知乎专栏或回答中直接粘贴");
      setTimeout(() => setCopiedPlatform(null), 2000);
    }
  };

  const handleCopyWeibo = async () => {
    if (!content) return;
    triggerHapticFeedback(10);
    const cleanContent = content.replace(/[#*`_~\[\]()]/g, "").trim();
    const summary = cleanContent.slice(0, 130);
    const weiboText = `【${title || "Memento 深度洞察"}】\n\n${summary}...\n\n#Memento# #AI数字心智# #程序员日常# #技术创新#`;
    const ok = await copyTextToClipboard(weiboText);
    if (ok) {
      setCopiedPlatform("weibo");
      showInAppToast("已复制微博文案", "140 字摘要及话题标签已就绪，可直接前往微博发布");
      setTimeout(() => setCopiedPlatform(null), 2000);
    }
  };

  const handleCopyRedbook = async () => {
    if (!content) return;
    triggerHapticFeedback(10);
    const lines = content.split("\n").filter((l) => l.trim().length > 3);
    const keyPoints = lines.slice(0, 4).map((l, idx) => `${idx + 1}) ${l.replace(/^[#\-*\d\.\s]+/, "").slice(0, 42)}`).join("\n");
    const redText = `告别信息碎片！${title || "数字心智进化指南"}\n\n` +
      `为什么你需要一个具备生命节律的数字外脑？\n\n` +
      `核心要点速览：\n${keyPoints}\n\n` +
      `真正的生产力飞跃，是让 AI 终身记住你的习惯与思考。\n\n` +
      `#生产力工具 #AI神器 #知识管理 #独立开发者 #程序员日常 #数字心智 #Memento`;
    const ok = await copyTextToClipboard(redText);
    if (ok) {
      setCopiedPlatform("redbook");
      showInAppToast("已复制小红书笔记", "小红书 Emoji 结构化笔记已复制，可直接前往发布");
      setTimeout(() => setCopiedPlatform(null), 2000);
    }
  };

  if (!open) return null;

  const targetDescription =
    kind === "timeline" ? t.share.targetTimeline :
    kind === "daily" ? t.share.targetDaily :
    kind === "conversation" ? (t.share.targetConversation || "对话分享") :
    t.share.targetMemory;

  const modalNode = (
    <div
      onClick={onClose}
      className="app-region-no-drag memento-backdrop-scrim memento-fade-in fixed inset-0 z-[120] flex items-end sm:items-center justify-center p-0 sm:p-5"
      style={{
        background: "rgba(0, 0, 0, 0.56)",
        paddingBottom: "var(--memento-tabbar-inset, 0px)",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={content ? "分享与多平台分发" : t.share.title}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-[540px] flex flex-col"
        style={{ maxHeight: "min(90dvh, calc(100dvh - 16px - var(--memento-tabbar-inset, 0px)))" }}
      >
        <Glass
          padding="clamp(16px, 3vw, 24px)"
          radius={22}
          className="memento-popover-solid memento-pop-in rounded-t-2xl rounded-b-none sm:rounded-[22px]"
          style={{
            overflowY: "auto",
            maxHeight: "min(90dvh, calc(100dvh - 16px - var(--memento-tabbar-inset, 0px)))",
            display: "flex",
            flexDirection: "column",
            background: "var(--aurora-surface-solid)",
            border: "1px solid var(--aurora-border-strong)",
            paddingBottom: "max(16px, env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div className="sm:hidden flex justify-center -mt-1.5 mb-2">
            <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
          </div>
          {/* Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
            <div className="flex items-center gap-2">
              <div className="w-6 h-6 rounded-lg bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-fg1)] border border-[var(--aurora-border)] flex items-center justify-center shrink-0">
                <Icon name="share" size={13} />
              </div>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {content ? "分享与多平台分发" : t.share.title}
              </h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="memento-touch-target flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
              style={{ background: "transparent", border: 0 }}
            >
              <Icon name="close" size={17} />
            </button>
          </div>

          {/* Subtitle / Context Tag */}
          <div className="flex items-center gap-2 mb-3.5 px-0.5 min-w-0">
            <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border-strong)] shrink-0">
              {targetDescription}
            </span>
            <span className="text-xs text-[var(--aurora-fg2)] truncate font-medium">
              {title || targetId}
            </span>
          </div>

          {/* Segmented Switcher */}
          {content && (
            <div className="flex items-center gap-1 p-1 mb-3.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-xs select-none">
              <button
                type="button"
                onClick={() => {
                  triggerHapticFeedback(10);
                  setActiveTab("publish");
                }}
                className={`flex-1 py-1.5 px-2.5 rounded-lg font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:scale-[0.985] flex items-center justify-center gap-1.5 cursor-pointer ${
                  activeTab === "publish"
                    ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border border-[var(--aurora-border-strong)] font-semibold shadow-sm"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent"
                }`}
              >
                <Icon name="sparkles" size={12.5} />
                <span>多平台分发</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] font-mono font-bold">5</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerHapticFeedback(10);
                  setActiveTab("link");
                }}
                className={`flex-1 py-1.5 px-2.5 rounded-lg font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:scale-[0.985] flex items-center justify-center gap-1.5 cursor-pointer ${
                  activeTab === "link"
                    ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border border-[var(--aurora-border-strong)] font-semibold shadow-sm"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent"
                }`}
              >
                <Icon name="link" size={12.5} />
                <span>网页公开链接</span>
              </button>
            </div>
          )}

          {activeTab === "publish" && content ? (
            <div className="space-y-2.5 text-left text-xs">
              {/* 0. 微信聊天 / 系统分享（一步生成精美卡片链接并按当前平台调用微信或系统分享，不重复显示同类入口） */}
              <div
                onClick={() => void (shareCaps.useUnifiedSystemShare ? handleSystemShare() : handleWeChatShare())}
                className="group relative p-2.5 sm:p-3 rounded-2xl bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[#07C160]/35 hover:border-[#07C160]/60 transition-colors cursor-pointer shadow-sm active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[#07C160]/12 text-[#058240] dark:text-[#07C160] border border-[#07C160]/25 shadow-sm shadow-[#07C160]/10">
                      {shareCaps.useUnifiedSystemShare ? <Icon name="share" size={18} /> : <SiWechat size={20} />}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-[13px] text-[var(--aurora-fg1)]">
                          {shareCaps.useUnifiedSystemShare ? "系统分享（微信等）" : "微信聊天直发"}
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium border bg-[#07C160]/10 text-[#058240] dark:text-[#07C160] border-[#07C160]/25">
                          卡片链接
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {shareCaps.useUnifiedSystemShare ? (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleSystemShare();
                        }}
                        className="px-3 py-1.5 rounded-xl bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-semibold text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1.5 active:scale-95 disabled:opacity-60"
                      >
                        <Icon name="share" size={13} />
                        <span>{loading ? "生成中..." : "系统分享"}</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={loading}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleWeChatShare();
                          }}
                          className="px-3 py-1.5 rounded-xl bg-[#058240] hover:bg-[#046F36] text-white font-semibold text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1.5 active:scale-95 disabled:opacity-60"
                        >
                          <SiWechat size={13} />
                          <span>{loading ? "生成中..." : "发给微信"}</span>
                        </button>
                        {shareCaps.showDesktopSystemShare && (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleSystemShare();
                            }}
                            className="px-2.5 py-1.5 rounded-xl bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg1)] border border-[var(--aurora-border-strong)] font-medium text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1 active:scale-95 disabled:opacity-60"
                          >
                            <Icon name="share" size={12} />
                            <span>系统分享</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                <p className="text-[11px] sm:text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mt-1.5 pl-[46px] group-hover:text-[var(--aurora-fg2)] transition-colors">
                  {shareCaps.useUnifiedSystemShare
                    ? "一键生成本组问答卡片链接，直接呼出系统分享面板发给微信好友或群聊"
                    : shareCaps.showDesktopSystemShare
                      ? "一键生成卡片链接并唤起微信粘贴发送，或通过 macOS 系统分享发往隔空投送与微信"
                      : "一键生成本组问答卡片链接、复制并唤起微信窗口，按 Ctrl+V 直接发进聊天框"}
                </p>
              </div>

              {/* 1. 微信公众号 */}
              <div
                onClick={handleOpenWechatWorkbench}
                className="group relative p-2.5 sm:p-3 rounded-2xl bg-[var(--aurora-surface-solid)]/60 hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-success)]/45 transition-colors cursor-pointer shadow-sm active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[#07C160]/12 text-[#058240] dark:text-[#07C160] border border-[#07C160]/25 shadow-sm shadow-[#07C160]/10">
                      <SiWechat size={20} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-[13px] text-[var(--aurora-fg1)]">
                          微信公众号
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium border bg-[#07C160]/10 text-[#058240] dark:text-[#07C160] border-[#07C160]/25">
                          草稿箱直连
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenWechatWorkbench();
                    }}
                    className="px-3 py-1.5 rounded-xl bg-[#058240] hover:bg-[#046F36] text-white font-semibold text-xs shrink-0 transition-colors cursor-pointer shadow-sm flex items-center gap-1 active:scale-95"
                  >
                    <span>排版发布 ↗</span>
                  </button>
                </div>
                <p className="text-[11px] sm:text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mt-1.5 pl-[46px] group-hover:text-[var(--aurora-fg2)] transition-colors">
                  独立创排工作台 · iPhone 真机仿真排版 · 一键推至公众号后台草稿箱
                </p>
              </div>

              {/* 2. 知乎 */}
              <div
                onClick={handleCopyZhihu}
                className="group relative p-2.5 sm:p-3 rounded-2xl bg-[var(--aurora-surface-solid)]/60 hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-info)]/45 transition-colors cursor-pointer shadow-sm active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border border-[var(--aurora-info)]/25 shadow-sm">
                      <SiZhihu size={19} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-[13px] text-[var(--aurora-fg1)]">
                          知乎专栏 & 问答
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium border bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border-[var(--aurora-info)]/25">
                          Markdown 规范
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCopyZhihu();
                    }}
                    className={`px-3 py-1.5 rounded-xl font-medium text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1.5 active:scale-95 ${
                      copiedPlatform === "zhihu"
                        ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/35 font-semibold"
                        : "bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg1)] border border-[var(--aurora-border-strong)]"
                    }`}
                  >
                    {copiedPlatform === "zhihu" ? (
                      <>
                        <Icon name="check" className="text-[var(--aurora-success)]" size={13} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Icon name="copy" size={12} className="opacity-70" />
                        <span>复制知乎排版</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="text-[11px] sm:text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mt-1.5 pl-[46px] group-hover:text-[var(--aurora-fg2)] transition-colors">
                  专为知乎渲染引擎优化 · 适配公式 KaTeX、代码语法高亮与列表排版
                </p>
              </div>

              {/* 3. 微博 */}
              <div
                onClick={handleCopyWeibo}
                className="group relative p-2.5 sm:p-3 rounded-2xl bg-[var(--aurora-surface-solid)]/60 hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-warn)]/45 transition-colors cursor-pointer shadow-sm active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[var(--aurora-warn)]/25 shadow-sm">
                      <SiSinaweibo size={21} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-[13px] text-[var(--aurora-fg1)]">
                          微博长文 & 动态
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium border bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border-[var(--aurora-warn)]/25">
                          140 字导语
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCopyWeibo();
                    }}
                    className={`px-3 py-1.5 rounded-xl font-medium text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1.5 active:scale-95 ${
                      copiedPlatform === "weibo"
                        ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/35 font-semibold"
                        : "bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg1)] border border-[var(--aurora-border-strong)]"
                    }`}
                  >
                    {copiedPlatform === "weibo" ? (
                      <>
                        <Icon name="check" className="text-[var(--aurora-success)]" size={13} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Icon name="copy" size={12} className="opacity-70" />
                        <span>复制微博文案</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="text-[11px] sm:text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mt-1.5 pl-[46px] group-hover:text-[var(--aurora-fg2)] transition-colors">
                  自动提炼 140 字核心金句与导语卡片 · 自动挂载 #Memento# 话题标签
                </p>
              </div>

              {/* 4. 小红书 */}
              <div
                onClick={handleCopyRedbook}
                className="group relative p-2.5 sm:p-3 rounded-2xl bg-[var(--aurora-surface-solid)]/60 hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-danger)]/45 transition-colors cursor-pointer shadow-sm active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/25 shadow-sm">
                      <SiXiaohongshu size={20} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-[13px] text-[var(--aurora-fg1)]">
                          小红书图文笔记
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium border bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border-[var(--aurora-danger)]/25">
                          Emoji 结构化
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCopyRedbook();
                    }}
                    className={`px-3 py-1.5 rounded-xl font-medium text-xs shrink-0 transition-colors cursor-pointer flex items-center gap-1.5 active:scale-95 ${
                      copiedPlatform === "redbook"
                        ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/35 font-semibold"
                        : "bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg1)] border border-[var(--aurora-border-strong)]"
                    }`}
                  >
                    {copiedPlatform === "redbook" ? (
                      <>
                        <Icon name="check" className="text-[var(--aurora-success)]" size={13} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Icon name="copy" size={12} className="opacity-70" />
                        <span>复制小红书笔记</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="text-[11px] sm:text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mt-1.5 pl-[46px] group-hover:text-[var(--aurora-fg2)] transition-colors">
                  爆款图文沉浸排版 · Emoji 重点分段速览 · 自动生成爆款推荐标签
                </p>
              </div>
            </div>
          ) : !existing ? (
            <div>
              {/* Audience picker — only shown if recipients endpoint is reachable */}
              {recipientsAvailable && (
                <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                  <AudienceTab active={audience === "public"} onClick={() => setAudience("public")}>
                    {t.share.audiencePublic}
                  </AudienceTab>
                  <AudienceTab active={audience === "user"} onClick={() => setAudience("user")}>
                    {t.share.audienceUser}
                  </AudienceTab>
                </div>
              )}

              {audience === "user" && (
                <div style={{ marginBottom: 14 }}>
                  <label style={{ fontSize: 12, color: "var(--aurora-fg3)", display: "block", marginBottom: 6 }}>
                    {t.share.recipient}
                  </label>
                  <CustomSelect
                    variant="field"
                    size="sm"
                    value={targetUserId}
                    onChange={setTargetUserId}
                    placeholder={t.share.noRecipients}
                    searchable={recipients.length > 8}
                    ariaLabel={t.share.recipient}
                    menuTitle={t.share.recipient}
                    options={
                      recipients.length === 0
                        ? [{ value: "", label: t.share.noRecipients }]
                        : recipients.map((u) => ({
                            value: u.id,
                            label: `${u.label} (${u.email}) · ${u.role}`,
                          }))
                    }
                  />
                  <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 6 }}>
                    {t.share.recipientHint}
                  </div>
                </div>
              )}

              <label style={{ fontSize: 12, color: "var(--aurora-fg3)", display: "block", marginBottom: 6 }}>
                {t.share.expiresLabel}
              </label>
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16 }}>
                <input
                  type="number"
                  min={0}
                  value={expiresDays}
                  onChange={(e) => setExpiresDays(e.target.value === "" ? "" : Number(e.target.value))}
                  placeholder="7"
                  style={{
                    width: 100, padding: "6px 10px", fontSize: 13,
                    background: "var(--aurora-surface)",
                    border: "1px solid var(--aurora-border)",
                    borderRadius: 8, color: "var(--aurora-fg1)",
                  }}
                />
                <span style={{ fontSize: 12, color: "var(--aurora-fg3)" }}>{t.share.days}</span>
                <span style={{ fontSize: 11, color: "var(--aurora-fg4)", marginLeft: "auto" }}>
                  {t.share.expiresHint}
                </span>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                {shareCaps.useUnifiedSystemShare ? (
                  <Btn
                    variant="primary"
                    size="sm"
                    icon="share"
                    onClick={() => void handleSystemShare()}
                    disabled={loading}
                    style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                  >
                    {loading ? "…" : "一键系统分享（微信等）"}
                  </Btn>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void handleWeChatShare()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#058240] hover:bg-[#046F36] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60"
                    >
                      <SiWechat size={14} />
                      <span>{loading ? "生成中…" : "一键发给微信"}</span>
                    </button>
                    {shareCaps.showDesktopSystemShare && (
                      <Btn variant="glass" size="sm" icon="share" onClick={() => void handleSystemShare()} disabled={loading}>
                        {t.share.systemShare || "系统分享"}
                      </Btn>
                    )}
                  </>
                )}
                <Btn variant="glass" size="sm" icon="link" onClick={handleCreate} disabled={loading}>
                  {loading ? "…" : t.share.create}
                </Btn>
              </div>
            </div>
          ) : (
            <div>
              {isDirected && (
                <div className="mb-2.5 px-2.5 py-2 rounded-lg text-xs text-[var(--aurora-fg2)] bg-[var(--aurora-info-soft)] border border-[var(--aurora-info)]/25">
                  {t.share.directedTo} <strong>{existing.target_user_label}</strong> · {t.share.directedHint}
                </div>
              )}
              <div style={{
                display: "flex", gap: 6, alignItems: "center",
                padding: "8px 10px", border: "1px solid var(--aurora-border)",
                background: "var(--aurora-surface)", borderRadius: 10,
                fontFamily: "var(--font-mono)",
                fontSize: 12, color: "var(--aurora-fg2)",
                wordBreak: "break-all", marginBottom: 10,
              }}>
                {publicUrl}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                {shareCaps.useUnifiedSystemShare ? (
                  <Btn
                    variant="primary"
                    size="sm"
                    icon="share"
                    onClick={() => void handleSystemShare()}
                    style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                  >
                    系统分享（微信等）
                  </Btn>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleWeChatShare()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#058240] hover:bg-[#046F36] text-white text-xs font-semibold transition-colors cursor-pointer"
                    >
                      <SiWechat size={14} />
                      <span>发给微信</span>
                    </button>
                    {shareCaps.showDesktopSystemShare && (
                      <Btn variant="glass" size="sm" icon="share" onClick={() => void handleSystemShare()}>
                        {t.share.systemShare || "系统分享"}
                      </Btn>
                    )}
                  </>
                )}
                <Btn
                  size="sm"
                  icon="copy"
                  onClick={handleCopy}
                  style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                >
                  {t.share.copy}
                </Btn>
                <a href={publicUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
                  <Btn variant="glass" size="sm" icon="external_link">{t.share.openInTab}</Btn>
                </a>
                <Chip
                  tone="neutral"
                  style={{
                    background: "var(--aurora-nav-active-bg)",
                    color: "var(--aurora-nav-active-fg)",
                    border: "1px solid var(--aurora-border)",
                  }}
                >
                  {t.share.viewCount}: {viewCount}
                </Chip>
                {existing.expires_at && (
                  <Chip>
                    {t.share.expiresAt}: {new Date(existing.expires_at).toLocaleString()}
                  </Chip>
                )}
                <div style={{ flex: 1 }} />
                <Btn variant="ghost" size="sm" icon="trash" onClick={handleRevoke} disabled={loading}>
                  {t.share.revoke}
                </Btn>
              </div>

              <div style={{ marginTop: 16 }}>
                {!showViews ? (
                  <Btn variant="glass" size="sm" icon="eye" onClick={handleLoadViews}>
                    {t.share.loadViews}
                  </Btn>
                ) : views.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--aurora-fg4)", padding: "10px 0" }}>
                    {t.share.noViews}
                  </div>
                ) : (
                  <div style={{
                    maxHeight: 260, overflow: "auto",
                    border: "1px solid var(--aurora-border)", borderRadius: 10,
                    marginTop: 6,
                  }}>
                    <table style={{ width: "100%", fontSize: 11, borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--aurora-chip)", color: "var(--aurora-fg3)", textAlign: "left" }}>
                          <th style={{ padding: "6px 10px" }}>{t.share.when}</th>
                          <th style={{ padding: "6px 10px" }}>{t.share.from}</th>
                          <th style={{ padding: "6px 10px" }}>{t.share.ipAddr}</th>
                          <th style={{ padding: "6px 10px" }}>UA</th>
                        </tr>
                      </thead>
                      <tbody>
                        {views.map((v) => (
                          <tr key={v.id} style={{ borderTop: "1px solid var(--aurora-border)" }}>
                            <td style={{ padding: "6px 10px", whiteSpace: "nowrap", color: "var(--aurora-fg2)" }}>
                              {new Date(v.viewed_at).toLocaleString()}
                            </td>
                            <td style={{ padding: "6px 10px", color: "var(--aurora-fg2)" }}>
                              {[v.country, v.region, v.city].filter(Boolean).join(" / ") || "—"}
                            </td>
                            <td style={{ padding: "6px 10px", fontFamily: "var(--font-mono)", color: "var(--aurora-fg3)" }}>
                              {v.ip || "—"}
                            </td>
                            <td style={{ padding: "6px 10px", color: "var(--aurora-fg4)", maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {v.user_agent}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div style={{ padding: "4px 10px", fontSize: 10, color: "var(--aurora-fg4)", borderTop: "1px solid var(--aurora-border)" }}>
                      {t.share.geoCredit}{" "}
                      <a href="https://db-ip.com" target="_blank" rel="noreferrer" style={{ color: "var(--aurora-fg3)" }}>DB-IP</a>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {notice && (
            <div style={{ marginTop: 12, fontSize: 12, fontWeight: 500, color: "var(--aurora-fg2)" }}>
              {notice}
            </div>
          )}
        </Glass>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}

function AudienceTab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      style={{
        flex: 1,
        padding: "8px 12px",
        fontSize: 12,
        fontWeight: active ? 600 : 500,
        background: active ? "var(--aurora-nav-active-bg)" : "transparent",
        color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
        border: "1px solid",
        borderColor: active ? "var(--aurora-border-strong)" : "var(--aurora-border)",
        borderRadius: 8,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}
