// Dreaming Consolidation Service: Light -> REM -> Deep -> MEMORY.md & DREAMS.md + Backfill + Bootstrap
// (server/server/services/dreaming_service.py + server/server/tasks/dreaming_tasks.py).
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import { cacheDeletePrefix } from "../cache";
import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { dailySummaries, dreamJournals, knowledgeEntities, knowledgeRelations, userMemories, users } from "../db/pulled/schema";
import * as aiHealth from "./ai-health";
import { callPlainChat, getAiProviders } from "./ai-provider";
import { fetchAskUserTurnsSince } from "./ask-store";
import { cluster, PREFIX, type Mutex } from "./cluster";
import { safeJsonLoads } from "./dreaming-core";
import { cleanUserVoice, fetchUserVoiceRows, planUserVoiceBatches, renderUserVoice, sanitizeTransientText } from "./dreaming-voice";
import { callEmbeddingServer, resolveUserEmbeddingSettings, toVectorLiteral } from "./embedding";
import { findEntity, markStaleEntities, mergeDuplicateEntities } from "./entity-canon";
import { getAllScenarios, loadDynamicScenariosFromDb, registerScenario } from "./mind-resonance-service";
import { notifyUser } from "./notify";
import { buildProfileDraft } from "./profile-draft";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export type DreamJournalRow = typeof dreamJournals.$inferSelect;

export const DREAM_EXISTING_MEMORIES_LIMIT = 120;
export const DREAM_EXISTING_MEMORIES_MAX_CHARS = 8000;
export const USER_MEMORY_CATEGORY_MAX_LEN = 50;
export const USER_MEMORY_KEY_MAX_LEN = 120;
export const USER_MEMORY_TREE_PATH_MAX_LEN = 255;

export function sanitizeDreamMemoryFields(raw: {
  category?: unknown;
  key?: unknown;
  treePath?: unknown;
  lowercaseCategory?: boolean;
}): { category: string; key: string; treePath: string } {
  let cat = String(raw.category ?? "general").replaceAll("\u0000", "").trim();
  if (raw.lowercaseCategory) cat = cat.toLowerCase();
  cat = (cat || "general").slice(0, USER_MEMORY_CATEGORY_MAX_LEN);

  const keyRaw = String(raw.key ?? "note")
    .replaceAll("\u0000", "")
    .trim()
    .toLowerCase()
    .replaceAll(" ", "_");
  const key = (keyRaw || "note").slice(0, USER_MEMORY_KEY_MAX_LEN);

  const defaultPath = `/${cat}/${key}`;
  const hasExplicitPath = raw.treePath !== undefined && raw.treePath !== null && String(raw.treePath).trim().length > 0;
  const treeRaw = hasExplicitPath ? String(raw.treePath).replaceAll("\u0000", "").trim() : defaultPath;
  const treePath = (treeRaw || defaultPath).slice(0, USER_MEMORY_TREE_PATH_MAX_LEN);

  return { category: cat, key, treePath };
}

export interface DreamExistingMemoryInput {
  category: string;
  key: string;
  confidence?: number | null;
  content: string;
  updatedAt?: string | null;
  recallCount?: number | null;
}

/**
 * Cap existing active memories injected into DREAM_PROMPT by recency & confidence so
 * long-tenured users never blow up the dreaming LLM context window.
 */
export function formatExistingMemoriesForDream(
  mems: readonly DreamExistingMemoryInput[],
  opts: { maxItems?: number; maxChars?: number } = {},
): string {
  if (!mems.length) return "(尚未沉淀任何长期核心记忆)";
  const maxItems = Math.max(1, Math.trunc(opts.maxItems ?? DREAM_EXISTING_MEMORIES_LIMIT));
  const maxChars = Math.max(200, Math.trunc(opts.maxChars ?? DREAM_EXISTING_MEMORIES_MAX_CHARS));

  const ranked = [...mems].sort((a, b) => {
    const aConf = Number(a.confidence ?? 0);
    const bConf = Number(b.confidence ?? 0);
    const aMs = a.updatedAt ? Date.parse(a.updatedAt.includes("T") ? a.updatedAt : a.updatedAt.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")) || 0 : 0;
    const bMs = b.updatedAt ? Date.parse(b.updatedAt.includes("T") ? b.updatedAt : b.updatedAt.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")) || 0 : 0;
    const aPri = aConf * 100 + Math.min(Number(a.recallCount ?? 0), 20) * 2;
    const bPri = bConf * 100 + Math.min(Number(b.recallCount ?? 0), 20) * 2;
    if (bMs !== aMs && Math.abs(bMs - aMs) > 7 * 86400_000) return bMs - aMs;
    if (bPri !== aPri) return bPri - aPri;
    return bMs - aMs;
  });

  const lines: string[] = [];
  let used = 0;
  for (const m of ranked) {
    if (lines.length >= maxItems) break;
    const body = (m.content || "").trim().slice(0, 240);
    const line = `- [${m.category}/${m.key}] (${Number(m.confidence ?? 0).toFixed(2)}): ${body}`;
    if (lines.length > 0 && used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n") || "(尚未沉淀任何长期核心记忆)";
}

const IGNORE_SLUGS = new Set([
  "home", "admin", "users_admin", "administrator", "root", "user", "users",
  "desktop", "workspace", "temp", "tmp", "var", "folders",
  "test", "tests", "test_项目", "analysis", "demo", "ban", "le", "foo", "scratch",
  "api", "server", "web", "frontend", "mobile", "ios", "data", "scripts", "docs",
  "mcp", "mcp_server", "collector", "deploy", "uiux", "cineflow", "gitops",
  "codex", "antigravity", "claude_code", "cursor", "hermes", "hermes_hermes",
  "antigravity_history", "antigravity_con", "antigravity_online",
]);

function buildUserIgnoreSlugs(user: Pick<UserRow, "id"> & Partial<Pick<UserRow, "name" | "email">>): Set<string> {
  const ignore = new Set(IGNORE_SLUGS);
  const candidates: string[] = [];
  if (typeof user.email === "string" && user.email.includes("@")) {
    candidates.push(user.email.split("@", 1)[0]!);
  }
  if (typeof user.name === "string" && user.name.trim()) {
    candidates.push(user.name.trim());
  }
  for (const raw of candidates) {
    const norm = resolveCanonicalSlug(raw);
    if (norm && norm !== "other" && norm.length >= 2) {
      ignore.add(norm);
      ignore.add(`users_${norm}`);
    }
  }
  return ignore;
}

function isSuspiciousNonProject(slug: string, rawName: string): boolean {
  const s = slug.toLowerCase().trim();
  const r = rawName.toLowerCase().trim();
  if (/^(\d+[._])+\d+$/.test(s) || /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(r)) return true;
  if (["smiles", "cid", "cas_", "inchi", "corpus", "reaction_", "二氮杂", "苯并", "甲基"].some((k) => r.includes(k) || s.includes(k))) {
    return true;
  }
  if (/^\d+$/.test(s) || /^\d{4}[-_]?\d{2,4}$/.test(s)) return true;
  return false;
}

export function resolveCanonicalSlug(rawName: string): string {
  let n = rawName.toLowerCase().trim();
  for (const prefix of [
    "antigravity/", "claude_code/", "codex/", "cursor/", "ddong8/",
    "pskoett/", "fenio/", "jrei/", "linuxserver/", "onerahmet/",
    "gitee_vavafan/", "gitlab_aiphacas_com_frank/",
  ]) {
    if (n.startsWith(prefix)) n = n.slice(prefix.length);
  }
  n = n.replace(/[\s\-/.]+/g, "_").replace(/^_+|_+$/g, "").replace(/_\([^)]+\)$/, "");
  return n || "other";
}

export interface CanonicalProject {
  slug: string;
  title: string;
  summary: string;
  doc_count: number;
  obs_count: number;
  is_curated: boolean;
}

export async function extractCanonicalProjects(
  db: Db,
  user: Pick<UserRow, "id"> & Partial<Pick<UserRow, "name" | "email">>,
): Promise<CanonicalProject[]> {
  const ignoreSlugs = buildUserIgnoreSlugs(user);
  const docProjects = (await db.execute(sql`
    SELECT p.slug, p.title, count(d.id)::int AS cnt
    FROM projects p
    LEFT JOIN documents d ON d.project_id = p.id
    WHERE d.machine_id IN (SELECT id FROM machines WHERE user_id = ${user.id}::uuid)
    GROUP BY p.id
  `)) as unknown as { slug: string | null; title: string | null; cnt: number }[];

  const keProjects = (await db.execute(sql`
    WITH target_entities AS (
      SELECT id, name, summary
      FROM knowledge_entities
      WHERE user_id = ${user.id}::uuid AND entity_type = 'project'
    ),
    obs_counts AS (
      SELECT ko.entity_id, count(*)::int AS cnt
      FROM knowledge_observations ko
      WHERE ko.entity_id IN (SELECT id FROM target_entities)
      GROUP BY ko.entity_id
    )
    SELECT te.name, te.summary, COALESCE(oc.cnt, 0)::int AS cnt
    FROM target_entities te
    LEFT JOIN obs_counts oc ON oc.entity_id = te.id
  `)) as unknown as { name: string | null; summary: string | null; cnt: number }[];

  const results = new Map<string, CanonicalProject>();
  for (const row of docProjects) {
    const rawName = String(row.slug || row.title || "").trim();
    if (!rawName) continue;
    const slug = resolveCanonicalSlug(rawName);
    const cnt = Number(row.cnt ?? 0);
    const prev = results.get(slug);
    if (prev) {
      prev.doc_count += cnt;
    } else if (cnt >= 5 && !ignoreSlugs.has(slug) && slug.length >= 3 && !isSuspiciousNonProject(slug, rawName)) {
      results.set(slug, {
        slug,
        title: row.title || slug,
        summary: `活跃研发工程，关联 ${cnt} 份代码与工作会话。`,
        doc_count: cnt,
        obs_count: 0,
        is_curated: false,
      });
    }
  }
  for (const row of keProjects) {
    const rawName = String(row.name || "").trim();
    if (!rawName) continue;
    const slug = resolveCanonicalSlug(rawName);
    const existing = results.get(slug);
    if (existing) {
      existing.obs_count += Number(row.cnt ?? 0);
      const sum = (row.summary || "").trim();
      if (sum && sum.length > existing.summary.length) existing.summary = sum;
    }
  }
  return [...results.values()]
    .filter((p) => p.doc_count > 0 || p.obs_count > 0)
    .sort((a, b) => b.doc_count + b.obs_count - (a.doc_count + a.obs_count));
}

export async function deduplicateAndMergeEntities(db: Db, redis: Redis | null, userId: string) {
  const stats = { merged_entities: 0, merged_observations: 0, updated_relations: 0, stale_entities: 0 };
  try {
    const res = await db.transaction(async (tx) => {
      const got = (await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`graph-tidy:${userId}`})) AS ok`)) as unknown as {
        ok: boolean;
      }[];
      if (!got[0]?.ok) return stats;
      const tdb = tx as unknown as Db;
      const merged = await mergeDuplicateEntities(tdb, userId);
      const stale = await markStaleEntities(tdb, userId);
      return { ...stats, ...merged, stale_entities: stale };
    });
    Object.assign(stats, res);
  } catch (e) {
    console.warn("[dreaming] deduplicateAndMergeEntities failed:", (e as Error).message);
  }
  if (stats.merged_entities || stats.stale_entities) {
    await Promise.allSettled([
      cacheDeletePrefix(redis, `memory:resonance:${userId}`),
      cacheDeletePrefix(redis, `profile_injection:${userId}`),
      cacheDeletePrefix(redis, `user:blueprint:v4:${userId}`),
    ]);
  }
  return stats;
}

const DREAM_PROMPT = (existing: string, recent: string, daysBack: number) => `你是一个高阶智能大脑的认知记忆固化中枢（负责模拟人类睡眠时的记忆重组与知识固化机制）。
你的目标是分析用户最近的交互记录、每日研发小结与历史核心记忆，提炼出真正值得沉淀为【长期核心记忆 (MEMORY.md)】的高价值知识，并生成一份充满洞察的《梦境日记 (DREAMS.md)》。

### 用户已有的长期核心记忆 (L3 现有库)
${existing}

### 阶段一已清洗的近期活动与会话脉络 (近 ${daysBack} 天)
${recent}

---

### 做梦任务指导：
1. REM 快速眼动反思：挖掘跨会话、跨工具模式、架构约定与偏好。preference 与 rule 只能依据【用户亲口说的话】一节。
2. Deep 深度睡眠固化：坚决过滤临时琐事；category 仅限 project, architecture, rule, tools, preference；confidence >= 0.75 才写入。
3. 知识图谱关系：输出 discovered_relations。
4. 自进化心智场景：如发现新兴独立领域输出 discovered_scenarios。

请严格输出合法的 JSON 格式：
{
  "light_sleep_notes": "...",
  "rem_reflections": "...",
  "deep_consolidations": "...",
  "promoted_memories": [{"category": "project", "tree_path": "/project/x/overview", "key": "proj_x", "content": "...", "confidence": 0.95}],
  "discovered_relations": [{"source": "A", "target": "B", "relation": "uses"}],
  "discovered_scenarios": []
}`;

export async function runDreamingPipeline(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  opts: { daysBack?: number; startDate?: string | null; endDate?: string | null; tag?: string; skipIfEmpty?: boolean } = {},
): Promise<DreamJournalRow | null> {
  const daysBack = opts.daysBack ?? 2;
  const tag = opts.tag ?? "nightly";
  const skipIfEmpty = opts.skipIfEmpty ?? false;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  let sinceDate: string;
  let untilDate: string;
  let sinceIso: string;
  let untilIso: string;
  if (opts.startDate && opts.endDate) {
    sinceDate = opts.startDate;
    untilDate = opts.endDate;
    sinceIso = `${sinceDate}T00:00:00.000Z`;
    untilIso = `${untilDate}T23:59:59.000Z`;
  } else if (daysBack <= 0) {
    sinceDate = "2020-01-01";
    untilDate = today;
    sinceIso = "2020-01-01T00:00:00.000Z";
    untilIso = now.toISOString();
  } else {
    untilDate = today;
    sinceDate = new Date(now.getTime() - daysBack * 86400_000).toISOString().slice(0, 10);
    untilIso = now.toISOString();
    sinceIso = new Date(now.getTime() - daysBack * 86400_000).toISOString();
  }

  const canonicalProjects = await extractCanonicalProjects(db, user);
  const dailyRows = await db
    .select()
    .from(dailySummaries)
    .where(
      and(
        or(eq(dailySummaries.userId, user.id), isNull(dailySummaries.userId)),
        gte(dailySummaries.summaryDate, sinceDate),
        lte(dailySummaries.summaryDate, untilDate),
      ),
    )
    .orderBy(asc(dailySummaries.summaryDate));

  const askData = await fetchAskUserTurnsSince(db, user.id, sinceIso, { untilIso, maxConvs: 30, maxTurnsPerConv: 6 });

  const voiceRows = await fetchUserVoiceRows(db, user.id, sinceIso, untilIso);
  const { batches: voiceBatches, stats: voiceStats } = planUserVoiceBatches(voiceRows);

  const docLimit = daysBack <= 0 ? 100 : 30;
  const windowDocs = (await db.execute(sql`
    SELECT title, category, ai_summary FROM documents
    WHERE machine_id IN (SELECT id FROM machines WHERE user_id = ${user.id}::uuid)
      AND created_at >= ${sinceIso}::timestamptz AND created_at <= ${untilIso}::timestamptz
    ORDER BY created_at DESC LIMIT ${docLimit}
  `)) as unknown as { title: string | null; category: string | null; ai_summary: string | null }[];

  const entLimit = daysBack <= 0 ? 50 : 20;
  const windowEnts = await db
    .select({ name: knowledgeEntities.name, entityType: knowledgeEntities.entityType, summary: knowledgeEntities.summary })
    .from(knowledgeEntities)
    .where(and(eq(knowledgeEntities.userId, user.id), gte(knowledgeEntities.updatedAt, sinceIso), lte(knowledgeEntities.updatedAt, untilIso)))
    .orderBy(desc(knowledgeEntities.updatedAt))
    .limit(entLimit);

  const scannedCount =
    dailyRows.length + askData.convCount + (voiceStats.kept ?? 0) + windowDocs.length + windowEnts.length + canonicalProjects.length;
  if (skipIfEmpty && scannedCount === 0) return null;

  const snippets: string[] = [];
  if (canonicalProjects.length) {
    snippets.push(
      "### 【用户核心业务项目全景一览】\n" +
        canonicalProjects.map((p) => `- ${p.slug} (${p.title}): ${p.summary} (关联文档: ${p.doc_count}, 观察事实: ${p.obs_count})`).join("\n"),
    );
  }
  if (dailyRows.length) {
    snippets.push("### 【每日研发摘要】");
    for (const ds of dailyRows) snippets.push(`- [${ds.summaryDate}] ${ds.title}:\n${sanitizeTransientText(ds.summary)}`);
  }
  if (askData.turns.length) {
    snippets.push("\n### 【近期交互对话】");
    const byConv = new Map<string, { title: string; lines: string[] }>();
    for (const t of askData.turns) {
      const clean = cleanUserVoice(t.content);
      if (!clean) continue;
      let grp = byConv.get(t.convId);
      if (!grp) {
        grp = { title: t.title, lines: [] };
        byConv.set(t.convId, grp);
      }
      grp.lines.push(`  [user]: ${clean}`);
    }
    for (const grp of byConv.values()) {
      if (grp.lines.length) snippets.push(`- 对话《${grp.title}》:\n${grp.lines.join("\n")}`);
    }
  }
  if (windowDocs.length) {
    snippets.push("\n### 【开发会话与文档主题】");
    for (const d of windowDocs) {
      if (!d.title && !d.ai_summary) continue;
      const cat = (d.category || "session").trim();
      const title = (d.title || "未命名会话").trim();
      snippets.push(d.ai_summary ? `- [${cat}] ${title}: ${sanitizeTransientText(d.ai_summary).slice(0, 180)}` : `- [${cat}] ${title}`);
    }
  }
  if (windowEnts.length) {
    snippets.push("\n### 【提炼技术实体与知识图谱】");
    for (const e of windowEnts) {
      snippets.push(e.summary ? `- [${e.entityType}] ${e.name}: ${e.summary.trim().slice(0, 150)}` : `- [${e.entityType}] ${e.name}`);
    }
  }
  const userVoiceStr = await renderUserVoice(settings, redis, user, voiceBatches);
  if (userVoiceStr) {
    const condensed = (voiceStats.batches ?? 0) > 1 ? "（按批提炼）" : "";
    snippets.push(`\n### 【用户亲口说的话${condensed}】（窗口内 ${voiceStats.kept ?? 0} 条有效输入，其中 ${voiceStats.corrections ?? 0} 条带纠正/要求语气）`);
    snippets.push(userVoiceStr);
  }

  const existingMems = await db
    .select({
      category: userMemories.category,
      key: userMemories.key,
      confidence: userMemories.confidence,
      content: userMemories.content,
      updatedAt: userMemories.updatedAt,
      recallCount: userMemories.recallCount,
    })
    .from(userMemories)
    .where(and(eq(userMemories.userId, user.id), eq(userMemories.status, "active"), eq(userMemories.isFolder, false)))
    .orderBy(desc(userMemories.updatedAt), desc(userMemories.confidence))
    .limit(DREAM_EXISTING_MEMORIES_LIMIT * 2);
  const existingStr = formatExistingMemoriesForDream(existingMems);

  let llmOutput: Record<string, unknown> = {};
  let llmStatus = "skipped";
  if (getAiProviders(settings, { background: true, user }).length && scannedCount > 0) {
    const daysSpan = Math.max(1, Math.round((Date.parse(untilDate) - Date.parse(sinceDate)) / 86400_000) + 1);
    try {
      const raw = await callPlainChat(
        settings,
        redis,
        [
          { role: "system", content: "You are the Memento Dreaming Memory Consolidation Kernel. Respond only with valid JSON." },
          { role: "user", content: DREAM_PROMPT(existingStr, snippets.join("\n") || "(近期无显著交互记录)", daysSpan) },
        ],
        { maxTokens: 4096, background: true, user },
      );
      if (raw) {
        llmOutput = safeJsonLoads(raw);
        llmStatus = Object.keys(llmOutput).length ? "ok" : "unparsed";
      } else {
        llmStatus = "failed";
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.runDreamingPipeline.llm", diagErr, { userId: user.id });
      llmStatus = "failed";
    }
  }

  let lightNotes: string;
  let remNotes: string;
  let deepNotes: string;
  let promoted: Record<string, unknown>[] = [];
  let relations: Record<string, unknown>[] = [];
  if (!Object.keys(llmOutput).length) {
    lightNotes = `扫描了近 ${daysBack} 天的 ${scannedCount} 条记录（含 ${dailyRows.length} 篇日报、${askData.convCount} 组问答、${voiceStats.kept ?? 0} 条用户原话）。完成临时垃圾过滤与去噪。`;
    if (llmStatus === "failed" || llmStatus === "unparsed") {
      const reason = llmStatus === "failed" ? "模型没有回答" : "模型的回答不是有效的 JSON";
      remNotes = `REM 反思阶段：${reason}，本次没有做反思。`;
      deepNotes = "深睡阶段：本次没有沉淀新的长期记忆。";
    } else {
      remNotes = "REM 反思阶段：数据量稳定，未发现需要突破阈值的跨周期冲突。保持当前长时记忆稳固。";
      deepNotes = "深睡阶段：常规巡检完成，暂无新增晋升条目。";
    }
  } else {
    lightNotes = String(llmOutput.light_sleep_notes || "完成近期交互与日报的去噪与切片。");
    remNotes = String(llmOutput.rem_reflections || "完成跨时空模式识别与经验沉淀。");
    deepNotes = String(llmOutput.deep_consolidations || "完成长期记忆加权门控与固化。");
    promoted = Array.isArray(llmOutput.promoted_memories) ? (llmOutput.promoted_memories as Record<string, unknown>[]) : [];
    relations = Array.isArray(llmOutput.discovered_relations) ? (llmOutput.discovered_relations as Record<string, unknown>[]) : [];
  }

  const nowIso = now.toISOString();
  let promotedCount = 0;
  const promotedDetails: string[] = [];
  const touchedIds: { id: string; content: string }[] = [];

  for (const item of promoted) {
    if (!item || typeof item !== "object") continue;
    const { category: cat, key, treePath } = sanitizeDreamMemoryFields({
      category: item.category,
      key: item.key,
      treePath: item.tree_path,
    });
    const content = String(item.content ?? "").replaceAll("\u0000", "").trim();
    const confidence = Number(item.confidence ?? 0.9);
    if (!content || !Number.isFinite(confidence) || confidence < 0.7) continue;

    try {
      const [existing] = await db
        .select()
        .from(userMemories)
        .where(and(eq(userMemories.userId, user.id), eq(userMemories.category, cat), eq(userMemories.key, key)))
        .limit(1);
      if (existing) {
        if (existing.source === "manual") {
          promotedDetails.push(`- ⏸️ 保留手写【${existing.treePath || treePath}】，未采纳梦境改写: ${content}`);
          continue;
        }
        if (existing.status === "superseded") {
          promotedDetails.push(`- ⏸️ 【${existing.treePath || treePath}】已被新的记忆取代，不再恢复`);
          continue;
        }
        await db
          .update(userMemories)
          .set(
            withoutNul({
              status: existing.status === "dormant" ? "active" : existing.status,
              statusReason: existing.status === "dormant" ? null : existing.statusReason,
              content,
              embedding: null,
              confidence: Math.max(existing.confidence, confidence),
              source: "dreaming",
              treePath,
              updatedAt: nowIso,
            }),
          )
          .where(eq(userMemories.id, existing.id));
        touchedIds.push({ id: existing.id, content });
        promotedDetails.push(`- 🔄 更新【${treePath}】: ${content}`);
      } else {
        const id = randomUUID();
        await db.insert(userMemories).values(
          withoutNul({
            id,
            userId: user.id,
            category: cat,
            key,
            content,
            confidence,
            source: "dreaming",
            treePath,
            isFolder: false,
            recallCount: 0,
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
        touchedIds.push({ id, content });
        promotedDetails.push(`- 🌟 新增【${treePath}】: ${content}`);
      }
      promotedCount++;
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.runDreamingPipeline.promoteMemory", diagErr, {
        userId: user.id,
        category: cat,
        key,
      });
    }
  }

  for (const rel of relations) {
    if (!rel || typeof rel !== "object") continue;
    const srcName = String(rel.source ?? "").trim();
    const tgtName = String(rel.target ?? "").trim();
    const relType = String(rel.relation ?? "relates_to").trim();
    if (!srcName || !tgtName) continue;
    try {
      const ends: (typeof knowledgeEntities.$inferSelect)[] = [];
      for (const name of [srcName, tgtName]) {
        let ent = await findEntity(db, user.id, name, "concept");
        if (!ent) {
          const [created] = await db
            .insert(knowledgeEntities)
            .values({ id: randomUUID(), userId: user.id, name, entityType: "concept", aliases: [], createdAt: nowIso, updatedAt: nowIso })
            .returning();
          ent = created!;
        }
        ends.push(ent);
      }
      const [sEnt, tEnt] = ends as [typeof knowledgeEntities.$inferSelect, typeof knowledgeEntities.$inferSelect];
      if (sEnt.id === tEnt.id) continue;
      const [same] = await db
        .select()
        .from(knowledgeRelations)
        .where(and(eq(knowledgeRelations.sourceId, sEnt.id), eq(knowledgeRelations.targetId, tEnt.id), eq(knowledgeRelations.relationType, relType)))
        .limit(1);
      if (same) {
        await db.update(knowledgeRelations).set({ strength: (same.strength ?? 1) + 0.9 }).where(eq(knowledgeRelations.id, same.id));
      } else {
        await db.insert(knowledgeRelations).values({ id: randomUUID(), sourceId: sEnt.id, targetId: tEnt.id, relationType: relType, strength: 0.9 });
      }
    } catch (diagErr) {
      logServerDiag("dreaming-service.runDreamingPipeline.L479", diagErr);
    }
  }

  let learnedScenariosCount = 0;
  try {
    const discovered = Array.isArray(llmOutput.discovered_scenarios) ? [...(llmOutput.discovered_scenarios as Record<string, unknown>[])] : [];
    if (discovered.length || canonicalProjects.length) await loadDynamicScenariosFromDb(db, user.id);
    const activeScenarios = getAllScenarios(user.id);
    const activeIds = new Set(activeScenarios.map((s) => s.id));
    const activeProjs = new Set(activeScenarios.map((s) => (s.target_project || "").toLowerCase()).filter(Boolean));
    if (!discovered.length && canonicalProjects.length) {
      for (const p of canonicalProjects) {
        if (!activeIds.has(p.slug) && !activeProjs.has(p.slug.toLowerCase())) {
          const cleanTitle = p.title.split("(")[0]!.trim();
          discovered.push({
            id: `proj_${p.slug}`,
            name: `${cleanTitle} 领域研发`,
            keywords: [p.slug, cleanTitle.toLowerCase()],
            mindset: `专注 ${p.title} 业务目标，交付前严格验证，保持代码整洁。`,
            target_project: p.slug,
            anchors: [cleanTitle, p.slug],
            defense_rules: [`1) 涉及 ${p.slug} 项目的所有改动必须遵循系统架构设计，交付前先自测确认。`],
            device_affinity: null,
          });
        }
      }
    }
    for (const scen of discovered) {
      if (!scen || !scen.id) continue;
      const reg = registerScenario(scen, { userId: user.id });
      const scenContent = JSON.stringify(reg);
      const { category: scenCat, key: scenKey, treePath: scenPath } = sanitizeDreamMemoryFields({
        category: "resonance_scenario",
        key: `scenario_${reg.id}`,
        treePath: `/scenario/${reg.id}`,
      });
      try {
        const [existingScen] = await db
          .select()
          .from(userMemories)
          .where(and(eq(userMemories.userId, user.id), eq(userMemories.category, scenCat), eq(userMemories.key, scenKey)))
          .limit(1);
        if (existingScen) {
          await db
            .update(userMemories)
            .set(withoutNul({ content: scenContent, embedding: null, confidence: 0.95, source: "dreaming", treePath: scenPath, updatedAt: nowIso }))
            .where(eq(userMemories.id, existingScen.id));
          touchedIds.push({ id: existingScen.id, content: scenContent });
        } else {
          const id = randomUUID();
          await db.insert(userMemories).values(
            withoutNul({
              id,
              userId: user.id,
              category: scenCat,
              key: scenKey,
              content: scenContent,
              confidence: 0.95,
              source: "dreaming",
              treePath: scenPath,
              isFolder: false,
              recallCount: 0,
              status: "active",
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
          touchedIds.push({ id, content: scenContent });
        }
        learnedScenariosCount++;
        // Said in the journal, as the Python server did: the port learned the scenario without telling anyone (2026-12-04)
        promotedDetails.push(`- 🧬 自主学习新兴心智场景【${reg.name} (${reg.id})】: 沉淀 ${(reg.defense_rules ?? []).length} 条避雷规则`);
      } catch (diagErr) {
        logServerDiagIfUnexpected("dreaming-service.runDreamingPipeline.persistScenario", diagErr, {
          userId: user.id,
          key: scenKey,
        });
      }
    }
    if (learnedScenariosCount) {
      remNotes += `\n- 🧠 场景自进化：提炼并注册 ${learnedScenariosCount} 个新兴业务心智场景。`;
      deepNotes += `\n- 心智共鸣：已将 ${learnedScenariosCount} 个自主演化场景固化至 L3 Core Memory 并激活动态匹配。`;
    }
  } catch (diagErr) {
    logServerDiag("dreaming-service.runDreamingPipeline.L552", diagErr);
  }

  if (touchedIds.length) {
    try {
      const vecs = await callEmbeddingServer(resolveUserEmbeddingSettings(settings, user), redis, touchedIds.map((t) => t.content.slice(0, 800)), 10);
      if (vecs) {
        for (let i = 0; i < touchedIds.length; i++) {
          const v = vecs[i];
          if (v?.length) {
            await db.execute(sql`UPDATE user_memories SET embedding = ${toVectorLiteral(v)}::vector WHERE id = ${touchedIds[i]!.id}::uuid`);
          }
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.runDreamingPipeline.L567", diagErr);
    }
  }

  const dedupStats = await deduplicateAndMergeEntities(db, redis, user.id);
  if (dedupStats.merged_entities > 0) {
    deepNotes += `\n- 知识图谱自愈：消歧合并 ${dedupStats.merged_entities} 个同义实体，精简整合 ${dedupStats.merged_observations} 条观测事实。`;
  }
  if (dedupStats.stale_entities > 0) {
    deepNotes += `\n- 知识图谱：${dedupStats.stale_entities} 个实体的描述说它已不在、之后的对话却还在用，已标记为过时（不再注入，未删除）。`;
  }

  const dateLabel = sinceDate !== untilDate ? `${sinceDate} ~ ${untilDate}` : untilDate;
  const reportLines = [
    `# 🌙 梦境反思日记 (Dream Journal) — ${dateLabel}`,
    "",
    `> 做梦时间：${nowIso.replace("T", " ").slice(0, 19)} UTC`,
    `> 记忆扫描：检索近期 ${scannedCount} 条记录 | 固化新增/更新 ${promotedCount} 条长期记忆`,
    "",
    "## 💤 阶段一：浅度睡眠 (Light Sleep · 清洗去噪)",
    lightNotes,
    "",
    "## 🧠 阶段二：REM 快速眼动期 (REM Sleep · 联想与模式反思)",
    remNotes,
    "",
    "## 💎 阶段三：深度睡眠 (Deep Sleep · 长期记忆固化)",
    deepNotes,
    "",
  ];
  if (promotedDetails.length) {
    reportLines.push("### 🌟 本次晋升至 MEMORY.md 的核心知识：", ...promotedDetails, "");
  }

  const metrics = {
    scanned_items: scannedCount,
    promoted_count: promotedCount,
    relations_found: relations.length,
    discovered_scenarios: learnedScenariosCount,
    llm: llmStatus,
    user_voice: voiceStats,
    days_back: Math.max(1, Math.round((Date.parse(untilDate) - Date.parse(sinceDate)) / 86400_000) + 1),
    start_date: sinceDate,
    end_date: untilDate,
    tag,
  };

  const [journal] = await db
    .insert(dreamJournals)
    .values({
      id: randomUUID(),
      userId: user.id,
      dreamDate: untilDate,
      stageMetrics: metrics,
      lightSleepNotes: lightNotes,
      remReflections: remNotes,
      deepConsolidations: deepNotes,
      reportMarkdown: reportLines.join("\n"),
      createdAt: nowIso,
    })
    .returning();
  return journal!;
}

const backfillStatusMem = new Map<string, Record<string, unknown>>();
const BACKFILL_KEY = `${PREFIX}dream-backfill:`;
const MAX_BACKFILL_STATUS_MEM = 2000;
export const BACKFILL_LOCK = "dream-backfill:";
/** Max allowed silence/lease duration while in `running` state without an active cluster lock before self-healing. */
export const BACKFILL_LEASE_TIMEOUT_MS = 30 * 60_000;

function parseStatusTimestampMs(status: Record<string, unknown>): number | null {
  for (const field of ["updated_at", "started_at"] as const) {
    const raw = status[field];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export async function getBackfillStatus(
  userId: string,
  opts?: { nowMs?: number; leaseTimeoutMs?: number },
): Promise<Record<string, unknown>> {
  let status = backfillStatusMem.get(userId);
  let fromRedis = false;
  const r = cluster.redis;
  if (r) {
    try {
      const raw = await r.get(BACKFILL_KEY + userId);
      if (raw) {
        const remote = JSON.parse(raw) as Record<string, unknown>;
        const localTs = status ? (parseStatusTimestampMs(status) ?? 0) : -1;
        const remoteTs = parseStatusTimestampMs(remote) ?? 0;
        if (!status || remoteTs >= localTs || (status.status === "running" && remote.status !== "running")) {
          status = remote;
          fromRedis = true;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.getBackfillStatus.L669", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  if (!status) return { status: "idle" };
  if (status.status === "running") {
    const nowMs = opts?.nowMs ?? Date.now();
    const leaseMs = Math.max(1_000, opts?.leaseTimeoutMs ?? BACKFILL_LEASE_TIMEOUT_MS);
    const lastTs = parseStatusTimestampMs(status);
    const expired = lastTs !== null && nowMs - lastTs > leaseMs;
    const lockActive = await cluster.locked(BACKFILL_LOCK + userId);
    if ((fromRedis && !lockActive) || (expired && !lockActive)) {
      const healed: Record<string, unknown> = {
        status: "error",
        stale: true,
        recovered_at: new Date(nowMs).toISOString(),
        error: expired
          ? "回填任务超过租约时间且无活跃锁，已自动重置，可以重新发起"
          : "回填所在的服务实例已重启，回填中断，可以重新发起",
      };
      setBackfillStatus(userId, healed);
      return healed;
    }
  }
  return status;
}

export function setBackfillStatus(userId: string, status: Record<string, unknown>): void {
  const nowIso = new Date().toISOString();
  const prev = backfillStatusMem.get(userId);
  const next: Record<string, unknown> = { ...status };
  if (next.status === "running") {
    if (!next.started_at) {
      next.started_at = prev?.status === "running" && prev.started_at ? prev.started_at : nowIso;
    }
    if (!next.updated_at) next.updated_at = nowIso;
  } else if (!next.updated_at) {
    next.updated_at = nowIso;
  }
  backfillStatusMem.delete(userId);
  backfillStatusMem.set(userId, next);
  while (backfillStatusMem.size > MAX_BACKFILL_STATUS_MEM) {
    const oldest = backfillStatusMem.keys().next().value;
    if (oldest === undefined) break;
    backfillStatusMem.delete(oldest);
  }
  const blob = JSON.stringify(next);
  cluster.write((r) => r.set(BACKFILL_KEY + userId, blob, "EX", 7 * 86400));
}

export async function runDreamingBackfill(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  chunkDays = 3,
  maxChunks = 30,
  onProgress?: (p: Record<string, unknown>) => void,
) {
  const today = new Date().toISOString().slice(0, 10);
  const [minRow] = (await db.execute(sql`
    SELECT least(
      (SELECT min(summary_date) FROM daily_summaries WHERE user_id = ${user.id}::uuid OR user_id IS NULL),
      (SELECT min(created_at)::date FROM documents WHERE machine_id IN (SELECT id FROM machines WHERE user_id = ${user.id}::uuid)),
      (SELECT min(created_at)::date FROM ask_conversations WHERE user_id = ${user.id}::uuid),
      (SELECT min(created_at)::date FROM knowledge_entities WHERE user_id = ${user.id}::uuid)
    ) AS earliest
  `)) as unknown as { earliest: string | null }[];
  if (!minRow?.earliest) {
    return { status: "completed", total_windows: 0, processed_windows: 0, skipped_windows: 0, total_promoted: 0, message: "暂无历史活动记录需要回溯" };
  }
  const windows: [string, string][] = [];
  let currMs = Date.parse(`${String(minRow.earliest).slice(0, 10)}T00:00:00Z`);
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  while (currMs <= todayMs) {
    const nxtMs = Math.min(currMs + (chunkDays - 1) * 86400_000, todayMs);
    windows.push([new Date(currMs).toISOString().slice(0, 10), new Date(nxtMs).toISOString().slice(0, 10)]);
    currMs = nxtMs + 86400_000;
  }
  const toProcess = windows.slice(0, maxChunks);
  let totalPromoted = 0;
  let processed = 0;
  let skipped = 0;
  const journalIds: string[] = [];

  for (let i = 0; i < toProcess.length; i++) {
    const [wStart, wEnd] = toProcess[i]!;
    const journal = await runDreamingPipeline(db, settings, redis, user, {
      startDate: wStart,
      endDate: wEnd,
      tag: "backfill",
      skipIfEmpty: true,
    });
    if (!journal) {
      skipped++;
      onProgress?.({ current: i + 1, total: toProcess.length, window: [wStart, wEnd], status: "skipped_empty", promoted_total: totalPromoted });
      continue;
    }
    const m = journal.stageMetrics && typeof journal.stageMetrics === "object" ? (journal.stageMetrics as Record<string, unknown>) : {};
    const pCount = Number(m.promoted_count ?? 0);
    totalPromoted += pCount;
    processed++;
    journalIds.push(journal.id);
    onProgress?.({ current: i + 1, total: toProcess.length, window: [wStart, wEnd], status: "processed", promoted_in_chunk: pCount, promoted_total: totalPromoted });
  }
  return {
    status: "completed",
    total_windows: windows.length,
    processed_windows: processed,
    skipped_windows: skipped,
    total_promoted: totalPromoted,
    journal_ids: journalIds,
  };
}

export async function runUserBackfillAsync(
  deps: { db: Db; settings: Settings; redis: () => Redis | null },
  userId: string,
  chunkDays = 3,
  maxChunks = 30,
  mutex?: Mutex | null,
) {
  try {
    setBackfillStatus(userId, { status: "running", current: 0, total: 0, promoted_total: 0, message: "正在初始化时间切片与历史活动探测..." });
    const [user] = await deps.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) {
      setBackfillStatus(userId, { status: "error", error: "User not found" });
      return { error: "User not found" };
    }
    const result = await runDreamingBackfill(deps.db, deps.settings, deps.redis(), user, chunkDays, maxChunks, (p) => {
      setBackfillStatus(userId, { status: "running", ...p });
    });
    setBackfillStatus(userId, { status: "completed", result });
    return result;
  } catch (e) {
    setBackfillStatus(userId, { status: "error", error: (e as Error).message || String(e) });
    throw e;
  } finally {
    if (mutex) {
      await cluster.flush();
      await mutex.release();
    }
  }
}

export async function runAllUsersNightlyDreaming(
  deps: { db: Db; settings: Settings; redis: () => Redis | null },
  daysBack = 1,
): Promise<{ processed: number; errors: number }> {
  const activeUsers = await deps.db.select().from(users).where(eq(users.status, "active"));
  let processed = 0;
  let errors = 0;
  for (const user of activeUsers) {
    const run: Record<string, unknown> = { at: new Date().toISOString().replace("Z", "+00:00"), ok: true };
    try {
      const journal = await runDreamingPipeline(deps.db, deps.settings, deps.redis(), user, { daysBack, skipIfEmpty: true });
      processed++;
      if (!journal) {
        run.skipped = "no_material";
      } else {
        const m = journal.stageMetrics && typeof journal.stageMetrics === "object" ? (journal.stageMetrics as Record<string, unknown>) : {};
        run.promoted = m.promoted_count ?? 0;
      }
    } catch (e) {
      const err = e as Error;
      errors++;
      run.ok = false;
      run.error = `${err?.name || "Error"}: ${err?.message || String(e)}`.slice(0, 300);
    }
    try {
      const [, st] = await buildProfileDraft(deps.db, deps.settings, deps.redis(), user);
      run.profile_status = st;
    } catch (e) {
      const err = e as Error;
      run.profile_status = "error";
      run.profile_error = `${err?.name || "Error"}: ${err?.message || String(e)}`.slice(0, 300);
    }
    await aiHealth.putJson(deps.redis(), `dreaming:${user.id}`, run);
    const problems: string[] = [];
    if (!run.ok) problems.push(`做梦失败：${run.error ?? ""}`);
    if (run.profile_status === "llm_failed" || run.profile_status === "error") {
      problems.push(`画像草稿生成失败：${run.profile_error || "AI 没有返回可用内容"}`);
    }
    if (problems.length) {
      await notifyUser(deps, user.id, "health", "Memento 夜间任务出错", problems.join("\n").slice(0, 500), { url: "/profile?tab=health" });
    }
    if (run.ok && Number(run.promoted ?? 0) > 0) {
      const now = new Date(Date.now() + 8 * 3600_000);
      const todayStr = `${String(now.getUTCMonth() + 1).padStart(2, "0")}月${String(now.getUTCDate()).padStart(2, "0")}日`;
      await notifyUser(
        deps,
        user.id,
        "briefing",
        `🧠 Memento 心智晨报 · ${todayStr}`,
        `昨夜心智深度做梦提炼完成：固化沉淀了 ${run.promoted} 条高价值业务记忆，个人画像已自进化更新。`,
        { url: "/memory?tab=dreams" },
      ).catch((diagErr) => { logServerDiag("dreaming-service.runAllUsersNightlyDreaming.L858", diagErr); });
    }
  }
  return { processed, errors };
}

export async function bootstrapMemoriesFromKnowledgeGraph(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
) {
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const canonicalProjects = await extractCanonicalProjects(db, user);
  const techs = (await db.execute(sql`
    WITH target_entities AS (
      SELECT id, name, entity_type, summary
      FROM knowledge_entities
      WHERE user_id = ${user.id}::uuid AND entity_type IN ('technology', 'tool')
    ),
    obs_counts AS (
      SELECT ko.entity_id, count(*)::int AS cnt
      FROM knowledge_observations ko
      WHERE ko.entity_id IN (SELECT id FROM target_entities)
      GROUP BY ko.entity_id
    )
    SELECT te.name, te.entity_type, te.summary, COALESCE(oc.cnt, 0)::int AS cnt
    FROM target_entities te
    LEFT JOIN obs_counts oc ON oc.entity_id = te.id
    ORDER BY COALESCE(oc.cnt, 0) DESC
    LIMIT 20
  `)) as unknown as { name: string; entity_type: string; summary: string | null; cnt: number }[];
  const obs = (await db.execute(sql`
    SELECT ko.content FROM knowledge_observations ko
    JOIN knowledge_entities ke ON ke.id = ko.entity_id
    WHERE ke.user_id = ${user.id}::uuid AND length(ko.content) >= 15
    ORDER BY ko.observed_at DESC LIMIT 40
  `)) as unknown as { content: string }[];

  const memoriesToPersist: { category: string; key: string; content: string; confidence: number; tree_path: string }[] = [];
  let summaryText = "启发式多维度规则自举：按项目、架构设计、开发规范、工具生态与个人习惯分层梳理记忆树。";

  if (getAiProviders(settings, { background: true, user }).length && (canonicalProjects.length || techs.length || obs.length)) {
    const prompt =
      "根据用户历史核心项目、技术栈与观察事实，输出五大维度记忆树 JSON：{\"summary\": \"...\", \"memories\": [{\"category\": \"project|architecture|rule|tools|preference\", \"tree_path\": \"/...\", \"key\": \"...\", \"content\": \"...\", \"confidence\": 0.95}]}\n\n" +
      "### 项目\n" +
      (canonicalProjects.map((p) => `- ${p.slug} (${p.title}): ${p.summary}`).join("\n") || "(无)") +
      "\n\n### 技术栈\n" +
      (techs.filter((t) => t.summary).map((t) => `- [${t.entity_type}] ${t.name}: ${t.summary!.slice(0, 140)}`).join("\n") || "(无)") +
      "\n\n### 观察\n" +
      (obs.map((o) => `- ${o.content.slice(0, 180)}`).join("\n") || "(无)");
    try {
      const raw = await callPlainChat(
        settings,
        redis,
        [
          { role: "system", content: "You are the Memento Multi-Dimensional Memory Kernel. Output valid JSON only." },
          { role: "user", content: prompt },
        ],
        { maxTokens: 4096, background: true, user },
      );
      const parsed = raw ? safeJsonLoads(raw) : {};
      if (Array.isArray(parsed.memories) && parsed.memories.length) {
        summaryText = String(parsed.summary || summaryText);
        for (const item of parsed.memories as Record<string, unknown>[]) {
          if (!item || typeof item !== "object") continue;
          const { category: cat, key, treePath } = sanitizeDreamMemoryFields({
            category: item.category,
            key: item.key,
            treePath: item.tree_path,
            lowercaseCategory: true,
          });
          const content = String(item.content ?? "").replaceAll("\u0000", "").trim();
          const confidence = Number(item.confidence ?? 0.92);
          if (content && Number.isFinite(confidence) && confidence >= 0.7) {
            memoriesToPersist.push({ category: cat, key, content, confidence, tree_path: treePath });
          }
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.bootstrapMemoriesFromKnowledgeGraph.L929", diagErr);
    }
  }

  if (!memoriesToPersist.length) {
    for (const p of canonicalProjects) {
      const { category: cat, key, treePath } = sanitizeDreamMemoryFields({
        category: "project",
        key: `proj_${p.slug}_overview`,
        treePath: `/project/${p.slug}/overview`,
        lowercaseCategory: true,
      });
      memoriesToPersist.push({
        category: cat,
        key,
        content: `【${p.title}】${p.summary}`,
        confidence: 0.92,
        tree_path: treePath,
      });
    }
  }

  let promotedCount = 0;
  const details: string[] = [];
  for (const item of memoriesToPersist) {
    const { category: cat, key, treePath } = sanitizeDreamMemoryFields({
      category: item.category,
      key: item.key,
      treePath: item.tree_path,
      lowercaseCategory: true,
    });
    const content = String(item.content ?? "").replaceAll("\u0000", "").trim();
    const confidence = Number(item.confidence ?? 0.92);
    if (!content || !Number.isFinite(confidence)) continue;

    try {
      const [existing] = await db
        .select()
        .from(userMemories)
        .where(and(eq(userMemories.userId, user.id), eq(userMemories.category, cat), eq(userMemories.key, key)))
        .limit(1);
      if (existing) {
        if (existing.source === "manual" || existing.status === "superseded") continue;
        await db
          .update(userMemories)
          .set(
            withoutNul({
              status: existing.status === "dormant" ? "active" : existing.status,
              statusReason: existing.status === "dormant" ? null : existing.statusReason,
              content,
              embedding: null,
              confidence: Math.max(existing.confidence, confidence),
              source: "bootstrap",
              treePath,
              updatedAt: nowIso,
            }),
          )
          .where(eq(userMemories.id, existing.id));
        details.push(`- 🔄 更新【${treePath}】: ${content}`);
      } else {
        await db.insert(userMemories).values(
          withoutNul({
            id: randomUUID(),
            userId: user.id,
            category: cat,
            key,
            content,
            confidence,
            source: "bootstrap",
            treePath,
            isFolder: false,
            recallCount: 0,
            status: "active",
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
        details.push(`- 🌟 新增【${treePath}】: ${content}`);
      }
      promotedCount++;
    } catch (diagErr) {
      logServerDiagIfUnexpected("dreaming-service.bootstrapMemoriesFromKnowledgeGraph.persistMemory", diagErr, {
        userId: user.id,
        category: cat,
        key,
      });
    }
  }

  const report = `# 🌌 全量知识图谱冷启动自举报告 (Knowledge Bootstrap)\n\n自举时间: ${nowIso.replace("T", " ").slice(0, 19)} UTC\n晋升记忆数量: ${promotedCount}\n\n## 📋 自举总结\n${summaryText}\n\n## 🌟 沉淀的长期核心记忆\n${details.join("\n")}`;
  const [journal] = await db
    .insert(dreamJournals)
    .values({
      id: randomUUID(),
      userId: user.id,
      dreamDate: today,
      stageMetrics: { tag: "bootstrap", projects_scanned: canonicalProjects.length, tech_scanned: techs.length, observations_scanned: obs.length, promoted_count: promotedCount },
      lightSleepNotes: `扫描历史库中 ${canonicalProjects.length} 个核心项目、${techs.length} 个技术工具实体及 ${obs.length} 条深度观察事实。`,
      remReflections: summaryText,
      deepConsolidations: `完成全局认知记忆自举，确立 ${promotedCount} 条高置信度长时核心记忆。`,
      reportMarkdown: report,
      createdAt: nowIso,
    })
    .returning();
  return { status: "success", summary: summaryText, promoted_count: promotedCount, journal_id: journal!.id, memories: memoriesToPersist };
}
