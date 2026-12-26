// What an AI should know before it acts: user rules, past pitfalls, and learned skills
// (server/server/services/guidance_service.py + touch_recalled from memory_lifecycle.py).
import { createHash } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheGet, cacheSet } from "../cache";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { skills, userMemories, users } from "../db/pulled/schema";
import { callEmbeddingServer, resolveUserEmbeddingSettings } from "./embedding";
import { nearestMemories } from "./memory-vectors";
import { invalidateActiveUserMemoriesCache } from "./mind-resonance/active-memories-cache";
import { isRerankConfigured, rerankPassages, resolveUserRerankSettings } from "./rerank";
import { readSkillOutcomes, skillEffectivenessMultiplier, type SkillOutcomeStat } from "./skills";
import { segment } from "./tokenize";
import { logServerDiagIfUnexpected } from "../diag-log";

/**
 * Truncate text cleanly at a sentence or clause boundary so injected rules/skills/summaries
 * never break mid-sentence or mid-word.
 */
export function truncateAtSentenceBoundary(raw: string, maxChars: number): string {
  const text = (raw || "").trim();
  if (!text || maxChars <= 0 || text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const minPos = Math.max(16, Math.floor(maxChars * 0.52));

  // Prefer strong sentence endings first: 。！？；.!?\n
  let cut = -1;
  for (let i = slice.length - 1; i >= minPos; i--) {
    const ch = slice[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === "\n" || ch === ";" || ch === "!" || ch === "?") {
      cut = i + 1;
      break;
    }
    if (ch === "." && (i === slice.length - 1 || /\s/.test(slice[i + 1]!))) {
      cut = i + 1;
      break;
    }
  }
  if (cut >= minPos) {
    return slice.slice(0, cut).trimEnd();
  }

  // Secondary: clause punctuation or closing paren/bracket
  for (let i = slice.length - 1; i >= minPos; i--) {
    const ch = slice[i]!;
    if (ch === "，" || ch === "," || ch === "、" || ch === "：" || ch === ":" || ch === "）" || ch === ")" || ch === "】" || ch === "]") {
      cut = ch === "）" || ch === ")" || ch === "】" || ch === "]" ? i + 1 : i;
      break;
    }
  }
  if (cut >= minPos) {
    return `${slice.slice(0, cut).trimEnd()}…`;
  }

  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function cosineVecSim(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export const ALWAYS_ON = ["rule", "rules", "preference"] as const;
export const ACTIVE = "active";
export const DORMANT = "dormant";
export const SUPERSEDED = "superseded";

export interface SessionInjectionRecord {
  memoryIds: string[];
  skillSlugs: string[];
  updatedAt: number;
}

const INJECTED_FALLBACK = new Map<string, { ids: string[]; expiresAt: number }>();
const INJECTED_FALLBACK_MAX = 500;
const SESSION_INJECTED_FALLBACK = new Map<string, { rec: SessionInjectionRecord; expiresAt: number }>();
const SESSION_FALLBACK_MAX = 400;
/** 48h TTL so nightly 02:20 session reviews always attribute daytime injected memories & skills. */
export const INJECTED_TTL_SEC = 48 * 3600;
const INJECTED_MAX = 40;

export function feedbackMultiplier(pos: number | null | undefined, neg: number | null | undefined): number {
  const p = Math.max(0, Number(pos ?? 0));
  const n = Math.max(0, Number(neg ?? 0));
  return Math.max(0.55, Math.min(1.45, Math.round((1 + 0.08 * p - 0.14 * n) * 1000) / 1000));
}

export async function recordMemoryFeedback(
  db: Db,
  ids: Iterable<string>,
  kind: "pos" | "neg",
): Promise<number> {
  const list = [...new Set([...ids].filter(Boolean))];
  if (!list.length) return 0;
  try {
    const updated =
      kind === "pos"
        ? await db
            .update(userMemories)
            .set({
              feedbackPos: sql`coalesce(${userMemories.feedbackPos}, 0) + 1`,
              confidence: sql`least(1.0, coalesce(${userMemories.confidence}, 0.8) + 0.03)`,
              updatedAt: sql`${userMemories.updatedAt}`,
            })
            .where(inArray(userMemories.id, list))
            .returning({ id: userMemories.id })
        : await db
            .update(userMemories)
            .set({
              feedbackNeg: sql`coalesce(${userMemories.feedbackNeg}, 0) + 1`,
              confidence: sql`greatest(0.2, coalesce(${userMemories.confidence}, 0.8) - 0.06)`,
              updatedAt: sql`${userMemories.updatedAt}`,
            })
            .where(inArray(userMemories.id, list))
            .returning({ id: userMemories.id });
    if (updated.length > 0) invalidateActiveUserMemoriesCache(undefined, db);
    return updated.length;
  } catch {
    return 0;
  }
}

export async function trackInjectedMemories(
  redis: Redis | null,
  userId: string,
  ids: Iterable<string>,
): Promise<void> {
  const fresh = [...new Set([...ids].filter(Boolean))];
  if (!userId || !fresh.length) return;
  const key = `injected_memories:${userId}`;
  const prev = await getRecentlyInjectedMemoryIds(redis, userId);
  const merged = [...new Set([...prev, ...fresh])].slice(-INJECTED_MAX);
  if (redis) {
    try {
      await redis.set(key, JSON.stringify(merged), "EX", INJECTED_TTL_SEC);
      INJECTED_FALLBACK.delete(key);
      return;
    } catch (diagErr) {
      logServerDiagIfUnexpected("guidance-service.trackInjectedMemories.L149", diagErr);
    }
  }
  const now = Date.now();
  if (INJECTED_FALLBACK.size >= INJECTED_FALLBACK_MAX) {
    for (const [k, v] of INJECTED_FALLBACK) {
      if (v.expiresAt < now) INJECTED_FALLBACK.delete(k);
    }
  }
  INJECTED_FALLBACK.delete(key);
  INJECTED_FALLBACK.set(key, { ids: merged, expiresAt: now + INJECTED_TTL_SEC * 1000 });
  while (INJECTED_FALLBACK.size > INJECTED_FALLBACK_MAX) {
    const oldest = INJECTED_FALLBACK.keys().next().value;
    if (oldest === undefined) break;
    INJECTED_FALLBACK.delete(oldest);
  }
}

export async function getRecentlyInjectedMemoryIds(redis: Redis | null, userId: string): Promise<string[]> {
  if (!userId) return [];
  const key = `injected_memories:${userId}`;
  if (redis) {
    try {
      const raw = await redis.get(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
      }
      return [];
    } catch (diagErr) {
      logServerDiagIfUnexpected("guidance-service.getRecentlyInjectedMemoryIds.L167", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  const hit = INJECTED_FALLBACK.get(key);
  if (!hit || hit.expiresAt < Date.now()) {
    INJECTED_FALLBACK.delete(key);
    return [];
  }
  return [...hit.ids];
}

function sessionInjectionKeys(userId: string, scope: { sessionId?: string | null; convId?: string | null; project?: string | null }): string[] {
  const keys: string[] = [];
  const sid = (scope.sessionId || "").trim();
  const cid = (scope.convId || "").trim();
  const proj = (scope.project || "").trim().toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fff-]+/g, "").slice(0, 64);
  if (sid) keys.push(`session_injected:${userId}:s:${sid.slice(0, 128)}`);
  if (cid) keys.push(`session_injected:${userId}:c:${cid.slice(0, 128)}`);
  if (proj) keys.push(`session_injected:${userId}:p:${proj}`);
  return keys;
}

async function readSessionKey(redis: Redis | null, key: string): Promise<SessionInjectionRecord | null> {
  if (redis) {
    try {
      const raw = await redis.get(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SessionInjectionRecord>;
        return {
          memoryIds: Array.isArray(parsed.memoryIds) ? parsed.memoryIds.map(String).filter(Boolean) : [],
          skillSlugs: Array.isArray(parsed.skillSlugs) ? parsed.skillSlugs.map(String).filter(Boolean) : [],
          updatedAt: Number(parsed.updatedAt ?? Date.now()),
        };
      }
      return null;
    } catch (diagErr) {
      logServerDiagIfUnexpected("guidance-service.readSessionKey.L203", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  const hit = SESSION_INJECTED_FALLBACK.get(key);
  if (!hit || hit.expiresAt < Date.now()) {
    SESSION_INJECTED_FALLBACK.delete(key);
    return null;
  }
  return hit.rec;
}

/**
 * Record which memories & skills were injected for a specific session/conversation/project (48h TTL)
 * so nightly session reviews attribute outcomes back to the exact session rather than a short global cache.
 */
export async function trackSessionInjection(
  redis: Redis | null,
  userId: string,
  opts: {
    sessionId?: string | null;
    convId?: string | null;
    project?: string | null;
    memoryIds?: Iterable<string>;
    skillSlugs?: Iterable<string>;
  },
): Promise<void> {
  if (!userId) return;
  const mems = opts.memoryIds ? [...new Set([...opts.memoryIds].filter(Boolean))] : [];
  const slugs = opts.skillSlugs ? [...new Set([...opts.skillSlugs].filter(Boolean))] : [];
  if (!mems.length && !slugs.length) return;
  if (mems.length) await trackInjectedMemories(redis, userId, mems);

  const keys = sessionInjectionKeys(userId, opts);
  const now = Date.now();
  for (const key of keys) {
    const prev = await readSessionKey(redis, key);
    const rec: SessionInjectionRecord = {
      memoryIds: [...new Set([...(prev?.memoryIds ?? []), ...mems])].slice(-INJECTED_MAX),
      skillSlugs: [...new Set([...(prev?.skillSlugs ?? []), ...slugs])].slice(-12),
      updatedAt: now,
    };
    if (redis) {
      try {
        await redis.set(key, JSON.stringify(rec), "EX", INJECTED_TTL_SEC);
        SESSION_INJECTED_FALLBACK.delete(key);
        continue;
      } catch (diagErr) {
        logServerDiagIfUnexpected("guidance-service.trackSessionInjection.L250", diagErr);
      }
    }
    SESSION_INJECTED_FALLBACK.delete(key);
    SESSION_INJECTED_FALLBACK.set(key, { rec, expiresAt: now + INJECTED_TTL_SEC * 1000 });
    while (SESSION_INJECTED_FALLBACK.size > SESSION_FALLBACK_MAX) {
      const oldest = SESSION_INJECTED_FALLBACK.keys().next().value;
      if (oldest !== undefined) SESSION_INJECTED_FALLBACK.delete(oldest);
    }
  }
}

export async function getSessionInjection(
  redis: Redis | null,
  userId: string,
  scope: { sessionId?: string | null; convId?: string | null; project?: string | null },
): Promise<SessionInjectionRecord> {
  const keys = sessionInjectionKeys(userId, scope);
  const memIds = new Set<string>();
  const skillSlugs = new Set<string>();
  let updatedAt = 0;
  for (const key of keys) {
    const rec = await readSessionKey(redis, key);
    if (!rec) continue;
    for (const id of rec.memoryIds) memIds.add(id);
    for (const slug of rec.skillSlugs) skillSlugs.add(slug);
    if (rec.updatedAt > updatedAt) updatedAt = rec.updatedAt;
    // Prefer exact session/conv match when populated
    if ((key.includes(":s:") || key.includes(":c:")) && (memIds.size > 0 || skillSlugs.size > 0)) break;
  }
  return { memoryIds: [...memIds], skillSlugs: [...skillSlugs], updatedAt };
}

const ACTION_SYNONYMS: Record<string, readonly string[]> = {
  deploy: ["部署", "上线", "发布", "k8s", "kubectl", "fleet", "pod"],
  release: ["发版", "发布", "版本", "tag", "release"],
  migration: ["迁移", "数据库", "表", "schema", "migration"],
  db: ["数据库", "表", "postgres", "sql"],
  build: ["构建", "编译", "打包", "build", "镜像"],
  push: ["推送", "提交", "push", "git"],
  commit: ["提交", "commit", "git"],
  git: ["git", "提交", "分支"],
  test: ["测试", "test"],
  config: ["配置", "config", "设置"],
  update: ["更新", "升级", "update"],
  delete: ["删除", "清理", "rm"],
  backup: ["备份", "backup"],
  data: ["数据", "表", "标注"],
  refactor: ["重构", "refactor"],
  install: ["安装", "依赖", "install"],
};

const RULES_LIMIT = 10;
const PITFALL_LIMIT = 8;
const SKILL_LIMIT = 3;

export async function touchRecalled(db: Db, ids: Iterable<string>): Promise<void> {
  const list = [...new Set([...ids].filter(Boolean))];
  if (!list.length) return;
  try {
    await db
      .update(userMemories)
      .set({
        lastRecalledAt: sql`now()`,
        recallCount: sql`${userMemories.recallCount} + 1`,
        updatedAt: sql`${userMemories.updatedAt}`,
      })
      .where(inArray(userMemories.id, list));
  } catch (diagErr) {
    logServerDiagIfUnexpected("guidance-service.touchRecalled.L319", diagErr);
  }
}

export function termsFor(...texts: (string | null | undefined)[]): string[] {
  const raw: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const word of text.toLowerCase().split(/[\s_\-/,，;；]+/)) {
      if (word) {
        raw.push(word);
        const syns = ACTION_SYNONYMS[word];
        if (syns) raw.push(...syns);
      }
    }
    for (const t of segment(text)) raw.push(t.toLowerCase());
  }
  const seen: string[] = [];
  const seenSet = new Set<string>();
  for (const rawTerm of raw) {
    const term = rawTerm.trim();
    if (term.length < 2 && !/[\u4e00-\u9fff]/.test(term)) continue;
    if (!seenSet.has(term)) {
      seenSet.add(term);
      seen.push(term);
    }
    if (seen.length >= 40) break;
  }
  return seen;
}

export function score(text: string | null | undefined, terms: string[]): number {
  const low = (text || "").toLowerCase();
  let s = 0;
  for (const t of terms) if (low.includes(t)) s++;
  return s;
}

function projectOf(treePath: string | null | undefined): string | null {
  const parts = (treePath || "").replace(/^\/+|\/+$/g, "").split("/");
  return parts.length >= 3 && (parts[0] === "pitfall" || parts[0] === "project") ? parts[1]!.toLowerCase() : null;
}

export type UserMemoryRow = typeof userMemories.$inferSelect;

export function memoryOut(mem: UserMemoryRow) {
  return {
    id: String(mem.id),
    category: mem.category,
    key: mem.key,
    content: mem.content,
    source: mem.source,
    tree_path: mem.treePath,
  };
}

async function loadSkillOutcomes(db: Db, user: { id: string; proactiveSettings?: unknown }): Promise<Record<string, SkillOutcomeStat>> {
  if (user.proactiveSettings && typeof user.proactiveSettings === "object") {
    return readSkillOutcomes(user.proactiveSettings);
  }
  try {
    const [u] = await db.select({ proactiveSettings: users.proactiveSettings }).from(users).where(eq(users.id, user.id)).limit(1);
    return readSkillOutcomes(u?.proactiveSettings);
  } catch {
    return {};
  }
}

export interface SemanticGuidanceOpts {
  query?: string | null;
  queryVector?: number[] | null;
  settings?: Settings;
  redis?: Redis | null;
  rerankTimeoutMs?: number;
}

const SKILL_SEM_MIN = 0.36;
const SKILL_EMB_TTL_SEC = 24 * 3600;

async function resolveSkillVectors(
  pubSkills: { id: string; slug: string; title: string; description: string; project: string | null }[],
  effSettings: Settings,
  redis: Redis | null,
): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!pubSkills.length) return out;
  const missing: { skill: (typeof pubSkills)[number]; key: string; text: string }[] = [];
  await Promise.all(
    pubSkills.map(async (s) => {
      const text = `${s.title} ${s.slug} ${s.project || ""} ${s.description}`.trim().slice(0, 600);
      const hash = createHash("sha1").update(text, "utf8").digest("hex").slice(0, 12);
      const key = `skill_emb:v1:${s.id}:${hash}`;
      const cached = await cacheGet(redis, key).catch(() => null);
      if (Array.isArray(cached) && cached.length > 0 && typeof cached[0] === "number") {
        out.set(s.slug, cached as number[]);
      } else {
        missing.push({ skill: s, key, text });
      }
    }),
  );
  if (missing.length) {
    try {
      const vecs = await callEmbeddingServer(
        effSettings,
        redis,
        missing.map((m) => m.text),
        4,
      );
      if (vecs && vecs.length === missing.length) {
        await Promise.allSettled(
          missing.map((m, idx) => {
            const v = vecs[idx];
            if (!v?.length) return Promise.resolve();
            out.set(m.skill.slug, v);
            return cacheSet(redis, m.key, v, SKILL_EMB_TTL_SEC);
          }),
        );
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("guidance-service.resolveSkillVectors.L438", diagErr);
    }
  }
  return out;
}

export async function matchPublishedSkills(
  db: Db,
  user: { id: string; proactiveSettings?: unknown; llmSettings?: unknown },
  terms: string[],
  project?: string | null,
  limit = SKILL_LIMIT,
  semanticOpts?: SemanticGuidanceOpts,
): Promise<{ slug: string; title: string; description: string; score: number }[]> {
  const cleanQuery = (semanticOpts?.query || "").trim();
  if (!terms.length && !project && !cleanQuery) return [];
  const proj = (project || "").trim().toLowerCase() || null;
  const [pubSkills, outcomes] = await Promise.all([
    db.select().from(skills).where(and(eq(skills.userId, user.id), eq(skills.status, "published"))),
    loadSkillOutcomes(db, user),
  ]);
  if (!pubSkills.length) return [];

  let qVec: number[] | null = semanticOpts?.queryVector ?? null;
  let skillVecs = new Map<string, number[]>();
  const effEmbedSettings = semanticOpts?.settings ? resolveUserEmbeddingSettings(semanticOpts.settings, user) : undefined;
  if (effEmbedSettings && (qVec?.length || cleanQuery.length >= 4)) {
    try {
      if (!qVec?.length && cleanQuery) {
        const res = await callEmbeddingServer(effEmbedSettings, semanticOpts?.redis ?? null, [cleanQuery.slice(0, 500)], 3);
        qVec = res?.[0] ?? null;
      }
      if (qVec?.length) {
        skillVecs = await resolveSkillVectors(pubSkills, effEmbedSettings, semanticOpts?.redis ?? null);
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("guidance-service.matchPublishedSkills.L474", diagErr);
    }
  }

  let ranked = pubSkills
    .map((s) => {
      const lex = score(`${s.slug} ${s.title} ${s.description} ${s.project || ""}`, terms);
      const projBonus = proj && (s.project || "").toLowerCase() === proj ? 3 : 0;
      const sv = skillVecs.get(s.slug);
      const cos = qVec?.length && sv?.length ? cosineVecSim(qVec, sv) : 0;
      const semBonus = cos >= SKILL_SEM_MIN ? Math.round((cos - 0.3) * 8 * 100) / 100 : 0;
      const base = lex + projBonus + semBonus;
      const mult = skillEffectivenessMultiplier(outcomes[s.slug]);
      return {
        slug: s.slug,
        title: s.title,
        description: s.description,
        text: `${s.title} (${s.slug}) ${s.project ? `[${s.project}] ` : ""}${s.description}`,
        score: Math.round(base * mult * 100) / 100,
        base,
      };
    })
    .filter((x) => x.base > 0)
    .sort((a, b) => b.score - a.score);

  if (ranked.length >= 2 && cleanQuery && semanticOpts?.settings) {
    const rrSettings = resolveUserRerankSettings(semanticOpts.settings, user);
    if (isRerankConfigured(rrSettings)) {
      const cap = Math.min(8, ranked.length);
      const top = ranked.slice(0, cap);
      const rrRes = await rerankPassages(rrSettings, cleanQuery, top, {
        maxCandidates: cap,
        timeoutMs: Math.min(rrSettings.rerankTimeoutMs, semanticOpts.rerankTimeoutMs ?? 2500),
      }).catch(() => null);
      if (rrRes?.used) {
        const reranked = rrRes.items.map((item) => {
          const rScore = rrRes.scores.get(item) ?? 0;
          return { ...item, score: Math.round((item.score * 0.55 + rScore * 4.5) * 100) / 100 };
        });
        reranked.sort((a, b) => b.score - a.score);
        ranked = [...reranked, ...ranked.slice(cap)];
      }
    }
  }

  return ranked
    .slice(0, limit)
    .map(({ slug, title, description, score: sc }) => ({ slug, title, description, score: sc }));
}

export async function guidanceFor(
  db: Db,
  user: { id: string; proactiveSettings?: unknown; llmSettings?: unknown },
  action: string | null | undefined,
  project?: string | null,
  query?: string | null,
  opts?: { settings?: Settings; redis?: Redis | null },
) {
  const terms = termsFor(action, query);
  const proj = (project || "").trim().toLowerCase() || null;
  const cleanQuery = [action, project, query].filter(Boolean).join(" ").trim();

  let qVec: number[] | null = null;
  const semanticSimById = new Map<string, number>();
  const [memories] = await Promise.all([
    db
      .select()
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, ACTIVE),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, [...ALWAYS_ON, "pitfall", "project", "architecture"]),
        ),
      ),
    (async () => {
      if (!opts?.settings || cleanQuery.length < 4) return;
      try {
        const effEmbed = resolveUserEmbeddingSettings(opts.settings, user);
        const vecs = await callEmbeddingServer(effEmbed, opts.redis ?? null, [cleanQuery.slice(0, 500)], 3);
        qVec = vecs?.[0] ?? null;
        if (qVec?.length) {
          const nears = await nearestMemories(db, user.id, qVec, {
            categories: [...ALWAYS_ON, "pitfall", "project", "architecture"],
            limit: 16,
            minSim: 0.45,
          });
          for (const n of nears) {
            const emb = Array.isArray(n.embedding) ? (n.embedding as number[]) : null;
            const sim = emb?.length ? cosineVecSim(qVec, emb) : 0.6;
            if (sim >= 0.45) semanticSimById.set(n.id, sim);
          }
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("guidance-service.guidanceFor.L558", diagErr);
      }
    })(),
  ]);

  const rules: [number, UserMemoryRow][] = [];
  const pitfalls: [number, UserMemoryRow][] = [];
  const alwaysOnSet = new Set<string>(ALWAYS_ON);

  for (const mem of memories) {
    const text = `${mem.key} ${mem.treePath || ""} ${mem.content}`;
    const lex = score(text, terms);
    const sem = semanticSimById.get(mem.id) ?? 0;
    const semBoost = sem >= 0.45 ? (sem - 0.35) * 6 : 0;
    const s = lex + semBoost;
    const fb = feedbackMultiplier(mem.feedbackPos, mem.feedbackNeg);
    const memProj = projectOf(mem.treePath);
    const inProject = Boolean(proj && (memProj === proj || (mem.treePath || "").toLowerCase().includes(proj)));
    if (alwaysOnSet.has(mem.category)) {
      // Rules the user wrote or a correction taught (accepted ones) always count, matched or not
      if (s > 0 || mem.source === "manual" || mem.source === "correction") rules.push([(s || 0.5) * fb, mem]);
    } else if (mem.category === "pitfall") {
      if (s > 0 || inProject) pitfalls.push([(s + (inProject ? 3 : 0)) * fb, mem]);
    } else if (inProject && s > 0) {
      rules.push([s * fb, mem]);
    }
  }

  const best = (items: [number, UserMemoryRow][], n: number) =>
    items
      .sort((a, b) => {
        if (b[0] !== a[0]) return b[0] - a[0];
        const am = a[1].source === "manual" ? 1 : 0;
        const bm = b[1].source === "manual" ? 1 : 0;
        if (bm !== am) return bm - am;
        return (b[1].updatedAt || "").localeCompare(a[1].updatedAt || "");
      })
      .slice(0, n)
      .map(([, m]) => m);

  const chosenRules = best(rules, RULES_LIMIT);
  const chosenPitfalls = best(pitfalls, PITFALL_LIMIT);

  const chosenSkills = await matchPublishedSkills(db, user, terms, proj, SKILL_LIMIT, {
    query: cleanQuery,
    queryVector: qVec,
    settings: opts?.settings,
    redis: opts?.redis ?? null,
  });

  await touchRecalled(db, [...chosenRules, ...chosenPitfalls].map((m) => m.id));

  return {
    action: action ?? null,
    project: project ?? null,
    rules: chosenRules.map(memoryOut),
    pitfalls: chosenPitfalls.map(memoryOut),
    skills: chosenSkills.map((s) => ({ slug: s.slug, title: s.title, description: s.description })),
  };
}

export function renderGuidance(g: {
  action?: string | null;
  project?: string | null;
  rules: { content: string }[];
  pitfalls: { content: string }[];
  skills: { slug: string; title: string; description: string }[];
}): string {
  const head = `# 执行「${g.action || "操作"}」前的检查${g.project ? `（项目：${g.project}）` : ""}`;
  const lines = [head];
  if (g.rules.length) {
    lines.push("\n## 必须遵守的规矩");
    for (const m of g.rules) lines.push(`- ${m.content}`);
  }
  if (g.pitfalls.length) {
    lines.push("\n## 以前踩过的坑");
    for (const m of g.pitfalls) lines.push(`- ${m.content}`);
  }
  if (g.skills.length) {
    lines.push("\n## 可以直接照做的技能");
    for (const s of g.skills) lines.push(`- \`${s.slug}\` ${s.title}：${s.description}`);
  }
  if (lines.length === 1) lines.push("\n没有找到相关的规矩或踩坑记录，按常规做法进行。");
  return lines.join("\n");
}
