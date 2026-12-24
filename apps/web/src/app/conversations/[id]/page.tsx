"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";
import { api, ConversationMeta, ExportDiagnostics } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import ConversationViewer from "@/components/viewers/ConversationViewer";
import { Icon, ToolGlyph } from "@/components/aurora/Icon";
import { Chip, Btn, Glass, Skeleton } from "@/components/aurora/primitives";

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false }
);

interface RelatedPlan {
  id: string;
  title: string;
  relative_path: string;
  category: string;
  content_type: string;
  content: string | null;
  file_size_bytes: number;
  synced_at: string;
}

interface ConversationMetaWithPlans extends ConversationMeta {
  related_plans?: RelatedPlan[];
}

function cleanConversationDisplayTitle(rawTitle?: string | null, fallback?: string): string {
  if (!rawTitle) return fallback || "Conversation";
  let t = rawTitle.trim();
  // Strip mojibake / corrupted sequences
  if (t.includes("\ufffd") || t.startsWith("\\n") || t.startsWith("\n") || /(?:\\[0-7]{3}){2,}/.test(t)) {
    return fallback || "Conversation";
  }
  // Strip injected multi-turn preambles
  t = t.replace(/^【前序会话核心记忆快照[\s\S]*?(?:当前用户指令|用户)[：:]\s*/i, "");
  t = t.replace(/^【前文对话历史】[\s\S]*?(?:【当前用户指令】|用户[：:])\s*/i, "");
  t = t.replace(/^【前文对话历史】\s*/i, "");
  t = t.replace(/^【前序会话核心记忆快照[\s\S]*?】\s*/i, "");
  t = t.replace(/^用户[：:]\s*/i, "").trim();
  const firstLine = t.split("\n")[0]?.trim();
  return firstLine || fallback || "Conversation";
}

export default function ConversationPage() {
  const params = useParams();
  const docId = params.id as string;
  return <ConversationDetailInner key={docId} docId={docId} />;
}

function ConversationDetailInner({ docId }: { docId: string }) {
  const [meta, setMeta] = useState<ConversationMetaWithPlans | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [shareOpen, setShareOpen] = useState(false);
  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .getConversation(docId, ctrl.signal)
      .then((next) => {
        if (ctrl.signal.aborted) return;
        setError(null);
        setMeta(next as ConversationMetaWithPlans);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, [docId, reloadNonce]);

  const handleRetry = () => {
    setError(null);
    setMeta(null);
    setReloadNonce((n) => n + 1);
  };

  if (error && !meta) {
    const isNotFound = /\b404\b/.test(error);
    return (
      <div className="max-w-4xl mx-auto py-10" role="alert">
        <Glass padding={28} radius={20} className="max-w-md mx-auto text-center space-y-3">
          <div
            className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
            style={{ background: "var(--aurora-danger-soft)", color: "var(--aurora-danger)" }}
          >
            <Icon name="alert" size={20} />
          </div>
          <div className="text-[15px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {isNotFound
              ? isZh
                ? "未找到该会话记录"
                : "Conversation not found"
              : isZh
                ? "会话加载失败"
                : "Unable to load conversation"}
          </div>
          <p className="text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {isNotFound
              ? isZh
                ? "该会话可能已被删除或暂时无法访问。"
                : "This conversation may have been deleted or is unavailable."
              : isZh
                ? `请检查网络连接或稍后重试。（${error}）`
                : `Please check your connection and try again. (${error})`}
          </p>
          <div className="pt-1 flex justify-center">
            <Btn size="sm" icon="refresh" onClick={handleRetry}>
              {isZh ? "重新加载" : "Retry"}
            </Btn>
          </div>
        </Glass>
      </div>
    );
  }

  if (!meta) {
    return (
      <div className="max-w-4xl mx-auto space-y-4 py-2" aria-busy="true" aria-label={t.loading}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
            <Skeleton width={32} height={32} radius={8} />
            <Skeleton width="52%" height={24} />
          </div>
          <Skeleton width={76} height={30} radius={8} />
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Skeleton width={78} height={22} radius={999} />
          <Skeleton width={92} height={22} radius={999} />
          <Skeleton width={136} height={22} radius={999} />
        </div>
        <div className="space-y-3 pt-2">
          {[0, 1, 2, 3].map((i) => (
            <Glass key={i} padding={16} radius={16} className="space-y-2.5">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Skeleton width={56} height={18} radius={999} />
                <Skeleton width={88} height={12} />
              </div>
              <Skeleton width="92%" height={14} />
              <Skeleton width={`${64 + (i % 3) * 11}%`} height={14} />
            </Glass>
          ))}
        </div>
      </div>
    );
  }

  const plans = meta.related_plans || [];
  const diagnostics = (meta.metadata?.export_diagnostics as ExportDiagnostics | undefined) || null;
  const hasDiagnostics = meta.tool_id === "antigravity" && diagnostics && Object.keys(diagnostics).length > 0;

  return (
    <div className="max-w-4xl mx-auto">
      <div style={{ marginBottom: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <ToolGlyph id={meta.tool_id} size={32} />
            <h2 style={{ margin: 0, fontSize: "clamp(20px, 3vw, 26px)", fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.02em" }} className="truncate">
              {cleanConversationDisplayTitle(meta.title, meta.relative_path)}
            </h2>
          </div>
          <Btn
            variant="glass"
            size="sm"
            icon="share"
            onClick={() => setShareOpen(true)}
          >
            {t.share.shareConversation || "分享"}
          </Btn>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, fontSize: 12, color: "var(--aurora-fg3)" }}>
          <Chip>{meta.tool_id}</Chip>
          <span>{meta.message_count} {t.conversation.messages}</span>
          {plans.length > 0 && <Chip tone="warn">{plans.length} artifacts</Chip>}
          {hasDiagnostics && diagnostics.step_fetch_failed && <Chip tone="danger">{t.conversation.stepFetchFailed}</Chip>}
          <span>{t.synced}: {new Date(meta.synced_at).toLocaleString(locale)}</span>
        </div>
      </div>
      {hasDiagnostics && diagnostics && (
        <div
          style={{
            marginBottom: 18,
            borderRadius: 16,
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
            background: "var(--aurora-warn-soft)",
            padding: 14,
          }}
        >
          <div style={{ marginBottom: 4, fontSize: 13, fontWeight: 600, color: "var(--aurora-warn)" }}>{t.conversation.diagnostics}</div>
          <div style={{ marginBottom: 10, fontSize: 11, color: "var(--aurora-warn)" }}>{t.conversation.diagnosticsHelp}</div>
          <div className="flex flex-wrap gap-2 text-xs">
            <DiagChip
              label={t.conversation.plannerResponses}
              value={diagnostics.assistant_response_count ?? 0}
            />
            <DiagChip
              label={t.conversation.thinkingOnly}
              value={diagnostics.assistant_thinking_only_count ?? 0}
            />
            <DiagChip
              label={t.conversation.metadataRecovered}
              value={diagnostics.assistant_fallback_count ?? 0}
            />
            <DiagChip
              label={t.conversation.transcriptRecovered}
              value={(diagnostics.transcript_messages ?? 0) + (diagnostics.offline_pb_transcript_messages ?? 0)}
            />
            <DiagChip
              label={t.conversation.offlineVscdbRecovered}
              value={diagnostics.offline_vscdb_messages ?? 0}
            />
            <DiagChip
              label={t.conversation.chatExportRecovered}
              value={diagnostics.chat_export_messages ?? 0}
            />
            <DiagChip
              label={t.conversation.offlinePbRecovered}
              value={diagnostics.offline_pb_total_messages ?? 0}
            />
            <DiagChip
              label={t.conversation.brainArtifacts}
              value={diagnostics.brain_file_count ?? 0}
            />
            <DiagChip
              label={t.conversation.browserFrames}
              value={diagnostics.browser_recording_frame_count ?? 0}
            />
            <DiagChip
              label={t.conversation.browserHighlights}
              value={diagnostics.browser_recording_highlight_count ?? 0}
            />
            <DiagFlag
              label={t.conversation.stepFetchFailed}
              enabled={Boolean(diagnostics.step_fetch_failed)}
            />
            <DiagFlag
              label={t.conversation.pbShellOnly}
              enabled={Boolean(diagnostics.pb_shell_only)}
            />
            <DiagFlag
              label={t.conversation.truncated}
              enabled={Boolean(diagnostics.messages_truncated)}
            />
            {typeof diagnostics.endpoint_count === "number" && (
              <DiagChip label="endpoints" value={diagnostics.endpoint_count} />
            )}
            {typeof diagnostics.step_count === "number" && (
              <DiagChip label="steps" value={diagnostics.step_count} />
            )}
          </div>
        </div>
      )}
      <ConversationViewer documentId={docId} totalMessages={meta.message_count} artifacts={plans} />
      {shareOpen && (
        <ShareModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          kind="conversation"
          targetId={docId}
          title={meta.title || meta.relative_path || "会话分享"}
        />
      )}
    </div>
  );
}

function DiagChip({ label, value }: { label: string; value: number }) {
  return (
    <span
      style={{
        borderRadius: 9999,
        border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
        background: "var(--aurora-surface-solid)",
        padding: "3px 10px",
        color: "var(--aurora-warn)",
      }}
    >
      {fmt("{label}: {value}", { label, value })}
    </span>
  );
}

function DiagFlag({ label, enabled }: { label: string; enabled: boolean }) {
  return (
    <span
      style={{
        borderRadius: 9999,
        padding: "3px 10px",
        border: enabled
          ? "1px solid color-mix(in srgb, var(--aurora-danger) 40%, transparent)"
          : "1px solid var(--aurora-border)",
        background: enabled ? "var(--aurora-danger-soft)" : "var(--aurora-surface-solid)",
        color: enabled ? "var(--aurora-danger)" : "var(--aurora-fg4)",
      }}
    >
      {label}
    </span>
  );
}
