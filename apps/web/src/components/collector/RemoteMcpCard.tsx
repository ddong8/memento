"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api, getApiBase, type McpTokenResponse, type McpTokenScope } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { fmt, useI18n } from "@/lib/i18n";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";

type ClientTab = "claude" | "chatgpt" | "gemini" | "token";

/** Compute the live Remote MCP endpoint URL cleanly without trailing slashes. */
export function computeRemoteMcpUrl(overrideBase?: string | null): string {
  const raw = (overrideBase ?? getApiBase() ?? "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[^/]+/i.test(raw)) {
    return `${raw}/mcp`;
  }
  if (typeof window !== "undefined" && /^https?:\/\/[^/]+/i.test(window.location?.origin || "")) {
    return `${window.location.origin.replace(/\/+$/, "")}/mcp`;
  }
  return "http://localhost:8001/mcp";
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await Promise.resolve(navigator.clipboard.writeText(text));
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function RemoteMcpCard({ style }: { style?: CSSProperties }) {
  const { t } = useI18n();
  const r = t.remoteMcp;

  const [mcpUrl, setMcpUrl] = useState<string>(() => computeRemoteMcpUrl());
  const [activeTab, setActiveTab] = useState<ClientTab>("claude");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const [scope, setScope] = useState<McpTokenScope>("mcp:full");
  const [generating, setGenerating] = useState(false);
  const [generatedToken, setGeneratedToken] = useState<{ value: string; expiresDays: number | null } | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);

  const urlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tokenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    const syncUrl = () => {
      if (alive) setMcpUrl(computeRemoteMcpUrl());
    };
    const d = desktop();
    if (d?.server?.get) {
      void d.server
        .get()
        .then((info) => {
          if (alive && info?.current) {
            setMcpUrl(computeRemoteMcpUrl(info.current));
          }
        })
        .catch(() => {
          syncUrl();
        });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("memento_api_base_changed", syncUrl);
    }
    return () => {
      alive = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("memento_api_base_changed", syncUrl);
      }
      if (urlTimerRef.current) clearTimeout(urlTimerRef.current);
      if (tokenTimerRef.current) clearTimeout(tokenTimerRef.current);
    };
  }, []);

  const handleCopyUrl = async () => {
    setCopyError(null);
    const ok = await copyToClipboard(mcpUrl);
    if (!ok) {
      setCopyError(r.copyFailed);
      return;
    }
    setCopiedUrl(true);
    if (urlTimerRef.current) clearTimeout(urlTimerRef.current);
    urlTimerRef.current = setTimeout(() => setCopiedUrl(false), 1800);
  };

  const handleCopyToken = async () => {
    if (!generatedToken?.value) return;
    setCopyError(null);
    const ok = await copyToClipboard(generatedToken.value);
    if (!ok) {
      setCopyError(r.copyFailed);
      return;
    }
    setCopiedToken(true);
    if (tokenTimerRef.current) clearTimeout(tokenTimerRef.current);
    tokenTimerRef.current = setTimeout(() => setCopiedToken(false), 1800);
  };

  const handleGenerateToken = async () => {
    setGenerating(true);
    setTokenError(null);
    setCopyError(null);
    setCopiedToken(false);
    try {
      const res: McpTokenResponse = await api.createMcpToken(scope);
      const tokenValue = (res.access_token || res.token || "").trim();
      if (!tokenValue) {
        throw new Error("Empty token response");
      }
      let expiresDays: number | null = null;
      if (typeof res.expires_in === "number" && res.expires_in > 0) {
        expiresDays = Math.max(1, Math.round(res.expires_in / 86400));
      } else if (res.expires_at) {
        const diffMs = new Date(res.expires_at).getTime() - Date.now();
        if (Number.isFinite(diffMs) && diffMs > 0) {
          expiresDays = Math.max(1, Math.round(diffMs / 86_400_000));
        }
      }
      setGeneratedToken({ value: tokenValue, expiresDays });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setTokenError(fmt(r.tokenError, { error: msg }));
    } finally {
      setGenerating(false);
    }
  };

  const tabs: { id: ClientTab; label: string; brandId?: string }[] = [
    { id: "claude", label: r.tabClaude, brandId: "claude_desktop" },
    { id: "chatgpt", label: r.tabChatgpt, brandId: "chatgpt" },
    { id: "gemini", label: r.tabGemini, brandId: "gemini_app" },
    { id: "token", label: r.tabToken },
  ];

  const renderSteps = (title: string, steps: [string, string, string], tip: string) => (
    <div className="space-y-3" data-testid={`remote-mcp-panel-${activeTab}`}>
      <div className="text-[13.5px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
        {title}
      </div>
      <ol className="m-0 list-none space-y-2.5 p-0">
        {steps.map((step, idx) => (
          <li key={idx} className="flex items-start gap-2.5 text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg2)" }}>
            <span
              className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
              style={{
                background: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
                border: "1px solid var(--aurora-accent-border)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {idx + 1}
            </span>
            <span className="min-w-0 flex-1 break-words">{step}</span>
          </li>
        ))}
      </ol>
      <div
        className="flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12px] leading-relaxed"
        style={{
          background: "var(--aurora-surface-mute)",
          border: "1px solid var(--aurora-border)",
          color: "var(--aurora-fg3)",
        }}
      >
        <Icon name="info" size={14} className="mt-0.5 shrink-0" style={{ color: "var(--aurora-accent)" }} />
        <span className="min-w-0 flex-1 break-words">{tip}</span>
      </div>
    </div>
  );

  return (
    <Glass
      padding="clamp(16px, 3vw, 22px)"
      radius={20}
      style={style}
      className="w-full max-w-full overflow-hidden"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="accent" icon="link">
          {r.badge}
        </Chip>
      </div>
      <h3
        className="mt-2.5 mb-1 text-[15.5px] font-semibold tracking-tight"
        style={{ color: "var(--aurora-fg1)" }}
      >
        {r.title}
      </h3>
      <p className="m-0 text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
        {r.subtitle}
      </p>

      {/* Live Remote MCP URL Box */}
      <div className="mt-4">
        <div className="mb-1.5 text-[12px] font-medium" style={{ color: "var(--aurora-fg3)" }}>
          {r.urlLabel}
        </div>
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-2.5"
          style={{
            background: "var(--aurora-surface-mute)",
            border: "1px solid var(--aurora-border)",
          }}
        >
          <code
            data-testid="remote-mcp-url"
            className="min-w-0 flex-1 select-all break-all text-[12.5px] leading-snug"
            style={{ color: "var(--aurora-fg1)", fontFamily: "var(--font-mono)" }}
          >
            {mcpUrl}
          </code>
          <Btn
            type="button"
            variant="glass"
            size="sm"
            icon={copiedUrl ? "check" : "copy"}
            aria-label={r.copyUrlAria}
            data-testid="remote-mcp-copy-url"
            onClick={handleCopyUrl}
            className="shrink-0"
          >
            {copiedUrl ? r.copied : r.copy}
          </Btn>
        </div>
      </div>

      {copyError && (
        <div
          role="alert"
          className="mt-2.5 flex items-center gap-2 rounded-xl px-3 py-2 text-[12px]"
          style={{
            background: "var(--aurora-warn-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 26%, transparent)",
            color: "var(--aurora-warn)",
          }}
        >
          <Icon name="alert" size={14} className="shrink-0" />
          <span>{copyError}</span>
        </div>
      )}

      {/* 4 Segmented Client Tabs */}
      <div className="mt-4">
        <div
          role="tablist"
          aria-label={r.title}
          className="memento-segmented-track w-full flex-wrap sm:w-auto"
          style={{ display: "flex" }}
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`remote-mcp-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className="memento-segmented-pill min-h-[34px] flex-1 basis-[calc(50%-2px)] whitespace-nowrap sm:flex-none sm:basis-auto"
              >
                {tab.brandId ? (
                  <BrandMark id={tab.brandId} size={14} colored />
                ) : (
                  <Icon name="lock" size={13} />
                )}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Tab Panel */}
      <div
        role="tabpanel"
        className="mt-4 pt-4"
        style={{ borderTop: "1px solid var(--aurora-border)" }}
      >
        {activeTab === "claude" &&
          renderSteps(r.claudeTitle, [r.claudeStep1, r.claudeStep2, r.claudeStep3], r.claudeTip)}

        {activeTab === "chatgpt" &&
          renderSteps(r.chatgptTitle, [r.chatgptStep1, r.chatgptStep2, r.chatgptStep3], r.chatgptTip)}

        {activeTab === "gemini" &&
          renderSteps(r.geminiTitle, [r.geminiStep1, r.geminiStep2, r.geminiStep3], r.geminiTip)}

        {activeTab === "token" && (
          <div className="space-y-3.5" data-testid="remote-mcp-panel-token">
            <div>
              <div className="text-[13.5px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                {r.tokenTitle}
              </div>
              <p className="mt-1 mb-0 text-[12.5px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
                {r.tokenDesc}
              </p>
            </div>

            {/* Scope Selector Pills */}
            <div>
              <div className="mb-2 text-[12px] font-medium" style={{ color: "var(--aurora-fg3)" }}>
                {r.scopeLabel}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {(
                  [
                    { id: "mcp:full" as const, label: r.scopeFull, desc: r.scopeFullDesc },
                    { id: "mcp:memory" as const, label: r.scopeMemory, desc: r.scopeMemoryDesc },
                  ] as const
                ).map((opt) => {
                  const active = scope === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      data-testid={`remote-mcp-scope-${opt.id}`}
                      onClick={() => setScope(opt.id)}
                      className="flex flex-col items-start gap-1 rounded-xl px-3 py-2.5 text-left transition-colors cursor-pointer"
                      style={{
                        background: active ? "var(--aurora-accent-soft)" : "var(--aurora-surface-mute)",
                        border: active
                          ? "1px solid var(--aurora-accent-border)"
                          : "1px solid var(--aurora-border)",
                      }}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span
                          className="text-[13px] font-semibold"
                          style={{ color: active ? "var(--aurora-accent)" : "var(--aurora-fg1)" }}
                        >
                          {opt.label}
                        </span>
                        {active && <Icon name="check" size={14} style={{ color: "var(--aurora-accent)" }} />}
                      </div>
                      <span className="text-[11.5px] leading-snug" style={{ color: "var(--aurora-fg3)" }}>
                        {opt.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <Btn
                type="button"
                variant="primary"
                size="sm"
                icon={generating ? "refresh" : "sparkles"}
                disabled={generating}
                data-testid="remote-mcp-generate-token"
                onClick={handleGenerateToken}
              >
                {generating ? r.generatingBtn : r.generateBtn}
              </Btn>
            </div>

            {tokenError && (
              <div
                role="alert"
                data-testid="remote-mcp-token-error"
                className="flex items-start gap-2 rounded-xl px-3 py-2.5 text-[12.5px] leading-relaxed"
                style={{
                  background: "var(--aurora-danger-soft)",
                  border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
                  color: "var(--aurora-danger)",
                }}
              >
                <Icon name="alert_circle" size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{tokenError}</span>
              </div>
            )}

            {generatedToken && (
              <div
                data-testid="remote-mcp-token-box"
                className="space-y-2.5 rounded-xl p-3"
                style={{
                  background: "var(--aurora-surface-mute)",
                  border: "1px solid var(--aurora-accent-border)",
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                    {r.tokenResultLabel}
                  </span>
                  {generatedToken.expiresDays !== null && (
                    <Chip tone="neutral">{fmt(r.tokenExpiresIn, { days: generatedToken.expiresDays })}</Chip>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code
                    data-testid="remote-mcp-token-value"
                    className="min-w-0 flex-1 select-all break-all rounded-lg px-2.5 py-2 text-[12px] leading-snug"
                    style={{
                      background: "var(--aurora-surface-solid)",
                      border: "1px solid var(--aurora-border)",
                      color: "var(--aurora-fg1)",
                      fontFamily: "var(--font-mono)",
                    }}
                  >
                    {generatedToken.value}
                  </code>
                  <Btn
                    type="button"
                    variant="glass"
                    size="sm"
                    icon={copiedToken ? "check" : "copy"}
                    aria-label={r.copyTokenAria}
                    data-testid="remote-mcp-copy-token"
                    onClick={handleCopyToken}
                    className="shrink-0"
                  >
                    {copiedToken ? r.copied : r.copy}
                  </Btn>
                </div>
                <div
                  className="flex items-start gap-2 text-[12px] leading-relaxed"
                  style={{ color: "var(--aurora-warn)" }}
                >
                  <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{r.tokenSecurityNote}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Glass>
  );
}
