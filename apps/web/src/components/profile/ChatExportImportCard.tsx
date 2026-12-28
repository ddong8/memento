"use client";

import { useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import { api, type ChatImportResponse } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";

type ImportSource = "auto" | "chatgpt" | "claude" | "gemini";

interface NormalizedImportResult {
  detectedSource: string;
  imported: number;
  updated: number;
  skipped: number;
  messages: number;
  warnings: string[];
}

function normalizeChatImportResult(res: ChatImportResponse): NormalizedImportResult {
  const counts = res.counts ?? {};
  return {
    detectedSource: (res.detected_source || res.source || res.tool_id || "").trim(),
    imported:
      res.imported ??
      res.imported_conversations ??
      res.conversations_imported ??
      res.created ??
      res.documents_created ??
      counts.imported ??
      counts.conversations ??
      counts.documents ??
      0,
    updated:
      res.updated ??
      res.updated_conversations ??
      res.conversations_updated ??
      res.documents_updated ??
      counts.updated ??
      0,
    skipped:
      res.skipped ??
      res.skipped_duplicates ??
      res.conversations_skipped ??
      res.documents_skipped ??
      counts.skipped ??
      0,
    messages:
      res.messages ??
      res.imported_messages ??
      res.messages_imported ??
      res.total_messages ??
      counts.messages ??
      0,
    warnings: Array.isArray(res.warnings) ? res.warnings.filter((w) => typeof w === "string" && w.trim().length > 0) : [],
  };
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`;
}

function resolveDetectedBrand(source: string): { brandId: string; key: "chatgpt" | "claude" | "gemini" | "external" | "raw" } {
  const norm = source.trim().toLowerCase().replace(/-/g, "_");
  if (norm === "chatgpt" || norm === "openai") return { brandId: "chatgpt", key: "chatgpt" };
  if (norm === "claude" || norm === "claude_web" || norm === "claude_desktop") {
    return { brandId: "claude_web", key: "claude" };
  }
  if (norm === "gemini" || norm === "gemini_app" || norm === "gemini_cli" || norm === "google_takeout") {
    return { brandId: "gemini_app", key: "gemini" };
  }
  if (norm === "external_chat" || !norm) return { brandId: "external_chat", key: "external" };
  return { brandId: "external_chat", key: "raw" };
}

export function ChatExportImportCard({ style }: { style?: CSSProperties }) {
  const { t } = useI18n();
  const c = t.chatImport;

  const [source, setSource] = useState<ImportSource>("auto");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<NormalizedImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const sourceOptions: { id: ImportSource; label: string; brandId?: string }[] = [
    { id: "auto", label: c.sourceAuto },
    { id: "chatgpt", label: c.sourceChatgpt, brandId: "chatgpt" },
    { id: "claude", label: c.sourceClaude, brandId: "claude_web" },
    { id: "gemini", label: c.sourceGemini, brandId: "gemini_app" },
  ];

  const handleUpload = async () => {
    if (!selectedFile || importing) return;
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.importExternalChats(selectedFile, source);
      setResult(normalizeChatImportResult(res));
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(fmt(c.errorPrefix, { error: msg }));
    } finally {
      setImporting(false);
    }
  };

  const detectedInfo = result ? resolveDetectedBrand(result.detectedSource) : null;
  const detectedLabel = detectedInfo
    ? detectedInfo.key === "chatgpt"
      ? c.sourceChatgpt
      : detectedInfo.key === "claude"
        ? c.sourceClaude
        : detectedInfo.key === "gemini"
          ? c.sourceGemini
          : detectedInfo.key === "external"
            ? c.sourceExternal
            : result!.detectedSource
    : "";

  return (
    <Glass
      padding="clamp(16px, 3vw, 22px)"
      radius={20}
      style={style}
      className="w-full max-w-full overflow-hidden"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="accent" icon="upload">
          {c.badge}
        </Chip>
      </div>
      <h3
        className="mt-2.5 mb-1 text-[15.5px] font-semibold tracking-tight"
        style={{ color: "var(--aurora-fg1)" }}
      >
        {c.title}
      </h3>
      <p className="m-0 text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
        {c.subtitle}
      </p>

      {/* Source Pills */}
      <div className="mt-4">
        <div className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--aurora-fg3)" }}>
          {c.sourceLabel}
        </div>
        <div
          role="group"
          aria-label={c.sourceLabel}
          className="memento-segmented-track w-full flex-wrap sm:w-auto"
          style={{ display: "flex" }}
        >
          {sourceOptions.map((opt) => {
            const active = source === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`chat-import-source-${opt.id}`}
                disabled={importing}
                onClick={() => setSource(opt.id)}
                className="memento-segmented-pill min-h-[34px] flex-1 basis-[calc(50%-2px)] whitespace-nowrap sm:flex-none sm:basis-auto"
              >
                {opt.brandId ? (
                  <BrandMark id={opt.brandId} size={14} colored />
                ) : (
                  <Icon name="sparkles" size={13} />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Supported Official Formats Hint */}
      <div
        className="mt-3.5 space-y-1.5 rounded-xl px-3.5 py-3 text-[12px] leading-relaxed"
        style={{
          background: "var(--aurora-surface-mute)",
          border: "1px solid var(--aurora-border)",
          color: "var(--aurora-fg3)",
        }}
      >
        <div className="font-semibold" style={{ color: "var(--aurora-fg2)" }}>
          {c.formatHintTitle}
        </div>
        <ul className="m-0 list-disc space-y-1 pl-4">
          <li>{c.formatHintChatgpt}</li>
          <li>{c.formatHintClaude}</li>
          <li>{c.formatHintGemini}</li>
        </ul>
        <div className="flex items-start gap-1.5 pt-1" style={{ color: "var(--aurora-fg2)" }}>
          <Icon name="check_circle" size={13} className="mt-0.5 shrink-0" style={{ color: "var(--aurora-success)" }} />
          <span>{c.dedupHint}</span>
        </div>
      </div>

      {/* File Picker & Upload Button */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,.json,.html"
        data-testid="chat-import-file-input"
        onChange={(e) => {
          setSelectedFile(e.target.files?.[0] ?? null);
          setError(null);
        }}
        className="hidden"
      />
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <Btn
          type="button"
          variant="glass"
          size="sm"
          icon="folder"
          disabled={importing}
          data-testid="chat-import-choose-file"
          onClick={() => fileInputRef.current?.click()}
        >
          {selectedFile ? c.reselectFile : c.chooseFile}
        </Btn>

        {selectedFile && (
          <span
            data-testid="chat-import-selected-file"
            className="inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs"
            style={{
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-fg2)",
            }}
          >
            <span className="max-w-[180px] truncate font-medium sm:max-w-[260px]">{selectedFile.name}</span>
            <span className="shrink-0 text-[11px]" style={{ color: "var(--aurora-fg4)" }}>
              ({formatFileSize(selectedFile.size)})
            </span>
            <button
              type="button"
              aria-label={c.removeFileAria}
              disabled={importing}
              onClick={() => {
                setSelectedFile(null);
                if (fileInputRef.current) fileInputRef.current.value = "";
              }}
              className="ml-0.5 inline-flex min-h-[24px] min-w-[24px] cursor-pointer items-center justify-center rounded hover:bg-[var(--aurora-chip)]"
              style={{ color: "var(--aurora-fg4)" }}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        )}

        <Btn
          type="button"
          variant="primary"
          size="sm"
          icon={importing ? "refresh" : "upload"}
          disabled={!selectedFile || importing}
          data-testid="chat-import-submit"
          onClick={handleUpload}
        >
          {importing ? c.uploadingBtn : c.uploadBtn}
        </Btn>
      </div>

      {importing && (
        <div
          data-testid="chat-import-loading"
          className="mt-3 flex items-center gap-2 text-[12px]"
          style={{ color: "var(--aurora-fg3)" }}
        >
          <Icon name="refresh" size={13} className="shrink-0 animate-spin" style={{ color: "var(--aurora-accent)" }} />
          <span>{c.uploadingHint}</span>
        </div>
      )}

      {/* Structured Import Result Card */}
      {result && (
        <div
          data-testid="chat-import-result"
          className="mt-4 space-y-3 rounded-2xl p-3.5"
          style={{
            background: "var(--aurora-success-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-success) 26%, transparent)",
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Icon name="check_circle" size={16} style={{ color: "var(--aurora-success)" }} />
              <span className="text-[13.5px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                {c.resultTitle}
              </span>
            </div>
            {detectedInfo && (
              <span
                data-testid="chat-import-detected-source"
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
                style={{
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg2)",
                }}
              >
                <span style={{ color: "var(--aurora-fg4)" }}>{c.detectedSourceLabel}</span>
                <BrandMark id={detectedInfo.brandId} size={13} colored />
                <span>{detectedLabel}</span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(
              [
                { id: "imported", label: c.statImported, value: result.imported },
                { id: "updated", label: c.statUpdated, value: result.updated },
                { id: "skipped", label: c.statSkipped, value: result.skipped },
                { id: "messages", label: c.statMessages, value: result.messages },
              ] as const
            ).map((stat) => (
              <div
                key={stat.id}
                data-testid={`chat-import-stat-${stat.id}`}
                className="rounded-xl px-3 py-2"
                style={{
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                }}
              >
                <div className="text-[11px]" style={{ color: "var(--aurora-fg4)" }}>
                  {stat.label}
                </div>
                <div
                  className="mt-0.5 text-[17px] font-semibold"
                  style={{ color: "var(--aurora-fg1)", fontVariantNumeric: "tabular-nums" }}
                >
                  {stat.value.toLocaleString()}
                </div>
              </div>
            ))}
          </div>

          {result.warnings.length > 0 && (
            <details
              data-testid="chat-import-warnings"
              className="rounded-xl px-3 py-2 text-[12px]"
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg3)",
              }}
            >
              <summary className="cursor-pointer font-medium" style={{ color: "var(--aurora-fg2)" }}>
                {fmt(c.warningsToggle, { count: result.warnings.length })}
              </summary>
              <ul className="mt-2 mb-0 list-disc space-y-1 pl-4">
                {result.warnings.map((w, i) => (
                  <li key={i} className="break-words" style={{ color: "var(--aurora-fg3)" }}>
                    {w}
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Link
              href="/search"
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors"
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
              }}
            >
              <Icon name="search" size={13} style={{ color: "var(--aurora-accent)" }} />
              <span>{c.goSearch}</span>
            </Link>
            <Link
              href="/daily"
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors"
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
              }}
            >
              <Icon name="calendar" size={13} style={{ color: "var(--aurora-accent)" }} />
              <span>{c.goDaily}</span>
            </Link>
          </div>
        </div>
      )}

      {/* Error Alert */}
      {error && (
        <div
          role="alert"
          data-testid="chat-import-error"
          className="mt-4 flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12.5px] leading-relaxed"
          style={{
            background: "var(--aurora-danger-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
            color: "var(--aurora-danger)",
          }}
        >
          <Icon name="alert_circle" size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}
    </Glass>
  );
}
