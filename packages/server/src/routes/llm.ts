// /api/profile/llm: user-level custom LLM, rerank & embedding configuration, presets, agent settings & connectivity test.
import { createHash } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";

import { record } from "../audit";
import { currentUser, invalidateUserCache, verifyCollectorToken } from "../auth/current-user";
import { cacheDeletePrefixes } from "../cache";
import { hybridRankPrefix, semanticPrefix } from "../services/cache-keys";
import { auditRequest, type AppEnv } from "../context";
import { withoutNul, type Db } from "../db/client";
import { documents, machines, users } from "../db/pulled/schema";
import { HttpError, parseJsonObject } from "../http";
import { getSystemDefaultLlmInfo } from "../services/ai-provider";
import { embedPendingDocuments, embedTexts, isEmbeddingConfigured, markUserCustomEmbedding } from "../services/embedding";
import { isExplicitlyAllowedModelHost, modelEndpointViolation } from "../services/enterprise-policy";
import {
  callLocalAgentBridgeChat,
  inspectUserBridgeStatus,
  normalizeBridgeAgentList,
  resolveAgentBridgeConfig,
} from "../services/local-agent-bridge";
import { isSameOrigin, verifyPublicUrl } from "../services/public-address";
import {
  attachRerankUser,
  isLocalAgentRerankUrl,
  isRerankConfigured,
  LOCAL_AGENT_RERANK_URL,
  markUserCustomRerank,
  rerankPassages,
  resolveRerankApiKey,
  resolveRerankEndpoint,
} from "../services/rerank";
import { isStandaloneMode, safeFetch, SsrfBlockedError, summarizeUpstreamStatus } from "../services/safe-fetch";
import { maskSecret, revealLlmSettings, sealLlmSettings } from "../services/secret-box";
import { wsManager } from "../services/ws-manager";
import { matchesEtag } from "../utils/common";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";
import { enqueueCommand } from "./devices";

export const llmRoutes = new Hono<AppEnv>();

export const PRESETS = [
  {
    id: "anthropic",
    name: "Anthropic 官方 (Claude Opus 5.5 / Sonnet 5.5)",
    icon: "sparkles",
    base_url: "https://api.anthropic.com/v1",
    models: [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-fable-5-1",
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-3-7-sonnet-20250219",
      "claude-3-5-sonnet-20241022",
      "claude-3-5-haiku-20241022",
    ],
    default_model: "claude-opus-5-5",
    default_background_model: "claude-sonnet-5-5",
    help_url: "https://console.anthropic.com",
  },
  {
    id: "volcengine",
    name: "火山方舟 (Volcengine Ark)",
    icon: "sparkles",
    base_url: "https://ark.cn-beijing.volces.com/api/coding/v3",
    models: ["glm-5.3", "glm-5.2", "deepseek-v4.1-flash", "ep-2025..."],
    default_model: "glm-5.3",
    default_background_model: "deepseek-v4.1-flash",
    help_url: "https://www.volcengine.com/product/ark",
  },
  {
    id: "deepseek",
    name: "DeepSeek 官方开放平台",
    icon: "zap",
    base_url: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
    default_model: "deepseek-chat",
    default_background_model: "deepseek-chat",
    help_url: "https://platform.deepseek.com",
  },
  {
    id: "dashscope",
    name: "阿里百炼 (DashScope / 通义千问)",
    icon: "cloud",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-max", "qwen-plus", "qwen-turbo"],
    default_model: "qwen-plus",
    default_background_model: "qwen-turbo",
    help_url: "https://bailian.console.aliyun.com",
  },
  {
    id: "siliconflow",
    name: "硅基流动 (SiliconFlow)",
    icon: "cpu",
    base_url: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-72B-Instruct", "deepseek-ai/DeepSeek-R1"],
    default_model: "deepseek-ai/DeepSeek-V3",
    default_background_model: "deepseek-ai/DeepSeek-V3",
    help_url: "https://siliconflow.cn",
  },
  {
    id: "openai",
    name: "OpenAI 官方",
    icon: "bot",
    base_url: "https://api.openai.com/v1",
    models: ["gpt-4o", "gpt-4o-mini", "o3-mini"],
    default_model: "gpt-4o",
    default_background_model: "gpt-4o-mini",
    help_url: "https://platform.openai.com",
  },
  {
    id: "ollama",
    name: "Ollama / 本地私有化模型",
    icon: "terminal",
    base_url: "http://localhost:11434/v1",
    models: ["qwen2.5-coder", "deepseek-r1", "llama3.3"],
    default_model: "qwen2.5-coder",
    default_background_model: "qwen2.5-coder",
    help_url: "https://ollama.com",
  },
  {
    id: "custom",
    name: "自定义 OpenAI 兼容接口",
    icon: "settings",
    base_url: "",
    models: [],
    default_model: "",
    default_background_model: "",
    help_url: "",
  },
];

export const RERANK_PRESETS = [
  {
    id: "local_agent",
    name: "本机 Agent 智能重排（免 API Key）",
    api_url: LOCAL_AGENT_RERANK_URL,
    models: ["auto"],
    default_model: "auto",
    no_key_required: true,
    help_url: "",
  },
  {
    id: "siliconflow",
    name: "硅基流动 (SiliconFlow)",
    api_url: "https://api.siliconflow.cn/v1/rerank",
    models: ["BAAI/bge-reranker-v2-m3", "Qwen/Qwen3-Reranker-8B", "Qwen/Qwen3-Reranker-4B", "netease-youdao/bce-reranker-base_v1"],
    default_model: "BAAI/bge-reranker-v2-m3",
    no_key_required: false,
    help_url: "https://siliconflow.cn",
  },
  {
    id: "jina",
    name: "Jina AI",
    api_url: "https://api.jina.ai/v1/rerank",
    models: ["jina-reranker-v2-base-multilingual", "jina-reranker-v3"],
    default_model: "jina-reranker-v2-base-multilingual",
    no_key_required: false,
    help_url: "https://jina.ai/reranker",
  },
  {
    id: "cohere",
    name: "Cohere",
    api_url: "https://api.cohere.com/v2/rerank",
    models: ["rerank-v3.5", "rerank-multilingual-v3.0"],
    default_model: "rerank-v3.5",
    no_key_required: false,
    help_url: "https://dashboard.cohere.com",
  },
  {
    id: "local",
    name: "本地私有化 (vLLM / Xinference / Infinity)",
    api_url: "http://127.0.0.1:8003/v1/rerank",
    models: ["BAAI/bge-reranker-v2-m3", "Qwen/Qwen3-Reranker-0.6B"],
    default_model: "BAAI/bge-reranker-v2-m3",
    no_key_required: true,
    help_url: "",
  },
  {
    id: "custom",
    name: "自定义兼容接口",
    api_url: "",
    models: [],
    default_model: "",
    no_key_required: false,
    help_url: "",
  },
];

export const EMBEDDING_PRESETS = [
  {
    id: "siliconflow",
    name: "硅基流动 (SiliconFlow)",
    api_mode: "openai" as const,
    api_url: "https://api.siliconflow.cn/v1",
    models: ["BAAI/bge-m3", "Qwen/Qwen3-Embedding-0.6B"],
    default_model: "BAAI/bge-m3",
    no_key_required: false,
    help_url: "https://siliconflow.cn",
  },
  {
    id: "dashscope",
    name: "阿里百炼 (DashScope)",
    api_mode: "openai" as const,
    api_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["text-embedding-v4", "text-embedding-v3"],
    default_model: "text-embedding-v4",
    no_key_required: false,
    help_url: "https://bailian.console.aliyun.com",
  },
  {
    id: "openai",
    name: "OpenAI 官方",
    api_mode: "openai" as const,
    api_url: "https://api.openai.com/v1",
    models: ["text-embedding-3-small", "text-embedding-3-large"],
    default_model: "text-embedding-3-small",
    no_key_required: false,
    help_url: "https://platform.openai.com",
  },
  {
    id: "ollama",
    name: "本地 Ollama (OpenAI 兼容)",
    api_mode: "openai" as const,
    api_url: "http://127.0.0.1:11434/v1",
    models: ["bge-m3", "snowflake-arctic-embed2"],
    default_model: "bge-m3",
    no_key_required: true,
    help_url: "https://ollama.com",
  },
  {
    id: "local",
    name: "本地 Memento 向量服务 (/embed)",
    api_mode: "local" as const,
    api_url: "http://127.0.0.1:8002",
    models: ["BAAI/bge-m3"],
    default_model: "BAAI/bge-m3",
    no_key_required: true,
    help_url: "",
  },
  {
    id: "custom",
    name: "自定义 OpenAI 兼容接口",
    api_mode: "openai" as const,
    api_url: "",
    models: [],
    default_model: "",
    no_key_required: false,
    help_url: "",
  },
];

function maskKey(key: string | null | undefined): string {
  if (!key) return "";
  const k = key.trim();
  if (k.length <= 8) return "******";
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

function mementoClientFlag(llmSettings: unknown): boolean {
  if (!llmSettings || typeof llmSettings !== "object" || Array.isArray(llmSettings)) return true;
  const agent = (llmSettings as Record<string, unknown>).agent;
  return !(agent && typeof agent === "object" && (agent as Record<string, unknown>).claude_memento_client === false);
}

llmRoutes.get("/", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const rawKey = String(saved.api_key ?? "");
  const rawFbKey = String(saved.fallback_api_key ?? "");
  const primary = String(saved.primary_model || saved.model || "");
  const sysDef = getSystemDefaultLlmInfo(settings);
  const bridgeStatus = await inspectUserBridgeStatus(c.var.deps, user, { includeInteractiveAgents: true }).catch(() => ({
    ...resolveAgentBridgeConfig(user, settings),
    online_devices: 0,
    active_target: null,
    candidates: [],
  }));

  const settingsData = {
    custom_enabled: Boolean(saved.custom_enabled ?? false),
    provider: String(saved.provider ?? "custom"),
    base_url: String(saved.base_url ?? ""),
    api_key_masked: maskKey(rawKey),
    has_api_key: Boolean(rawKey),
    model: primary,
    primary_model: primary,
    background_model: String(saved.background_model ?? ""),
    temperature: typeof saved.temperature === "number" ? saved.temperature : 0.7,
    max_tokens: typeof saved.max_tokens === "number" ? saved.max_tokens : 4096,
    fallback_enabled: Boolean(saved.fallback_enabled ?? false),
    fallback_base_url: String(saved.fallback_base_url ?? ""),
    fallback_api_key_masked: maskKey(rawFbKey),
    has_fallback_api_key: Boolean(rawFbKey),
    fallback_model: String(saved.fallback_model ?? ""),
    agent_bridge: {
      enabled: bridgeStatus.enabled,
      min_quota_percent: bridgeStatus.min_quota_percent,
      preferred_agents: bridgeStatus.preferred_agents,
      device_id: bridgeStatus.device_id,
    },
  };

  return c.json({
    status: "ok",
    settings: settingsData,
    ...settingsData,
    agent_bridge_status: bridgeStatus,
    system_default: sysDef,
    system_defaults: sysDef,
    presets: PRESETS,
  });
});

llmRoutes.put("/", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);

  const temperature = body.temperature === undefined ? 0.7 : Number(body.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new HttpError(422, [{ type: "greater_than_equal", loc: ["body", "temperature"], msg: "temperature must be between 0.0 and 2.0", input: body.temperature }]);
  }
  const maxTokens = body.max_tokens === undefined ? 4096 : Number(body.max_tokens);
  if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 65536) {
    throw new HttpError(422, [{ type: "greater_than_equal", loc: ["body", "max_tokens"], msg: "max_tokens must be between 256 and 65536", input: body.max_tokens }]);
  }

  const existing = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const data: Record<string, unknown> = {
    custom_enabled: Boolean(body.custom_enabled ?? false),
    provider: String(body.provider ?? "custom"),
    base_url: String(body.base_url ?? ""),
    api_key: String(body.api_key ?? ""),
    model: String(body.model ?? ""),
    primary_model: String(body.primary_model ?? ""),
    background_model: String(body.background_model ?? ""),
    temperature,
    max_tokens: maxTokens,
    fallback_enabled: Boolean(body.fallback_enabled ?? false),
    fallback_base_url: String(body.fallback_base_url ?? ""),
    fallback_api_key: String(body.fallback_api_key ?? ""),
    fallback_model: String(body.fallback_model ?? ""),
  };
  if (existing.agent && typeof existing.agent === "object" && !Array.isArray(existing.agent)) {
    data.agent = existing.agent;
  }
  if (existing.rerank && typeof existing.rerank === "object" && !Array.isArray(existing.rerank)) {
    data.rerank = existing.rerank;
  }
  if (existing.embedding && typeof existing.embedding === "object" && !Array.isArray(existing.embedding)) {
    data.embedding = existing.embedding;
  }
  if (existing.gemini_cli && typeof existing.gemini_cli === "object" && !Array.isArray(existing.gemini_cli)) {
    data.gemini_cli = existing.gemini_cli;
  }
  if (body.agent_bridge && typeof body.agent_bridge === "object" && !Array.isArray(body.agent_bridge)) {
    const ab = body.agent_bridge as Record<string, unknown>;
    const prevAb = resolveAgentBridgeConfig(user, settings);
    const minRaw = ab.min_quota_percent === undefined ? prevAb.min_quota_percent : Number(ab.min_quota_percent);
    const minQuota = Number.isFinite(minRaw) ? Math.max(5, Math.min(80, Math.round(minRaw))) : prevAb.min_quota_percent;
    data.agent_bridge = {
      enabled: ab.enabled === undefined ? prevAb.enabled : Boolean(ab.enabled),
      min_quota_percent: minQuota,
      preferred_agents: ab.preferred_agents === undefined ? prevAb.preferred_agents : normalizeBridgeAgentList(ab.preferred_agents),
      device_id:
        ab.device_id === undefined
          ? prevAb.device_id
          : typeof ab.device_id === "string" && ab.device_id.trim()
            ? ab.device_id.trim()
            : null,
    };
  } else if (existing.agent_bridge && typeof existing.agent_bridge === "object" && !Array.isArray(existing.agent_bridge)) {
    data.agent_bridge = existing.agent_bridge;
  }

  if (!data.model && data.primary_model) data.model = data.primary_model;
  else if (!data.primary_model && data.model) data.primary_model = data.model;

  const incomingKey = String(data.api_key).trim();
  if ((incomingKey && incomingKey.includes("****")) || (!incomingKey && !data.custom_enabled)) {
    data.api_key = String(existing.api_key ?? "");
  }
  const incomingFb = String(data.fallback_api_key).trim();
  if (incomingFb && incomingFb.includes("****")) {
    data.fallback_api_key = String(existing.fallback_api_key ?? "");
  }

  if (data.base_url) data.base_url = String(data.base_url).trim().replace(/\/+$/, "");
  if (data.fallback_base_url) data.fallback_base_url = String(data.fallback_base_url).trim().replace(/\/+$/, "");

  const policyErr = modelEndpointViolation(data, settings);
  if (policyErr) throw new HttpError(403, policyErr);

  const standaloneMode = isStandaloneMode(settings);
  if (!standaloneMode) {
    const sysDef = getSystemDefaultLlmInfo(settings);
    const baseUrlStr = String(data.base_url ?? "");
    const existingBase = String(existing.base_url ?? "").trim().replace(/\/+$/, "");
    if (
      baseUrlStr &&
      !isSameOrigin(baseUrlStr, sysDef.base_url) &&
      !isExplicitlyAllowedModelHost(baseUrlStr, settings) &&
      (Boolean(data.custom_enabled) || baseUrlStr !== existingBase)
    ) {
      const checked = await verifyPublicUrl(baseUrlStr);
      if (!checked.ok) {
        throw new HttpError(403, `模型接口地址被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`);
      }
    }
    const fbUrlStr = String(data.fallback_base_url ?? "");
    const existingFb = String(existing.fallback_base_url ?? "").trim().replace(/\/+$/, "");
    if (
      fbUrlStr &&
      !isSameOrigin(fbUrlStr, sysDef.base_url) &&
      !isExplicitlyAllowedModelHost(fbUrlStr, settings) &&
      (Boolean(data.fallback_enabled) || fbUrlStr !== existingFb)
    ) {
      const checked = await verifyPublicUrl(fbUrlStr);
      if (!checked.ok) {
        throw new HttpError(403, `备用模型接口地址被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`);
      }
    }
  }

  await db.update(users).set({ llmSettings: withoutNul(sealLlmSettings(data, settings)) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  await record(db, user, "llm_settings.update", auditRequest(c), {
    detail: { base_url: data.base_url || "", fallback_base_url: data.fallback_base_url || "", custom_enabled: Boolean(data.custom_enabled) },
  });

  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k !== "api_key" && k !== "fallback_api_key" && k !== "gemini_cli") rest[k] = v;
  }
  const settingsResp = {
    ...rest,
    api_key_masked: maskKey(String(data.api_key ?? "")),
    has_api_key: Boolean(data.api_key),
    fallback_api_key_masked: maskKey(String(data.fallback_api_key ?? "")),
    has_fallback_api_key: Boolean(data.fallback_api_key),
  };

  return c.json({
    status: "ok",
    message: "大模型配置已更新并即时生效",
    settings: settingsResp,
    ...settingsResp,
  });
});

llmRoutes.get("/agent", async (c) => {
  const user = await currentUser(c);
  return c.json({ claude_memento_client: mementoClientFlag(user.llmSettings) });
});

llmRoutes.put("/agent", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  if (body.claude_memento_client === null || body.claude_memento_client === undefined) {
    throw new HttpError(422, "没有要修改的设置");
  }
  if (typeof body.claude_memento_client !== "boolean") {
    throw new HttpError(422, [{ type: "bool_parsing", loc: ["body", "claude_memento_client"], msg: "Input should be a valid boolean", input: body.claude_memento_client }]);
  }
  const data = { ...((user.llmSettings as Record<string, unknown>) ?? {}) };
  const agent = data.agent && typeof data.agent === "object" && !Array.isArray(data.agent) ? { ...(data.agent as Record<string, unknown>) } : {};
  agent.claude_memento_client = body.claude_memento_client;
  delete agent.claude_resume_mode;
  delete agent.claude_auto_compact_window;
  data.agent = agent;
  await db.update(users).set({ llmSettings: withoutNul(data) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  return c.json({ claude_memento_client: mementoClientFlag(data) });
});

llmRoutes.post("/test-agent-bridge", async (c) => {
  const user = await currentUser(c);
  const body = await parseJsonObject(c).catch(() => ({} as Record<string, unknown>));
  const overrideCfg =
    body.agent_bridge && typeof body.agent_bridge === "object" && !Array.isArray(body.agent_bridge)
      ? {
          enabled: true,
          min_quota_percent: Number.isFinite(Number((body.agent_bridge as Record<string, unknown>).min_quota_percent))
            ? Math.max(5, Math.min(80, Math.round(Number((body.agent_bridge as Record<string, unknown>).min_quota_percent))))
            : undefined,
          preferred_agents: Array.isArray((body.agent_bridge as Record<string, unknown>).preferred_agents)
            ? normalizeBridgeAgentList((body.agent_bridge as Record<string, unknown>).preferred_agents)
            : undefined,
        }
      : { enabled: true };

  const start = performance.now();
  const res = await callLocalAgentBridgeChat(
    c.var.deps,
    user,
    [{ role: "user", content: "请只回复四个汉字：本机连通，不要输出任何多余内容。" }],
    {
      background: true,
      timeoutSec: 30,
      overrideConfig: overrideCfg,
    },
  );
  const latencyMs = Math.floor(performance.now() - start);
  if (!res) {
    const status = await inspectUserBridgeStatus(c.var.deps, user).catch(() => null);
    const reason =
      !status || status.online_devices === 0
        ? "当前没有在线设备，请先打开一台安装了 Memento 桌面端的电脑"
        : !status.candidates.length
          ? "在线设备上暂未检测到已登录的 Antigravity / Codex / Claude Code / Gemini CLI"
          : "可用 Agent 额度低于保护阈值或执行超时，请检查设备额度状态";
    return c.json({ ok: false, success: false, latency_ms: latencyMs, error: reason });
  }
  return c.json({
    ok: true,
    success: true,
    latency_ms: res.latencyMs || latencyMs,
    agent: res.agent,
    model: res.model,
    device_name: res.deviceName,
    reply: res.text.slice(0, 120),
  });
});

llmRoutes.post("/test", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const sysDef = getSystemDefaultLlmInfo(settings);

  const reqBaseUrl = String(body.base_url ?? "").trim().replace(/\/+$/, "");
  const savedBaseUrl = String(saved.base_url ?? "").trim().replace(/\/+$/, "");
  let baseUrl = reqBaseUrl;
  let apiKey = String(body.api_key ?? "").trim();
  let model = String(body.primary_model || body.model || "").trim();

  const usedSystemDefault = !reqBaseUrl && !savedBaseUrl && Boolean(sysDef.base_url);
  if (!baseUrl) baseUrl = savedBaseUrl || sysDef.base_url;
  if (!model) model = String(saved.primary_model || saved.model || "").trim() || sysDef.model;
  if (!apiKey || apiKey.includes("****")) apiKey = String(saved.api_key ?? "").trim();
  if (!apiKey && baseUrl === sysDef.base_url) apiKey = settings.aiApiKey;

  const policyErr = modelEndpointViolation({ base_url: baseUrl }, settings);
  if (policyErr) return c.json({ ok: false, success: false, error: policyErr, latency_ms: 0 });
  if (!baseUrl) return c.json({ ok: false, success: false, error: "未指定 API Base URL，请填写端点地址或选择上方服务商预设", latency_ms: 0 });
  if (!model) return c.json({ ok: false, success: false, error: "未指定模型名称，请填写或选择测试的模型", latency_ms: 0 });

  // Only allow private/loopback/metadata targets when the URL's exact hostname matches MEMENTO_ALLOWED_MODEL_HOSTS
  // (or system default / embedded standalone).
  const allowPrivate = isExplicitlyAllowedModelHost(baseUrl, settings) || usedSystemDefault || isStandaloneMode(settings);
  if (!allowPrivate) {
    const checked = await verifyPublicUrl(baseUrl);
    if (!checked.ok) {
      return c.json({
        ok: false,
        success: false,
        error: `目标端点被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`,
        latency_ms: 0,
      });
    }
  }

  const start = performance.now();
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey && apiKey !== "no-key-required") headers.Authorization = `Bearer ${apiKey}`;
    const resp = await safeFetch(
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "请只回复五个汉字：'大模型连通'，不要输出任何多余内容。" }],
          temperature: 0.1,
          max_tokens: 50,
        }),
        signal: AbortSignal.timeout(15_000),
      },
      { allowPrivate },
    );
    const latencyMs = Math.floor(performance.now() - start);
    if (resp.status !== 200) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("llm.top.L472", diagErr); });
      return c.json({
        ok: false,
        success: false,
        status_code: resp.status,
        error: `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`,
        latency_ms: latencyMs,
      });
    }
    const data = (await resp.json()) as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
    const msg = data.choices?.[0]?.message;
    const reply = (msg?.content || msg?.reasoning_content || "").trim();
    return c.json({ ok: true, success: true, latency_ms: latencyMs, model, reply: reply || "连通正常（模型握手成功）" });
  } catch (e) {
    const latencyMs = Math.floor(performance.now() - start);
    if (e instanceof SsrfBlockedError) {
      return c.json({
        ok: false,
        success: false,
        error: `${e.message}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`,
        latency_ms: latencyMs,
      });
    }
    if ((e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError") {
      return c.json({ ok: false, success: false, error: "请求超时（超过 15 秒）。请检查 Base URL 是否可访问或服务商网络状态。", latency_ms: latencyMs });
    }
    return c.json({ ok: false, success: false, error: `连接目标模型服务失败 (${(e as Error)?.name || "Error"})`, latency_ms: latencyMs });
  }
});

function objRec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function formatRetrievalResponse(saved: Record<string, unknown>, settings: AppEnv["Variables"]["deps"]["settings"]) {
  const rr = objRec(saved.rerank);
  const emb = objRec(saved.embedding);
  const rrKey = String(rr.api_key ?? "");
  const embKey = String(emb.api_key ?? "");
  const standaloneMode = isStandaloneMode(settings);
  const sysEmbConfigured =
    isEmbeddingConfigured(settings) &&
    (settings.embeddingProvider === "local" ||
      Boolean(settings.embeddingApiKey || /localhost|127\.0\.0\.1|host\.docker\.internal/i.test(settings.embeddingApiUrl)));

  return {
    status: "ok",
    rerank: {
      enabled: Boolean(rr.enabled ?? false),
      provider: String(rr.provider || "siliconflow"),
      api_url: String(rr.api_url ?? ""),
      api_key_masked: maskKey(rrKey),
      has_api_key: Boolean(rrKey),
      model: String(rr.model || settings.rerankModel || "BAAI/bge-reranker-v2-m3"),
      timeout_ms: typeof rr.timeout_ms === "number" ? rr.timeout_ms : settings.rerankTimeoutMs,
      candidates: typeof rr.candidates === "number" ? rr.candidates : settings.rerankCandidates,
    },
    embedding: {
      enabled: Boolean(emb.enabled ?? false),
      provider: String(emb.provider || "siliconflow"),
      api_mode: String(emb.api_mode || "openai") === "local" ? "local" : "openai",
      api_url: String(emb.api_url ?? ""),
      api_key_masked: maskKey(embKey),
      has_api_key: Boolean(embKey),
      model: String(emb.model || "BAAI/bge-m3"),
    },
    system_default: {
      rerank_enabled: isRerankConfigured(settings),
      rerank_model: settings.rerankModel,
      rerank_configured: isRerankConfigured(settings),
      embedding_configured: sysEmbConfigured,
      embedding_provider: sysEmbConfigured ? settings.embeddingProvider : "none",
      embedding_model: sysEmbConfigured ? settings.embeddingModel : "",
      embedding_dim: settings.embeddingDim,
      standalone_mode: standaloneMode,
    },
    rerank_presets: RERANK_PRESETS,
    embedding_presets: EMBEDDING_PRESETS,
  };
}

llmRoutes.get("/retrieval", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  return c.json(formatRetrievalResponse(saved, settings));
});

llmRoutes.put("/retrieval", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const existing = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const prevRr = objRec(existing.rerank);
  const prevEmb = objRec(existing.embedding);
  const nextData: Record<string, unknown> = { ...existing };

  if (body.rerank && typeof body.rerank === "object" && !Array.isArray(body.rerank)) {
    const inp = body.rerank as Record<string, unknown>;
    const timeoutMs = inp.timeout_ms === undefined ? (typeof prevRr.timeout_ms === "number" ? prevRr.timeout_ms : 3000) : Number(inp.timeout_ms);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
      throw new HttpError(422, [{ type: "greater_than_equal", loc: ["body", "rerank", "timeout_ms"], msg: "timeout_ms must be 500..30000", input: inp.timeout_ms }]);
    }
    const candidates = inp.candidates === undefined ? (typeof prevRr.candidates === "number" ? prevRr.candidates : 40) : Number(inp.candidates);
    if (!Number.isInteger(candidates) || candidates < 5 || candidates > 100) {
      throw new HttpError(422, [{ type: "greater_than_equal", loc: ["body", "rerank", "candidates"], msg: "candidates must be 5..100", input: inp.candidates }]);
    }
    const enabled = Boolean(inp.enabled ?? false);
    const provider = String(inp.provider || "custom").trim();
    const isLocalAgentRr = provider === "local_agent" || isLocalAgentRerankUrl(String(inp.api_url ?? ""));
    const apiUrl = isLocalAgentRr ? LOCAL_AGENT_RERANK_URL : String(inp.api_url ?? "").trim().replace(/\/+$/, "");
    let apiKey = isLocalAgentRr ? "" : String(inp.api_key ?? "").trim();
    if (!isLocalAgentRr && ((apiKey && apiKey.includes("****")) || (!apiKey && !enabled))) {
      apiKey = String(prevRr.api_key ?? "");
    }
    if (!isLocalAgentRr) {
      const policyErr = modelEndpointViolation({ rerank_api_url: apiUrl }, settings);
      if (policyErr) throw new HttpError(403, policyErr);
      const standaloneMode = isStandaloneMode(settings);
      const rerankEndpoint = apiUrl ? resolveRerankEndpoint(apiUrl) : "";
      if (enabled && rerankEndpoint && !standaloneMode && !isExplicitlyAllowedModelHost(rerankEndpoint, settings)) {
        const checked = await verifyPublicUrl(rerankEndpoint);
        if (!checked.ok) {
          throw new HttpError(403, `重排接口地址被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`);
        }
      }
    }

    nextData.rerank = {
      enabled,
      provider: isLocalAgentRr ? "local_agent" : provider,
      api_url: apiUrl,
      api_key: apiKey,
      model: String(inp.model ?? "").trim() || (isLocalAgentRr ? "auto" : "BAAI/bge-reranker-v2-m3"),
      timeout_ms: timeoutMs,
      candidates,
    };
  }

  let kickEmbeddingSweep = false;
  if (body.embedding && typeof body.embedding === "object" && !Array.isArray(body.embedding)) {
    const inp = body.embedding as Record<string, unknown>;
    const enabled = Boolean(inp.enabled ?? false);
    const apiMode = String(inp.api_mode || "openai").trim().toLowerCase() === "local" ? "local" : "openai";
    const apiUrl = String(inp.api_url ?? "").trim().replace(/\/+$/, "");
    let apiKey = String(inp.api_key ?? "").trim();
    if ((apiKey && apiKey.includes("****")) || (!apiKey && !enabled)) {
      apiKey = String(prevEmb.api_key ?? "");
    }
    const policyErr = modelEndpointViolation({ embedding_api_url: apiUrl }, settings);
    if (policyErr) throw new HttpError(403, policyErr);
    const standaloneMode = isStandaloneMode(settings);
    if (enabled && apiUrl && !standaloneMode && !isExplicitlyAllowedModelHost(apiUrl, settings)) {
      const checked = await verifyPublicUrl(apiUrl);
      if (!checked.ok) {
        throw new HttpError(403, `向量接口地址被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`);
      }
    }

    nextData.embedding = {
      enabled,
      provider: String(inp.provider || "custom").trim(),
      api_mode: apiMode,
      api_url: apiUrl,
      api_key: apiKey,
      model: String(inp.model ?? "").trim() || "BAAI/bge-m3",
    };
    if (enabled && apiUrl) kickEmbeddingSweep = true;
  }

  await db.update(users).set({ llmSettings: withoutNul(sealLlmSettings(nextData, settings)) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  await record(db, user, "retrieval_settings.update", auditRequest(c), {
    detail: {
      rerank_enabled: Boolean(objRec(nextData.rerank).enabled),
      rerank_url: String(objRec(nextData.rerank).api_url ?? ""),
      embedding_enabled: Boolean(objRec(nextData.embedding).enabled),
      embedding_url: String(objRec(nextData.embedding).api_url ?? ""),
    },
  });
  await cacheDeletePrefixes(redis, [semanticPrefix(user.id), hybridRankPrefix(user.id)]).catch((diagErr) => {
    logServerDiag("llm.retrieval.cacheBust", diagErr);
  });

  if (kickEmbeddingSweep) {
    // Re-queue previously failed docs for this user and start vectorizing in background
    void (async () => {
      const mRows = await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, user.id));
      const mids = mRows.map((m) => m.id);
      if (mids.length) {
        await db
          .update(documents)
          .set({ embeddingStatus: "pending", embeddingNextAt: null })
          .where(and(inArray(documents.machineId, mids), eq(documents.embeddingStatus, "failed")));
      }
      await embedPendingDocuments(db, settings, 20, redis);
    })().catch((diagErr) => { logServerDiag("llm.top.L655", diagErr); });
  }

  return c.json({
    ...formatRetrievalResponse(nextData, settings),
    message: "检索增强配置已保存并即时生效",
  });
});

llmRoutes.post("/retrieval/test-rerank", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const prevRr = objRec(saved.rerank);

  const rawUrl = String(body.api_url ?? "").trim().replace(/\/+$/, "") || String(prevRr.api_url ?? "").trim();
  const isLocalAgentRr = isLocalAgentRerankUrl(rawUrl) || String(body.provider ?? prevRr.provider ?? "").trim() === "local_agent";
  const effectiveUrl = isLocalAgentRr ? LOCAL_AGENT_RERANK_URL : rawUrl;
  const model = String(body.model ?? "").trim() || String(prevRr.model ?? "").trim() || (isLocalAgentRr ? "auto" : settings.rerankModel);
  let apiKey = isLocalAgentRr ? "" : String(body.api_key ?? "").trim();
  if (!isLocalAgentRr && (!apiKey || apiKey.includes("****"))) apiKey = String(prevRr.api_key ?? "").trim();
  const rawTimeout = Number(body.timeout_ms ?? prevRr.timeout_ms ?? settings.rerankTimeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(500, Math.min(30_000, Math.trunc(rawTimeout))) : (isLocalAgentRr ? 12_000 : 5000);

  if (!effectiveUrl) {
    return c.json({ ok: false, success: false, error: "请先填写重排 API 地址或选择上方服务商预设", latency_ms: 0 });
  }
  const endpoint = resolveRerankEndpoint(effectiveUrl);
  if (!isLocalAgentRr) {
    const policyErr = modelEndpointViolation({ rerank_api_url: effectiveUrl }, settings);
    if (policyErr) return c.json({ ok: false, success: false, error: policyErr, latency_ms: 0 });

    const standaloneMode = isStandaloneMode(settings);
    if (!standaloneMode && !isExplicitlyAllowedModelHost(endpoint, settings)) {
      const checked = await verifyPublicUrl(endpoint);
      if (!checked.ok) {
        return c.json({
          ok: false,
          success: false,
          error: `目标端点被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`,
          latency_ms: 0,
        });
      }
    }
  }

  const testSettings = attachRerankUser(
    markUserCustomRerank({
      ...settings,
      rerankEnabled: true,
      rerankApiUrl: effectiveUrl,
      rerankApiKey: apiKey,
      rerankModel: model,
      rerankTimeoutMs: Math.max(timeoutMs, isLocalAgentRr ? 12_000 : 5000),
      rerankCandidates: 10,
    }),
    user,
  );
  const resolvedKey = resolveRerankApiKey(testSettings);
  const sampleItems = [
    { id: "noise", text: "今天下午三点在楼下咖啡厅喝了杯美式咖啡，天气非常晴朗。" },
    { id: "answer", text: "将 gitrepo 的 forceSyncGeneration 加一即可触发 Fleet 强制重同步部署。" },
  ];

  const start = performance.now();
  const res = await rerankPassages(
    attachRerankUser(markUserCustomRerank({ ...testSettings, rerankApiKey: resolvedKey }), user),
    "如何触发 Fleet 强制重新同步",
    sampleItems,
    { respectCooldown: false },
  );
  const latencyMs = Math.floor(performance.now() - start);
  if (!res.used) {
    return c.json({
      ok: false,
      success: false,
      latency_ms: latencyMs,
      model,
      endpoint,
      error: "重排接口未返回有效排序结果，请检查 API 地址、模型名与 API Key（或确认服务已启动）",
    });
  }
  const top = res.items[0]!;
  const bottom = res.items[1]!;
  const topScore = res.scores.get(top) ?? null;
  const bottomScore = res.scores.get(bottom) ?? null;
  return c.json({
    ok: true,
    success: true,
    latency_ms: latencyMs,
    model,
    endpoint,
    order_correct: top.id === "answer",
    top_score: topScore !== null ? Math.round(topScore * 10000) / 10000 : null,
    bottom_score: bottomScore !== null ? Math.round(bottomScore * 10000) / 10000 : null,
  });
});

llmRoutes.post("/retrieval/test-embedding", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const prevEmb = objRec(saved.embedding);

  const apiMode = String(body.api_mode || prevEmb.api_mode || "openai").trim().toLowerCase() === "local" ? "local" : "openai";
  const rawUrl = String(body.api_url ?? "").trim().replace(/\/+$/, "") || String(prevEmb.api_url ?? "").trim();
  const model = String(body.model ?? "").trim() || String(prevEmb.model ?? "").trim() || "BAAI/bge-m3";
  let apiKey = String(body.api_key ?? "").trim();
  if (!apiKey || apiKey.includes("****")) apiKey = String(prevEmb.api_key ?? "").trim();

  if (!rawUrl) {
    return c.json({ ok: false, success: false, error: "请先填写向量 API 地址或选择上方服务商预设", latency_ms: 0 });
  }
  const policyErr = modelEndpointViolation({ embedding_api_url: rawUrl }, settings);
  if (policyErr) return c.json({ ok: false, success: false, error: policyErr, latency_ms: 0 });

  const standaloneMode = isStandaloneMode(settings);
  if (!standaloneMode && !isExplicitlyAllowedModelHost(rawUrl, settings)) {
    const checked = await verifyPublicUrl(rawUrl);
    if (!checked.ok) {
      return c.json({
        ok: false,
        success: false,
        error: `目标端点被安全策略拦截: ${checked.reason}（如需允许内网地址，请在 MEMENTO_ALLOWED_MODEL_HOSTS 中显式配置白名单）`,
        latency_ms: 0,
      });
    }
  }

  const testSettings = markUserCustomEmbedding(
    apiMode === "local"
      ? { ...settings, embeddingProvider: "local", embeddingServerUrl: rawUrl, embeddingModel: model }
      : { ...settings, embeddingProvider: "openai", embeddingApiUrl: rawUrl, embeddingApiKey: apiKey, embeddingModel: model },
  );

  const start = performance.now();
  try {
    const vecs = await embedTexts(testSettings, ["Memento 语义向量检索连通测试"], 15);
    const latencyMs = Math.floor(performance.now() - start);
    const dim = vecs[0]?.length ?? 0;
    if (!dim) {
      return c.json({ ok: false, success: false, latency_ms: latencyMs, model, error: "目标接口未返回向量数组" });
    }
    if (dim !== settings.embeddingDim) {
      return c.json({
        ok: false,
        success: false,
        latency_ms: latencyMs,
        model,
        dim,
        expected_dim: settings.embeddingDim,
        error: `模型返回维度为 ${dim}，当前向量索引要求 ${settings.embeddingDim} 维；请改用 BAAI/bge-m3、text-embedding-v4 或 text-embedding-3-small`,
      });
    }
    return c.json({
      ok: true,
      success: true,
      latency_ms: latencyMs,
      model,
      dim,
      expected_dim: settings.embeddingDim,
    });
  } catch (e) {
    const latencyMs = Math.floor(performance.now() - start);
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({
      ok: false,
      success: false,
      latency_ms: latencyMs,
      model,
      error: msg.includes("Abort") ? "请求超时（超过 15 秒），请检查接口地址与网络" : `向量服务连接失败：${msg}`,
    });
  }
});

const GEMINI_API_KEY_RE = /^[\x21-\x7e]{10,256}$/;

async function nudgeUserDevicesForGeminiKey(db: Db, userId: string): Promise<void> {
  try {
    const rows = await db
      .select({ collectorTokenHash: machines.collectorTokenHash })
      .from(machines)
      .where(and(eq(machines.userId, userId), eq(machines.isArchived, false)));
    const seen = new Set<string>();
    for (const row of rows) {
      const tokenHash = typeof row.collectorTokenHash === "string" ? row.collectorTokenHash.trim() : "";
      if (!tokenHash || seen.has(tokenHash)) continue;
      seen.add(tokenHash);
      await enqueueCommand(tokenHash, "sync_gemini_key").catch((diagErr) => {
        logServerDiagIfUnexpected("llm.geminiCli.enqueueCommand", diagErr);
      });
      await wsManager.sendJson(tokenHash, { type: "commands_pending" }).catch((diagErr) => {
        logServerDiagIfUnexpected("llm.geminiCli.wsNudge", diagErr);
      });
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("llm.geminiCli.nudgeDevices", diagErr);
  }
}

llmRoutes.get("/gemini-cli", async (c) => {
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const gc = objRec(saved.gemini_cli);
  const rawKey = typeof gc.api_key === "string" ? gc.api_key.trim() : "";
  const updatedAt = typeof gc.updated_at === "string" && gc.updated_at.trim() ? gc.updated_at.trim() : null;
  c.header("Cache-Control", "no-store");
  return c.json({
    configured: Boolean(rawKey),
    masked_key: rawKey ? maskSecret(rawKey) : "",
    updated_at: rawKey ? updatedAt : null,
  });
});

llmRoutes.put("/gemini-cli", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
  if (!apiKey || !GEMINI_API_KEY_RE.test(apiKey)) {
    throw new HttpError(422, "Gemini API Key 格式无效：需为 10～256 位可见 ASCII 字符且不能包含空白或控制字符");
  }
  const existing = { ...((user.llmSettings as Record<string, unknown>) ?? {}) };
  const updatedAt = new Date().toISOString();
  const nextData: Record<string, unknown> = {
    ...existing,
    gemini_cli: {
      api_key: apiKey,
      updated_at: updatedAt,
    },
  };
  await db.update(users).set({ llmSettings: withoutNul(sealLlmSettings(nextData, settings)) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  await record(db, user, "llm.gemini_cli_key_updated", auditRequest(c), {
    detail: { configured: true, updated_at: updatedAt },
  });
  await nudgeUserDevicesForGeminiKey(db, user.id);
  c.header("Cache-Control", "no-store");
  return c.json({
    ok: true,
    configured: true,
    masked_key: maskSecret(apiKey),
    updated_at: updatedAt,
  });
});

llmRoutes.delete("/gemini-cli", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const nextData = { ...((user.llmSettings as Record<string, unknown>) ?? {}) };
  delete nextData.gemini_cli;
  await db.update(users).set({ llmSettings: withoutNul(sealLlmSettings(nextData, settings)) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  await record(db, user, "llm.gemini_cli_key_cleared", auditRequest(c), {
    detail: { configured: false },
  });
  await nudgeUserDevicesForGeminiKey(db, user.id);
  c.header("Cache-Control", "no-store");
  return c.json({
    ok: true,
    configured: false,
    masked_key: "",
    updated_at: null,
  });
});

llmRoutes.get("/gemini-cli/runtime", async (c) => {
  const { settings } = c.var.deps;
  const user = await verifyCollectorToken(c);
  const rawSettings = objRec(user.llmSettings);
  const rawGc = objRec(rawSettings.gemini_cli);
  const rawKey = typeof rawGc.api_key === "string" ? rawGc.api_key.trim() : "";
  const rawUpdatedAt = rawKey && typeof rawGc.updated_at === "string" && rawGc.updated_at.trim() ? rawGc.updated_at.trim() : "";
  const etag = `"${createHash("sha256")
    .update(`gemini-cli-runtime:v1\0${rawUpdatedAt}\0${rawKey}`, "utf8")
    .digest("hex")}"`;
  if (matchesEtag(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { ETag: etag, "Cache-Control": "no-store" });
  }
  const saved = revealLlmSettings((user.llmSettings as Record<string, unknown>) ?? {}, settings);
  const gc = objRec(saved.gemini_cli);
  const key = typeof gc.api_key === "string" ? gc.api_key.trim() : "";
  const updatedAt = typeof gc.updated_at === "string" && gc.updated_at.trim() ? gc.updated_at.trim() : null;
  c.header("ETag", etag);
  c.header("Cache-Control", "no-store");
  return c.json({
    configured: Boolean(key),
    api_key: key || null,
    updated_at: key ? updatedAt : null,
  });
});
