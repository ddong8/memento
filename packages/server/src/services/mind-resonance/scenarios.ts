// Domain scenario registry, dynamic DB loader, cross-replica cluster busting, and hybrid keyword/vector routing.
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { Settings } from "../../config";
import type { Db } from "../../db/client";
import { userMemories } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { cluster, PREFIX } from "../cluster";
import { callEmbeddingServer } from "../embedding";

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
const MAX_USER_SCENARIO_BUCKETS = 500;
const userScenarioBuckets = new Map<string, Map<string, DynamicScenarioEntry>>();
const userBucketLoadedAt = new Map<string, number>();
const SCENARIO_RELOAD_MS = 600_000;
const VECTOR_SCENARIO_MIN_COSINE = 0.58;
export const SCENARIO_CACHE_BUST_CHANNEL = `${PREFIX}mind-resonance-scenarios-bust`;
let reloadTimer: ReturnType<typeof setInterval> | null = null;

function pruneUserScenarioBuckets(): void {
  const limit = MAX_USER_SCENARIO_BUCKETS + (userScenarioBuckets.has(GLOBAL_BUCKET) ? 1 : 0);
  if (userScenarioBuckets.size <= limit) return;
  for (const key of userScenarioBuckets.keys()) {
    if (key === GLOBAL_BUCKET) continue;
    userScenarioBuckets.delete(key);
    userBucketLoadedAt.delete(key);
    if (userScenarioBuckets.size <= limit) break;
  }
}

function setUserScenarioBucket(uid: string, bucket: Map<string, DynamicScenarioEntry>, loadedAtMs?: number): void {
  userScenarioBuckets.delete(uid);
  userScenarioBuckets.set(uid, bucket);
  if (loadedAtMs !== undefined) {
    userBucketLoadedAt.delete(uid);
    userBucketLoadedAt.set(uid, loadedAtMs);
  }
  pruneUserScenarioBuckets();
}

function bucketFor(userId?: string | null): Map<string, DynamicScenarioEntry> {
  const key = userId || GLOBAL_BUCKET;
  let b = userScenarioBuckets.get(key);
  if (b) {
    if (key !== GLOBAL_BUCKET) {
      userScenarioBuckets.delete(key);
      userScenarioBuckets.set(key, b);
    }
    return b;
  }
  b = new Map();
  userScenarioBuckets.set(key, b);
  if (key !== GLOBAL_BUCKET) pruneUserScenarioBuckets();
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
    } catch (err) {
      logServerDiagIfUnexpected("mindResonance.scenarioBust.register", err);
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
      } catch (err) {
        logServerDiagIfUnexpected("mindResonance.loadDynamicScenarios.parse", err, { memoryId: m.id }, { ignoreSyntaxError: true });
      }
    }

    const nowMs = Date.now();
    if (userId) {
      setUserScenarioBucket(userId, nextByUser.get(userId) ?? new Map(), nowMs);
    } else {
      // Replace all per-user buckets while keeping GLOBAL_BUCKET untouched for explicit registerScenario calls
      for (const key of [...userScenarioBuckets.keys()]) {
        if (key !== GLOBAL_BUCKET && !nextByUser.has(key)) {
          userScenarioBuckets.delete(key);
          userBucketLoadedAt.delete(key);
        }
      }
      for (const [uid, b] of nextByUser) {
        setUserScenarioBucket(uid, b, nowMs);
      }
    }
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.loadDynamicScenarios.db", err);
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

export async function detectScenarioForUser(
  db: Db,
  settings: Settings | undefined,
  redis: Redis | null,
  userId: string,
  terms: string[],
  rawText: string,
  opts?: { queryVector?: number[] | null },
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
  // reuse caller-provided `queryVector` when available to avoid redundant embedding HTTP calls.
  const embeddedEntries = entries.filter((e) => e.embedding && e.embedding.length > 0);
  if (embeddedEntries.length > 0 && (opts?.queryVector?.length || (settings && rawText.trim().length >= 4))) {
    try {
      let qVec = opts?.queryVector?.length ? opts.queryVector : undefined;
      if (!qVec && settings) {
        const vecs = await callEmbeddingServer(settings, redis, [rawText.slice(0, 400)], 2);
        qVec = vecs?.[0];
      }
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
          if (!best || bestScore < 2 || bestSim >= 0.68) {
            return { scenario: bestVecEntry.scenario, memoryId: bestVecEntry.memoryId };
          }
        }
      }
    } catch (err) {
      logServerDiagIfUnexpected("mindResonance.detectScenario.vector", err);
    }
  }

  if (best && bestScore >= 2) {
    return { scenario: best.scenario, memoryId: best.memoryId };
  }
  return { scenario: { ...FALLBACK_GENERAL_SCENARIO } };
}

export function resolveScenarioMeta(scenario: Partial<DomainScenario>, userId?: string | null): Partial<DomainScenario> {
  if (scenario.id) {
    const reg = getAllScenarios(userId).find((s) => s.id === scenario.id);
    if (reg) return { ...reg, ...scenario };
  }
  return scenario;
}
