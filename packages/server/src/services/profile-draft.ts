// Resident profile draft synthesis, publishing & user scope listing (server/server/services/profile_service.py).
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import { cacheDeletePrefix } from "../cache";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { documents, learningEvals, machines, projects, userMemories, userProfiles } from "../db/pulled/schema";
import { pgMs } from "../pytime";
import { callPlainChat, getAiProviders, hasLocalAgentBridgeAvailable } from "./ai-provider";
import { fetchUserVoiceRows, planUserVoiceBatches, renderUserVoice, SUBAGENT_PATH_REGEX } from "./dreaming-voice";
import { getDraftProfile, getPublishedProfile, sanitizeProfileContent, type UserProfileRow } from "./profile-read";
import { cleanDeviceName, normScopeName, PROFILE_MAX_CHARS, SCOPED_MAX_CHARS, splitProfileScopes } from "./profile-scopes";

export const PROFILE_VOICE_DAYS = 30;
export const PROJECT_ACTIVE_DAYS = 120;

/**
 * Invalidate all profile-derived caches across resonance, learning check,
 * profile content/injection, summary UI, and user blueprint.
 */
export async function bustProfileCaches(redis: Redis | null, userId: string): Promise<void> {
  await Promise.allSettled([
    cacheDeletePrefix(redis, `memory:resonance:${userId}`),
    cacheDeletePrefix(redis, `learning:check:${userId}`),
    cacheDeletePrefix(redis, `profile_content:${userId}`),
    cacheDeletePrefix(redis, `profile_injection:${userId}`),
    cacheDeletePrefix(redis, `profile:summary:${userId}`),
    cacheDeletePrefix(redis, `user:blueprint:v4:${userId}`),
  ]);
}

function parseTsMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return pgMs(raw);
}

export interface ProfileInputWatermark {
  latestCmMs: number | null;
  latestAskMs: number | null;
  latestMemMs: number | null;
  latestMs: number | null;
}

/**
 * Lightweight single-query watermark probe for profile inputs (user messages, ask conversations,
 * and active preference/rule memories) so idle nights skip expensive voice scans & LLM calls.
 */
export async function probeProfileInputWatermark(
  db: Db,
  userId: string,
  sinceIso: string,
): Promise<ProfileInputWatermark> {
  try {
    const rows = (await db.execute(sql`
      SELECT
        (SELECT max(cm.timestamp)
         FROM conversation_messages cm
         JOIN documents d ON d.id = cm.document_id
         WHERE d.machine_id IN (SELECT id FROM machines WHERE user_id = ${userId}::uuid)
           AND cm.role = 'user'
           AND cm.timestamp >= ${sinceIso}::timestamptz
           AND cm.content NOT LIKE '[Result]%'
           AND NOT (d.relative_path ~ ${SUBAGENT_PATH_REGEX})
           AND NOT COALESCE(d.metadata ? 'parent_session_id', false)
        ) AS latest_cm_at,
        (SELECT max(updated_at)
         FROM ask_conversations
         WHERE user_id = ${userId}::uuid
           AND updated_at >= ${sinceIso}::timestamptz
        ) AS latest_ask_at,
        (SELECT max(updated_at)
         FROM user_memories
         WHERE user_id = ${userId}::uuid
           AND category IN ('preference', 'rule', 'rules')
           AND is_folder IS FALSE
           AND status = 'active'
        ) AS latest_mem_at
    `)) as unknown as { latest_cm_at?: unknown; latest_ask_at?: unknown; latest_mem_at?: unknown }[];
    const row = rows[0] ?? {};
    const latestCmMs = parseTsMs(row.latest_cm_at != null ? String(row.latest_cm_at) : null);
    const latestAskMs = parseTsMs(row.latest_ask_at != null ? String(row.latest_ask_at) : null);
    const latestMemMs = parseTsMs(row.latest_mem_at != null ? String(row.latest_mem_at) : null);
    const vals = [latestCmMs, latestAskMs, latestMemMs].filter((v): v is number => v !== null);
    return {
      latestCmMs,
      latestAskMs,
      latestMemMs,
      latestMs: vals.length ? Math.max(...vals) : null,
    };
  } catch {
    return { latestCmMs: null, latestAskMs: null, latestMemMs: null, latestMs: null };
  }
}

/**
 * Determine `first_unreviewed_at` for a generated draft:
 * - Set to `nowIso` when a draft first diverges from the currently published profile.
 * - Preserved across nightly regenerations while the published profile has not changed and the user
 *   has not manually edited the draft, preventing the 24h auto-publish cooldown from resetting every night.
 * - Reset ONLY when the user manually edited the draft OR the published profile version/timestamp advanced.
 */
export function resolveDraftFirstUnreviewedAt(args: {
  existingDraft?: Pick<UserProfileRow, "stats" | "createdAt" | "updatedAt"> | null;
  published?: Pick<UserProfileRow, "version" | "publishedAt" | "updatedAt"> | null;
  nowIso: string;
}): string {
  const { existingDraft, published, nowIso } = args;
  if (!existingDraft) return nowIso;
  const prevStats =
    existingDraft.stats && typeof existingDraft.stats === "object" && !Array.isArray(existingDraft.stats)
      ? (existingDraft.stats as Record<string, unknown>)
      : {};
  if (prevStats.edited_by_user) return nowIso;

  const prevFirstRaw =
    typeof prevStats.first_unreviewed_at === "string" && prevStats.first_unreviewed_at.trim()
      ? prevStats.first_unreviewed_at.trim()
      : (existingDraft.createdAt || existingDraft.updatedAt || null);
  const prevFirstMs = parseTsMs(prevFirstRaw);
  if (prevFirstMs === null) return nowIso;

  const curPubVer = published?.version ?? 0;
  const prevBasedVer =
    typeof prevStats.based_on_published_version === "number" && Number.isFinite(prevStats.based_on_published_version)
      ? prevStats.based_on_published_version
      : null;
  if (prevBasedVer !== null && prevBasedVer !== curPubVer) return nowIso;

  const pubAtMs = parseTsMs(published?.publishedAt ?? published?.updatedAt);
  if (prevBasedVer === null && pubAtMs !== null && pubAtMs > prevFirstMs) return nowIso;

  return new Date(prevFirstMs).toISOString();
}

const PROFILE_PROMPT = (args: {
  current: string;
  days: number;
  voice: string;
  memories: string;
  projects: string;
  devices: string;
  stubborn: string;
  compressionNote: string;
}) => `你在为一位用户维护一段"常驻画像"。它会在用户每次打开 Claude Code、Codex、Gemini 等 AI 工具时自动加载，让 AI 一开始就知道该怎么和这位用户协作。

## 当前已发布的画像
${args.current}

## 近期反复被违犯的高频红线（必须优先保留在常驻核心，严禁裁掉）
${args.stubborn}

## 用户最近 ${args.days} 天亲口说的话（只含用户本人输入）
${args.voice}

## 用户的偏好与铁律类长期记忆（按召回频次与正负反馈综合排序）
${args.memories}

## 用户的项目与设备（原话前的 [项目 @ 设备] 标注用的就是这些名字）
项目：${args.projects}
设备：${args.devices}

## 要求
- 在当前画像基础上增删改，不要无故重写。已有条目除非被新证据推翻，否则保留；不要为了给新内容腾地方删掉已有的高频通用条目。同一小节内严禁出现语义重复或仅连接词不同的两条条目（合并为最完整的一条）。${args.compressionNote}
- 只写能指导 AI 行为的内容：沟通方式、必须遵守的规则、工作习惯、技术偏好。不写提交哈希、一次性任务。
- 通用部分不写某套具体系统的操作细节（某台服务器、某个集群、某个站点的命令、路径、版本号、账号）。这类内容能判断出属于哪个项目的，放进那个项目的小节；判断不出的，不写。放不下时，先合并语义重叠的条目，再将低频细节下沉到对应项目小节。
- 每条都必须能在上面的原话或记忆里找到依据；只在一次随口的话里出现过的，不写。
- 直接对 AI 下指令的祈使句（如"始终用中文回复"），不要写成"用户喜欢……"。
- 分清作用域。默认写成通用规矩；只在某个项目里才成立的（涉及那个项目的业务领域、数据格式、专有工具或目录，例如化学结构式、某个站点的字段），放进"## 项目：项目名"小节；只在某台设备上成立的（那台机器的磁盘、路径、本机服务），放进"## 设备：设备名"小节。项目名、设备名照抄上面列表里的写法。当前画像里已有的这类条目，按原话标注判断归属后挪过去；判断不出属于哪个项目的，保持通用。沟通方式、工作习惯这类到哪都适用的，即使只在一个项目里说过，也写成通用。
- Markdown。通用部分按这几个小标题分组，没有内容的省略：### 沟通、### 铁律、### 工作方式、### 技术偏好。项目、设备小节放在最后，条目直接写在小节下面，不再分小标题。每条一行，以"- "开头。
- 通用部分不超过 ${PROFILE_MAX_CHARS} 个字符（建议控制在 ${Math.floor(PROFILE_MAX_CHARS * 0.9)} 字以内以预留成长空间），每个项目或设备小节不超过 ${SCOPED_MAX_CHARS} 个字符。
- 只输出画像正文，不要解释、前言或代码块包裹。`;

export async function userScopes(db: Db, user: Pick<UserRow, "id">, days = PROJECT_ACTIVE_DAYS): Promise<[string[], string[]]> {
  const machineRows = await db.select().from(machines).where(eq(machines.userId, user.id));
  const devices = [...new Set(machineRows.map((m) => cleanDeviceName(m.name)).filter(Boolean))].sort();
  if (!machineRows.length) return [[], devices];

  const sinceIso = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await db
    .select({ title: projects.title, n: sql<number>`count(${documents.id})`.mapWith(Number) })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(and(inArray(documents.machineId, machineRows.map((m) => m.id)), sql`${documents.syncedAt} >= ${sinceIso}::timestamptz`))
    .groupBy(projects.title)
    .orderBy(desc(sql`max(${documents.syncedAt})`))
    .limit(40);

  const names = new Map<string, [string, number]>();
  for (const r of rows) {
    if (!r.title) continue;
    const key = normScopeName(r.title);
    const prev = names.get(key);
    if (!prev || r.n > prev[1]) names.set(key, [r.title, r.n]);
  }
  return [[...names.values()].map(([t]) => t), devices];
}

export async function publishProfile(
  db: Db,
  redis: Redis | null,
  user: Pick<UserRow, "id">,
  rawContent: string,
  extraStats?: Record<string, unknown>,
): Promise<UserProfileRow> {
  const content = sanitizeProfileContent(rawContent);
  if (!content) throw new Error("profile content is empty");
  const [maxRow] = await db
    .select({ v: sql<number>`coalesce(max(${userProfiles.version}), 0)` })
    .from(userProfiles)
    .where(eq(userProfiles.userId, user.id));
  const nextVer = Number(maxRow?.v ?? 0) + 1;
  const draft = await getDraftProfile(db, user);
  const nowIso = new Date().toISOString();

  let profile: UserProfileRow;
  if (draft) {
    const prevStats = draft.stats && typeof draft.stats === "object" ? (draft.stats as Record<string, unknown>) : {};
    const mergedStats = extraStats ? { ...prevStats, ...extraStats } : prevStats;
    const [updated] = await db
      .update(userProfiles)
      .set({ status: "published", version: nextVer, content, stats: mergedStats, publishedAt: nowIso, updatedAt: nowIso })
      .where(eq(userProfiles.id, draft.id))
      .returning();
    profile = updated!;
  } else {
    const [inserted] = await db
      .insert(userProfiles)
      .values({
        id: randomUUID(),
        userId: user.id,
        status: "published",
        version: nextVer,
        content,
        stats: { source: "manual", ...(extraStats || {}) },
        publishedAt: nowIso,
      })
      .returning();
    profile = inserted!;
  }
  await bustProfileCaches(redis, user.id);
  return profile;
}

export async function buildProfileDraft(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  opts: { force?: boolean; nowMs?: number } = {},
): Promise<[UserProfileRow | null, string]> {
  if (!getAiProviders(settings, { background: true, user }).length && !hasLocalAgentBridgeAvailable(user)) return [null, "no_llm"];
  const draft = await getDraftProfile(db, user);
  const draftStats = draft?.stats && typeof draft.stats === "object" && !Array.isArray(draft.stats) ? (draft.stats as Record<string, unknown>) : {};
  if (draft && draftStats.edited_by_user) return [null, "user_editing"];

  const nowMs = opts.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - PROFILE_VOICE_DAYS * 86400_000).toISOString();
  const untilIso = new Date(nowMs).toISOString();
  const published = await getPublishedProfile(db, user);
  const watermark = await probeProfileInputWatermark(db, user.id, sinceIso);

  if (!opts.force && draft) {
    const prevWatermarkMs = parseTsMs(draftStats.source_watermark_at);
    const curPubVer = published?.version ?? 0;
    const prevBasedVer =
      typeof draftStats.based_on_published_version === "number" && Number.isFinite(draftStats.based_on_published_version)
        ? draftStats.based_on_published_version
        : null;
    const pubMs = parseTsMs(published?.publishedAt ?? published?.updatedAt);
    const pubChanged =
      (prevBasedVer !== null && prevBasedVer !== curPubVer) ||
      (pubMs !== null && prevWatermarkMs !== null && pubMs > prevWatermarkMs);
    if (prevWatermarkMs !== null && !pubChanged && (watermark.latestMs === null || watermark.latestMs <= prevWatermarkMs)) {
      return [draft, "unchanged_inputs"];
    }
  }

  const voiceRows = await fetchUserVoiceRows(db, user.id, sinceIso, untilIso, true);
  const { batches, stats: voiceStats } = planUserVoiceBatches(voiceRows);

  const rawMems = await db
    .select()
    .from(userMemories)
    .where(
      and(
        eq(userMemories.userId, user.id),
        inArray(userMemories.category, ["preference", "rule", "rules"]),
        eq(userMemories.isFolder, false),
        eq(userMemories.status, "active"),
      ),
    )
    .orderBy(desc(userMemories.updatedAt))
    .limit(120);
  const memories = rawMems
    .filter((m) => m.source === "manual" || (m.feedbackNeg || 0) - (m.feedbackPos || 0) < 3)
    .sort((a, b) => {
      const aScore = (a.source === "manual" ? 50 : 0) + Math.min(a.recallCount || 0, 30) + ((a.feedbackPos || 0) - (a.feedbackNeg || 0)) * 5 + (a.confidence ?? 0) * 10;
      const bScore = (b.source === "manual" ? 50 : 0) + Math.min(b.recallCount || 0, 30) + ((b.feedbackPos || 0) - (b.feedbackNeg || 0)) * 5 + (b.confidence ?? 0) * 10;
      return bScore - aScore;
    })
    .slice(0, 60);

  const [projList, devList] = await userScopes(db, user);
  const voice = await renderUserVoice(settings, redis, user, batches);
  if (!voice && !memories.length) return [null, "no_input"];

  // Pull recently violated stubborn rules so profile synthesis never evicts high-risk redlines
  const [latestEval] = await db
    .select({ metrics: learningEvals.metrics })
    .from(learningEvals)
    .where(eq(learningEvals.userId, user.id))
    .orderBy(desc(learningEvals.week))
    .limit(1);
  const evalMetrics = latestEval?.metrics && typeof latestEval.metrics === "object" ? (latestEval.metrics as Record<string, unknown>) : {};
  const stubbornArr = Array.isArray(evalMetrics.stubborn) ? (evalMetrics.stubborn as { statement?: string; times?: number }[]) : [];
  const stubbornLines = stubbornArr
    .filter((x) => x && typeof x.statement === "string" && x.statement.trim())
    .map((x) => `- [近期再犯 ${x.times ?? 1} 次] ${x.statement!.trim()}`)
    .join("\n");

  const currentGeneralLen = published?.content ? splitProfileScopes(published.content).general.length : 0;
  const compressionNote =
    currentGeneralLen >= Math.floor(PROFILE_MAX_CHARS * 0.85)
      ? `\n- 重要：当前通用段已达 ${currentGeneralLen}/${PROFILE_MAX_CHARS} 字符（接近满载），请主动合并语义相近或措辞啰嗦的条目，将项目专属细则挪入「## 项目：...」小节，把通用段压缩至 ${Math.floor(PROFILE_MAX_CHARS * 0.88)} 字符以内，确保新学到的高频铁律不被截断。`
      : "";

  const memoryLines = memories
    .map((m) => `- [${m.category}·召回${m.recallCount || 0}] ${m.content.trim().slice(0, 200)}`)
    .join("\n");
  const raw = await callPlainChat(
    settings,
    redis,
    [
      { role: "system", content: "You maintain a concise user profile for AI assistants. Output only the profile body." },
      {
        role: "user",
        content: PROFILE_PROMPT({
          current: published?.content || "（尚无）",
          days: PROFILE_VOICE_DAYS,
          voice: voice || "（无）",
          memories: memoryLines || "（无）",
          projects: projList.join("、") || "（无）",
          devices: devList.join("、") || "（无）",
          stubborn: stubbornLines || "（无）",
          compressionNote,
        }),
      },
    ],
    { maxTokens: 6000, timeoutSec: 180, background: true, user },
  );
  const content = sanitizeProfileContent(raw);
  if (!content) return [null, "llm_failed"];
  if (published && content === published.content.trim()) return [null, "same_as_published"];

  const nowIso = new Date(nowMs).toISOString();
  const observedTimestamps: number[] = [];
  if (watermark.latestMs !== null) observedTimestamps.push(watermark.latestMs);
  for (const r of voiceRows) {
    const ms = parseTsMs(r.timestamp);
    if (ms !== null) observedTimestamps.push(ms);
  }
  for (const m of rawMems) {
    const ms = parseTsMs(m.updatedAt ?? m.createdAt);
    if (ms !== null) observedTimestamps.push(ms);
  }
  const sourceWatermarkIso = new Date(observedTimestamps.length ? Math.max(...observedTimestamps) : nowMs).toISOString();
  const firstUnreviewedIso = resolveDraftFirstUnreviewedAt({ existingDraft: draft, published, nowIso });

  const stats = {
    user_voice: voiceStats,
    memories: memories.length,
    generated_at: nowIso.replace("Z", "+00:00"),
    source_watermark_at: sourceWatermarkIso.replace("Z", "+00:00"),
    first_unreviewed_at: firstUnreviewedIso.replace("Z", "+00:00"),
    based_on_published_version: published?.version ?? 0,
  };
  if (draft) {
    const [updated] = await db
      .update(userProfiles)
      .set({ content, stats, updatedAt: nowIso })
      .where(eq(userProfiles.id, draft.id))
      .returning();
    return [updated ?? draft, "updated"];
  }
  const [inserted] = await db
    .insert(userProfiles)
    .values({ id: randomUUID(), userId: user.id, status: "draft", content, stats, createdAt: nowIso, updatedAt: nowIso })
    .returning();
  return [inserted ?? null, "updated"];
}

export const AUTO_PUBLISH_PROFILE_WAIT_MS = 24 * 3600_000;

export function autoPublishProfileEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  const s =
    user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  return s.auto_publish_profile !== false;
}

export function canAutoPublishDraft(
  draftContent: string,
  publishedContent: string | null,
  opts: { editedByUser?: boolean; firstUnreviewedMs?: number; draftUpdatedMs?: number; nowMs?: number; minWaitMs?: number } = {},
): { ok: boolean; reason: string } {
  if (opts.editedByUser) return { ok: false, reason: "user_editing" };
  const cleanDraft = sanitizeProfileContent(draftContent);
  if (!cleanDraft || cleanDraft.length < 40) return { ok: false, reason: "empty" };
  const rawPub = (publishedContent ?? "").trim();
  const cleanPub = rawPub ? sanitizeProfileContent(rawPub) : "";
  const rawPubGenLen = rawPub ? splitProfileScopes(rawPub).general.length : 0;
  const draftGenLen = splitProfileScopes(cleanDraft).general.length;
  const pubWasOver = rawPubGenLen > PROFILE_MAX_CHARS;
  if (rawPub && (cleanDraft === rawPub || (!pubWasOver && cleanDraft === cleanPub))) {
    return { ok: false, reason: "same_as_published" };
  }
  const compacted = pubWasOver && draftGenLen < rawPubGenLen;
  if (draftGenLen > PROFILE_MAX_CHARS && !compacted) {
    return { ok: false, reason: "over_limit" };
  }
  if (cleanPub && cleanDraft.length < Math.floor(cleanPub.length * 0.65)) {
    return { ok: false, reason: "excessive_shrink" };
  }
  const minWait = compacted ? 0 : (opts.minWaitMs ?? AUTO_PUBLISH_PROFILE_WAIT_MS);
  const nowMs = opts.nowMs ?? Date.now();
  const waitAnchorMs =
    typeof opts.firstUnreviewedMs === "number" && Number.isFinite(opts.firstUnreviewedMs)
      ? opts.firstUnreviewedMs
      : opts.draftUpdatedMs;
  if (minWait > 0 && typeof waitAnchorMs === "number" && Number.isFinite(waitAnchorMs)) {
    if (nowMs - waitAnchorMs < minWait) {
      return { ok: false, reason: "cooling_down" };
    }
  }
  return { ok: true, reason: compacted ? "compacted_over_limit" : "ready" };
}

/**
 * Safely auto-publish an unedited, settled profile draft (or a draft that compacted a saturated general section),
 * preserving previous published versions in `user_profiles` for 1-click rollback.
 */
export async function autoPublishProfileDraft(
  db: Db,
  redis: Redis | null,
  user: Pick<UserRow, "id" | "proactiveSettings">,
  opts: { minWaitMs?: number; nowMs?: number } = {},
): Promise<{ published: boolean; version?: number; previous_version?: number | null; reason: string }> {
  if (!autoPublishProfileEnabled(user)) return { published: false, reason: "disabled" };
  const draft = await getDraftProfile(db, user);
  if (!draft) return { published: false, reason: "no_draft" };
  const draftStats = draft.stats && typeof draft.stats === "object" && !Array.isArray(draft.stats) ? (draft.stats as Record<string, unknown>) : {};
  const published = await getPublishedProfile(db, user);
  const firstUnreviewedMs = parseTsMs(draftStats.first_unreviewed_at);
  const updMs = parseTsMs(draft.updatedAt || draft.createdAt);

  const check = canAutoPublishDraft(draft.content, published?.content ?? null, {
    editedByUser: Boolean(draftStats.edited_by_user),
    firstUnreviewedMs: firstUnreviewedMs ?? undefined,
    draftUpdatedMs: updMs ?? undefined,
    nowMs: opts.nowMs,
    minWaitMs: opts.minWaitMs,
  });
  if (!check.ok) return { published: false, reason: check.reason };

  const prof = await publishProfile(db, redis, user, draft.content, {
    source: "auto_publish",
    auto_published: true,
    auto_reason: check.reason,
    previous_version: published?.version ?? null,
  });
  return {
    published: true,
    version: prof.version ?? undefined,
    previous_version: published?.version ?? null,
    reason: check.reason,
  };
}
