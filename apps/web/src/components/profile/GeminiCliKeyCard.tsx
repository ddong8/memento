"use client";

import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { api, type GeminiCliKeyStatusResponse } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, GhostInput, Glass } from "@/components/aurora/primitives";

function formatUpdatedAt(iso: string, locale: string): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return iso || "—";
  try {
    return date.toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export function GeminiCliKeyCard({ style }: { style?: CSSProperties }) {
  const { locale, t } = useI18n();
  const g = t.geminiCliKey;

  const [status, setStatus] = useState<GeminiCliKeyStatusResponse>({
    configured: false,
    masked_key: "",
    updated_at: null,
  });
  const [loading, setLoading] = useState(() => typeof api.getGeminiCliKey === "function");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (typeof api.getGeminiCliKey !== "function") {
      return;
    }
    api
      .getGeminiCliKey()
      .then((res) => {
        if (!alive || !res) return;
        setStatus({
          configured: Boolean(res.configured),
          masked_key: res.masked_key || "",
          updated_at: res.updated_at ?? null,
        });
      })
      .catch(() => {
        // Silently tolerate older servers or transient offline state on mount
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || deleting) return;
    const trimmed = apiKeyInput.trim();
    if (!trimmed) {
      setErrorMsg(g.emptyError);
      setSuccessMsg(null);
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await api.saveGeminiCliKey(trimmed);
      setStatus({
        configured: res?.configured ?? true,
        masked_key: res?.masked_key || "",
        updated_at: res?.updated_at ?? new Date().toISOString(),
      });
      setApiKeyInput("");
      setSuccessMsg(g.savedSuccess);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(fmt(g.saveError, { error: msg }));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (saving || deleting) return;
    setDeleting(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await api.deleteGeminiCliKey();
      setStatus({
        configured: res?.configured ?? false,
        masked_key: res?.masked_key || "",
        updated_at: res?.updated_at ?? null,
      });
      setApiKeyInput("");
      setSuccessMsg(g.clearedSuccess);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(fmt(g.clearError, { error: msg }));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Glass
      padding="clamp(18px, 3vw, 24px)"
      radius={20}
      style={style}
      className="w-full max-w-full overflow-hidden"
    >
      <div data-testid="gemini-cli-key-card" className="space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
              style={{
                background: "var(--aurora-surface-mute)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <BrandMark id="gemini" size={18} colored />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3
                  className="m-0 text-[15px] font-semibold tracking-tight"
                  style={{ color: "var(--aurora-fg1)" }}
                >
                  {g.title}
                </h3>
                {!loading && (
                  <span data-testid="gemini-cli-status" className="inline-flex flex-wrap items-center gap-1.5">
                    {status.configured ? (
                      <>
                        <Chip tone="success" icon="check_circle">
                          {g.configured}
                        </Chip>
                        {status.masked_key && (
                          <code
                            data-testid="gemini-cli-masked-key"
                            className="rounded-md px-2 py-0.5 text-[11.5px]"
                            style={{
                              background: "var(--aurora-surface-mute)",
                              border: "1px solid var(--aurora-border)",
                              color: "var(--aurora-fg2)",
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            {status.masked_key}
                          </code>
                        )}
                      </>
                    ) : (
                      <Chip tone="neutral">{g.unconfigured}</Chip>
                    )}
                  </span>
                )}
              </div>
              <p
                className="mt-1.5 mb-0 text-[12.5px] leading-relaxed"
                style={{ color: "var(--aurora-fg3)" }}
              >
                {g.desc}
              </p>
            </div>
          </div>
        </div>

        {/* Form */}
        <form onSubmit={handleSave} className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium" style={{ color: "var(--aurora-fg2)" }}>
                {g.inputLabel}
              </span>
              {status.configured && status.updated_at && (
                <span
                  data-testid="gemini-cli-updated-at"
                  className="text-[11px]"
                  style={{ color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}
                >
                  {fmt(g.updatedAt, { time: formatUpdatedAt(status.updated_at, locale) })}
                </span>
              )}
            </div>
            <GhostInput
              icon="lock"
              type="password"
              autoComplete="off"
              value={apiKeyInput}
              onChange={(e) => {
                setApiKeyInput(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder={status.configured ? g.inputPlaceholderConfigured : g.inputPlaceholder}
              aria-label={g.inputLabel}
              disabled={saving || deleting}
              data-testid="gemini-cli-key-input"
              className="font-mono text-[13px]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Btn
              type="submit"
              variant="primary"
              size="sm"
              icon={saving ? "refresh" : "check"}
              disabled={saving || deleting || !apiKeyInput.trim()}
              data-testid="gemini-cli-save-btn"
            >
              {saving ? g.savingBtn : g.saveBtn}
            </Btn>

            {status.configured && (
              <Btn
                type="button"
                variant="glass"
                size="sm"
                icon={deleting ? "refresh" : "trash"}
                disabled={saving || deleting}
                data-testid="gemini-cli-delete-btn"
                onClick={handleDelete}
                style={{
                  color: "var(--aurora-danger)",
                  borderColor: "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
                }}
              >
                {deleting ? g.clearingBtn : g.clearBtn}
              </Btn>
            )}
          </div>
        </form>

        {/* Feedback banners */}
        {successMsg && (
          <div
            data-testid="gemini-cli-success"
            className="flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12px] leading-relaxed"
            style={{
              background: "var(--aurora-success-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-success) 26%, transparent)",
              color: "var(--aurora-success)",
            }}
          >
            <Icon name="check_circle" size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{successMsg}</span>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            data-testid="gemini-cli-error"
            className="flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12px] leading-relaxed"
            style={{
              background: "var(--aurora-danger-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
              color: "var(--aurora-danger)",
            }}
          >
            <Icon name="alert_circle" size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
          </div>
        )}
      </div>
    </Glass>
  );
}
