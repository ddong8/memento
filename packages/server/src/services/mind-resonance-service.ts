// Mind resonance: user context injected before an agent/ask works on a request
// (server/server/services/mind_resonance_service.py).
import { pgMs } from "../pytime";
import { createHash, randomUUID } from "node:crypto";
import zhCommonWords from "../data/zh-common-words.json";

import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix, cacheGet, cacheSet } from "../cache";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import {
  documents,
  knowledgeEntities,
  knowledgeObservations,
  knowledgeRelations,
  learningEvals,
  machines,
  projects,
  userMemories,
} from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { CODE_BLUEPRINT_TITLES, codeBlueprintPath, pickFreshest } from "./blueprint-pick";
import { cluster, PREFIX } from "./cluster";
import { callEmbeddingServer, resolveUserEmbeddingSettings } from "./embedding";
import { findEntity } from "./entity-canon";
import {
  cosineVecSim,
  feedbackMultiplier,
  matchPublishedSkills,
  score,
  termsFor,
  touchRecalled,
  trackInjectedMemories,
  trackSessionInjection,
  truncateAtSentenceBoundary,
} from "./guidance-service";
import { getPublishedProfile } from "./profile-read";
import { splitProfileScopes } from "./profile-scopes";
import { isRerankConfigured, rerankPassages, resolveUserRerankSettings } from "./rerank";
import { cleanText } from "./session-compactor";
import { segment, STOPWORDS } from "./tokenize";
import { warmUserBlueprint } from "./user-blueprint-service";

export interface DomainScenario {
  id: string;
  name: string;
  keywords: readonly string[];
  mindset: string;
  target_project: string | null;
  anchors: string[];
  search_query_extras: string;
  defense_rules: string[];
  device_affinity: string | null;
}

export const DEFAULT_DOMAIN_SCENARIOS: DomainScenario[] = [
  {
    id: "evolution_memory",
    name: "AI 记忆与自进化底座",
    keywords: ["自进化", "心领神会", "懂我", "记忆", "画像", "dreaming", "mcp", "profile", "agentic"],
    mindset: "持续沉淀长期规则、技能与避坑经验，打破工具孤岛，深入定位根因并一次做到位。",
    target_project: null,
    anchors: ["心领神会", "常驻画像", "自进化", "避坑"],
    search_query_extras: "心领神会 常驻画像 自进化",
    defense_rules: [
      "1) 仔细深入调查问题，从根子上彻底解决，避免重复出现；一次做到位，交付前本地类型检查与自测确认通过。",
      "2) 直接给结论和指令，不绕弯子、不废话、不反问用户。",
    ],
    device_affinity: null,
  },
  {
    id: "data_pipeline",
    name: "数据采集、清洗与资产治理",
    keywords: ["抓取", "爬虫", "爬取", "数据源", "数据清洗", "etl", "标注", "数据集", "资产登记"],
    mindset: "先校验输入与字段完整性，修改前备份原始数据，明确去重与统计口径并提供可溯源登记。",
    target_project: null,
    anchors: ["数据清洗", "字段对齐", "去重", "备份", "资产登记"],
    search_query_extras: "数据清洗 备份 溯源",
    defense_rules: [
      "1) 批量处理或修改数据前先备份原表或导出副本；数据操作倾向打标记而非硬删除，便于审计追踪。",
      "2) 输入先做内容类型校验，明确去重键与统计口径。",
    ],
    device_affinity: "linux",
  },
  {
    id: "ui_performance",
    name: "前端交互性能与视觉体验",
    keywords: ["前端", "tab", "切换", "卡顿", "渲染", "ui", "aurora", "延迟", "流畅", "动画", "保活", "适配"],
    mindset: "交互零延迟、避免卡顿与阻塞主线程；界面克制精致并兼顾桌面端与移动端响应式适配。",
    target_project: null,
    anchors: ["交互零延迟", "响应式适配", "缓存", "流式输出"],
    search_query_extras: "零延迟 保活 页面流畅",
    defense_rules: [
      "1) 交互零延迟、避免卡顿与页面卡死，重视前端性能与流畅体验。",
      "2) 界面美观克制，确保移动端与窄屏下无横向溢出。",
    ],
    device_affinity: "mac",
  },
  {
    id: "devops_release",
    name: "发布交付与无故障上线",
    keywords: ["发布", "部署", "k8s", "pod", "release", "tag", "更新", "发版", "构建", "docker", "fleet", "gitops", "kubectl", "流水线", "上线", "镜像"],
    mindset: "发版前必查历史经验避免重踩坑；确认 CI 通过、所有副本滚动生效并做线上接口验收。",
    target_project: null,
    anchors: ["CI", "release", "tag", "部署", "kustomization"],
    search_query_extras: "发布 流水线 部署 验证",
    defense_rules: [
      "1) 发版前必查历史经验避免重踩坑，确认代码发版打 tag 且所有目标副本均已滚动就绪。",
      "2) 改动涉及发布元数据时，严格校验版本号、产物摘要与线上接口健康检查。",
      "3) 发布、部署与线上验收全流程闭环完成，验证生效后再报告完成。",
    ],
    device_affinity: "linux",
  },
  {
    id: "data_safety",
    name: "数据资产安全与审计",
    keywords: ["删除", "解绑", "设备", "machine", "归档", "purge", "清理数据", "备份"],
    mindset: "修改前先备份原表数据；倾向打标记归档而非物理硬删除便于审计；删除设备允许保留数据。",
    target_project: null,
    anchors: ["归档", "备份", "保留标记", "审计"],
    search_query_extras: "数据安全 备份 归档 审计",
    defense_rules: [
      "1) 修改数据前先备份原表数据；数据操作倾向打标记而非硬删除，便于审计追踪。",
      "2) 设备解绑或数据清理操作确保可溯源与可恢复。",
    ],
    device_affinity: null,
  },
];

interface DynamicScenarioEntry {
  scenario: DomainScenario;
  memoryId?: string;
  embedding?: number[] | null;
}

const GLOBAL_BUCKET = "__global__";
const userScenarioBuckets = new Map<string, Map<string, DynamicScenarioEntry>>();
const userBucketLoadedAt = new Map<string, number>();
const SCENARIO_RELOAD_MS = 600_000;
const VECTOR_SCENARIO_MIN_COSINE = 0.58;
export const SCENARIO_CACHE_BUST_CHANNEL = `${PREFIX}mind-resonance-scenarios-bust`;
let reloadTimer: ReturnType<typeof setInterval> | null = null;

/** Applies a cross-replica scenario cache mutation/invalidation received over cluster pub/sub. */
export function handleScenarioCacheBustMessage(msg: Record<string, unknown>): boolean {
  if (msg.origin === cluster.podId) return false;
  const action = typeof msg.action === "string" ? msg.action : "";
  const uid = typeof msg.userId === "string" && msg.userId ? msg.userId : null;
  if (action === "register" && msg.scenario && typeof msg.scenario === "object") {
    try {
      const norm = normalizeScenario(msg.scenario as Record<string, unknown>);
      const emb = Array.isArray(msg.embedding) ? (msg.embedding as number[]) : null;
      const memId = typeof msg.memoryId === "string" ? msg.memoryId : undefined;
      bucketFor(uid).set(norm.id, { scenario: norm, memoryId: memId, embedding: emb });
      if (uid) userBucketLoadedAt.set(uid, Date.now());
      return true;
    } catch {
      return false;
    }
  }
  if (action === "unregister" && typeof msg.scenarioId === "string" && msg.scenarioId) {
    const b = userScenarioBuckets.get(uid || GLOBAL_BUCKET);
    if (b) b.delete(msg.scenarioId);
    return true;
  }
  if (action === "invalidate") {
    if (uid) {
      userScenarioBuckets.delete(uid);
      userBucketLoadedAt.delete(uid);
    } else {
      for (const key of [...userScenarioBuckets.keys()]) {
        if (key !== GLOBAL_BUCKET) {
          userScenarioBuckets.delete(key);
          userBucketLoadedAt.delete(key);
        }
      }
    }
    return true;
  }
  return false;
}

cluster.on(SCENARIO_CACHE_BUST_CHANNEL, (_ch, msg) => {
  handleScenarioCacheBustMessage(msg);
});

function bucketFor(userId?: string | null): Map<string, DynamicScenarioEntry> {
  const key = userId || GLOBAL_BUCKET;
  let b = userScenarioBuckets.get(key);
  if (!b) {
    b = new Map();
    userScenarioBuckets.set(key, b);
  }
  return b;
}

function normalizeScenario(scenario: Record<string, unknown>): DomainScenario {
  const sid = String(scenario.id ?? "").trim();
  if (!sid) throw new Error("Scenario must contain an 'id' field");
  const anchors = Array.isArray(scenario.anchors) ? scenario.anchors.map((a) => String(a).trim()).filter(Boolean) : [];
  return {
    id: sid,
    name: String(scenario.name ?? sid).trim(),
    keywords: Array.isArray(scenario.keywords) ? scenario.keywords.map((k) => String(k).trim()).filter(Boolean) : [],
    mindset: String(scenario.mindset ?? "").trim(),
    target_project: String(scenario.target_project ?? "").trim() || null,
    anchors,
    search_query_extras: String(scenario.search_query_extras ?? anchors.slice(0, 3).join(" ")).trim(),
    defense_rules: Array.isArray(scenario.defense_rules) ? scenario.defense_rules.map((r) => String(r).trim()).filter(Boolean) : [],
    device_affinity: scenario.device_affinity ? String(scenario.device_affinity) : null,
  };
}

function mergedEntriesForUser(userId?: string | null): DynamicScenarioEntry[] {
  const globalB = userScenarioBuckets.get(GLOBAL_BUCKET);
  const userB = userId ? userScenarioBuckets.get(userId) : undefined;
  const merged: DynamicScenarioEntry[] = [];
  const seen = new Set<string>();
  for (const def of DEFAULT_DOMAIN_SCENARIOS) {
    const override = userB?.get(def.id) ?? globalB?.get(def.id);
    merged.push(override ? { ...override, scenario: { ...override.scenario } } : { scenario: { ...def } });
    seen.add(def.id);
  }
  if (globalB) {
    for (const [id, entry] of globalB) {
      if (!seen.has(id)) {
        const override = userB?.get(id) ?? entry;
        merged.push({ ...override, scenario: { ...override.scenario } });
        seen.add(id);
      }
    }
  }
  if (userB) {
    for (const [id, entry] of userB) {
      if (!seen.has(id)) {
        merged.push({ ...entry, scenario: { ...entry.scenario } });
        seen.add(id);
      }
    }
  }
  return merged;
}

export function registerScenario(
  scenario: Record<string, unknown>,
  opts?: { userId?: string | null; memoryId?: string; embedding?: number[] | null; broadcast?: boolean },
): DomainScenario {
  const norm = normalizeScenario(scenario);
  bucketFor(opts?.userId).set(norm.id, {
    scenario: norm,
    memoryId: opts?.memoryId,
    embedding: opts?.embedding ?? null,
  });
  if (opts?.broadcast !== false) {
    cluster.publish(SCENARIO_CACHE_BUST_CHANNEL, {
      action: "register",
      userId: opts?.userId ?? null,
      scenario: norm,
      memoryId: opts?.memoryId ?? null,
      embedding: opts?.embedding ?? null,
    });
  }
  return norm;
}

export function unregisterScenario(
  scenarioId: string,
  userId?: string | null,
  opts?: { broadcast?: boolean },
): boolean {
  const b = userScenarioBuckets.get(userId || GLOBAL_BUCKET);
  const removed = b ? b.delete(scenarioId) : false;
  if (opts?.broadcast !== false) {
    cluster.publish(SCENARIO_CACHE_BUST_CHANNEL, {
      action: "unregister",
      userId: userId ?? null,
      scenarioId,
    });
  }
  return removed;
}

/** Drops in-process scenario cache for a user (or all users) and broadcasts invalidation to peer replicas. */
export function invalidateScenarioCache(userId?: string | null, opts?: { broadcast?: boolean }): void {
  const uid = userId || null;
  if (uid) {
    userScenarioBuckets.delete(uid);
    userBucketLoadedAt.delete(uid);
  } else {
    for (const key of [...userScenarioBuckets.keys()]) {
      if (key !== GLOBAL_BUCKET) {
        userScenarioBuckets.delete(key);
        userBucketLoadedAt.delete(key);
      }
    }
  }
  if (opts?.broadcast !== false) {
    cluster.publish(SCENARIO_CACHE_BUST_CHANNEL, { action: "invalidate", userId: uid });
  }
}

export function getAllScenarios(userId?: string | null): DomainScenario[] {
  return mergedEntriesForUser(userId).map((e) => ({ ...e.scenario }));
}

export async function loadDynamicScenariosFromDb(db: Db, userId?: string | null): Promise<DomainScenario[]> {
  const loaded: DomainScenario[] = [];
  try {
    const conds = [
      inArray(userMemories.category, ["resonance_scenario", "scenario", "custom_scenario"]),
      eq(userMemories.status, "active"),
      eq(userMemories.isFolder, false),
    ];
    if (userId) conds.push(eq(userMemories.userId, userId));
    const mems = await db
      .select({
        id: userMemories.id,
        userId: userMemories.userId,
        content: userMemories.content,
        embedding: userMemories.embedding,
      })
      .from(userMemories)
      .where(and(...conds));

    const nextByUser = new Map<string, Map<string, DynamicScenarioEntry>>();
    if (userId) nextByUser.set(userId, new Map());

    for (const m of mems) {
      try {
        const data = JSON.parse(m.content) as Record<string, unknown>;
        if (!data || typeof data !== "object" || !data.id) continue;
        const norm = normalizeScenario(data);
        let b = nextByUser.get(m.userId);
        if (!b) {
          b = new Map();
          nextByUser.set(m.userId, b);
        }
        b.set(norm.id, {
          scenario: norm,
          memoryId: m.id,
          embedding: Array.isArray(m.embedding) ? m.embedding : null,
        });
        loaded.push(norm);
      } catch {
        /* ignore malformed scenario json */
      }
    }

    const nowMs = Date.now();
    if (userId) {
      userScenarioBuckets.set(userId, nextByUser.get(userId) ?? new Map());
      userBucketLoadedAt.set(userId, nowMs);
    } else {
      // Replace all per-user buckets while keeping GLOBAL_BUCKET untouched for explicit registerScenario calls
      for (const key of [...userScenarioBuckets.keys()]) {
        if (key !== GLOBAL_BUCKET && !nextByUser.has(key)) {
          userScenarioBuckets.delete(key);
          userBucketLoadedAt.delete(key);
        }
      }
      for (const [uid, b] of nextByUser) {
        userScenarioBuckets.set(uid, b);
        userBucketLoadedAt.set(uid, nowMs);
      }
    }
  } catch {
    /* ignore */
  }
  return loaded;
}

export function startDynamicScenarioReloader(db: Db): void {
  if (reloadTimer) return;
  void loadDynamicScenariosFromDb(db);
  reloadTimer = setInterval(() => void loadDynamicScenariosFromDb(db), SCENARIO_RELOAD_MS);
  reloadTimer.unref?.();
}

export function stopDynamicScenarioReloader(): void {
  if (reloadTimer) {
    clearInterval(reloadTimer);
    reloadTimer = null;
  }
}

const FALLBACK_GENERAL_SCENARIO: DomainScenario = {
  id: "general_engineering",
  name: "工程研发与深度协同",
  keywords: [],
  mindset: "直接给结论和指令，不绕弯子、不废话、不反问；仔细深入调查从根子上彻底解决；一次做到位，交付前自测确认。",
  target_project: null,
  anchors: [],
  search_query_extras: "",
  defense_rules: [
    "1) 仔细深入调查问题，从根子上彻底解决；一次做到位，交付前本地类型检查与自测确认通过。",
    "2) 直接给结论和指令，不绕弯子、不废话、不反问用户。",
  ],
  device_affinity: null,
};

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function detectScenario(
  terms: string[],
  rawText = "",
  extraScenarios?: DomainScenario[],
  userId?: string | null,
): DomainScenario {
  const lowText = rawText.toLowerCase();
  const termSet = new Set(terms.map((t) => t.toLowerCase()));
  let best: DomainScenario | null = null;
  let bestScore = 0;
  const base = getAllScenarios(userId);
  const pool = extraScenarios?.length ? [...base, ...extraScenarios] : base;
  for (const scen of pool) {
    let sc = 0;
    for (const rawK of scen.keywords) {
      const k = rawK.toLowerCase();
      if (!k) continue;
      if (lowText.includes(k)) sc += 2;
      if (termSet.has(k)) sc += 1;
    }
    if (sc > bestScore) {
      bestScore = sc;
      best = scen;
    }
  }
  if (best && bestScore >= 2) return best;
  return { ...FALLBACK_GENERAL_SCENARIO };
}

async function detectScenarioForUser(
  db: Db,
  settings: Settings | undefined,
  redis: Redis | null,
  userId: string,
  terms: string[],
  rawText: string,
): Promise<{ scenario: DomainScenario; memoryId?: string }> {
  const lastLoad = userBucketLoadedAt.get(userId) ?? 0;
  if (!lastLoad || Date.now() - lastLoad > SCENARIO_RELOAD_MS) {
    await loadDynamicScenariosFromDb(db, userId);
  }
  const entries = mergedEntriesForUser(userId);
  const lowText = rawText.toLowerCase();
  const termSet = new Set(terms.map((t) => t.toLowerCase()));

  let best: DynamicScenarioEntry | null = null;
  let bestScore = 0;
  for (const entry of entries) {
    let sc = 0;
    for (const rawK of entry.scenario.keywords) {
      const k = rawK.toLowerCase();
      if (!k) continue;
      if (lowText.includes(k)) sc += 2;
      if (termSet.has(k)) sc += 1;
    }
    if (sc > bestScore) {
      bestScore = sc;
      best = entry;
    }
  }

  // Strong keyword hit: fast path without embedding round-trip
  if (best && bestScore >= 4) {
    return { scenario: best.scenario, memoryId: best.memoryId };
  }

  // Hybrid vector routing: if user has embedded dynamic scenarios and settings are provided,
  // score semantic similarity to rescue misses where user phrasing differs from stored keywords.
  const embeddedEntries = entries.filter((e) => e.embedding && e.embedding.length > 0);
  if (settings && embeddedEntries.length > 0 && rawText.trim().length >= 4) {
    try {
      const vecs = await callEmbeddingServer(settings, redis, [rawText.slice(0, 400)], 2);
      const qVec = vecs?.[0];
      if (qVec?.length) {
        let bestVecEntry: DynamicScenarioEntry | null = null;
        let bestSim = 0;
        for (const entry of embeddedEntries) {
          const sim = cosineSimilarity(qVec, entry.embedding!);
          if (sim > bestSim) {
            bestSim = sim;
            bestVecEntry = entry;
          }
        }
        if (bestVecEntry && bestSim >= VECTOR_SCENARIO_MIN_COSINE) {
          // Prefer semantic match if keyword score was absent or weak (< 4) and vector match is confident
          if (!best || bestScore < 2 || bestSim >= 0.68) {
            return { scenario: bestVecEntry.scenario, memoryId: bestVecEntry.memoryId };
          }
        }
      }
    } catch {
      /* fail open to keyword result */
    }
  }

  if (best && bestScore >= 2) {
    return { scenario: best.scenario, memoryId: best.memoryId };
  }
  return { scenario: { ...FALLBACK_GENERAL_SCENARIO } };
}

const ENTITY_CANDIDATES = 200;
const DISPATCH_ACTIONS = new Set(["agent", "ask", "chat"]);
const FILLER_EN = new Set(
  (
    "test testing code user users request session http https com www ok okay hi hello hey yes no please help run " +
    "use new add fix get set out ran being continued summary ping echo true false none null this that with from " +
    "have what when where which will would should could your about into just like make more only some than them " +
    "then there these they very want work also back been both each even here how its many most much must other " +
    "over same such sure take thing those through upon well were while who why year"
  ).split(" "),
);
// How common a Chinese word is, from jieba's IDF table as the Python server read it (filler < 6 ≤ common < 8).
// The TS port had two hand lists of 40 words, so "全部" or "客户" counted as naming something (2026-12-03,
// caught by the Python parity tests).
const COMMON_ZH_LOW = new Set<string>(zhCommonWords.low);
const COMMON_ZH_MID = new Set<string>(zhCommonWords.mid);
const CJK_RE = /[\u4e00-\u9fff]/;
const PARTICLES_RE = /[了吗呢吧啊呀么的嘛哦]+$/;

export function termSpecificity(term: string): number {
  if (STOPWORDS.has(term) || !/[a-z\u4e00-\u9fff]/.test(term)) return 0;
  if (CJK_RE.test(term)) {
    const base = term.replace(PARTICLES_RE, "");
    if (base.length < 2) return 0;
    if (COMMON_ZH_LOW.has(base)) return 0;
    if (COMMON_ZH_MID.has(base)) return 0.5;
    return 1.0;
  }
  const w = term.replace(/^[:.]+|[:.]+$/g, "");
  if (FILLER_EN.has(w) || w.length < 2) return 0;
  return w.length === 2 ? 0.5 : 1.0;
}

export function pitfallTerms(query: string, action?: string | null): string[] {
  const low = (query || "").toLowerCase();
  const raw = new Set(low.split(/[\s_\-/,，;；]+/).filter(Boolean));
  const tokens = new Set(segment(query || "").map((t) => t.toLowerCase().trim()));
  return termsFor(action, query).filter((t) => t.length >= 2 && !(raw.has(t) && CJK_RE.test(t) && !tokens.has(t)));
}

const PITFALL_MIN_SHARE = 0.94;
const PITFALL_KEEP_SHARE = 0.6;
const PITFALL_MIN_CORPUS = 50;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fetchScopedAndGeneralRules(
  db: Db,
  user: { id: string },
  terms: string[],
  scenario: DomainScenario,
  project: string | null,
  queryVector?: number[] | null,
): Promise<{ scopedRules: string[]; generalRules: string[]; knownProjects: string[]; recalledRuleIds: string[] }> {
  let scopedRules: string[] = [];
  let generalRules: string[] = [];
  let knownProjects: string[] = [];
  const recalledRuleIds: string[] = [];
  try {
    const prof = await getPublishedProfile(db, user);
    if (prof?.content) {
      const scopes = splitProfileScopes(prof.content);
      knownProjects = Object.keys(scopes.projects).filter(Boolean);
      const targetProj = (project || "").trim().toLowerCase() || (scenario.target_project || "").trim().toLowerCase();
      if (targetProj) {
        for (const [pName, lines] of Object.entries(scopes.projects)) {
          if (pName.toLowerCase().includes(targetProj) || targetProj.includes(pName.toLowerCase())) {
            scopedRules.push(...lines);
          }
        }
        if (!scopedRules.length) {
          let inTarget = false;
          for (const line of prof.content.split("\n")) {
            const hm = /^#{2,4}\s+([a-zA-Z0-9_\-\u4e00-\u9fa5]+)/.exec(line.trim());
            if (hm) {
              const hName = hm[1]!.toLowerCase();
              inTarget = hName.includes(targetProj) || targetProj.includes(hName);
              continue;
            }
            if (inTarget) {
              const st = line.trim();
              if (st.startsWith("-")) scopedRules.push(st.replace(/^[-* \t]+/, ""));
              else if (st.startsWith("#")) inTarget = false;
            }
          }
        }
      }
      scopedRules = scopedRules
        .map((line, i) => ({ line, i, sc: score(line, terms) }))
        .sort((a, b) => b.sc - a.sc || a.i - b.i)
        .map((x) => x.line);

      const genLines = scopes.general
        .split("\n")
        .filter((l) => l.trim().startsWith("-"))
        .map((l) => l.trim().replace(/^[-* \t]+/, "").replace(/[-* \t]+$/, ""))
        .filter(Boolean);
      generalRules = genLines.sort((a, b) => score(b, terms) - score(a, terms)).slice(0, 4);
    }

    // Also include active auto-accepted / high-utility rule memories (including those stored when published
    // profile was saturated), ranked by hybrid lexical + semantic relevance * feedbackMultiplier so newly learned rules take effect immediately.
    const ruleMems = await db
      .select({
        id: userMemories.id,
        content: userMemories.content,
        source: userMemories.source,
        feedbackPos: userMemories.feedbackPos,
        feedbackNeg: userMemories.feedbackNeg,
        treePath: userMemories.treePath,
        embedding: userMemories.embedding,
      })
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, ["rule", "rules", "preference"]),
        ),
      )
      .orderBy(desc(userMemories.updatedAt))
      .limit(100);
    if (ruleMems.length) {
      const existingNorm = new Set(
        [...scopedRules, ...generalRules].map((s) => s.replace(/[\s，,。.；;：:！!？?、\-*]+/g, "").toLowerCase()),
      );
      const scoredAuto = ruleMems
        .filter((m) => m.source === "correction" || (m.feedbackPos ?? 0) > 0)
        .map((m) => {
          const clean = (m.content || "").trim();
          const norm = clean.replace(/[\s，,。.；;：:！!？?、\-*]+/g, "").toLowerCase();
          const lex = score(clean, terms);
          const emb = Array.isArray(m.embedding) ? (m.embedding as number[]) : null;
          const sim = queryVector?.length && emb?.length ? cosineVecSim(queryVector, emb) : 0;
          const semBoost = sim >= 0.45 ? (sim - 0.35) * 6 : 0;
          const base = Math.max(0.5, lex + semBoost);
          const mult = feedbackMultiplier(m.feedbackPos, m.feedbackNeg);
          return { id: m.id, clean, norm, sc: base * mult };
        })
        .filter((x) => x.clean.length >= 4 && !existingNorm.has(x.norm))
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 3);
      for (const x of scoredAuto) {
        if (!existingNorm.has(x.norm)) {
          existingNorm.add(x.norm);
          generalRules.unshift(x.clean);
          recalledRuleIds.push(x.id);
        }
      }
      generalRules = generalRules.slice(0, 5);
    }
  } catch {
    /* ignore */
  }
  return { scopedRules, generalRules, knownProjects, recalledRuleIds };
}

export function isNonEmptyGraphEntity(ent: {
  summary?: string | null;
  observations?: readonly string[] | null;
  relations?: readonly string[] | null;
}): boolean {
  return Boolean(
    (ent.summary && ent.summary.trim().length > 0) ||
      (ent.observations && ent.observations.length > 0) ||
      (ent.relations && ent.relations.length > 0),
  );
}

async function fetchGraphEntities(
  db: Db,
  user: { id: string; llmSettings?: unknown },
  terms: string[],
  limitEntities: number,
  targetProject?: string | null,
  rankTerms?: string[],
  opts?: { query?: string; settings?: Settings },
) {
  const rk = rankTerms ?? terms;
  const out: { name: string; type: string; summary: string; observations: string[]; relations: string[] }[] = [];
  const valid = terms.slice(0, 12).map((t) => t.trim()).filter(Boolean);
  if (!valid.length && !targetProject) return out;
  try {
    const regexPattern = valid.length ? valid.map(escapeRegex).join("|") : escapeRegex(targetProject || "");
    const entRows = await db
      .select()
      .from(knowledgeEntities)
      .where(
        and(
          eq(knowledgeEntities.userId, user.id),
          sql`(knowledge_entities.name || ' ' || coalesce(knowledge_entities.summary, '')) ~* ${regexPattern}`,
        ),
      )
      .orderBy(
        sql`CASE WHEN ${knowledgeEntities.name} ~* ${regexPattern} THEN 0 ELSE 1 END`,
        desc(knowledgeEntities.updatedAt),
      )
      .limit(ENTITY_CANDIDATES);

    const nowMs = Date.now();
    const affinity = (ent: typeof knowledgeEntities.$inferSelect) => {
      const hasSummary = Boolean(!ent.staleAt && ent.summary && ent.summary.trim().length > 0);
      const base = score(`${ent.name} ${ent.summary || ""}`, rk) + 2 * score(ent.name, rk);
      const tMs = pgMs(ent.updatedAt || ent.createdAt) ?? Number.NaN;
      const temporal = Number.isFinite(tMs) ? 1 / (1 + Math.max(0, (nowMs - tMs) / 86_400_000) / 7) : 0.5;
      let decayed = base * (0.4 + 0.6 * temporal) + (hasSummary ? 1.5 : 0);
      if (targetProject) {
        const lp = targetProject.toLowerCase();
        if (ent.name.toLowerCase().includes(lp) || (ent.summary || "").toLowerCase().includes(lp)) decayed += 15;
      }
      return decayed;
    };

    // Fetch a wider candidate pool so filtering out empty-shell entities still fills `limitEntities`.
    const candidateCap = Math.min(20, Math.max(limitEntities * 3, 12));
    const sortedEnts = [...entRows].sort((a, b) => affinity(b) - affinity(a)).slice(0, candidateCap);
    if (!sortedEnts.length) return out;

    const entIds = sortedEnts.map((e) => e.id);
    const obsMap = new Map<string, string[]>(entIds.map((id) => [id, []]));
    const obsRows = await db
      .select({ eid: knowledgeObservations.entityId, content: knowledgeObservations.content })
      .from(knowledgeObservations)
      .where(inArray(knowledgeObservations.entityId, entIds))
      .orderBy(desc(knowledgeObservations.observedAt));
    for (const r of obsRows) {
      const list = obsMap.get(r.eid);
      if (list && list.length < 2 && r.content?.trim()) list.push(r.content.trim());
    }

    const relMap = new Map<string, { rel: string; targetId: string; targetName: string }[]>(entIds.map((id) => [id, []]));
    const relRows = await db
      .select({
        sid: knowledgeRelations.sourceId,
        rtype: knowledgeRelations.relationType,
        tid: knowledgeEntities.id,
        tname: knowledgeEntities.name,
      })
      .from(knowledgeRelations)
      .innerJoin(knowledgeEntities, eq(knowledgeRelations.targetId, knowledgeEntities.id))
      .where(inArray(knowledgeRelations.sourceId, entIds));
    const targetIds: string[] = [];
    for (const r of relRows) {
      const list = relMap.get(r.sid);
      if (list && list.length < 2) {
        list.push({ rel: r.rtype, targetId: r.tid, targetName: r.tname });
        targetIds.push(r.tid);
      }
    }

    const secondHopMap = new Map<string, string[]>();
    if (targetIds.length) {
      const hop2Rows = await db
        .select({
          sid: knowledgeRelations.sourceId,
          rtype: knowledgeRelations.relationType,
          name: knowledgeEntities.name,
        })
        .from(knowledgeRelations)
        .innerJoin(knowledgeEntities, eq(knowledgeRelations.targetId, knowledgeEntities.id))
        .where(inArray(knowledgeRelations.sourceId, targetIds.slice(0, 6)));
      for (const r of hop2Rows) {
        const list = secondHopMap.get(r.sid) ?? [];
        if (list.length < 1) {
          list.push(`${r.rtype} → ${r.name}`);
          secondHopMap.set(r.sid, list);
        }
      }
    }

    const enriched: { name: string; type: string; summary: string; observations: string[]; relations: string[]; text: string }[] = [];
    for (const ent of sortedEnts) {
      const rels = (relMap.get(ent.id) ?? []).map((r) => {
        const h2 = secondHopMap.get(r.targetId);
        return h2?.length ? `${r.rel} → ${r.targetName} (${h2[0]})` : `${r.rel} → ${r.targetName}`;
      });
      const item = {
        name: ent.name,
        type: ent.entityType,
        summary: ent.staleAt ? "" : (ent.summary || "").trim(),
        observations: obsMap.get(ent.id) ?? [],
        relations: rels,
      };
      // Filter out zero-information empty-shell entities
      if (!isNonEmptyGraphEntity(item)) continue;
      enriched.push({
        ...item,
        text: `${item.name} (${item.type}) ${item.summary} ${item.observations.join(" ")} ${item.relations.join(" ")}`.slice(0, 600),
      });
    }

    let ordered = enriched;
    const cleanQ = (opts?.query || "").trim();
    if (ordered.length > limitEntities && cleanQ && opts?.settings) {
      const rrSettings = resolveUserRerankSettings(opts.settings, user);
      if (isRerankConfigured(rrSettings)) {
        const cap = Math.min(10, ordered.length);
        const rr = await rerankPassages(
          { ...rrSettings, rerankTimeoutMs: Math.min(rrSettings.rerankTimeoutMs, 2200) },
          cleanQ,
          ordered.slice(0, cap),
          { maxCandidates: cap },
        ).catch(() => null);
        if (rr?.used) {
          ordered = [...rr.items, ...ordered.slice(cap)];
        }
      }
    }

    for (const e of ordered.slice(0, limitEntities)) {
      out.push({
        name: e.name,
        type: e.type,
        summary: e.summary,
        observations: e.observations,
        relations: e.relations,
      });
    }
  } catch {
    /* ignore */
  }
  return out;
}

const PITFALL_SEM_MIN = 0.48;

async function fetchPitfalls(
  db: Db,
  redis: Redis | null,
  user: { id: string; llmSettings?: unknown },
  terms: string[],
  limitPitfalls: number,
  targetProject?: string | null,
  opts?: { query?: string; queryVector?: number[] | null; settings?: Settings },
) {
  const out: { id?: string; key: string; category: string; content: string }[] = [];
  const hasVec = Boolean(opts?.queryVector?.length);
  if (!terms.length && !hasVec) return out;
  try {
    const allMems = await db
      .select()
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, ["pitfall", "rule", "architecture"]),
        ),
      );
    const texts = allMems.map((m) => `${m.key} ${m.treePath || ""} ${m.content}`.toLowerCase());
    const n = Math.max(texts.length, PITFALL_MIN_CORPUS);
    const weight = new Map<string, number>();
    for (const t of new Set(terms)) {
      const spec = termSpecificity(t);
      if (spec > 0) {
        let df = 0;
        for (const x of texts) if (x.includes(t)) df++;
        weight.set(t, spec * Math.log((n + 1) / (1 + df)));
      }
    }
    const minScore = PITFALL_MIN_SHARE * Math.log((n + 1) / 2);
    const scored: { sc: number; m: (typeof allMems)[number]; text: string }[] = [];
    for (let i = 0; i < allMems.length; i++) {
      const m = allMems[i]!;
      const text = texts[i]!;
      let hit = [...weight.keys()].filter((t) => text.includes(t));
      hit = hit.filter((t) => !hit.some((o) => t !== o && o.includes(t)));
      const lexScore = hit.reduce((acc, t) => acc + (weight.get(t) ?? 0), 0);
      const emb = Array.isArray(m.embedding) ? (m.embedding as number[]) : null;
      const semSim = hasVec && emb?.length ? cosineVecSim(opts!.queryVector!, emb) : 0;
      // Semantic match allows recalling paraphrased pitfalls even when surface keywords differ
      const semScore = semSim >= PITFALL_SEM_MIN ? (semSim - 0.35) * Math.log((n + 1) / 2) * 3.2 : 0;
      let sc = lexScore + semScore;
      if (sc < minScore) continue;
      if (m.category === "pitfall") sc += 2;
      if (targetProject && (m.treePath || "").toLowerCase().includes(targetProject.toLowerCase())) sc += 2;
      sc *= feedbackMultiplier(m.feedbackPos, m.feedbackNeg);
      scored.push({ sc, m, text: `${m.key}: ${m.content}`.slice(0, 600) });
    }
    scored.sort((a, b) => b.sc - a.sc);

    let ordered = scored;
    const cleanQ = (opts?.query || "").trim();
    if (ordered.length >= 2 && cleanQ && opts?.settings) {
      const rrSettings = resolveUserRerankSettings(opts.settings, user);
      if (isRerankConfigured(rrSettings)) {
        const cap = Math.min(8, ordered.length);
        const rr = await rerankPassages(
          { ...rrSettings, rerankTimeoutMs: Math.min(rrSettings.rerankTimeoutMs, 2200) },
          cleanQ,
          ordered.slice(0, cap),
          { maxCandidates: cap },
        ).catch(() => null);
        if (rr?.used) {
          const boosted = rr.items.map((item) => {
            const rs = rr.scores.get(item) ?? 0;
            return { ...item, sc: item.sc * 0.6 + rs * 6 };
          });
          boosted.sort((a, b) => b.sc - a.sc);
          ordered = [...boosted, ...ordered.slice(cap)];
        }
      }
    }

    const best = ordered[0]?.sc ?? 0;
    const handed: string[] = [];
    for (const { sc, m } of ordered.slice(0, limitPitfalls)) {
      if (sc < PITFALL_KEEP_SHARE * best) break;
      out.push({ id: m.id, key: m.key, category: m.category, content: m.content });
      handed.push(m.id);
    }
    if (handed.length) {
      void touchRecalled(db, handed);
      void trackInjectedMemories(redis, user.id, handed);
    }
  } catch {
    /* ignore */
  }
  return out;
}

const DOMAIN_SCOPED_STUBBORN_PATTERNS: { ruleRe: RegExp; contextRe: RegExp }[] = [
  // Daily/weekly report rules only belong when the user is writing or reviewing reports
  { ruleRe: /日报|周报|月报|工作汇报/, contextRe: /日报|周报|月报|汇报|总结今天|今天做了什么|daily\s*report/i },
  // Academic paper / theoretical innovation rules only belong in research/paper sessions
  { ruleRe: /论文|审稿|投稿|消融实验|理论创新|神经模板|baseline/i, contextRe: /论文|审稿|投稿|消融|理论|实验指标|benchmark|paper|arxiv|模型训练/i },
  // Video/film production rules
  { ruleRe: /短剧|超分|语音克隆|配音|分镜|成片/, contextRe: /短剧|视频|超分|配音|克隆|分镜|filmkit|演播台|成片|video/i },
  // Chemistry / retrosynthesis domain rules
  { ruleRe: /逆合成|化合物|试剂|反应式|结构编辑器|\bcas\b|\bsmiles\b/i, contextRe: /逆合成|化合物|化学|试剂|反应|分子|pubchem|cas|smiles|eln/i },
];

/**
 * Determine whether a stubborn rule belongs in the current session context.
 * Universal collaboration rules always pass; domain-specific or other-project rules
 * are filtered out so cross-domain stubborn rules do not pollute unrelated tasks.
 */
export function isStubbornRuleRelevant(
  statement: string,
  ctx: {
    project?: string | null;
    scenario?: Pick<DomainScenario, "id" | "name" | "keywords" | "target_project"> | null;
    query?: string | null;
    knownProjects?: readonly string[];
  },
): boolean {
  const stmt = (statement || "").trim();
  if (!stmt) return false;
  const lowStmt = stmt.toLowerCase();
  const contextText = [
    ctx.project || "",
    ctx.scenario?.id || "",
    ctx.scenario?.name || "",
    ...(ctx.scenario?.keywords ?? []),
    ctx.scenario?.target_project || "",
    ctx.query || "",
  ]
    .join(" ")
    .toLowerCase();

  // 1) Check domain-scoped stubborn rule groups
  for (const group of DOMAIN_SCOPED_STUBBORN_PATTERNS) {
    if (group.ruleRe.test(stmt) && !group.contextRe.test(contextText)) {
      return false;
    }
  }

  // 2) Check explicit references to another known user project / external workspace
  const projectNames = [...new Set([...(ctx.knownProjects ?? []), "workbuddy", "pubchem", "filmkit", "easywork", "aiphacas"])]
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length >= 3);
  const currentProj = (ctx.project || ctx.scenario?.target_project || "").trim().toLowerCase();
  for (const pName of projectNames) {
    if (currentProj && (currentProj.includes(pName) || pName.includes(currentProj))) continue;
    const escaped = escapeRegex(pName);
    const mentionsOtherProject = /^[a-z0-9_-]+$/.test(pName)
      ? new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(lowStmt)
      : lowStmt.includes(pName);
    if (mentionsOtherProject && !contextText.includes(pName)) {
      return false;
    }
  }

  return true;
}

async function fetchStubbornRules(
  db: Db,
  redis: Redis | null,
  userId: string,
  ctx?: {
    project?: string | null;
    scenario?: Pick<DomainScenario, "id" | "name" | "keywords" | "target_project"> | null;
    query?: string | null;
    knownProjects?: readonly string[];
  },
): Promise<{ statement: string; times: number }[]> {
  const cacheKey = `stubborn_rules:v2:${userId}`;
  let all: { statement: string; times: number }[] | null = null;
  try {
    const cached = await cacheGet(redis, cacheKey);
    if (Array.isArray(cached)) all = cached as { statement: string; times: number }[];
  } catch {
    /* ignore */
  }
  if (!all) {
    all = [];
    try {
      const rows = await db
        .select({ metrics: learningEvals.metrics })
        .from(learningEvals)
        .where(eq(learningEvals.userId, userId))
        .orderBy(desc(learningEvals.week))
        .limit(2);
      const byStmt = new Map<string, number>();
      for (const r of rows) {
        const m = r.metrics && typeof r.metrics === "object" ? (r.metrics as Record<string, unknown>) : null;
        const list = Array.isArray(m?.stubborn) ? (m!.stubborn as Record<string, unknown>[]) : [];
        for (const item of list) {
          const stmt = String(item?.statement ?? "").trim();
          const times = Number(item?.times ?? 0);
          if (stmt && times >= 1) byStmt.set(stmt, (byStmt.get(stmt) ?? 0) + times);
        }
      }
      for (const [statement, times] of [...byStmt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
        all.push({ statement, times });
      }
      await cacheSet(redis, cacheKey, all, 300).catch(() => {});
    } catch {
      /* ignore */
    }
  }
  const filtered = ctx ? all.filter((item) => isStubbornRuleRelevant(item.statement, ctx)) : all;
  return filtered.slice(0, 4);
}

async function resolveProjectName(db: Db, project: string | null | undefined): Promise<string | null> {
  const p = (project || "").trim();
  if (!p) return null;
  const uid = normalizeUuid(p);
  if (!uid) return p.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() || p;
  try {
    const [row] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, uid)).limit(1);
    return row?.title ?? null;
  } catch {
    return null;
  }
}

const ABOUT_PREFIXES = ["简介", "About", "项目", "定位", "概述"];

export function blueprintQuickSummary(md: string): string[] {
  const out: string[] = [];
  let inSec = false;
  for (const line of (md || "").split("\n")) {
    const s = line.trim();
    if (s.startsWith("## ")) {
      if (inSec) break;
      inSec = s.startsWith("## 0.");
      continue;
    }
    if (inSec && s.startsWith("- ")) {
      const item = s.slice(2).replaceAll("**", "").trim();
      if (!ABOUT_PREFIXES.some((p) => item.startsWith(p))) out.push(item);
    }
  }
  return out;
}

function quickSummary(raw: string, maxChars: number): string {
  const lines = blueprintQuickSummary(raw).map((x) => `- ${x}`);
  const out: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > maxChars) break;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n");
}

export function summarizeBlueprintMarkdown(raw: string, maxChars = 1200): string {
  if (!raw || !CODE_BLUEPRINT_TITLES.some((t) => raw.includes(t))) return "";
  const quick = quickSummary(raw, maxChars);
  if (quick) {
    const title = raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => CODE_BLUEPRINT_TITLES.some((t) => l.startsWith(t))) ?? "";
    return title ? `${title}\n${quick}` : quick;
  }
  const keep: string[] = [];
  let inMermaid = false;
  let total = 0;
  const prefixes = [
    ...CODE_BLUEPRINT_TITLES,
    "- **Project Type**:",
    "- **Core Languages**:",
    "- **Key Frameworks**:",
    "- **Infrastructure & Middleware**:",
    "| [`",
    "#### `/",
    "### Core Database Models",
  ];
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (s.startsWith("```mermaid")) {
      inMermaid = true;
      continue;
    }
    if (inMermaid) {
      if (s.startsWith("```")) inMermaid = false;
      continue;
    }
    if ([">", "| :---", "## 2.", "## 6.", "## 7.", "## 9."].some((p) => s.startsWith(p))) continue;
    if (prefixes.some((p) => s.startsWith(p))) {
      const item = s.replaceAll("**", "");
      keep.push(item);
      total += item.length + 1;
    } else if (keep.length && keep[keep.length - 1]!.startsWith("### Core Database Models") && s.startsWith("`")) {
      const item = s.slice(0, 240);
      keep.push(item);
      total += item.length + 1;
    }
    if (total >= maxChars) break;
  }
  return keep.join("\n").slice(0, maxChars);
}

async function fetchProjectBlueprintSummary(
  db: Db,
  user: { id: string },
  projectName: string | null,
  rawProjectArg?: string | null,
): Promise<string> {
  const names: string[] = [];
  for (const cand of [projectName, rawProjectArg]) {
    if (!cand?.trim()) continue;
    const leaf = cand.trim().replace(/[/\\]+$/, "").split(/[/\\]/).pop()?.trim() || "";
    if (leaf && !names.includes(leaf) && !leaf.includes("%") && leaf !== "_") names.push(leaf);
  }
  if (!names.length) return "";
  try {
    const userMachines = await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, user.id));
    if (!userMachines.length) return "";
    const mids = userMachines.map((m) => m.id);
    const conds = names.flatMap((name) => [
      ilike(projects.title, name),
      ilike(projects.slug, name),
      ilike(projects.slug, `%/${name}`),
      codeBlueprintPath(documents.relativePath, name),
    ]);
    const rows = await db
      .select({ content: documents.content, syncedAt: documents.syncedAt })
      .from(documents)
      .leftJoin(projects, eq(documents.projectId, projects.id))
      .where(and(or(...conds), codeBlueprintPath(documents.relativePath), inArray(documents.machineId, mids)))
      .orderBy(desc(documents.syncedAt))
      .limit(20);
    const best = pickFreshest(rows, (r) => r.content, (r) => r.syncedAt);
    return best?.content ? summarizeBlueprintMarkdown(best.content) : "";
  } catch {
    return "";
  }
}

function summarizeUserBlueprintMarkdown(raw: string, maxChars = 650): string {
  if (!raw || !raw.includes("# User Cognitive & Domain Blueprint")) return "";
  const quick = quickSummary(raw, maxChars);
  if (quick) return quick;
  const keep: string[] = [];
  let inMermaid = false;
  let currentSec = "";
  let total = 0;
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (s.startsWith("```mermaid")) {
      inMermaid = true;
      continue;
    }
    if (inMermaid) {
      if (s.startsWith("```")) inMermaid = false;
      continue;
    }
    if (s.startsWith("## 2.")) currentSec = "disc";
    else if (s.startsWith("## 3.")) currentSec = "dom";
    else if (s.startsWith("## 4.")) currentSec = "proj";
    else if (s.startsWith("## ")) currentSec = "";
    else if ((currentSec === "disc" || currentSec === "dom" || currentSec === "proj") && s.startsWith("| **")) {
      const parts = s.replace(/^\||\|$/g, "").split("|").map((p) => p.trim());
      if (parts.length >= 3) {
        const col0 = parts[0]!.replace(/<br\/>\*[^*]+\*/g, "").replaceAll("**", "").trim();
        const col1 = parts[1]!.replaceAll("**", "").trim();
        const col2 = parts[2]!.replaceAll("**", "").trim();
        const item = `- [${currentSec.toUpperCase()}] ${col0}: ${col1} (${col2})`;
        keep.push(item);
        total += item.length + 1;
      }
    }
    if (total >= maxChars) break;
  }
  return keep.join("\n").slice(0, maxChars);
}

// ---- Live & durable correction rules ----
const RULES_FALLBACK_MAX = 500;
const rulesFallback = new Map<string, { rules: string[]; expires: number }>();

function localRules(key: string): string[] {
  const hit = rulesFallback.get(key);
  if (hit && hit.expires > Date.now()) return [...hit.rules];
  rulesFallback.delete(key);
  return [];
}

function rememberFallback(key: string, rules: string[], ttl: number): void {
  rulesFallback.delete(key);
  rulesFallback.set(key, { rules: [...rules], expires: Date.now() + ttl * 1000 });
  while (rulesFallback.size > RULES_FALLBACK_MAX) {
    const first = rulesFallback.keys().next().value;
    if (first !== undefined) rulesFallback.delete(first);
  }
}

async function loadRules(redis: Redis | null, key: string): Promise<string[]> {
  if (redis) {
    try {
      const raw = await redis.get(key);
      rulesFallback.delete(key);
      if (raw === null) return [];
      const val = JSON.parse(raw);
      return Array.isArray(val) ? val.map(String) : [];
    } catch {
      /* fallback */
    }
  }
  return localRules(key);
}

// One atomic merge per scope. Concurrent turns may arrive on different API replicas.
const MERGE_RULES = `
local incoming = cjson.decode(ARGV[1])
local old = cjson.decode(redis.call("GET", KEYS[1]) or "[]")
local fresh, result = {}, {}
for _, rule in ipairs(incoming) do fresh[rule] = true end
for _, rule in ipairs(old) do if not fresh[rule] then table.insert(result, rule) end end
for _, rule in ipairs(incoming) do table.insert(result, rule) end
while #result > tonumber(ARGV[2]) do table.remove(result, 1) end
local encoded = cjson.encode(result)
redis.call("SET", KEYS[1], encoded, "EX", ARGV[3])
return encoded`;

async function mergeRules(redis: Redis | null, key: string, incoming: string[], cap: number, ttl: number): Promise<string[]> {
  if (!incoming.length) return loadRules(redis, key);
  if (redis) {
    try {
      const raw = await redis.eval(MERGE_RULES, 1, key, JSON.stringify(incoming), String(cap), String(ttl));
      rulesFallback.delete(key);
      return JSON.parse(String(raw)) as string[];
    } catch {
      // Keep standalone and temporarily disconnected instances bounded by the same age and count.
    }
  }
  const merged = [...localRules(key).filter((rule) => !incoming.includes(rule)), ...incoming].slice(-cap);
  rememberFallback(key, merged, ttl);
  return merged;
}

const QUESTION_PARTICLES = ["?", "？", "为什么", "怎么", "如何", "是不是", "能不能", "要不要", "有没有", "行不行", "好不好", "能否", "可否", "请问", "吗", "呢", "吧", "为何"];
const DIRECTIVE_PREFIXES = ["以后", "今后", "后续", "下次", "切记", "记住", "务必", "千万", "所有对话", "每次"];
const ACTION_DIRECTIVE_PREFIXES = ["回答时", "回复时", "写代码时", "交付前", "交付时", "输出时", "排查时", "回答", "回复", "回复中", "回答中", "发版", "发布", "部署", "提交", "改动", "重跑", "测试"];
const DIRECTIVE_WORDS_RE = /不要|严禁|杜绝|必须|统一|只能|只用|(?<![特区识级个差告类性派分辨鉴])别(?![人的])/;

export function extractLiveCorrectionRules(text: string): string[] {
  if (!text) return [];
  const rules: string[] = [];
  for (const rawClause of text.split(/[\n。；;！!，,]/)) {
    const clause = rawClause.replace(/^[ ，,、\t\r]+|[ ，,、\t\r]+$/g, "");
    if (clause.length < 4 || clause.length > 60) continue;
    if (QUESTION_PARTICLES.some((q) => clause.includes(q))) continue;
    if (["报错", "异常", "失败原因", "为什么", "提示", "堆栈"].some((e) => clause.includes(e))) continue;
    let matched: string | null = null;
    if (DIRECTIVE_PREFIXES.some((p) => clause.startsWith(p)) && DIRECTIVE_WORDS_RE.test(clause)) matched = clause;
    else if (ACTION_DIRECTIVE_PREFIXES.some((p) => clause.startsWith(p)) && DIRECTIVE_WORDS_RE.test(clause)) matched = clause;
    else if (/(?:不要|(?<![特区识级个差告类性派分辨鉴])别|严禁|杜绝)\s*(?:在|用|加|使用|包含|反问|回滚|删除|臆测|编造|截断|乱动)/.test(clause)) matched = clause;
    else if (/(?:必须|统一)\s*(?:用|在|按照|保持|使用|确认|检查|自测|先|打|记录)/.test(clause)) matched = clause;
    if (matched) {
      const clean = matched.replace(/^[ ，,、*#\- ]+|[ ，,、*#\- ]+$/g, "");
      if (clean.length >= 4 && !rules.includes(clean)) rules.push(clean);
    }
  }
  return rules.slice(0, 4);
}

const RULE_WEEK = 7 * 86400;

async function repeatedAcrossSessions(redis: Redis | null, userId: string, conversationId: string, rule: string): Promise<boolean> {
  const hash = createHash("sha256").update(rule).digest("hex");
  // Two different session ids are sufficient. Replays within one conversation never promote a rule.
  const sessions = await mergeRules(redis, `rule_sessions:${userId}:${hash}`, [conversationId], 2, RULE_WEEK);
  return sessions.length === 2;
}

export async function getUserDurableCorrections(redis: Redis | null, userId: string): Promise<string[]> {
  return loadRules(redis, `user_durable_corrections:${userId}`);
}

export async function saveUserDurableCorrection(redis: Redis | null, userId: string, rule: string): Promise<string[]> {
  const cleanR = rule.replace(/^[-*# \t\n]+|[-*# \t\n]+$/g, "");
  if (cleanR.length < 3) return [];
  const key = `user_durable_corrections:${userId}`;
  return mergeRules(redis, key, [cleanR], 20, RULE_WEEK);
}

export async function getSessionLiveRules(redis: Redis | null, userId: string, conversationId: string): Promise<string[]> {
  if (!conversationId) return [];
  return loadRules(redis, `session_live_rules:${userId}:${conversationId}`);
}

export async function saveSessionLiveRules(
  redis: Redis | null,
  userId: string,
  conversationId: string,
  newRules: string[],
): Promise<string[]> {
  if (!conversationId || !newRules.length) return [];
  const key = `session_live_rules:${userId}:${conversationId}`;
  const rules = [...new Set(newRules.map((rule) => rule.trim()).filter(Boolean))].slice(-10);
  const [live] = await Promise.all([
    mergeRules(redis, key, rules, 10, 7200),
    Promise.all(rules.map(async (rule) => {
      const explicit = ["以后", "今后", "记住", "切记", "所有对话", "永久"].some((k) => rule.includes(k));
      return explicit || await repeatedAcrossSessions(redis, userId, conversationId, rule) ? rule : null;
    })).then((approved) => {
      const durable = approved.filter((rule): rule is string => rule !== null && rule.length >= 3);
      if (durable.length) return mergeRules(redis, `user_durable_corrections:${userId}`, durable, 20, RULE_WEEK);
      return [];
    }),
  ]);
  return live;
}

export interface ResonancePayload {
  scenario: DomainScenario;
  mindset: string;
  scoped_rules: string[];
  general_rules: string[];
  entities: { name: string; type: string; summary: string; observations: string[]; relations: string[] }[];
  pitfalls: { id?: string; key: string; category: string; content: string }[];
  skills?: { slug: string; title: string; description: string }[];
  memory_ids?: string[];
  durable_corrections: string[];
  stubborn_rules?: { statement: string; times: number }[];
  blueprint_summary: string;
  user_blueprint_summary: string;
  live_rules?: string[];
}

export const DEFAULT_RESONANCE_BUDGET_CHARS = 2800;
export const DELTA_RESONANCE_BUDGET_CHARS = 1100;

export function resolveResonanceBudget(user?: { proactiveSettings?: unknown } | null): number {
  const s =
    user?.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  const raw = Number(s.resonance_budget_chars);
  if (Number.isFinite(raw) && raw >= 600) return Math.min(8000, Math.trunc(raw));
  return DEFAULT_RESONANCE_BUDGET_CHARS;
}

export async function senseResonance(
  db: Db,
  redis: Redis | null,
  user: { id: string; proactiveSettings?: unknown },
  opts: {
    query?: string | null;
    project?: string | null;
    action?: string | null;
    sessionId?: string | null;
    convId?: string | null;
    limitEntities?: number;
    limitPitfalls?: number;
    settings?: Settings;
  } = {},
): Promise<ResonancePayload> {
  const rawProjectArg = opts.project ?? null;
  const qText = cleanText(opts.query || "");
  const project = await resolveProjectName(db, rawProjectArg);
  const topicAction = opts.action && DISPATCH_ACTIONS.has(opts.action.toLowerCase()) ? null : (opts.action ?? null);
  const terms = termsFor(topicAction, project, qText);
  const matchTerms = terms.filter((t) => t.length >= 2);
  const topicTerms = termsFor(topicAction, qText).filter((t) => t.length >= 2);
  const rankTerms = topicTerms.length ? topicTerms : matchTerms;

  const effSettings = opts.settings ? resolveUserEmbeddingSettings(opts.settings, user as { llmSettings?: unknown }) : undefined;
  const semanticQuery = [project, topicAction, qText].filter(Boolean).join(" ").trim();
  const [matchedInit, queryVector] = await Promise.all([
    detectScenarioForUser(db, effSettings, redis, user.id, termsFor(topicAction, qText), `${qText} ${topicAction || ""}`),
    effSettings && semanticQuery.length >= 4
      ? callEmbeddingServer(effSettings, redis, [semanticQuery.slice(0, 500)], 3)
          .then((vecs) => vecs?.[0] ?? null)
          .catch(() => null)
      : Promise.resolve(null as number[] | null),
  ]);
  let matched = matchedInit;
  if (matched.scenario.id === "general_engineering" && project) {
    matched = await detectScenarioForUser(db, effSettings, redis, user.id, terms, `${qText} ${project} ${topicAction || ""}`);
  }
  const scenario = matched.scenario;
  if (matched.memoryId) {
    void touchRecalled(db, [matched.memoryId]);
    void trackInjectedMemories(redis, user.id, [matched.memoryId]);
  }
  const effectiveProject = project || scenario.target_project;

  const [durableCorrections, ruleBundle, entitiesData, pitfallsData, matchedSkills, blueprintSummary, cachedUserBp] =
    await Promise.all([
      getUserDurableCorrections(redis, user.id),
      fetchScopedAndGeneralRules(db, user, matchTerms, scenario, project, queryVector),
      fetchGraphEntities(db, user as { id: string; llmSettings?: unknown }, matchTerms, opts.limitEntities ?? 4, project, rankTerms, {
        query: semanticQuery,
        settings: opts.settings,
      }),
      fetchPitfalls(db, redis, user as { id: string; llmSettings?: unknown }, pitfallTerms(qText, topicAction), opts.limitPitfalls ?? 4, project, {
        query: semanticQuery,
        queryVector,
        settings: opts.settings,
      }),
      matchPublishedSkills(db, user as { id: string; proactiveSettings?: unknown; llmSettings?: unknown }, rankTerms, effectiveProject, 2, {
        query: semanticQuery,
        queryVector,
        settings: opts.settings,
        redis,
      }).catch(() => []),
      fetchProjectBlueprintSummary(db, user, effectiveProject, rawProjectArg),
      cacheGet(redis, `user:blueprint:v4:${user.id}`).catch(() => null),
    ]);
  const { scopedRules, generalRules, knownProjects, recalledRuleIds } = ruleBundle;
  const stubbornRules = await fetchStubbornRules(db, redis, user.id, {
    project: effectiveProject,
    scenario,
    query: qText,
    knownProjects,
  });

  const recalledMemIds = [
    ...(matched.memoryId ? [matched.memoryId] : []),
    ...recalledRuleIds,
    ...pitfallsData.map((p) => p.id).filter((id): id is string => Boolean(id)),
  ];
  const matchedSkillSlugs = matchedSkills.map((s) => s.slug);
  if (recalledMemIds.length || matchedSkillSlugs.length) {
    void trackSessionInjection(redis, user.id, {
      sessionId: opts.sessionId ?? null,
      convId: opts.convId ?? null,
      project: effectiveProject,
      memoryIds: recalledMemIds,
      skillSlugs: matchedSkillSlugs,
    });
  }

  const ubpMd =
    cachedUserBp && typeof cachedUserBp === "object" && typeof (cachedUserBp as { markdown?: unknown }).markdown === "string"
      ? (cachedUserBp as { markdown: string }).markdown
      : "";
  if (!ubpMd) warmUserBlueprint(db, () => redis, user);
  const userBlueprintSummary = ubpMd ? summarizeUserBlueprintMarkdown(ubpMd) : "";

  return {
    scenario,
    mindset: scenario.mindset,
    scoped_rules: scopedRules,
    general_rules: generalRules,
    entities: entitiesData,
    pitfalls: pitfallsData,
    skills: matchedSkills.map(({ slug, title, description }) => ({ slug, title, description })),
    memory_ids: recalledMemIds,
    durable_corrections: durableCorrections,
    stubborn_rules: stubbornRules,
    blueprint_summary: blueprintSummary,
    user_blueprint_summary: userBlueprintSummary,
  };
}

/** Stable fingerprint of a Mind Resonance payload so resumed sessions skip identical re-injections. */
export function resonanceSignature(res: ResonancePayload, liveRules?: string[] | null): string {
  const activeLive = liveRules?.length ? liveRules : (res.live_rules ?? []);
  const sigInput = JSON.stringify({
    sc: res.scenario?.id ?? "",
    live: activeLive.slice(0, 5),
    stub: (res.stubborn_rules ?? []).slice(0, 4).map((s) => `${s.times}:${s.statement.slice(0, 40)}`),
    dur: (res.durable_corrections ?? []).slice(-5),
    ent: (res.entities ?? []).map((e) => e.name),
    pit: (res.pitfalls ?? []).map((p) => p.key),
    sk: (res.skills ?? []).map((s) => s.slug),
    bp: (res.blueprint_summary || "").slice(0, 160),
  });
  return createHash("sha1").update(sigInput, "utf8").digest("hex").slice(0, 16);
}

/** Deduplicate accidental stacked Mind Resonance blocks in a combined system prompt (keeping the latest one). */
export function dedupeMindResonanceBlocks(text: string): string {
  const marker = "【心领神会·默契前置激活层 (Mind Resonance)】";
  if (!text || text.indexOf(marker) === text.lastIndexOf(marker)) return text;
  const segments = text.split(marker);
  const prefix = segments[0]!.trimEnd();
  const latest = segments[segments.length - 1]!;
  // Preserve any trailing non-resonance blocks (e.g. device fingerprint / reply rules) only from the latest block
  const combined = prefix ? `${prefix}\n\n${marker}${latest}` : `${marker}${latest}`;
  return combined.trim();
}

export interface RenderResonanceOptions {
  maxChars?: number;
  compactDelta?: boolean;
  skipBlueprint?: boolean;
  skipStubborn?: boolean;
}

export function renderMindResonanceMarkdown(
  res: ResonancePayload,
  liveRules?: string[] | null,
  opts?: RenderResonanceOptions,
): string {
  const scen = res.scenario;
  const maxChars = typeof opts?.maxChars === "number" && opts.maxChars >= 400 ? opts.maxChars : Infinity;
  const footer = "\n\n心领神会行动要求：严格基于上述心智模型与图谱关联展开工作，不反问用户，直达终局。";
  const headerBlock = [
    "【心领神会·默契前置激活层 (Mind Resonance)】",
    `识别场景：${scen?.name || "通用工程"} ｜ 核心心智模型：${res.mindset || ""}`,
  ].join("\n");

  const blocks: { priority: number; text: string; required?: boolean }[] = [];
  const activeLive = liveRules?.length ? liveRules : (res.live_rules ?? []);
  if (activeLive.length) {
    const items = activeLive.slice(0, 5).map((lr) => `- ${lr.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({
      priority: 1,
      required: true,
      text: `【当前会话实时纠偏与行为守则（用户在本会话中特别强调，必须绝对遵守）】：\n${items.join("\n")}`,
    });
  }
  if (!opts?.skipStubborn && res.stubborn_rules?.length) {
    const items = res.stubborn_rules
      .slice(0, 4)
      .map((sr) => `- （近期重申 ${sr.times} 次）${truncateAtSentenceBoundary(sr.statement.replace(/^[-* ]+|[-* ]+$/g, ""), 260)}`);
    blocks.push({
      priority: 2,
      required: true,
      text: `【高频顽固红线 · 输出前强制自检（近期被用户多次重申，交付前务必逐条核对）】：\n${items.join("\n")}`,
    });
  }
  if (res.durable_corrections?.length) {
    const items = res.durable_corrections.slice(-5).map((dr) => `- ${dr.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({
      priority: 3,
      required: true,
      text: `【用户历史多轮强化纠偏铁律（已通过自进化沉淀，必须严格遵守）】：\n${items.join("\n")}`,
    });
  }
  if (res.scoped_rules?.length) {
    const cap = opts?.compactDelta ? 3 : 5;
    const items = res.scoped_rules.slice(0, cap).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({ priority: 4, text: `当前场景专项铁律与深层偏好：\n${items.join("\n")}` });
  } else if (res.general_rules?.length) {
    const items = res.general_rules.slice(0, 3).map((g) => `- ${g.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({ priority: 4, text: `高优先级通用协作准则：\n${items.join("\n")}` });
  }
  if (res.pitfalls?.length) {
    const cap = opts?.compactDelta ? 2 : res.pitfalls.length;
    const items = res.pitfalls.slice(0, cap).map((p) => `- 避坑提醒 [${p.key}]：${truncateAtSentenceBoundary(p.content, 240)}`);
    blocks.push({ priority: 5, text: `历史避坑与防御性预警（历史上类似场景踩过的深坑，绝不能重复出现）：\n${items.join("\n")}` });
  }
  if (res.skills?.length) {
    const items = res.skills
      .slice(0, 2)
      .map((s) => `- 技能 \`${s.slug}\`（${s.title}）：${truncateAtSentenceBoundary(s.description, 220)}`);
    blocks.push({ priority: 6, text: `本场景高胜率已沉淀技能（按需直接复用）：\n${items.join("\n")}` });
  }
  const meaningfulEntities = (res.entities ?? []).filter((e) => isNonEmptyGraphEntity(e));
  if (meaningfulEntities.length) {
    const cap = opts?.compactDelta ? 2 : meaningfulEntities.length;
    const entLines = ["知识图谱前置热激活实体网络（背景事实与已定决策）："];
    for (const e of meaningfulEntities.slice(0, cap)) {
      const summaryCap = Number.isFinite(maxChars) ? 260 : 1200;
      const sum = e.summary ? truncateAtSentenceBoundary(e.summary, summaryCap) : "";
      entLines.push(`- 实体「${e.name}」(${e.type})${sum ? `：${sum}` : ""}`);
      if (!opts?.compactDelta) {
        for (const obs of (e.observations || []).slice(0, 2)) entLines.push(`  · 沉淀经验: ${truncateAtSentenceBoundary(obs, 220)}`);
        for (const rel of (e.relations || []).slice(0, 2)) entLines.push(`  · 关联关系: ${rel}`);
      }
    }
    blocks.push({ priority: 7, text: entLines.join("\n") });
  }
  if (!opts?.skipBlueprint) {
    if (res.blueprint_summary?.trim()) {
      blocks.push({
        priority: 8,
        text: `【目标项目代码蓝图快照 (CODE_BLUEPRINT.md)】：\n${res.blueprint_summary.trim()}`,
      });
    } else if (res.user_blueprint_summary?.trim()) {
      blocks.push({
        priority: 8,
        text: `【用户个人全域认知与项目矩阵蓝图 (USER_BLUEPRINT.md)】：\n${res.user_blueprint_summary.trim()}`,
      });
    }
  }

  const out: string[] = [headerBlock];
  let used = headerBlock.length + footer.length;
  for (const b of blocks) {
    if (b.required || !Number.isFinite(maxChars) || used + b.text.length + 2 <= maxChars) {
      out.push(b.text);
      used += b.text.length + 2;
      continue;
    }
    const remaining = maxChars - used - 2;
    if (remaining >= 140) {
      // Trim cleanly at line boundary so no sentence/markdown breaks mid-token
      const keptLines: string[] = [];
      let len = 0;
      for (const ln of b.text.split("\n")) {
        if (len + ln.length + 1 > remaining) break;
        keptLines.push(ln);
        len += ln.length + 1;
      }
      if (keptLines.length >= 2) {
        out.push(keptLines.join("\n"));
        used += len + 2;
      }
    }
  }
  return `${out.join("\n\n")}${footer}`;
}

export function cleanGuardrailOutput(text: string): string {
  if (!text) return "";
  const parts = text.split("```");
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]!.replace(/\*\*([^\n*]+?)\*\*/g, "$1").replace(/\*\*/g, "");
  }
  return parts.join("```");
}

export async function recordOnlineGraphObservation(
  db: Db,
  redis: Redis | null,
  userId: string,
  entityName: string,
  observationContent: string,
  opts: { entityType?: string; summary?: string | null } = {},
) {
  const cleanName = (entityName || "").trim();
  const cleanObs = (observationContent || "").trim();
  if (!userId || !cleanName || !cleanObs) return null;
  const entityType = opts.entityType ?? "technology";
  try {
    let entity = await findEntity(db, userId, cleanName, entityType);
    const nowIso = new Date().toISOString();
    if (!entity) {
      const id = randomUUID();
      const [inserted] = await db
        .insert(knowledgeEntities)
        .values({
          id,
          userId,
          name: cleanName,
          entityType,
          summary: opts.summary || cleanObs.slice(0, 150),
          aliases: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();
      entity = inserted ?? null;
    } else {
      await db
        .update(knowledgeEntities)
        .set({ summary: entity.summary || opts.summary || null, updatedAt: nowIso })
        .where(eq(knowledgeEntities.id, entity.id));
    }
    if (!entity) return null;

    const [dup] = await db
      .select()
      .from(knowledgeObservations)
      .where(and(eq(knowledgeObservations.entityId, entity.id), eq(knowledgeObservations.content, cleanObs)))
      .limit(1);
    if (dup) return dup;

    const [obs] = await db
      .insert(knowledgeObservations)
      .values({ id: randomUUID(), entityId: entity.id, content: cleanObs, observedAt: nowIso })
      .returning();
    await cacheDeletePrefix(redis, `memory:resonance:${userId}`).catch(() => {});
    return obs ?? null;
  } catch {
    return null;
  }
}

export function validateShellCommandAgainstIronRules(
  command: string,
  machineName = "",
  platformHint = "",
): [boolean, string | null] {
  const cmdLower = command.trim().toLowerCase();
  const dangerousDb = [/\bdrop\s+database\b/, /\bdrop\s+table\b/, /\btruncate\s+table\b/, /\btruncate\b\s+[a-zA-Z0-9_]+/];
  for (const pat of dangerousDb) {
    if (pat.test(cmdLower)) {
      return [false, "【用户铁律守门拦截】：严禁执行未经备份的物理硬删除！修改或清空数据前必须先备份原表数据；数据操作倾向打标记归档而非物理删除，便于审计。"];
    }
  }
  const dangerousRm = [
    /\brm\s+-(?:r|rf|fr)\s+\/(?:\s|$)/,
    /\brm\s+-(?:r|rf|fr)\s+\/data2?(?:\s|\/|$)/,
    /\brm\s+-(?:r|rf|fr)\s+~\/?(?:\s|$)/,
    /\brm\s+-(?:r|rf|fr)\s+\*$/,
  ];
  for (const pat of dangerousRm) {
    if (pat.test(cmdLower)) {
      return [false, "【系统安全防线】：检测到针对根目录、用户主目录或核心数据目录的破坏性递归删除命令，已被拦截。请改用精细化、可审计的归档清理策略。"];
    }
  }
  if (["run_all", "batch_run", "harvest_all", "reindex_all"].some((k) => cmdLower.includes(k))) {
    if (!cmdLower.includes("--version") && !cmdLower.includes("-v ")) {
      return [true, "【用户铁律提醒】：已标注的数据不要重跑，重跑需带版本号；重跑前先确认已停掉旧服务/旧任务，且只针对指定范围。"];
    }
  }
  const plat = (platformHint || machineName).toLowerCase();
  const isMac = ["mac", "darwin", "mbp", "apple", "imac", "mini"].some((k) => plat.includes(k));
  const isLinux = ["linux", "ubuntu", "debian", "centos", "server"].some((k) => plat.includes(k));
  if (isMac && ["systemctl ", "apt-get ", "apt ", "yum ", "journalctl "].some((t) => cmdLower.includes(t))) {
    return [false, `【平台指令不匹配】：目标设备「${machineName}」为 macOS 环境，不支持 systemctl/apt/yum 等 Linux 命令。请选用 Linux 运算设备或改用 macOS 对应命令（如 brew / launchctl）。`];
  }
  if (isLinux && ["osascript ", "pbcopy", "pbpaste", "open -a "].some((t) => cmdLower.includes(t))) {
    return [false, `【平台指令不匹配】：目标设备「${machineName}」为 Linux 环境，不支持 AppleScript 或 macOS 专属命令。请选用 Mac 设备执行。`];
  }
  return [true, null];
}

function resolveScenarioMeta(scenario: Partial<DomainScenario>, userId?: string | null): Partial<DomainScenario> {
  if (scenario.id) {
    const reg = getAllScenarios(userId).find((s) => s.id === scenario.id);
    if (reg) return { ...reg, ...scenario };
  }
  return scenario;
}

export function enrichSearchQueryWithMindset(query: string, scenario: Partial<DomainScenario>): string {
  const cleanQ = query.trim();
  if (cleanQ.length > 40) return cleanQ;
  const scen = resolveScenarioMeta(scenario);
  const extras = scen.search_query_extras || "";
  if (!extras) return cleanQ;
  const words = extras.split(/\s+/).filter((w) => w && !cleanQ.toLowerCase().includes(w.toLowerCase()));
  return words.length ? `${cleanQ} ${words.join(" ")}` : cleanQ;
}

export function enrichSkillWithMindset(skillMd: string, scenario: Partial<DomainScenario>): string {
  const scen = resolveScenarioMeta(scenario);
  const defense = scen.defense_rules?.length
    ? scen.defense_rules
    : [
        "1) 仔细深入调查问题，从根子上彻底解决；一次做到位，交付前本地类型检查与自测确认通过。",
        "2) 直接给结论和指令，不绕弯子、不废话、不反问用户。",
      ];
  return `${skillMd.trimEnd()}\n\n【心领神会·本操作专项执行防线与心智铁律】：\n${defense.join("\n")}`;
}

export function enrichCheckRulesResult(guidanceMd: string, resonance: ResonancePayload): string {
  const sections = [guidanceMd.trim()];
  const mindLines = [
    `\n【心领神会·场景综合心智感知 (${resonance.scenario?.name || "工程研发"})】`,
    `核心导向：${resonance.mindset || ""}`,
  ];
  if (resonance.stubborn_rules?.length) {
    mindLines.push("\n【高频顽固红线 · 输出前强制自检】：");
    for (const sr of resonance.stubborn_rules.slice(0, 4)) {
      mindLines.push(`- （近期重申 ${sr.times} 次）${sr.statement.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    }
  }
  if (resonance.scoped_rules.length) {
    mindLines.push("\n【当前项目专项铁律与深层偏好】：");
    for (const r of resonance.scoped_rules.slice(0, 5)) mindLines.push(`- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  } else if (resonance.general_rules.length) {
    mindLines.push("\n【高优先级通用协作准则】：");
    for (const g of resonance.general_rules.slice(0, 3)) mindLines.push(`- ${g.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  }
  if (resonance.durable_corrections.length) {
    mindLines.push("\n【跨会话强化铁律（用户多轮纠偏记忆）】：");
    for (const d of resonance.durable_corrections.slice(0, 4)) mindLines.push(`- ${d.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  }
  if (resonance.entities.length) {
    mindLines.push("\n【相关知识图谱实体与历史决策】：");
    for (const e of resonance.entities.slice(0, 3)) {
      const obs = e.observations?.[0] ? `（${e.observations[0]}）` : "";
      mindLines.push(`- ${e.name}${obs}`);
    }
  }
  if (resonance.pitfalls.length) {
    mindLines.push("\n【必须坚决规避的历史踩坑】：");
    for (const p of resonance.pitfalls.slice(0, 3)) mindLines.push(`- ${p.key}：${p.content.slice(0, 120)}`);
  }
  if (resonance.blueprint_summary.trim()) {
    mindLines.push("\n【目标项目代码蓝图快照 (CODE_BLUEPRINT.md)】：", resonance.blueprint_summary.trim());
  }
  if (resonance.user_blueprint_summary.trim()) {
    mindLines.push("\n【用户个人全域认知与项目矩阵蓝图 (USER_BLUEPRINT.md)】：", resonance.user_blueprint_summary.trim());
  }
  sections.push(mindLines.join("\n"));
  return sections.filter((s) => s.trim()).join("\n\n");
}

export function enrichTodoCreation(
  title: string,
  project: string | null | undefined,
  scenario: Partial<DomainScenario>,
): [string, string | null, string | null] {
  const cleanTitle = title.trim();
  const scen = resolveScenarioMeta(scenario);
  const proj = (project || "").trim() || scen.target_project || null;
  const hint = ["现在", "马上", "立即", "正在", "当前"].some((k) => cleanTitle.includes(k))
    ? "【用户心智规约提示】：当前就要做的事不要记为待办，应由智能体直接执行完成；待办仅用于沉淀后续跟进事项。"
    : null;
  return [cleanTitle, proj, hint];
}

export function enrichDeviceListing(devices: Record<string, unknown>[], scenario: Partial<DomainScenario>): Record<string, unknown>[] {
  const scen = resolveScenarioMeta(scenario);
  const preferredOs = scen.device_affinity;
  return devices.map((d) => {
    const copy = { ...d };
    const nameLower = String(d.name ?? "").toLowerCase();
    const isMac = ["mac", "darwin", "mbp", "apple", "imac", "mini"].some((k) => nameLower.includes(k));
    const isLinux = ["linux", "ubuntu", "debian", "centos", "server"].some((k) => nameLower.includes(k));
    copy.affinity = isMac
      ? "推荐用于 Mac 本地开发 / 前端 UI 调试 / 客户端打包"
      : isLinux
        ? "推荐用于 Linux / 后端服务 / 批量数据处理与容器运维"
        : "通用设备节点";
    if ((preferredOs === "linux" && isLinux) || (preferredOs === "mac" && isMac)) copy.scenario_best_match = true;
    return copy;
  });
}
