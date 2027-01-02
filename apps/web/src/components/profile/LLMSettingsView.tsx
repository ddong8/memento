"use client";

import { useEffect, useState } from "react";
import {
  api,
  type AgentBridgeConfigData,
  type AgentBridgeStatus,
  type AgentBridgeTestResponse,
  type LLMPreset,
  type LLMProfileResponse,
  type LLMSettingsData,
  type LLMTestResponse,
} from "@/lib/api-client";
import { Glass, Btn, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { SmoothToggle } from "@/components/aurora/SmoothToggle";
import { alertDialog } from "@/components/ui/ConfirmDialog";
import { AgentQuotaCard } from "@/components/quota/AgentQuotaCard";
import { AgentRunSettingsCard } from "@/components/profile/AgentRunSettingsCard";
import { GeminiCliKeyCard } from "@/components/profile/GeminiCliKeyCard";
import { RetrievalSettingsCard } from "@/components/profile/RetrievalSettingsCard";

export function LLMSettingsView() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);

  // Local Agent Zero-Key Bridge state
  const [bridgeEnabled, setBridgeEnabled] = useState(true);
  const [bridgeMinQuota, setBridgeMinQuota] = useState(20);
  const [bridgePreferredAgents, setBridgePreferredAgents] = useState<string[]>([
    "antigravity",
    "codex",
    "claude",
    "gemini",
  ]);
  const [bridgeStatus, setBridgeStatus] = useState<AgentBridgeStatus | null>(null);
  const [testingBridge, setTestingBridge] = useState(false);
  const [bridgeTestResult, setBridgeTestResult] = useState<AgentBridgeTestResponse | null>(null);
  const [showCustomApiForm, setShowCustomApiForm] = useState(false);

  // Settings data
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState("custom");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [maskedKey, setMaskedKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [primaryModel, setPrimaryModel] = useState("");
  const [backgroundModel, setBackgroundModel] = useState("");
  const [fallbackModel, setFallbackModel] = useState("");
  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState(4096);

  // Presets & system info
  const [presets, setPresets] = useState<LLMPreset[]>([]);
  const [systemDefault, setSystemDefault] = useState<{
    base_url: string;
    model: string;
    provider: string;
  } | null>(null);

  // Connectivity Test State
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<LLMTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    // Older servers answered with the settings themselves, not wrapped in {settings}
    api
      .getLLMSettings()
      .then((raw) => {
        if (!alive) return;
        const res = raw as Partial<LLMProfileResponse> &
          Partial<LLMSettingsData> & { model?: string; system_defaults?: LLMProfileResponse["system_default"] };
        const s: Partial<LLMSettingsData> & { model?: string } = res?.settings || res || {};
        const customOn = Boolean(s.custom_enabled);
        setEnabled(customOn);
        setShowCustomApiForm(customOn);
        setProvider(s.provider || "custom");
        setBaseUrl(s.base_url || "");
        setMaskedKey(s.api_key_masked || "");
        setApiKey(s.api_key_masked ? s.api_key_masked : "");
        setPrimaryModel(s.primary_model || s.model || "");
        setBackgroundModel(s.background_model || "");
        setFallbackModel(s.fallback_model || "");
        setTemperature(s.temperature ?? 0.7);
        setMaxTokens(s.max_tokens ?? 4096);

        const ab: Partial<AgentBridgeConfigData> = s.agent_bridge || res.agent_bridge_status || {};
        setBridgeEnabled(ab.enabled !== false);
        if (typeof ab.min_quota_percent === "number") setBridgeMinQuota(ab.min_quota_percent);
        if (Array.isArray(ab.preferred_agents) && ab.preferred_agents.length > 0) {
          setBridgePreferredAgents(ab.preferred_agents);
        }
        setBridgeStatus(res.agent_bridge_status || null);

        const presetList: LLMPreset[] = res.presets || [];
        setPresets(presetList);
        setSystemDefault(res.system_default || res.system_defaults || null);

        // 如果未配置 Base URL 且有预设，自动推荐第一个预设
        if (!s.base_url && presetList.length > 0) {
          const first = presetList[0];
          setProvider(first.id);
          setBaseUrl(first.base_url);
          setPrimaryModel(first.default_model);
          setBackgroundModel(first.default_background_model);
        }
      })
      .catch((e) => {
        console.error("Failed to load LLM settings:", e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleSelectPreset = (p: LLMPreset) => {
    setProvider(p.id);
    if (p.base_url) setBaseUrl(p.base_url);
    if (p.default_model) setPrimaryModel(p.default_model);
    if (p.default_background_model) setBackgroundModel(p.default_background_model);
    // Clear test results on preset change
    setTestResult(null);
    setTestError(null);
  };

  const handleSave = async () => {
    try {
      setSaving(true);
      const res = (await api.updateLLMSettings({
        custom_enabled: enabled,
        provider,
        base_url: baseUrl,
        api_key: apiKey,
        primary_model: primaryModel,
        background_model: backgroundModel,
        fallback_model: fallbackModel,
        temperature,
        max_tokens: maxTokens,
        agent_bridge: {
          enabled: bridgeEnabled,
          min_quota_percent: bridgeMinQuota,
          preferred_agents: bridgePreferredAgents,
        },
      })) as { settings?: LLMSettingsData } & Partial<LLMSettingsData>;
      const savedSettings = res.settings || res;
      setMaskedKey(savedSettings.api_key_masked || "");
      setApiKey(savedSettings.api_key_masked || "");
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2500);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      await alertDialog({ title: "保存失败", message: msg, tone: "danger" });
    } finally {
      setSaving(false);
    }
  };

  const handleTestBridge = async () => {
    if (testingBridge) return;
    setTestingBridge(true);
    setBridgeTestResult(null);
    try {
      const res = await api.testAgentBridge({
        agent_bridge: {
          enabled: true,
          min_quota_percent: bridgeMinQuota,
          preferred_agents: bridgePreferredAgents,
        },
      });
      setBridgeTestResult({ ...res, success: Boolean(res.success ?? res.ok) });
    } catch (e: unknown) {
      setBridgeTestResult({
        success: false,
        latency_ms: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTestingBridge(false);
    }
  };

  const handleToggleCustomEnabled = (next: boolean) => {
    setEnabled(next);
    if (next) setShowCustomApiForm(true);
  };

  const handleTestConnection = async () => {
    if (testing) return;
    try {
      setTesting(true);
      setTestResult(null);
      setTestError(null);

      const targetBase = baseUrl.trim();
      const targetModel = primaryModel.trim();

      if (!targetBase && !systemDefault?.base_url) {
        setTestError("请先填写 API 接口端点 (Base URL) 或点击上方服务商预设卡片");
        return;
      }

      const res = (await api.testLLMConnection({
        provider,
        base_url: targetBase,
        api_key: apiKey.trim(),
        primary_model: targetModel,
      })) as LLMTestResponse & { ok?: boolean };

      const isSuccess = Boolean(res.success ?? res.ok);
      setTestResult({
        ...res,
        success: isSuccess,
      });
      if (!isSuccess) {
        setTestError(res.error || "连接测试未通过，请检查密钥与网络端点");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setTestError(msg || "网络请求失败，请检查 Base URL 或网络连接");
    } finally {
      setTesting(false);
    }
  };

  const currentPreset = presets.find((p) => p.id === provider);

  if (loading) {
    return (
      <div className="space-y-6">
        <Glass className="p-6 space-y-3">
          <div className="flex items-center gap-4">
            <Skeleton width={48} height={48} radius={16} />
            <div className="flex-1 space-y-2">
              <Skeleton width="42%" height={18} />
              <Skeleton width="76%" height={12} />
            </div>
          </div>
        </Glass>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} width="100%" height={68} radius={12} />
          ))}
        </div>
        <Glass className="p-6 space-y-4">
          <Skeleton width={160} height={14} />
          <Skeleton width="100%" height={42} radius={12} />
          <Skeleton width="100%" height={42} radius={12} />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Skeleton width="100%" height={42} radius={12} />
            <Skeleton width="100%" height={42} radius={12} />
          </div>
        </Glass>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Zero-Key Local Agent Bridge Card (Primary Default Experience) */}
      <div data-testid="llm-agent-bridge-card">
      <Glass className="p-6 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start gap-4">
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: 16,
                background: bridgeEnabled ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                border: bridgeEnabled
                  ? "1px solid color-mix(in srgb, var(--aurora-success) 30%, transparent)"
                  : "1px solid var(--aurora-border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: bridgeEnabled ? "var(--aurora-success)" : "var(--aurora-fg3)",
                flexShrink: 0,
              }}
            >
              <Icon name="sparkles" size={22} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-[var(--aurora-fg1)]">
                  免 API Key · 本机 Agent 额度自动接管
                </h3>
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 9999,
                    fontWeight: 600,
                    background:
                      bridgeEnabled && bridgeStatus?.active_target
                        ? "var(--aurora-success-soft)"
                        : "var(--aurora-chip)",
                    color:
                      bridgeEnabled && bridgeStatus?.active_target
                        ? "var(--aurora-success)"
                        : "var(--aurora-fg4)",
                    border:
                      bridgeEnabled && bridgeStatus?.active_target
                        ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                        : "1px solid var(--aurora-border)",
                  }}
                >
                  {!bridgeEnabled
                    ? "已关闭"
                    : bridgeStatus?.active_target
                      ? `已就绪 · ${bridgeStatus.active_target.device_name} / ${bridgeStatus.active_target.agent_label}${
                          bridgeStatus.active_target.remaining_percent !== null
                            ? ` (${bridgeStatus.active_target.remaining_percent}%)`
                            : ""
                        }`
                      : bridgeStatus && bridgeStatus.online_devices > 0
                        ? "在线设备暂未检测到可用 Agent"
                        : "等待设备上线"}
                </span>
              </div>
              <p className="text-xs text-[var(--aurora-fg3)] mt-1.5 leading-relaxed max-w-2xl">
                无需单独申请大模型 API Key：开启后，AI 执事对话、后台记忆提炼、知识图谱与每日复盘会自动借用在线设备上已登录的 Antigravity / Codex / Claude Code / Gemini CLI 闲置额度（只读无工具、不污染原工具会话列表）。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 self-end md:self-center">
            <SmoothToggle checked={bridgeEnabled} onChange={setBridgeEnabled} size="md" />
          </div>
        </div>

        {/* Quota Guard + Detected Candidates + 1-Click Test */}
        <div
          className="grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-3 border-t"
          style={{ borderColor: "var(--aurora-border)" }}
        >
          <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--aurora-fg1)]">额度安全保护线</span>
              <span className="text-xs font-mono font-semibold text-[var(--aurora-accent)]">
                剩余 &lt; {bridgeMinQuota}% 自动暂停
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {[10, 20, 30, 50].map((pct) => {
                const active = bridgeMinQuota === pct;
                return (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => setBridgeMinQuota(pct)}
                    className="py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors"
                    style={{
                      background: active ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                      color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                      border: active ? "1px solid var(--aurora-border-strong)" : "1px solid transparent",
                    }}
                  >
                    {pct}%{pct === 20 ? " 推荐" : ""}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-[var(--aurora-fg4)] leading-relaxed">
              优先选择轻量模型（Flash / Haiku / Mini），低于保护线自动切换下一个工具，不抢占主力编码配额。
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)] flex flex-col justify-between gap-2.5">
            <div>
              <div className="text-xs font-semibold text-[var(--aurora-fg1)] mb-1.5">
                在线设备已就绪 Agent
              </div>
              {bridgeStatus?.candidates?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {bridgeStatus.candidates.slice(0, 6).map((c) => (
                    <span
                      key={`${c.device_id}:${c.agent}`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium"
                      style={{
                        background: c.usable ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                        color: c.usable ? "var(--aurora-success)" : "var(--aurora-fg4)",
                        border: "1px solid var(--aurora-border)",
                      }}
                    >
                      <span>{c.agent_label}</span>
                      <span className="opacity-70">· {c.device_name}</span>
                      {c.remaining_percent !== null && (
                        <span className="font-mono">{c.remaining_percent}%</span>
                      )}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-[var(--aurora-fg4)]">
                  暂未检测到在线设备的可用 Agent（请确认桌面端在线且至少登录一个 CLI 工具）。
                </p>
              )}
            </div>
            <div className="flex items-center justify-end">
              <button
                type="button"
                data-testid="llm-test-agent-bridge-btn"
                onClick={() => {
                  void handleTestBridge();
                }}
                disabled={testingBridge}
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium cursor-pointer transition-colors flex items-center gap-1.5"
                style={{
                  background: testingBridge ? "var(--aurora-chip)" : "var(--aurora-nav-active-bg)",
                  color: testingBridge ? "var(--aurora-fg4)" : "var(--aurora-fg1)",
                  border: "1px solid var(--aurora-border-strong)",
                }}
              >
                <Icon name="activity" size={13} />
                <span>{testingBridge ? "正在调用本机 Agent..." : "测试本机免 Key 推理"}</span>
              </button>
            </div>
          </div>
        </div>

        {bridgeTestResult && (
          <div
            className="p-3 rounded-xl border text-xs leading-relaxed space-y-1"
            style={{
              background: bridgeTestResult.success ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
              borderColor: bridgeTestResult.success
                ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                : "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
            }}
          >
            <div className="flex items-center justify-between font-semibold">
              <span className={bridgeTestResult.success ? "text-[var(--aurora-success)]" : "text-[var(--aurora-danger)]"}>
                {bridgeTestResult.success
                  ? `本机 Agent 推理连通成功（${bridgeTestResult.device_name || "在线设备"} · ${bridgeTestResult.agent || "auto"}）`
                  : "本机 Agent 推理测试未通过"}
              </span>
              <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg2)]">
                耗时: {bridgeTestResult.latency_ms} ms
              </span>
            </div>
            {bridgeTestResult.reply && (
              <div className="text-[11px] text-[var(--aurora-fg2)] font-mono">
                返回内容：{bridgeTestResult.reply}
              </div>
            )}
            {bridgeTestResult.error && (
              <div className="text-[11px] text-[var(--aurora-danger)]">{bridgeTestResult.error}</div>
            )}
          </div>
        )}
      </Glass>
      </div>

      {/* Optional BYOK Banner & Collapsible Custom API Key Form */}
      <Glass className="p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start gap-4">
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: 16,
                background: enabled ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                border: enabled
                  ? "1px solid var(--aurora-border-strong)"
                  : "1px solid var(--aurora-border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: enabled ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                flexShrink: 0,
              }}
            >
              <Icon name="zap" size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-[var(--aurora-fg1)]">
                  自定义大模型 API Key（可选 · 独立高速直连）
                </h3>
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 9999,
                    fontWeight: 600,
                    background: enabled
                      ? "var(--aurora-success-soft)"
                      : "var(--aurora-chip)",
                    color: enabled ? "var(--aurora-success)" : "var(--aurora-fg4)",
                    border: enabled
                      ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                      : "1px solid var(--aurora-border)",
                  }}
                >
                  {enabled ? "已启用 API Key 直连" : "未配置（使用免 Key 自动兜底）"}
                </span>
              </div>
              <p className="text-xs text-[var(--aurora-fg3)] mt-1.5 leading-relaxed max-w-xl">
                追求更低首字延迟或独立并发时，可在此填写火山方舟、DeepSeek、阿里百炼、硅基流动或本地 Ollama 接口；留空也能直接通过上方本机 Agent 额度运行全部功能。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 self-end md:self-center">
            <button
              type="button"
              data-testid="llm-toggle-custom-form-btn"
              onClick={() => setShowCustomApiForm((v) => !v)}
              className="px-3 py-1.5 rounded-xl text-xs font-medium cursor-pointer transition-colors flex items-center gap-1"
              style={{
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg2)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <span>{showCustomApiForm ? "收起配置" : "展开配置"}</span>
              <Icon name={showCustomApiForm ? "chevron_up" : "chevron_down"} size={13} />
            </button>
            <SmoothToggle checked={enabled} onChange={handleToggleCustomEnabled} size="md" />
          </div>
        </div>
      </Glass>

      {showCustomApiForm && (
      <>
      {/* Preset Providers */}
      <div>
        <div className="flex items-center justify-between mb-3 px-1">
          <SectionLabel>快捷服务商预设</SectionLabel>
          {currentPreset?.help_url && (
            <a
              href={currentPreset.help_url}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:underline flex items-center gap-1"
            >
              <span>前往 {currentPreset.name} 控制台获取 API Key</span>
              <Icon name="external_link" size={12} />
            </a>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
          {presets.map((p) => {
            const isSelected = provider === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => handleSelectPreset(p)}
                className="p-3 rounded-xl text-left transition-[background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.98] cursor-pointer flex flex-col justify-between"
                style={{
                  background: isSelected ? "var(--aurora-nav-active-bg)" : "var(--aurora-surface-solid)",
                  border: isSelected
                    ? "1px solid var(--aurora-border-strong)"
                    : "1px solid var(--aurora-border)",
                  boxShadow: isSelected
                    ? "var(--aurora-card-shadow)"
                    : "none",
                }}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold text-[var(--aurora-fg1)]">
                    {p.name}
                  </span>
                  {isSelected && (
                    <span className="text-[var(--aurora-fg1)]">
                      <Icon name="check" size={14} />
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--aurora-fg4)] truncate">
                  默认: {p.default_model || "自定义"}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Endpoint & Key Form */}
      <Glass className="p-6 space-y-5">
        <SectionLabel>接口端点与凭证 (Credentials)</SectionLabel>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Base URL */}
          <div className="md:col-span-2">
            <label className="block text-xs font-semibold text-[var(--aurora-fg2)] mb-1.5">
              API 接口端点 (Base URL)
            </label>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="例如 https://api.deepseek.com/v1 或 http://localhost:11434/v1"
              className="w-full text-xs sm:text-sm px-3.5 py-2.5 rounded-xl border focus:outline-none transition-[border-color,box-shadow] duration-150 font-mono"
              style={{
                background: "var(--aurora-bg)",
                borderColor: "var(--aurora-border)",
                color: "var(--aurora-fg1)",
              }}
            />
            <p className="text-[11px] text-[var(--aurora-fg4)] mt-1">
              遵循 OpenAI 兼容规范的 Base URL（需包含 /v1 路径，请求时系统会自动追加 /chat/completions）。
            </p>
          </div>

          {/* API Key */}
          <div className="md:col-span-2">
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-[var(--aurora-fg2)]">
                API 密钥 (API Key)
              </label>
              {maskedKey && (
                <span className="text-[11px] text-[var(--aurora-fg4)]">
                  已有安全密匙：{maskedKey}
                </span>
              )}
            </div>
            <div className="relative flex items-center">
              <input
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={maskedKey ? "保持掩码不填则不更改现有密钥" : "sk-..."}
                className="w-full text-xs sm:text-sm px-3.5 py-2.5 pr-20 rounded-xl border focus:outline-none transition-[border-color,box-shadow] duration-150 font-mono"
                style={{
                  background: "var(--aurora-bg)",
                  borderColor: "var(--aurora-border)",
                  color: "var(--aurora-fg1)",
                }}
              />
              <div className="absolute right-2 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setShowKey(!showKey)}
                  className="min-w-[32px] min-h-[32px] inline-flex items-center justify-center text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)] cursor-pointer"
                  aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                >
                  <Icon name="eye" size={14} />
                </button>
                {apiKey && (
                  <button
                    type="button"
                    onClick={() => setApiKey("")}
                    className="min-w-[32px] min-h-[32px] inline-flex items-center justify-center text-[var(--aurora-fg4)] hover:text-[var(--aurora-danger)] cursor-pointer"
                    aria-label="清空密钥"
                  >
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
            </div>
            <p className="text-[11px] text-[var(--aurora-fg4)] mt-1">
              本地私有化（如 Ollama）若无鉴权可填写任意字符（如 ollama）；云端密钥将脱敏保护。
            </p>
          </div>
        </div>

        {/* Model Selection */}
        <div className="pt-2 border-t border-[var(--aurora-border)] space-y-4">
          <SectionLabel>模型调度策略 (Model Routing)</SectionLabel>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Primary Model */}
            <div>
              <label className="block text-xs font-semibold text-[var(--aurora-fg2)] mb-1.5">
                主交互模型 (Primary Model)
              </label>
              <input
                type="text"
                value={primaryModel}
                onChange={(e) => setPrimaryModel(e.target.value)}
                placeholder="例如 deepseek-chat 或 glm-5.3"
                className="w-full text-xs sm:text-sm px-3.5 py-2.5 rounded-xl border focus:outline-none transition-[border-color,box-shadow] duration-150 font-mono"
                style={{
                  background: "var(--aurora-bg)",
                  borderColor: "var(--aurora-border)",
                  color: "var(--aurora-fg1)",
                }}
              />
              <div className="flex flex-wrap gap-1.5 mt-2">
                {currentPreset?.models?.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setPrimaryModel(m)}
                    className="text-[10px] px-2 py-0.5 rounded-md border hover:text-[var(--aurora-fg1)] cursor-pointer transition-[background-color,border-color,color] duration-150"
                    style={{
                      background: primaryModel === m ? "var(--aurora-nav-active-bg)" : "transparent",
                      borderColor: primaryModel === m ? "var(--aurora-border-strong)" : "var(--aurora-border)",
                      color: primaryModel === m ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                      fontWeight: primaryModel === m ? 600 : 400,
                    }}
                  >
                    {m}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-[var(--aurora-fg4)] mt-1">
                日常即时问答、代码解释、深度推理优先使用该模型。
              </p>
            </div>

            {/* Background Model */}
            <div>
              <label className="block text-xs font-semibold text-[var(--aurora-fg2)] mb-1.5">
                后台快速模型 (Background Model)
              </label>
              <input
                type="text"
                value={backgroundModel}
                onChange={(e) => setBackgroundModel(e.target.value)}
                placeholder="例如 deepseek-v4.1-flash 或通义千问极速版"
                className="w-full text-xs sm:text-sm px-3.5 py-2.5 rounded-xl border focus:outline-none transition-[border-color,box-shadow] duration-150 font-mono"
                style={{
                  background: "var(--aurora-bg)",
                  borderColor: "var(--aurora-border)",
                  color: "var(--aurora-fg1)",
                }}
              />
              <p className="text-[11px] text-[var(--aurora-fg4)] mt-1">
                用于晨间简报、晚间梦境提炼、文档分类等后台批处理任务，推荐选用高并发、低延迟的轻量模型。
              </p>
            </div>

            {/* Fallback Model */}
            <div className="md:col-span-2">
              <label className="block text-xs font-semibold text-[var(--aurora-fg2)] mb-1.5">
                备用容灾模型 (Fallback Model, 可选)
              </label>
              <input
                type="text"
                value={fallbackModel}
                onChange={(e) => setFallbackModel(e.target.value)}
                placeholder="例如 deepseek-reasoner 或 qwen-max"
                className="w-full text-xs sm:text-sm px-3.5 py-2.5 rounded-xl border focus:outline-none transition-[border-color,box-shadow] duration-150 font-mono"
                style={{
                  background: "var(--aurora-bg)",
                  borderColor: "var(--aurora-border)",
                  color: "var(--aurora-fg1)",
                }}
              />
              <p className="text-[11px] text-[var(--aurora-fg4)] mt-1">
                当主模型发生超时或触发 429 限流时自动无缝兜底重试。
              </p>
            </div>
          </div>
        </div>

        {/* Hyperparameters */}
        <div className="pt-2 border-t border-[var(--aurora-border)] space-y-4">
          <SectionLabel>超参数微调 (Hyperparameters)</SectionLabel>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Temperature */}
            <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)]">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[var(--aurora-fg2)]">
                  采样温度 (Temperature)
                </span>
                <span className="text-xs font-mono font-bold text-[var(--aurora-fg1)]">
                  {temperature}
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="1.5"
                step="0.05"
                value={temperature}
                onChange={(e) => setTemperature(parseFloat(e.target.value))}
                className="w-full accent-[var(--aurora-send-bg)] cursor-pointer"
              />
              <div className="flex justify-between text-[10px] text-[var(--aurora-fg4)] mt-1">
                <span>0.0 (严谨精准)</span>
                <span>0.7 (通用平衡)</span>
                <span>1.5 (发散创意)</span>
              </div>
            </div>

            {/* Max Tokens */}
            <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-bg)]">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[var(--aurora-fg2)]">
                  最大回复长度 (Max Tokens)
                </span>
                <span className="text-xs font-mono font-bold text-[var(--aurora-fg1)]">
                  {maxTokens}
                </span>
              </div>
              <input
                type="range"
                min="1024"
                max="16384"
                step="512"
                value={maxTokens}
                onChange={(e) => setMaxTokens(parseInt(e.target.value, 10))}
                className="w-full accent-[var(--aurora-send-bg)] cursor-pointer"
              />
              <div className="flex justify-between text-[10px] text-[var(--aurora-fg4)] mt-1">
                <span>1024</span>
                <span>4096 (推荐)</span>
                <span>16384</span>
              </div>
            </div>
          </div>
        </div>

        {/* Connectivity Ping Test Card */}
        <div className="pt-2 border-t border-[var(--aurora-border)]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
            <div>
              <div className="text-xs font-semibold text-[var(--aurora-fg1)]">
                连通性实时检测与测速
              </div>
              <p className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">
                直接向当前配置的目标模型发送一次轻量级请求，测试网络时延与 API 鉴权。
              </p>
            </div>
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={testing}
              className="px-4 py-2 rounded-xl text-xs font-medium cursor-pointer transition-[background-color,border-color,color,transform] duration-150 flex items-center justify-center gap-1.5 active:scale-95"
              style={{
                background: testing ? "var(--aurora-chip)" : "var(--aurora-nav-active-bg)",
                color: testing ? "var(--aurora-fg4)" : "var(--aurora-fg1)",
                border: "1px solid var(--aurora-border-strong)",
                cursor: testing ? "not-allowed" : "pointer",
              }}
            >
              <Icon name="activity" size={14} />
              <span>{testing ? "正在测速..." : "测试连通性"}</span>
            </button>
          </div>

          {/* Test Result Feedback */}
          {testResult && (
            <div
              className="p-3.5 rounded-xl border text-xs leading-relaxed space-y-1.5"
              style={{
                background: testResult.success ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
                borderColor: testResult.success
                  ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                  : "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
              }}
            >
              <div className="flex items-center justify-between font-semibold">
                <span className={testResult.success ? "text-[var(--aurora-success)]" : "text-[var(--aurora-danger)]"}>
                  {testResult.success ? "模型握手成功 (Connection Verified)" : "连通性测试未通过"}
                </span>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg2)]">
                  耗时: {testResult.latency_ms} ms
                </span>
              </div>
              {testResult.reply && (
                <div className="text-[11px] text-[var(--aurora-fg2)] font-mono bg-[var(--aurora-surface-mute)] p-2 rounded">
                  模型返回样例：{testResult.reply}
                </div>
              )}
              {testResult.success && !enabled && (
                <div className="text-[11px] text-[var(--aurora-warn)]">
                  当前未启用：这份配置还不会用于提问和后台整理。打开上方的开关并保存后才生效。
                </div>
              )}
            </div>
          )}

          {testError && (
            <div className="p-3 rounded-xl border border-[color-mix(in_srgb,var(--aurora-danger)_28%,transparent)] bg-[var(--aurora-danger-soft)] text-xs text-[var(--aurora-danger)] mt-2">
              {testError}
            </div>
          )}
        </div>
      </Glass>
      </>
      )}

      {/* Save Action Bar & System Defaults Reference */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-2">
        {systemDefault && (
          <div className="text-[11px] text-[var(--aurora-fg4)] flex items-center gap-1.5">
            <Icon name="brain" size={13} />
            <span>系统全局兜底底座：</span>
            <code className="px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] font-mono text-[10px]">
              {systemDefault.model} ({systemDefault.provider})
            </code>
          </div>
        )}

        <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
          {saveSuccess && (
            <span className="text-xs text-[var(--aurora-success)] font-medium flex items-center gap-1 memento-fade-in">
              <Icon name="check" size={14} />
              大模型配置已生效
            </span>
          )}
          <Btn
            variant="primary"
            onClick={handleSave}
            disabled={saving}
            className="w-full sm:w-auto px-6 py-2.5 rounded-xl font-medium cursor-pointer"
            style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
          >
            {saving ? "正在应用..." : "保存大模型配置"}
          </Btn>
        </div>
      </div>

      {/* 记忆检索增强：重排 (Rerank) 与语义向量 (Embedding) */}
      <RetrievalSettingsCard />

      {/* AI 原生工具订阅与配额实时监控 */}
      <AgentQuotaCard />

      {/* Gemini CLI 独立通道密钥 */}
      <GeminiCliKeyCard />

      {/* Claude Code 运行时的上下文压缩 */}
      <AgentRunSettingsCard />
    </div>
  );
}
