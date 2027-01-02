"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import type {
  EmbeddingPreset,
  EmbeddingTestResponse,
  RerankPreset,
  RerankTestResponse,
  RetrievalSettingsResponse,
} from "@/lib/api-types";
import { Btn, Glass, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="relative inline-flex shrink-0 cursor-pointer items-center rounded-full transition-colors"
      style={{
        width: 46,
        height: 26,
        background: checked ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
        border: checked ? "1px solid transparent" : "1px solid var(--aurora-border-strong)",
        padding: 2,
      }}
    >
      <span
        className="block rounded-full transition-transform"
        style={{
          width: 20,
          height: 20,
          background: checked ? "var(--aurora-send-fg)" : "var(--aurora-surface-solid)",
          transform: checked ? "translateX(20px)" : "translateX(0px)",
          boxShadow: "0 1px 3px rgba(0,0,0,0.22)",
        }}
      />
    </button>
  );
}

export function RetrievalSettingsCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Rerank state
  const [rrEnabled, setRrEnabled] = useState(false);
  const [rrProvider, setRrProvider] = useState("siliconflow");
  const [rrUrl, setRrUrl] = useState("");
  const [rrKey, setRrKey] = useState("");
  const [showRrKey, setShowRrKey] = useState(false);
  const [rrModel, setRrModel] = useState("BAAI/bge-reranker-v2-m3");
  const [rrTimeoutMs, setRrTimeoutMs] = useState(3000);
  const [rrCandidates, setRrCandidates] = useState(40);
  const [rrPresets, setRrPresets] = useState<RerankPreset[]>([]);
  const [testingRr, setTestingRr] = useState(false);
  const [rrTestResult, setRrTestResult] = useState<RerankTestResponse | null>(null);

  // Embedding state
  const [embEnabled, setEmbEnabled] = useState(false);
  const [embProvider, setEmbProvider] = useState("siliconflow");
  const [embMode, setEmbMode] = useState<"openai" | "local">("openai");
  const [embUrl, setEmbUrl] = useState("");
  const [embKey, setEmbKey] = useState("");
  const [showEmbKey, setShowEmbKey] = useState(false);
  const [embModel, setEmbModel] = useState("BAAI/bge-m3");
  const [embPresets, setEmbPresets] = useState<EmbeddingPreset[]>([]);
  const [testingEmb, setTestingEmb] = useState(false);
  const [embTestResult, setEmbTestResult] = useState<EmbeddingTestResponse | null>(null);

  const [sysDefault, setSysDefault] = useState<RetrievalSettingsResponse["system_default"] | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await api.getRetrievalSettings();
        if (!active) return;
        const rr = res.rerank;
        const emb = res.embedding;
        setRrEnabled(Boolean(rr.enabled));
        setRrProvider(rr.provider || "siliconflow");
        setRrUrl(rr.api_url || "");
        setRrKey(rr.api_key_masked || "");
        setRrModel(rr.model || "BAAI/bge-reranker-v2-m3");
        setRrTimeoutMs(rr.timeout_ms || 3000);
        setRrCandidates(rr.candidates || 40);
        setRrPresets(res.rerank_presets || []);

        setEmbEnabled(Boolean(emb.enabled));
        setEmbProvider(emb.provider || "siliconflow");
        setEmbMode(emb.api_mode === "local" ? "local" : "openai");
        setEmbUrl(emb.api_url || "");
        setEmbKey(emb.api_key_masked || "");
        setEmbModel(emb.model || "BAAI/bge-m3");
        setEmbPresets(res.embedding_presets || []);

        setSysDefault(res.system_default || null);

        if (!rr.api_url && res.rerank_presets?.length) {
          const first = res.rerank_presets[0]!;
          setRrProvider(first.id);
          setRrUrl(first.api_url);
          setRrModel(first.default_model);
        }
        if (!emb.api_url && res.embedding_presets?.length) {
          const first = res.embedding_presets[0]!;
          setEmbProvider(first.id);
          setEmbMode(first.api_mode);
          setEmbUrl(first.api_url);
          setEmbModel(first.default_model);
        }
      } catch (e) {
        console.error("Failed to load retrieval settings:", e);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const currentRrPreset = rrPresets.find((p) => p.id === rrProvider);
  const currentEmbPreset = embPresets.find((p) => p.id === embProvider);
  const isLocalAgentRerank = rrProvider === "local_agent" || rrUrl.trim().toLowerCase().startsWith("agent://");

  const selectRrPreset = (p: RerankPreset) => {
    setRrProvider(p.id);
    if (p.api_url) setRrUrl(p.api_url);
    if (p.default_model) setRrModel(p.default_model);
    if (p.id === "local_agent") {
      setRrTimeoutMs((prev) => (prev < 8000 ? 10000 : prev));
      setRrCandidates((prev) => (prev > 20 ? 15 : prev));
    }
    setRrTestResult(null);
  };

  const selectEmbPreset = (p: EmbeddingPreset) => {
    setEmbProvider(p.id);
    setEmbMode(p.api_mode);
    if (p.api_url) setEmbUrl(p.api_url);
    if (p.default_model) setEmbModel(p.default_model);
    setEmbTestResult(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await api.updateRetrievalSettings({
        rerank: {
          enabled: rrEnabled,
          provider: rrProvider,
          api_url: rrUrl.trim(),
          api_key: rrKey.trim(),
          model: rrModel.trim(),
          timeout_ms: rrTimeoutMs,
          candidates: rrCandidates,
        },
        embedding: {
          enabled: embEnabled,
          provider: embProvider,
          api_mode: embMode,
          api_url: embUrl.trim(),
          api_key: embKey.trim(),
          model: embModel.trim(),
        },
      });
      setRrKey(res.rerank.api_key_masked || "");
      setEmbKey(res.embedding.api_key_masked || "");
      setSysDefault(res.system_default);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2600);
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleTestRerank = async () => {
    if (testingRr) return;
    setTestingRr(true);
    setRrTestResult(null);
    try {
      const res = await api.testRerankConnection({
        provider: rrProvider,
        api_url: isLocalAgentRerank ? "agent://local" : rrUrl.trim(),
        api_key: isLocalAgentRerank ? "" : rrKey.trim(),
        model: rrModel.trim() || (isLocalAgentRerank ? "auto" : ""),
        timeout_ms: rrTimeoutMs,
      });
      setRrTestResult({ ...res, success: Boolean(res.success ?? res.ok) });
    } catch (e: unknown) {
      setRrTestResult({
        success: false,
        latency_ms: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTestingRr(false);
    }
  };

  const handleTestEmbedding = async () => {
    if (testingEmb) return;
    setTestingEmb(true);
    setEmbTestResult(null);
    try {
      const res = await api.testEmbeddingConnection({
        api_mode: embMode,
        api_url: embUrl.trim(),
        api_key: embKey.trim(),
        model: embModel.trim(),
      });
      setEmbTestResult({ ...res, success: Boolean(res.success ?? res.ok) });
    } catch (e: unknown) {
      setEmbTestResult({
        success: false,
        latency_ms: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTestingEmb(false);
    }
  };

  if (loading) {
    return (
      <Glass className="p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-3.5">
          <Skeleton width={44} height={44} radius={16} />
          <div className="flex-1 space-y-2">
            <Skeleton width="48%" height={16} />
            <Skeleton width="72%" height={12} />
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-3 border-t border-[var(--aurora-border)]">
          <Skeleton width="100%" height={40} radius={12} />
          <Skeleton width="100%" height={40} radius={12} />
        </div>
      </Glass>
    );
  }

  return (
    <Glass className="p-5 sm:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3.5 min-w-0">
          <div
            className="flex shrink-0 items-center justify-center rounded-2xl"
            style={{
              width: 44,
              height: 44,
              background: rrEnabled || embEnabled ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
              border: rrEnabled || embEnabled ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
              color: rrEnabled || embEnabled ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
            }}
          >
            <Icon name="search" size={20} />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-[var(--aurora-fg1)]">
              记忆检索增强（重排 Rerank 与向量模型 Embedding）
            </h3>
            <p className="text-xs text-[var(--aurora-fg3)] mt-1 leading-relaxed">
              单机版与云端账号均支持在此独立配置，无需修改环境变量或重启服务，保存后即时生效。
            </p>
          </div>
        </div>
      </div>

      {/* Section 1: Rerank */}
      <div className="pt-4 border-t border-[var(--aurora-border)] space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <SectionLabel>记忆检索重排 (Rerank)</SectionLabel>
              <span
                className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                style={{
                  background: rrEnabled ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                  color: rrEnabled ? "var(--aurora-success)" : "var(--aurora-fg4)",
                  border: rrEnabled
                    ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                    : "1px solid var(--aurora-border)",
                }}
              >
                {rrEnabled
                  ? "已开启个人重排"
                  : sysDefault?.rerank_configured
                    ? `跟随系统默认 (${sysDefault.rerank_model})`
                    : "默认关闭"}
              </span>
            </div>
            <p className="text-xs text-[var(--aurora-fg3)] mt-1 leading-relaxed">
              对混合检索召回的候选原文段落做语义精排，显著提高答案命中率。支持直接借用本机 Agent 额度（免 API Key），也支持硅基流动、Jina、Cohere 或本地私有化交叉编码服务，超时或限流时自动回退混合排序。
            </p>
          </div>
          <Switch checked={rrEnabled} onChange={setRrEnabled} label="开启记忆检索重排" />
        </div>

        {/* Rerank Presets */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {rrPresets.map((p) => {
            const active = rrProvider === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => selectRrPreset(p)}
                className="px-3 py-2 rounded-xl text-left text-xs transition-colors cursor-pointer min-w-0"
                style={{
                  background: active ? "var(--aurora-nav-active-bg)" : "var(--aurora-bg)",
                  border: active ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
                  color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg2)",
                }}
              >
                <div className="font-semibold truncate">{p.name}</div>
                <div className="text-[10px] opacity-75 truncate mt-0.5">
                  {p.default_model || "手动填写"}
                </div>
              </button>
            );
          })}
        </div>

        {/* Rerank Fields */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {isLocalAgentRerank ? (
            <div
              data-testid="rerank-local-agent-banner"
              className="md:col-span-2 p-3.5 rounded-xl border text-xs leading-relaxed flex items-start gap-2.5"
              style={{
                background: "var(--aurora-success-soft)",
                borderColor: "color-mix(in srgb, var(--aurora-success) 28%, transparent)",
                color: "var(--aurora-fg2)",
              }}
            >
              <Icon name="sparkles" size={15} style={{ color: "var(--aurora-success)", flexShrink: 0, marginTop: 2 }} />
              <div>
                <div className="font-semibold text-[var(--aurora-fg1)]">
                  免配置 API Key · 复用本机 Agent 额度精排
                </div>
                <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">
                  自动调用在线设备上的 Antigravity / Codex / Claude Code / Gemini CLI（受上方额度保护阈值约束，只读无工具、不落盘会话）。单次重排约 1.5–4 秒，超时或离线自动平滑回落本地混合排序。
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="min-w-0">
                <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
                  重排接口地址 (Rerank API URL)
                </label>
                <input
                  type="text"
                  value={rrUrl}
                  onChange={(e) => setRrUrl(e.target.value)}
                  placeholder="https://api.siliconflow.cn/v1/rerank"
                  className="w-full px-3 py-2 rounded-xl border text-xs font-mono outline-none"
                  style={{
                    background: "var(--aurora-bg)",
                    borderColor: "var(--aurora-border)",
                    color: "var(--aurora-fg1)",
                  }}
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
                  API Key {currentRrPreset?.no_key_required ? "（本地模型可留空）" : "（加密存储）"}
                </label>
                <div className="relative">
                  <input
                    type={showRrKey ? "text" : "password"}
                    value={rrKey}
                    onChange={(e) => setRrKey(e.target.value)}
                    placeholder={currentRrPreset?.no_key_required ? "本地模型无需填写" : "sk-...（留空保留已保存密钥）"}
                    className="w-full pl-3 pr-9 py-2 rounded-xl border text-xs font-mono outline-none"
                    style={{
                      background: "var(--aurora-bg)",
                      borderColor: "var(--aurora-border)",
                      color: "var(--aurora-fg1)",
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowRrKey((v) => !v)}
                    aria-label="切换重排密钥可见性"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] cursor-pointer"
                  >
                    <Icon name="eye" size={14} />
                  </button>
                </div>
              </div>

              <div className="min-w-0 md:col-span-2">
                <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
                  重排模型名称 (Model)
                </label>
                <input
                  type="text"
                  value={rrModel}
                  onChange={(e) => setRrModel(e.target.value)}
                  placeholder="BAAI/bge-reranker-v2-m3"
                  className="w-full px-3 py-2 rounded-xl border text-xs font-mono outline-none"
                  style={{
                    background: "var(--aurora-bg)",
                    borderColor: "var(--aurora-border)",
                    color: "var(--aurora-fg1)",
                  }}
                />
                {currentRrPreset && currentRrPreset.models.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {currentRrPreset.models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setRrModel(m)}
                        className="px-2 py-0.5 rounded-lg text-[11px] font-mono cursor-pointer transition-colors"
                        style={{
                          background: rrModel === m ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                          color: rrModel === m ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                          border: rrModel === m ? "1px solid var(--aurora-border-strong)" : "1px solid transparent",
                          fontWeight: rrModel === m ? 600 : 400,
                        }}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Sliders */}
          <div className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)]">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-[var(--aurora-fg2)]">请求超时上限</span>
              <span className="text-xs font-mono font-semibold text-[var(--aurora-fg1)]">{rrTimeoutMs} ms</span>
            </div>
            <input
              type="range"
              min={isLocalAgentRerank ? "4000" : "500"}
              max={isLocalAgentRerank ? "20000" : "10000"}
              step="500"
              value={rrTimeoutMs}
              onChange={(e) => setRrTimeoutMs(parseInt(e.target.value, 10))}
              className="w-full accent-[var(--aurora-send-bg)] cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-[var(--aurora-fg4)] mt-1">
              <span>{isLocalAgentRerank ? "4000 ms" : "500 ms"}</span>
              <span>{isLocalAgentRerank ? "10000 ms (推荐)" : "3000 ms (推荐)"}</span>
              <span>{isLocalAgentRerank ? "20000 ms" : "10000 ms"}</span>
            </div>
          </div>

          <div className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)]">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-[var(--aurora-fg2)]">参与精排的候选段数</span>
              <span className="text-xs font-mono font-semibold text-[var(--aurora-fg1)]">{rrCandidates} 段</span>
            </div>
            <input
              type="range"
              min="5"
              max={isLocalAgentRerank ? "20" : "80"}
              step="5"
              value={isLocalAgentRerank ? Math.min(20, rrCandidates) : rrCandidates}
              onChange={(e) => setRrCandidates(parseInt(e.target.value, 10))}
              className="w-full accent-[var(--aurora-send-bg)] cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-[var(--aurora-fg4)] mt-1">
              <span>5 段 (最快)</span>
              <span>{isLocalAgentRerank ? "15 段 (推荐)" : "40 段 (推荐)"}</span>
              <span>{isLocalAgentRerank ? "20 段" : "80 段"}</span>
            </div>
          </div>
        </div>

        {/* Rerank Connectivity Test */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <span className="text-[11px] text-[var(--aurora-fg3)]">
            发送 2 条样例文本实时校验重排连通性、响应时延与相关性排序。
          </span>
          <button
            type="button"
            onClick={handleTestRerank}
            disabled={testingRr}
            className="px-3.5 py-1.5 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            style={{
              background: testingRr ? "var(--aurora-chip)" : "var(--aurora-nav-active-bg)",
              color: testingRr ? "var(--aurora-fg4)" : "var(--aurora-fg1)",
              border: "1px solid var(--aurora-border-strong)",
            }}
          >
            <Icon name="activity" size={14} />
            <span>{testingRr ? "测试中..." : "测试重排连通性"}</span>
          </button>
        </div>

        {rrTestResult && (
          <div
            className="p-3 rounded-xl border text-xs leading-relaxed"
            style={{
              background: rrTestResult.success ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
              borderColor: rrTestResult.success
                ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                : "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
            }}
          >
            {rrTestResult.success ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-semibold text-[var(--aurora-success)]">
                  <span>重排服务连通正常{rrTestResult.order_correct ? "（排序校验通过）" : ""}</span>
                  <span className="font-mono text-[11px]">{rrTestResult.latency_ms} ms</span>
                </div>
                <div className="text-[11px] text-[var(--aurora-fg2)] font-mono">
                  相关段得分 {rrTestResult.top_score ?? "—"} · 无关段得分 {rrTestResult.bottom_score ?? "—"}
                </div>
                {!rrEnabled && (
                  <div className="text-[11px] text-[var(--aurora-warn)]">
                    当前开关未开启：打开上方重排开关并点击保存后才会对检索生效。
                  </div>
                )}
              </div>
            ) : (
              <div className="text-[var(--aurora-danger)]">{rrTestResult.error || "重排测试失败"}</div>
            )}
          </div>
        )}
      </div>

      {/* Section 2: Embedding */}
      <div className="pt-5 border-t border-[var(--aurora-border)] space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <SectionLabel>语义向量模型 (Embedding · {sysDefault?.embedding_dim ?? 1024} 维)</SectionLabel>
              <span
                className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                style={{
                  background:
                    embEnabled || sysDefault?.embedding_configured
                      ? "var(--aurora-success-soft)"
                      : "var(--aurora-warn-soft)",
                  color:
                    embEnabled || sysDefault?.embedding_configured
                      ? "var(--aurora-success)"
                      : "var(--aurora-warn)",
                  border:
                    embEnabled || sysDefault?.embedding_configured
                      ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                      : "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
                }}
              >
                {embEnabled
                  ? `已开启个人向量 (${embModel})`
                  : sysDefault?.embedding_configured
                    ? `系统默认已开启 (${sysDefault.embedding_model || sysDefault.embedding_provider})`
                    : sysDefault?.standalone_mode
                      ? "单机默认未配置（仅关键词检索）"
                      : "未配置"}
              </span>
            </div>
            <p className="text-xs text-[var(--aurora-fg3)] mt-1 leading-relaxed">
              单机版安装后默认不带云端向量 Key；在此配置 1024 维向量服务（如硅基流动 BAAI/bge-m3 或本机 Ollama bge-m3）后，即可立即开启混合语义检索并自动在后台向量化历史会话。
            </p>
          </div>
          <Switch checked={embEnabled} onChange={setEmbEnabled} label="开启个人向量模型配置" />
        </div>

        {/* Embedding Presets */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {embPresets.map((p) => {
            const active = embProvider === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => selectEmbPreset(p)}
                className="px-3 py-2 rounded-xl text-left text-xs transition-colors cursor-pointer min-w-0"
                style={{
                  background: active ? "var(--aurora-nav-active-bg)" : "var(--aurora-bg)",
                  border: active ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
                  color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg2)",
                }}
              >
                <div className="font-semibold truncate">{p.name}</div>
                <div className="text-[10px] opacity-75 truncate mt-0.5">
                  {p.default_model || "手动填写"}
                </div>
              </button>
            );
          })}
        </div>

        {/* Embedding Fields */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <div className="min-w-0">
            <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
              向量接口地址 (Embedding API URL)
            </label>
            <input
              type="text"
              value={embUrl}
              onChange={(e) => setEmbUrl(e.target.value)}
              placeholder={embMode === "local" ? "http://127.0.0.1:8002" : "https://api.siliconflow.cn/v1"}
              className="w-full px-3 py-2 rounded-xl border text-xs font-mono outline-none"
              style={{
                background: "var(--aurora-bg)",
                borderColor: "var(--aurora-border)",
                color: "var(--aurora-fg1)",
              }}
            />
          </div>

          <div className="min-w-0">
            <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
              API Key {embMode === "local" || currentEmbPreset?.no_key_required ? "（本地服务可留空）" : "（加密存储）"}
            </label>
            <div className="relative">
              <input
                type={showEmbKey ? "text" : "password"}
                value={embKey}
                onChange={(e) => setEmbKey(e.target.value)}
                disabled={embMode === "local"}
                placeholder={embMode === "local" || currentEmbPreset?.no_key_required ? "无需填写密钥" : "sk-...（留空保留已保存密钥）"}
                className="w-full pl-3 pr-9 py-2 rounded-xl border text-xs font-mono outline-none disabled:opacity-50"
                style={{
                  background: "var(--aurora-bg)",
                  borderColor: "var(--aurora-border)",
                  color: "var(--aurora-fg1)",
                }}
              />
              {embMode !== "local" && (
                <button
                  type="button"
                  onClick={() => setShowEmbKey((v) => !v)}
                  aria-label="切换向量密钥可见性"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] cursor-pointer"
                >
                  <Icon name="eye" size={14} />
                </button>
              )}
            </div>
          </div>

          <div className="min-w-0">
            <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
              向量模型名称 (需输出 {sysDefault?.embedding_dim ?? 1024} 维)
            </label>
            <input
              type="text"
              value={embModel}
              onChange={(e) => setEmbModel(e.target.value)}
              placeholder="BAAI/bge-m3"
              className="w-full px-3 py-2 rounded-xl border text-xs font-mono outline-none"
              style={{
                background: "var(--aurora-bg)",
                borderColor: "var(--aurora-border)",
                color: "var(--aurora-fg1)",
              }}
            />
            {currentEmbPreset && currentEmbPreset.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {currentEmbPreset.models.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setEmbModel(m)}
                    className="px-2 py-0.5 rounded-lg text-[11px] font-mono cursor-pointer transition-colors"
                    style={{
                      background: embModel === m ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                      color: embModel === m ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                      border: embModel === m ? "1px solid var(--aurora-border-strong)" : "1px solid transparent",
                      fontWeight: embModel === m ? 600 : 400,
                    }}
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="min-w-0">
            <label className="block text-xs font-medium text-[var(--aurora-fg2)] mb-1">
              接口协议模式
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: "openai", label: "OpenAI 兼容 (/embeddings)" },
                  { id: "local", label: "Memento 本地 (/embed)" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setEmbMode(opt.id)}
                  className="px-3 py-2 rounded-xl text-xs font-medium cursor-pointer transition-colors"
                  style={{
                    background: embMode === opt.id ? "var(--aurora-nav-active-bg)" : "var(--aurora-bg)",
                    border: embMode === opt.id ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
                    color: embMode === opt.id ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg2)",
                    fontWeight: embMode === opt.id ? 600 : 500,
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Embedding Connectivity Test */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <span className="text-[11px] text-[var(--aurora-fg3)]">
            校验向量服务连通性，并确认输出维度与当前向量索引（{sysDefault?.embedding_dim ?? 1024} 维）一致。
          </span>
          <button
            type="button"
            onClick={handleTestEmbedding}
            disabled={testingEmb}
            className="px-3.5 py-1.5 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            style={{
              background: testingEmb ? "var(--aurora-chip)" : "var(--aurora-nav-active-bg)",
              color: testingEmb ? "var(--aurora-fg4)" : "var(--aurora-fg1)",
              border: "1px solid var(--aurora-border-strong)",
            }}
          >
            <Icon name="activity" size={14} />
            <span>{testingEmb ? "测试中..." : "测试向量连通性"}</span>
          </button>
        </div>

        {embTestResult && (
          <div
            className="p-3 rounded-xl border text-xs leading-relaxed"
            style={{
              background: embTestResult.success ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
              borderColor: embTestResult.success
                ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                : "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
            }}
          >
            {embTestResult.success ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-semibold text-[var(--aurora-success)]">
                  <span>向量服务连通正常（维度 {embTestResult.dim} / {embTestResult.expected_dim} 匹配）</span>
                  <span className="font-mono text-[11px]">{embTestResult.latency_ms} ms</span>
                </div>
                {!embEnabled && (
                  <div className="text-[11px] text-[var(--aurora-warn)]">
                    当前开关未开启：打开上方向量开关并点击保存后才会启用此配置。
                  </div>
                )}
              </div>
            ) : (
              <div className="text-[var(--aurora-danger)]">{embTestResult.error || "向量服务测试失败"}</div>
            )}
          </div>
        )}
      </div>

      {/* Save Bar */}
      <div className="pt-4 border-t border-[var(--aurora-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-[11px] text-[var(--aurora-fg4)]">
          {saveError ? (
            <span className="text-[var(--aurora-danger)]">{saveError}</span>
          ) : (
            <span>密钥服务端加密存储；保存后自动刷新检索缓存并即时生效。</span>
          )}
        </div>
        <div className="flex items-center gap-3 justify-end">
          {saveSuccess && (
            <span className="text-xs text-[var(--aurora-success)] font-medium flex items-center gap-1">
              <Icon name="check" size={14} />
              检索增强配置已生效
            </span>
          )}
          <Btn
            variant="primary"
            onClick={handleSave}
            disabled={saving}
            className="w-full sm:w-auto px-5 py-2 rounded-xl font-medium cursor-pointer"
            style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
          >
            {saving ? "保存中..." : "保存检索增强配置"}
          </Btn>
        </div>
      </div>
    </Glass>
  );
}
