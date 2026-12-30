import { codexEfforts } from "./codex-efforts.js";
import { loadPty } from "./terminal.js";
import { allAcpAgents } from "./acp-runner/protocol.js";
import { readCachedAcpModels } from "./acp.js";
import { loadConfig } from "./config.js";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import { listAgyModels, type AgyModel } from "./agy-models.js";
import { antigravityExecutable, findAntigravityLanguageServer, officialAgyCli, type AntigravityLanguageServer } from "./antigravity.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { executionEnvironment, findExecutable, findPython, resetExecutionEnvironmentCache } from "./exec-env.js";
import { getCachedGeminiCliModels, probeGeminiCliModels } from "./quotas/gemini.js";
import { ensureWorkbuddyCliInstalled, isWorkbuddyInstalled } from "./workbuddy.js";
import { workbuddyProductModels } from "./workbuddy-models.js";

/**
 * What agent CLIs this device can run and which models/effort levels each
 * offers, for the model pickers in the app. Reported over the task socket.
 */
export type Capabilities = Record<string, Record<string, unknown>>;

interface ModelOption {
  reasoning_efforts?: string[];
  id: string;
  name: string;
  desc: string;
  is_default?: boolean;
}

export function formatClaudeDisplayName(modelId: string): string {
  const m = modelId.toLowerCase();
  if (m.includes("opus-5-5") || m.includes("opus-5.5") || m.includes("opus-5_5")) return "Claude Opus 5.5";
  if (m.includes("sonnet-5-5") || m.includes("sonnet-5.5") || m.includes("sonnet-5_5")) return "Claude Sonnet 5.5";
  if (m.includes("haiku-5-5") || m.includes("haiku-5.5") || m.includes("haiku-5_5")) return "Claude Haiku 5.5";
  if (m.includes("fable-5-1") || m.includes("fable-5.1")) return "Claude Fable 5.1";
  if (m.includes("mythos-5-1") || m.includes("mythos-5.1")) return "Claude Mythos 5.1";
  if (m.includes("fable-5")) return "Claude Fable 5";
  if (m.includes("mythos-5")) return "Claude Mythos 5";
  if (/(?<![0-9])opus-5/.test(m)) return "Claude Opus 5";
  if (/(?<![0-9])sonnet-5/.test(m)) return "Claude Sonnet 5";
  if (m.includes("opus-4-8")) return "Claude Opus 4.8";
  if (m.includes("opus-4-7")) return "Claude Opus 4.7";
  if (m.includes("opus-4-6")) return "Claude Opus 4.6";
  if (m.includes("sonnet-4-6") || m.includes("sonnet-4.6")) return "Claude Sonnet 4.6";
  if (m.includes("opus-4-5")) return "Claude Opus 4.5";
  if (m.includes("sonnet-4-5")) return "Claude Sonnet 4.5";
  if (m.includes("haiku-4-5")) return "Claude Haiku 4.5";
  if (m.includes("opus-4-1")) return "Claude Opus 4.1";
  if (m.includes("opus-4")) return "Claude Opus 4";
  if (m.includes("sonnet-4")) return "Claude Sonnet 4";
  if (m.includes("3-7-sonnet")) return "Claude 3.7 Sonnet";
  if (m.includes("3-5-sonnet")) return "Claude 3.5 Sonnet";
  if (m.includes("3-5-haiku")) return "Claude 3.5 Haiku";
  if (m.includes("opus")) return "Claude Opus";
  return modelId;
}

/** Newer generations first, then Fable > Mythos > Opus > Sonnet > Haiku. */
export function claudeModelRank(model: string): number {
  const m = model.toLowerCase();
  let score = 0;
  if (/5[_\-.]5/.test(m)) score += 900;
  else if (/5[_\-.]1/.test(m)) score += 800;
  else if (/(?<![0-9])[_\-.]5(?:$|[_\-.])/.test(m)) score += 700;
  else if (/4[_\-.][678]/.test(m)) score += 600;
  else if (/4[_\-.]5/.test(m)) score += 500;
  else if (/4[_\-.]1/.test(m)) score += 400;
  else if (/4[_\-.]0/.test(m) || m.includes("opus-4") || m.includes("sonnet-4")) score += 300;
  else if (/3[_\-.]7/.test(m)) score += 200;
  else if (/3[_\-.]5/.test(m)) score += 100;
  if (m.includes("fable")) score += 25;
  else if (m.includes("mythos")) score += 22;
  else if (m.includes("opus")) score += 20;
  else if (m.includes("sonnet")) score += 15;
  else if (m.includes("haiku")) score += 10;
  return -score;
}

const SLUG_RE = /(?:id|default|firstParty|voice_model):["'](claude-[a-z0-9.-]+)["']/g;

/** Model ids Claude Code knows, found in the text of `sources` (its bundle or binary). */
export function claudeSlugsIn(text: string, into: Set<string>): void {
  for (const m of text.matchAll(SLUG_RE)) {
    const slug = m[1]!;
    const sl = slug.toLowerCase();
    if (!["fable", "mythos", "opus", "sonnet", "haiku"].some((f) => sl.includes(f))) continue;
    if (["token", "key", "dist", "header", "release"].some((f) => sl.includes(f))) continue;
    into.add(slug);
  }
}

const CLAUDE_SLUG_NEEDLE = Buffer.from("claude-", "latin1");
const SCAN_CHUNK_BYTES = 256 * 1024;
const SCAN_BOUNDARY_BYTES = 256;
const MAX_SCAN_CACHE_ENTRIES = 32;

const scanCache = new Map<string, string[]>();
const scanInFlight = new Map<string, Promise<string[]>>();

/**
 * Scans a file in bounded 256 KB slices (avoiding V8 Large Object Space spikes on 300+ MB native binaries),
 * skipping string decoding on chunks that don't contain `claude-`, deduplicating symlinks/hardlinks by inode
 * and coalescing concurrent scans in flight.
 */
export async function scanClaudeSlugsFromFile(
  path: string,
  opts?: { chunkBytes?: number; bypassCache?: boolean },
): Promise<string[]> {
  let canonical = path;
  try {
    canonical = realpathSync(path);
  } catch (err) {
    logDaemonDiagIfUnexpected("capabilities.scanFile.realpath", err, { path });
  }
  let key: string;
  try {
    const st = statSync(canonical);
    if (!st.isFile()) return [];
    key = st.ino ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : `${canonical}:${st.size}:${st.mtimeMs}`;
  } catch {
    return [];
  }
  if (!opts?.bypassCache) {
    const hit = scanCache.get(key);
    if (hit) return hit;
    const pending = scanInFlight.get(key);
    if (pending) return pending;
  }

  const chunkBytes = Math.max(512, opts?.chunkBytes ?? SCAN_CHUNK_BYTES);
  const run = (async (): Promise<string[]> => {
    const found = new Set<string>();
    let carry = "";
    const buf = Buffer.allocUnsafe(chunkBytes);
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(canonical, "r");
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, chunkBytes, null);
        if (bytesRead <= 0) break;
        const chunk = buf.subarray(0, bytesRead);
        const headLen = Math.min(SCAN_BOUNDARY_BYTES, bytesRead);
        if (carry.length > 0) {
          const boundary = carry + chunk.subarray(0, headLen).toString("latin1");
          if (boundary.includes("claude-")) claudeSlugsIn(boundary, found);
        }
        if (chunk.indexOf(CLAUDE_SLUG_NEEDLE) !== -1) {
          claudeSlugsIn(chunk.toString("latin1"), found);
        }
        carry =
          bytesRead >= SCAN_BOUNDARY_BYTES
            ? chunk.subarray(bytesRead - SCAN_BOUNDARY_BYTES).toString("latin1")
            : (carry + chunk.toString("latin1")).slice(-SCAN_BOUNDARY_BYTES);
      }
    } catch {
      // Unreadable or vanished file mid-scan; return any slugs already extracted.
    } finally {
      await fh?.close().catch(() => {});
    }
    const slugs = [...found];
    if (!opts?.bypassCache) {
      if (!scanCache.has(key) && scanCache.size >= MAX_SCAN_CACHE_ENTRIES) {
        const oldest = scanCache.keys().next().value;
        if (oldest !== undefined) scanCache.delete(oldest);
      }
      scanCache.set(key, slugs);
    }
    return slugs;
  })().finally(() => {
    if (scanInFlight.get(key) === run) scanInFlight.delete(key);
  });

  if (!opts?.bypassCache) scanInFlight.set(key, run);
  return run;
}

const FALLBACK_CLAUDE = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-fable-5-1",
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-opus-4-8",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-opus-4-5-20251101",
  "claude-sonnet-4-5-20250929",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-1-20250805",
  "claude-sonnet-4-20250514",
  "claude-opus-4-20250514",
  "claude-3-7-sonnet-20250219",
  "claude-3-5-sonnet-20241022",
  "claude-3-5-haiku-20241022",
];

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const v = JSON.parse(await readFile(path, "utf8")) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function claudeCapabilities(
  claudePath: string,
  home: string,
  scanFile: typeof scanClaudeSlugsFromFile = scanClaudeSlugsFromFile,
): Promise<Record<string, unknown>> {
  const settings = await readJson(join(home, ".claude", "settings.json"));
  const defaultModel = String(settings?.model ?? "").trim();
  const defaultEffort = String(settings?.effortLevel ?? "").trim();

  const models: ModelOption[] = [
    {
      id: "",
      name: defaultModel ? `⚡ 默认模型 (跟随客户端配置: ${defaultModel})` : "⚡ 默认模型 (跟随客户端/CLI配置)",
      desc: defaultModel ? `当前本地配置: ${defaultModel}` : "使用本地 Claude Code 配置的默认模型",
      is_default: true,
    },
    { id: "opus", name: "opus (官方动态最新 Opus 别名)", desc: "官方推荐别名，极高智能与超长上下文 (当前自动映射 Claude Opus 5.5)" },
    { id: "sonnet", name: "sonnet (官方动态最新 Sonnet 别名)", desc: "官方推荐别名，自动指向最新主力 (当前自动映射 Claude Sonnet 5.5)" },
    { id: "fable", name: "fable (官方动态最新 Fable 别名)", desc: "官方推荐别名，最强智能体与高阶科学推理 (当前为 Claude Fable 5.1)" },
    { id: "opus[1m]", name: "opus[1m] (100万上下文增强版)", desc: "Claude Opus 深度思维 / 100万 Token 超大上下文" },
    { id: "haiku", name: "haiku (官方动态最新 Haiku 别名)", desc: "官方推荐别名，极速轻量 (当前为 Claude Haiku 4.5)" },
    { id: "claude-opus-5-5", name: "claude-opus-5-5 (Claude Opus 5.5)", desc: "顶尖旗舰架构设计与前沿复杂多步推理 (最新顶级旗舰)" },
    { id: "claude-sonnet-5-5", name: "claude-sonnet-5-5 (Claude Sonnet 5.5)", desc: "最新前沿主力编码与多模态推理模型 (最新主力)" },
    { id: "opus-5.5", name: "opus-5.5 (Claude Opus 5.5 简写)", desc: "Claude Opus 5.5 快速别名" },
    { id: "sonnet-5.5", name: "sonnet-5.5 (Claude Sonnet 5.5 简写)", desc: "Claude Sonnet 5.5 快速别名" },
  ];
  const seen = new Set(models.map((m) => m.id));
  if (defaultModel && !seen.has(defaultModel)) {
    models.push({ id: defaultModel, name: `${defaultModel} (当前本地配置)`, desc: "本地 ~/.claude/settings.json 中配置的模型" });
    seen.add(defaultModel);
  }

  // 1. 自动提取本地 ~/.claude/settings.json 中 modelSettings 配置的任意自定义与最新模型
  const modelSettings = (settings?.modelSettings && typeof settings.modelSettings === "object")
    ? (settings.modelSettings as Record<string, unknown>)
    : {};
  for (const configuredModel of Object.keys(modelSettings)) {
    if (configuredModel && !seen.has(configuredModel)) {
      seen.add(configuredModel);
      models.push({
        id: configuredModel,
        name: `${configuredModel} (${formatClaudeDisplayName(configuredModel)} · 本地配置)`,
        desc: "在 ~/.claude/settings.json 中配置的模型",
      });
    }
  }

  // 2. 自动拉取：尝试从 Anthropic API / 本地配置的反代 Base URL 动态探测获取最新模型列表
  const envConfig = (settings?.env && typeof settings.env === "object") ? (settings.env as Record<string, string>) : {};
  const baseUrl = envConfig.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL;
  const authToken = envConfig.ANTHROPIC_AUTH_TOKEN || envConfig.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (baseUrl || authToken) {
    try {
      const endpoint = baseUrl ? `${baseUrl.replace(/\/+$/, "")}/v1/models` : "https://api.anthropic.com/v1/models";
      const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
      if (authToken) {
        if (authToken.startsWith("sk-ant-")) headers["x-api-key"] = authToken;
        else headers["Authorization"] = `Bearer ${authToken}`;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(endpoint, { headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const payload: unknown = await res.json();
        const dataField = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { data?: unknown }).data : undefined;
        const list: unknown[] = Array.isArray(dataField) ? dataField : Array.isArray(payload) ? payload : [];
        for (const item of list) {
          const obj = item && typeof item === "object" ? (item as { id?: unknown; name?: unknown }) : undefined;
          const mid = String(obj?.id || obj?.name || "");
          if (mid && mid.toLowerCase().includes("claude-") && !seen.has(mid)) {
            seen.add(mid);
            models.push({
              id: mid,
              name: `${mid} (${formatClaudeDisplayName(mid)} · 动态拉取)`,
              desc: "从 Anthropic API 动态获取到的最新可用模型",
            });
          }
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("capabilities.fetchAnthropicModels", err, undefined, { extraExpectedCodes: ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "ABORT_ERR"] });
    }
  }

  const scannedTargets = new Set<string>();
  const discovered = new Set<string>();

  const scanCandidatesUntilHit = async (paths: Iterable<string>): Promise<boolean> => {
    for (const p of paths) {
      if (!p || !existsSync(p)) continue;
      let target = p;
      try {
        target = realpathSync(p);
      } catch (err) {
        logDaemonDiagIfUnexpected("capabilities.realpathClaudeBin", err, { path: p });
      }
      if (scannedTargets.has(target)) continue;
      scannedTargets.add(target);
      for (const s of await scanFile(target)) discovered.add(s);
      if (discovered.size > 0) return true;
    }
    return false;
  };

  // Prioritize active claudePath first: short-circuit immediately on hit instead of scanning historical 200-300 MB binaries.
  let hit = await scanCandidatesUntilHit([claudePath]);

  if (!hit) {
    hit = await scanCandidatesUntilHit([
      join(home, ".claude/local/node_modules/@anthropic-ai/claude-code/cli.js"),
      join(home, ".claude/local/node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
      join(home, ".claude/local/claude"),
      join(home, ".local/bin/claude"),
    ]);
  }

  if (!hit) {
    const vscodeCandidates: string[] = [];
    try {
      const ext = join(home, ".vscode", "extensions");
      const dirs = readdirSync(ext)
        .filter((d) => d.includes("anthropic.claude-code"))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const d of dirs) {
        const bin = join(ext, d, "resources", "native-binary", "claude");
        if (existsSync(bin)) vscodeCandidates.push(bin);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("capabilities.scanVscodeClaudeBin", err);
    }
    hit = await scanCandidatesUntilHit(vscodeCandidates);
  }

  if (!hit) {
    const nvmCandidates: string[] = [];
    const nvmDir = process.env.NVM_DIR || join(home, ".nvm");
    try {
      const nvmVersions = join(nvmDir, "versions", "node");
      if (existsSync(nvmVersions)) {
        const versions = readdirSync(nvmVersions).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const ver of versions) {
          nvmCandidates.push(
            join(nvmVersions, ver, "lib/node_modules/@anthropic-ai/claude-code/cli.js"),
            join(nvmVersions, ver, "lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
            join(nvmVersions, ver, "bin/claude"),
          );
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("capabilities.scanClaudeVersions", err);
    }
    await scanCandidatesUntilHit(nvmCandidates);
  }

  const slugs = discovered.size ? [...discovered].sort((a, b) => claudeModelRank(a) - claudeModelRank(b)) : FALLBACK_CLAUDE;
  for (const slug of slugs) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    models.push({ id: slug, name: `${slug} (${formatClaudeDisplayName(slug)})`, desc: "官方支持模型" });
  }

  return {
    tool: "claude",
    available: true,
    path: claudePath,
    models,
    default_model: defaultModel,
    supports_effort: true,
    default_effort: defaultEffort || "max",
    effort_options: [
      {
        id: "",
        name: defaultEffort ? `⚡ 默认 Effort (跟随配置: ${defaultEffort})` : "⚡ 默认 Effort (跟随CLI配置)",
        desc: defaultEffort ? `使用本地配置的 effortLevel (${defaultEffort})` : "使用客户端配置的思考量",
      },
      { id: "low", name: "Low (快速 / 低思考量)", desc: "轻量思考，极速响应，节省 Token" },
      { id: "medium", name: "Medium (标准思考量)", desc: "平衡速度与推理质量，适合日常编程" },
      { id: "high", name: "High (深度推理 / 高思考量)", desc: "深入思维链，攻坚复杂架构与排错" },
      { id: "max", name: "Max (最大思考量)", desc: "顶级复杂任务深度多步探索" },
    ],
  };
}

/** `model = "..."` style keys from Codex's config.toml. */
export function codexConfigValues(text: string): { model: string; effort: string } {
  let model = "";
  let effort = "medium";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) break;
    const pair = /^(model|model_reasoning_effort)\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/.exec(line);
    if (pair?.[1] === "model") model = pair[2]!;
    else if (pair) effort = pair[2]!;
  }
  return { model, effort };
}

export async function codexCapabilities(codexPath: string, home: string): Promise<Record<string, unknown>> {
  const codexHome = process.env.CODEX_HOME || join(home, ".codex");
  const { model: defaultModel, effort: defaultEffort } = codexConfigValues(
    await readFile(join(codexHome, "config.toml"), "utf8").catch(() => ""),
  );

  const cache = await readJson(join(codexHome, "models_cache.json"));
  const found = new Set<string>();
  const cachedOptions: ModelOption[] = [];
  if (Array.isArray(cache?.models)) {
    const raw = (cache.models as Record<string, unknown>[]).filter((m) => m && typeof m === "object");
    raw.sort((a, b) => Number(a.priority ?? 999) - Number(b.priority ?? 999));
    for (const m of raw) {
      const slug = String(m.slug ?? "");
      if (!slug || (m.visibility === "hide" && slug !== defaultModel) || slug === "codex-auto-review" || found.has(slug)) continue;
      found.add(slug);
      const name = String(m.display_name ?? slug);
      cachedOptions.push({
        id: slug,
        reasoning_efforts: codexEfforts(m),
        name: slug === defaultModel ? `${name} (当前主力)` : name,
        desc: String(m.description ?? ""),
      });
    }
  }

  // 若本地 cache 存在且 defaultModel 无法匹配可用列表（如降级为 Free 账号导致高阶模型权限受限），智能推荐可用首选
  const isDefaultModelValid = !defaultModel || found.size === 0 || found.has(defaultModel);
  const fallbackRecommended = found.size > 0 ? cachedOptions[0]?.id : "";

  let defaultModelDisplayName = defaultModel;
  let defaultModelDesc = defaultModel ? `当前配置: ${defaultModel}` : "使用本地默认配置模型";
  if (!isDefaultModelValid && fallbackRecommended) {
    defaultModelDisplayName = `${defaultModel} (账号权限受限，建议使用 ${fallbackRecommended})`;
    defaultModelDesc = `原配置 ${defaultModel} 当前账号暂不可用，已智能回退推荐 ${fallbackRecommended}`;
  }

  const models: ModelOption[] = [
    {
      id: "",
      name: defaultModel ? `⚡ 默认模型 (跟随CLI配置: ${defaultModelDisplayName})` : "⚡ 默认模型 (跟随客户端配置)",
      desc: defaultModelDesc,
      is_default: true,
    },
    ...cachedOptions,
  ];

  const levels = cachedOptions.find(m => m.id === defaultModel)?.reasoning_efforts
    ?? (!defaultModel ? cachedOptions[0]?.reasoning_efforts : undefined);
  if (levels) models[0]!.reasoning_efforts = levels;
  return {
    tool: "codex",
    available: true,
    path: codexPath,
    models,
    default_model: defaultModel,
    supports_effort: true,
    default_effort: defaultEffort,
    effort_options: [
      { id: "", name: `⚡ 默认 Effort (${defaultEffort})`, desc: `使用本地配置的 reasoning_effort (${defaultEffort})` },
      ...(levels ?? ["low", "medium", "high", "xhigh"]).map(id => ({ id, name: id === "xhigh" ? "XHigh" : id[0]!.toUpperCase() + id.slice(1) })),
    ],
  };
}

const FALLBACK_ANTIGRAVITY_MODELS: ModelOption[] = [
  { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", desc: "最新 Gemini 4 Argon 主力模型 (官方推荐)" },
  { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", desc: "Gemini 4 Argon 高思考量深度推理模型" },
  { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)", desc: "Gemini 4 Argon 轻量极速响应模型" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", desc: "高智能极速响应模型 (无配额限制)" },
  { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)", desc: "日常高速编码与分析 (无配额限制)" },
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)", desc: "轻量超低延迟模型 (无配额限制)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", desc: "原生嵌入 Antigravity 的顶级旗舰推理模型" },
  { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)", desc: "Claude Opus 5.5 均衡深度思维模型" },
  { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)", desc: "Claude Opus 5.5 快速推理模型" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", desc: "原生嵌入 Antigravity 的最新高阶编码模型" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)", desc: "Claude Sonnet 5.5 日常主力编码模型" },
  { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)", desc: "Claude Sonnet 5.5 极速响应模型" },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", desc: "开源高性价比大模型" },
];

const ANTIGRAVITY_TIER_ALIASES: ModelOption[] = [
  { id: "pro", name: "pro (官方动态 Pro 旗舰阶梯)", desc: "自动映射当前最新旗舰推理模型 (如 Gemini 4 Argon / Claude Opus 5.5)" },
  { id: "flash", name: "flash (官方动态 Flash 极速阶梯)", desc: "自动映射当前最新极速主力模型 (如 Gemini 3.8 Flash)" },
  { id: "flash_lite", name: "flash_lite (官方动态 Flash-Lite 阶梯)", desc: "自动映射超低延迟轻量阶梯" },
];

interface AntigravityClientModelConfig {
  modelId?: unknown;
  label?: unknown;
  modelOrAlias?: { model?: unknown };
  quotaInfo?: { remainingFraction?: unknown };
  tagTitle?: unknown;
  tagDescription?: unknown;
}

interface AntigravityLiveUserStatus {
  cascadeModelConfigData?: {
    clientModelConfigs?: AntigravityClientModelConfig[];
    defaultOverrideModelConfig?: { modelOrAlias?: { model?: unknown } };
  };
}

async function fetchAntigravityLiveUserStatus(ls: AntigravityLanguageServer): Promise<AntigravityLiveUserStatus | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${ls.port}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(ls.csrf ? { "x-codeium-csrf-token": ls.csrf } : {}) },
      body: "{}",
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return undefined;
    return ((await res.json()) as { userStatus?: AntigravityLiveUserStatus }).userStatus || undefined;
  } catch {
    return undefined;
  }
}

export async function antigravityCapabilities(
  agyPath: string,
  home: string,
  locate: typeof findAntigravityLanguageServer = findAntigravityLanguageServer,
  fetchCliModels?: () => Promise<AgyModel[]>,
): Promise<Record<string, unknown>> {
  const cacheDir = join(home, ".gemini", "antigravity");
  const cachePath = join(cacheDir, "memento_models_cache.json");

  let defaultModelId = "";
  let defaultModelLabel = "";
  const discoveredOptions: ModelOption[] = [];
  let lsWithoutCsrf = false;

  const saveModelCache = async () => {
    if (discoveredOptions.length === 0) return;
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(
        cachePath,
        JSON.stringify(
          {
            updated_at: new Date().toISOString(),
            default_model_id: defaultModelId,
            default_model_label: defaultModelLabel,
            models: discoveredOptions,
          },
          null,
          2,
        ),
        "utf8",
      );
    } catch (err) {
      logDaemonDiagIfUnexpected("capabilities.saveModelCache", err);
    }
  };

  const loadFromOfficialCli = async () => {
    try {
      let cliModels: AgyModel[] = [];
      if (fetchCliModels) {
        cliModels = await fetchCliModels();
      } else {
        const bin = await officialAgyCli(home);
        if (bin) cliModels = await listAgyModels(bin, await executionEnvironment());
      }
      if (cliModels.length > 0) {
        defaultModelId = cliModels[0]!.id;
        defaultModelLabel = cliModels[0]!.label;
        const seenIds = new Set<string>();
        for (const m of cliModels) {
          if (!m.id || seenIds.has(m.id)) continue;
          seenIds.add(m.id);
          discoveredOptions.push({
            id: m.id,
            name: m.id === defaultModelId ? `${m.label} (当前 CLI 默认)` : m.label,
            desc: "官方 agy CLI 实时同步",
          });
        }
        await saveModelCache();
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("capabilities.probeAgyCliModels", err);
    }
  };

  // 1. 优先通过运行中的 Antigravity Language Server Connect RPC 动态拉取实时模型列表与当前选中模型
  try {
    let ls = await locate();
    lsWithoutCsrf = Boolean(ls && !ls.csrf);
    let us = ls?.csrf ? await fetchAntigravityLiveUserStatus(ls) : undefined;
    if (!us && ls?.csrf) {
      ls = await locate({ forceRefresh: true });
      lsWithoutCsrf = Boolean(ls && !ls.csrf);
      us = ls?.csrf ? await fetchAntigravityLiveUserStatus(ls) : undefined;
    }
    const rawModels: AntigravityClientModelConfig[] = us?.cascadeModelConfigData?.clientModelConfigs || [];
    if (rawModels.length > 0) {
      const defaultOverride = us?.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.model;
      const defaultRaw = defaultOverride
        ? rawModels.find((m) => m.modelOrAlias?.model === defaultOverride || m.modelId === defaultOverride)
        : rawModels[0];
      defaultModelId = String(defaultRaw?.modelId || rawModels[0]?.modelId || "").trim();
      defaultModelLabel = String(defaultRaw?.label || rawModels[0]?.label || defaultModelId).trim();

      const seenIds = new Set<string>();
      for (const m of rawModels) {
        const mid = String(m?.modelId || "").trim();
        if (!mid || seenIds.has(mid)) continue;
        seenIds.add(mid);
        const label = String(m?.label || mid).trim();
        const qi = m?.quotaInfo;
        let quotaDesc = "无配额限制";
        if (qi && typeof qi.remainingFraction === "number") {
          const pct = Math.round(Math.max(0, Math.min(1, qi.remainingFraction)) * 1000) / 10;
          quotaDesc = pct === 100 ? "满额 (100%)" : `剩余 ${pct}%`;
        }
        const tag = m?.tagTitle ? ` · ${String(m.tagTitle)}` : "";
        const tagDesc = m?.tagDescription ? ` · ${String(m.tagDescription)}` : "";
        const isCurrentDefault = mid === defaultModelId;
        discoveredOptions.push({
          id: mid,
          name: isCurrentDefault ? `${label} (当前客户端配置)` : `${label}${tag}`,
          desc: `${quotaDesc}${tagDesc} (Antigravity 实时同步)`,
        });
      }

      await saveModelCache();
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("capabilities.probeAgyLsModels", err, undefined, { extraExpectedCodes: ["ECONNREFUSED", "ETIMEDOUT", "ABORT_ERR"] });
  }

  // 1.5 测试显式注入 CLI 模型列表时直接同步获取
  if (discoveredOptions.length === 0 && lsWithoutCsrf && fetchCliModels) {
    await loadFromOfficialCli();
  }

  // 2. 读取本地缓存的真实模型列表（0ms 返回，避免启动/上报能力时被外部 CLI 阻塞 3 秒）
  let cacheAgeMs = Infinity;
  if (discoveredOptions.length === 0) {
    const cached = await readJson(cachePath);
    if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
      const updatedAt = typeof cached.updated_at === "string" ? Date.parse(cached.updated_at) : NaN;
      if (Number.isFinite(updatedAt)) cacheAgeMs = Date.now() - updatedAt;
      defaultModelId = String(cached.default_model_id || "").trim();
      defaultModelLabel = String(cached.default_model_label || defaultModelId).trim();
      for (const item of cached.models) {
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (rec.id) {
            discoveredOptions.push({
              id: String(rec.id),
              name: String(rec.name || rec.id),
              desc: String(rec.desc || "本地缓存模型"),
            });
          }
        }
      }
    }
  }

  // 2.5 Antigravity 2.34+ 无 CSRF 或无桌面缓存时，异步后台通过官方 agy CLI 刷新模型列表并落盘缓存（每小时最多一次）
  if (!fetchCliModels && (lsWithoutCsrf || discoveredOptions.length === 0) && cacheAgeMs > 60 * 60_000) {
    const hasAgyHome = existsSync(join(home, ".gemini", "antigravity-cli")) || existsSync(join(home, ".gemini", "antigravity"));
    if (hasAgyHome) {
      void loadFromOfficialCli();
    }
  }

  // 3. 若既无实时服务也无历史缓存，使用包含 Gemini 4 Argon / Claude 5.5 的最新内置列表
  const baseModels = discoveredOptions.length > 0 ? discoveredOptions : FALLBACK_ANTIGRAVITY_MODELS;
  if (!defaultModelId && baseModels.length > 0) {
    defaultModelId = baseModels[0]!.id;
    defaultModelLabel = baseModels[0]!.name;
  }

  const models: ModelOption[] = [
    {
      id: "",
      name: defaultModelLabel
        ? `⚡ 默认模型 (跟随客户端配置: ${defaultModelLabel})`
        : "⚡ 默认模型 (跟随 Antigravity 客户端配置)",
      desc: defaultModelId
        ? `当前 Antigravity 客户端默认配置: ${defaultModelLabel} (${defaultModelId})`
        : "使用当前 Antigravity 客户端选中的默认模型",
      is_default: true,
    },
  ];
  const seen = new Set<string>([""]);
  for (const m of [...baseModels, ...ANTIGRAVITY_TIER_ALIASES]) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    models.push(m);
  }

  return {
    tool: "antigravity",
    available: true,
    path: agyPath,
    models,
    default_model: defaultModelId,
    supports_effort: false,
    default_effort: "",
    effort_options: [],
  };
}

/** Only when WorkBuddy's cached product config can't be read: its CLI agent's models as of WorkBuddy 5.8.3 (2026-10). */
const WORKBUDDY_BUILTIN_MODELS: ModelOption[] = [
  { id: "fast-model", name: "快速", desc: "优先响应速度，适合简单任务与快速问答" },
  { id: "balanced-model", name: "均衡", desc: "兼顾速度与质量，适合大多数日常工作" },
  { id: "deep-model", name: "极致", desc: "优先深度与准确性，适合复杂分析和高要求任务" },
  { id: "hy4-preview", name: "Hy4 preview", desc: "混元思考模型，具有增强的推理能力" },
  { id: "hy3", name: "Hy3", desc: "混元思考模型，具有增强的推理能力" },
  { id: "hy3-x", name: "Hy3", desc: "混元思考模型，具有增强的推理能力" },
  { id: "step-5-preview", name: "Step-5-Preview", desc: "阶跃 StepFun 面向真实任务的新一代旗舰基模" },
  { id: "space-bunny", name: "Space-Bunny", desc: "推理速度极快，编码能力强劲，并支持原生多模态输入的匿名大模型" },
  { id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", desc: "DeepSeek V4.1 Flash，支持 1M 上下文" },
  { id: "glm-5.3", name: "GLM-5.3", desc: "旗舰模型，擅长复杂软件工程与长程 Agent 任务" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", desc: "原生多模态模型，擅长视觉理解与专业任务" },
  { id: "glm-5.2", name: "GLM-5.2", desc: "1M 上下文，擅长长程任务" },
  { id: "glm-5.1", name: "GLM-5.1", desc: "能力均衡，适合日常使用" },
  { id: "glm-5v-turbo", name: "GLM-5v-Turbo", desc: "原生多模态模型" },
  { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", desc: "原生多模态，擅长 office、agentic、编程任务" },
  { id: "minimax-m3", name: "MiniMax-M3", desc: "原生多模态，擅长代码、智能体任务" },
  { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", desc: "Kimi 全新旗舰模型，办公、代码、3D 创作与长程 Agent" },
  { id: "kimi-k3-1", name: "Kimi-K3", desc: "擅长处理复杂的长程自主任务，前端开发能力突出" },
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", desc: "擅长处理复杂的长程自主任务" },
  { id: "deepseek-v4-pro", name: "Deepseek-V4-Pro", desc: "DeepSeek 旗舰模型，支持 1M 上下文窗口" },
  { id: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", desc: "旗舰推理模型，面向专业、长程、复杂工作流" },
];

async function workbuddyCapabilities(wbPath: string, home: string): Promise<Record<string, unknown>> {
  const modelsConfig = await readJson(join(home, ".workbuddy", "models.json"));
  const productModels = await workbuddyProductModels(home);
  const customModels: ModelOption[] = [];
  if (Array.isArray(modelsConfig?.models)) {
    for (const raw of modelsConfig.models) {
      if (!raw || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      const rawId = String(m.id ?? "").trim();
      if (!rawId) continue;
      const fullId = rawId.startsWith("custom-local:") ? rawId : `custom-local:${rawId}`;
      const displayName = String(m.name ?? rawId).trim();
      const vendor = String(m.vendor ?? "Custom").trim();
      customModels.push({
        id: fullId,
        name: `${displayName} (自定义模型)`,
        desc: `${vendor}${m.url ? ` · ${String(m.url)}` : ""}`,
      });
    }
  }

  const models: ModelOption[] = [
    {
      id: "",
      name: "⚡ 默认模型 (跟随 WorkBuddy 配置)",
      desc: "使用当前 WorkBuddy 客户端配置的默认模型",
      is_default: true,
    },
    ...customModels,
    ...(productModels?.map(({ id, name, desc }) => ({ id, name, desc })) ?? WORKBUDDY_BUILTIN_MODELS),
  ];

  return {
    tool: "workbuddy",
    available: true,
    path: wbPath,
    models,
    default_model: "",
    supports_effort: true,
    default_effort: "medium",
    effort_options: [
      { id: "", name: "⚡ 默认思考量 (跟随 WorkBuddy 配置)", desc: "使用当前模型默认思考深度" },
      { id: "minimal", name: "Minimal (极简思考)", desc: "最低思考开销，极速直出" },
      { id: "low", name: "Low (低思考量)", desc: "轻量思考，快速响应" },
      { id: "medium", name: "Medium (中等思考量)", desc: "平衡推理速度与深度" },
      { id: "high", name: "High (高思考量)", desc: "深入推理，适合复杂编码" },
      { id: "xhigh", name: "XHigh (超高思考量)", desc: "高强度多步逻辑推演" },
      { id: "max", name: "Max (最大思考量)", desc: "全量深度思维链探索" },
    ],
  };
}

export async function probeEnvironmentFingerprint(
  home = homeDir(),
  options?: { remoteDesktopSupported?: boolean },
): Promise<Record<string, unknown>> {
  const [gitExe, pyExe, dockerExe, cargoExe, pnpmExe] = await Promise.all([
    findExecutable(["git"]),
    findPython(),
    findExecutable(["docker"]),
    findExecutable(["cargo"]),
    findExecutable(["pnpm"]),
  ]);

  const candidateDirs = [
    ...["Desktop/dev", "dev", "projects", "code", "workspace", "src", "WorkBuddy", "Desktop", "Documents"].map((sub) => join(home, sub)),
    ...(os.platform() === "win32"
      ? [
          "C:\\dev",
          "C:\\projects",
          "C:\\workspace",
          "C:\\code",
          "D:\\dev",
          "D:\\projects",
          "D:\\workspace",
          "D:\\code",
          "E:\\dev",
          "E:\\projects",
        ]
      : []),
  ];
  const devDirs = [...new Set(candidateDirs)].filter((dir) => existsSync(dir));

  let username = "";
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USER || process.env.USERNAME || "";
  }

  return {
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    hostname: os.hostname(),
    username,
    home,
    shell: process.env.SHELL || process.env.ComSpec || (os.platform() === "win32" ? "powershell.exe" : "/bin/bash"),
    tools: {
      git: gitExe ? "available" : undefined,
      node: process.version,
      python: pyExe ? "available" : undefined,
      docker: dockerExe ? "available" : undefined,
      cargo: cargoExe ? "available" : undefined,
      pnpm: pnpmExe ? "available" : undefined,
    },
    workspaces: devDirs,
    // What this daemon can do beyond running agents: work on code that lives on another device (needs git),
    // sign agent CLIs in from the web page
    features: [
      ...(gitExe ? ["workspace_sync", "git_review"] : []),
      "agent_login",
      "session_sync",
      "codex_session_sync",
      "workbuddy_session_sync",
      ...(gitExe ? ["source_exec", "source_commit", "source_put"] : []),
      // A real terminal in the web app (node-pty shipped with this build)
      ...(loadPty() ? ["terminal"] : []),
      // Local web servers previewed through the server relay
      "preview",
      // Downloads and materializes general chat attachments (audio, docs, video, code, archives)
      "chat_attachments",
      // Materializes images/attachments and preserves multiline text during mid-run steering
      "media_steer",
      // Native remote directory browsing and folder creation over WS RPC
      "fs_browse",
      // Built-in WebRTC remote desktop (only advertised when the desktop host has registered)
      ...(options?.remoteDesktopSupported ? ["remote_desktop"] : []),
    ],
    probed_at: new Date().toISOString(),
  };
}

let cachedCapabilities: {
  caps: Capabilities;
  expiresAt: number;
  home: string;
  remoteDesktopSupported: boolean;
  pendingModels?: boolean;
} | null = null;
const capabilitiesInFlight = new Map<string, Promise<Capabilities>>();

export async function probeCapabilities(
  home = homeDir(),
  options?: { force?: boolean; nonBlocking?: boolean; onRefreshed?: () => void; remoteDesktopSupported?: boolean },
): Promise<Capabilities> {
  const remoteDesktopSupported = Boolean(options?.remoteDesktopSupported);
  const now = Date.now();
  if (
    !options?.force &&
    cachedCapabilities &&
    cachedCapabilities.home === home &&
    cachedCapabilities.remoteDesktopSupported === remoteDesktopSupported &&
    cachedCapabilities.expiresAt > now &&
    (!cachedCapabilities.pendingModels || options?.nonBlocking)
  ) {
    return cachedCapabilities.caps;
  }
  const rdTag = remoteDesktopSupported ? "rd1" : "rd0";
  const key = `${home}\0${rdTag}\0${options?.force ? "force" : options?.nonBlocking ? "nb" : "std"}`;
  const existing =
    capabilitiesInFlight.get(key) ??
    (!options?.force ? capabilitiesInFlight.get(`${home}\0${rdTag}\0force`) : undefined) ??
    (!options?.force && options?.nonBlocking ? capabilitiesInFlight.get(`${home}\0${rdTag}\0std`) : undefined);
  if (existing) return existing;

  const task = (async (): Promise<Capabilities> => {
    if (options?.force) {
      resetExecutionEnvironmentCache();
    }
    // Prepare WorkBuddy CLI wrappers BEFORE executionEnvironment() populates PATH cache, so newly created
    // ~/.workbuddy/bin and %LOCALAPPDATA%\workbuddy\bin directories are never missed on first boot.
    const workbuddyInstalled = isWorkbuddyInstalled(home);
    if (workbuddyInstalled) {
      await ensureWorkbuddyCliInstalled(home);
    }
    const env = await executionEnvironment({ refresh: Boolean(options?.force) });
    const caps: Capabilities = {};
    let pendingModels = false;
    const wbExtraDirs = [
      join(home, ".workbuddy", "bin"),
      join(home, "AppData", "Local", "workbuddy", "bin"),
      join(home, ".local", "bin"),
    ];
    // Run independent agent capability probes & environment fingerprinting concurrently
    const [claudeInfo, codexInfo, agyInfo, wbInfo, acpFound, envFingerprint] = await Promise.all([
      (async () => {
        const claude = await findExecutable(["claude", "claude-code"], env);
        return claude ? claudeCapabilities(claude, home) : undefined;
      })(),
      (async () => {
        const codex = await findExecutable(["codex", "codex-cli"], env);
        return codex ? codexCapabilities(codex, home) : undefined;
      })(),
      (async () => {
        const agy = await antigravityExecutable(home);
        return agy ? antigravityCapabilities(agy, home) : undefined;
      })(),
      (async () => {
        if (!workbuddyInstalled) return undefined;
        const wb = await findExecutable(["workbuddy_cli.mjs", "workbuddy.cmd", "workbuddy", "codebuddy"], env, undefined, wbExtraDirs);
        return wb ? workbuddyCapabilities(wb, home) : undefined;
      })(),
      (async () => {
        let customAcp: ReturnType<typeof allAcpAgents> = [];
        try {
          const cfg = await loadConfig({ home });
          customAcp = allAcpAgents(cfg.customAcpAgents);
        } catch {
          customAcp = allAcpAgents();
        }
        return Promise.all(
          customAcp.map(async (a) => {
            const path = await findExecutable(a.bins, env);
            if (!path) return [a, undefined, undefined] as const;
            const cached = readCachedAcpModels(a.id, home);
            let discovered = cached?.models ?? [];
            if (a.id === "gemini" && !discovered.length) {
              if (options?.nonBlocking) {
                const memCached = getCachedGeminiCliModels(path);
                if (memCached !== undefined) {
                  discovered = memCached.filter((m) => m.id.trim().length > 0);
                } else {
                  pendingModels = true;
                  const notify = options.onRefreshed;
                  void probeGeminiCliModels(path, env).then((probed) => {
                    if (probed.length > 0) {
                      if (cachedCapabilities?.home === home) cachedCapabilities = null;
                      notify?.();
                    }
                  });
                }
              } else {
                const probed = await probeGeminiCliModels(path, env);
                discovered = probed.filter((m) => m.id.trim().length > 0);
              }
            }
            return [a, path, { models: discovered, defaultModel: cached?.defaultModel ?? "" }] as const;
          }),
        );
      })(),
      probeEnvironmentFingerprint(home, { remoteDesktopSupported }).catch((err) => {
        logDaemonDiagIfUnexpected("capabilities.probeEnvironment", err);
        return undefined;
      }),
    ]);
    if (claudeInfo) {
      caps.claude = claudeInfo;
      caps.claude_code = claudeInfo;
    }
    if (codexInfo) caps.codex = codexInfo;
    if (agyInfo) caps.antigravity = agyInfo;
    if (wbInfo) caps.workbuddy = wbInfo;
    for (const [a, path, acpModels] of acpFound) {
      if (!path) continue;
      const models = [
        { id: "", name: `默认模型（跟随 ${a.label} 配置）`, desc: "", is_default: true },
        ...(acpModels?.models ?? []),
      ];
      caps[a.id] = {
        tool: a.id,
        label: a.label,
        available: true,
        protocol: "acp",
        path,
        models,
        default_model: acpModels?.defaultModel ?? "",
        supports_effort: false,
        default_effort: "",
        effort_options: [],
      };
    }
    if (envFingerprint) {
      caps.environment = envFingerprint;
    }
    cachedCapabilities = { caps, expiresAt: Date.now() + 15000, home, remoteDesktopSupported, pendingModels };
    return caps;
  })().finally(() => {
    if (capabilitiesInFlight.get(key) === task) capabilitiesInFlight.delete(key);
  });
  capabilitiesInFlight.set(key, task);
  return task;
}
