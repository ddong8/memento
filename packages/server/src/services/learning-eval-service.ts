// Weekly learning evaluation (server/server/services/learning_eval_service.py).
import { randomUUID } from "node:crypto";

import { and, count, desc, eq, gte, lt, ne, sql } from "drizzle-orm";

import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { correctionEvents, correctionTopics, learningEvals, userMemories } from "../db/pulled/schema";
import { callPlainChat } from "./ai-provider";
import { GENERATED_PROMPT_SQL_RE, SUBAGENT_IMAGE_SQL_RE, SUBAGENT_PATH_REGEX } from "./dreaming-voice";
import { guardStats } from "./guard-service";
import { truncateAtSentenceBoundary } from "./guidance-service";
import { invalidateActiveUserMemoriesCache } from "./mind-resonance/active-memories-cache";
import { getPublishedProfile } from "./profile-read";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export type LearningEvalRow = typeof learningEvals.$inferSelect;

const USER_MESSAGE_TYPES = ["user", "USER_INPUT", "message"];
const RULE_SETTLE_MS = 7 * 86400_000;
const MIN_PROMPTS = 30;
const BACKFILL_WEEKS = 9;
const RECOMPUTE_WEEKS = 4;
const LEARNED_RISE = 1.5;
const LEARNED_MIN_POINTS = 1.0;
const RULE_RISE = 1.5;
const RULE_MIN_EVENTS = 3;

function tzOffsetMs(user: Pick<UserRow, "proactiveSettings">): number {
  const s = user.proactiveSettings && typeof user.proactiveSettings === "object" ? (user.proactiveSettings as Record<string, unknown>) : {};
  const n = Number(s.timezone_offset_hours ?? 8);
  return (Number.isFinite(n) ? n : 8) * 3600_000;
}

function fmtOffset(offsetMs: number): string {
  const totalMin = Math.round(offsetMs / 60_000);
  const sign = totalMin >= 0 ? "+" : "-";
  const abs = Math.abs(totalMin);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function weekStartDate(nowMs: number, offsetMs: number): string {
  const local = new Date(nowMs + offsetMs);
  const dow = (local.getUTCDay() + 6) % 7; // Monday=0
  const monday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - dow));
  return monday.toISOString().slice(0, 10);
}

export function weekBounds(weekIso: string, offsetMs: number): { startIso: string; endIso: string; startMs: number; endMs: number } {
  const [y, m, d] = weekIso.split("-").map(Number) as [number, number, number];
  const startUtcMs = Date.UTC(y, m - 1, d) - offsetMs;
  const endUtcMs = startUtcMs + 7 * 86400_000;
  const off = fmtOffset(offsetMs);
  const startLocal = new Date(startUtcMs + offsetMs).toISOString().slice(0, 19);
  const endLocal = new Date(endUtcMs + offsetMs).toISOString().slice(0, 19);
  return {
    startIso: `${startLocal}${off}`,
    endIso: `${endLocal}${off}`,
    startMs: startUtcMs,
    endMs: endUtcMs,
  };
}

function per100(n: number, prompts: number): number | null {
  return prompts ? Math.round(((100 * n) / prompts) * 100) / 100 : null;
}

function parseTs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const s = raw.includes("T") ? raw : raw.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

export async function countPrompts(db: Db, userId: string, startIso: string, endIso: string): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT count(DISTINCT md5(left(cm.content, 500))) AS n
    FROM conversation_messages cm
    JOIN documents d ON d.id = cm.document_id
    WHERE d.machine_id IN (SELECT id FROM machines WHERE user_id = ${userId}::uuid)
      AND cm.role = 'user'
      AND coalesce(cm.message_type, '') IN (${sql.join(USER_MESSAGE_TYPES.map((t) => sql`${t}`), sql`, `)})
      AND cm.timestamp >= ${startIso}::timestamptz
      AND cm.timestamp < ${endIso}::timestamptz
      AND cm.content !~ '^\\s*<'
      AND cm.content NOT LIKE '%tool_result%'
      AND cm.content NOT LIKE '[Result]%'
      AND cm.content !~ ${GENERATED_PROMPT_SQL_RE}
      AND cm.content !~* ${SUBAGENT_IMAGE_SQL_RE}
      AND d.relative_path !~ ${SUBAGENT_PATH_REGEX}
      AND NOT coalesce(d.metadata ? 'parent_session_id', false)
  `)) as unknown as { n: number }[];
  return Number(rows[0]?.n ?? 0);
}

export interface RuleEventRow {
  topicId: string;
  statement: string;
  status: string;
  acceptedAt: string | null;
  saidAt: string;
}

export function ruleMetrics(rows: RuleEventRow[], startMs: number, endMs: number): Record<string, unknown> {
  const topics = new Map<string, { statement: string; acceptedMs: number; firstMs: number; before: number; after: number }>();
  let weekEvents = 0;
  let weekLearnedRule = 0;
  const inWeekByTopic = new Map<string, number>();
  const statements = new Map<string, string>();

  for (const r of rows) {
    statements.set(r.topicId, r.statement);
    const saidMs = parseTs(r.saidAt);
    const acceptedMs = r.acceptedAt ? parseTs(r.acceptedAt) : 0;
    const accepted = r.status === "accepted" && acceptedMs > 0;
    if (saidMs >= startMs && saidMs < endMs) {
      weekEvents++;
      if (accepted && saidMs >= acceptedMs) {
        weekLearnedRule++;
        inWeekByTopic.set(r.topicId, (inWeekByTopic.get(r.topicId) ?? 0) + 1);
      }
    }
    if (!accepted || acceptedMs >= endMs - RULE_SETTLE_MS) continue;
    let t = topics.get(r.topicId);
    if (!t) {
      t = { statement: r.statement, acceptedMs, firstMs: saidMs, before: 0, after: 0 };
      topics.set(r.topicId, t);
    }
    if (saidMs < t.firstMs) t.firstMs = saidMs;
    if (saidMs < acceptedMs) t.before++;
    else t.after++;
  }

  const weekMs = 7 * 86400_000;
  let beforeWeeks = 0;
  let afterWeeks = 0;
  let before = 0;
  let after = 0;
  let neverAgain = 0;
  for (const t of topics.values()) {
    beforeWeeks += (t.acceptedMs - Math.min(t.firstMs, t.acceptedMs)) / weekMs;
    afterWeeks += (endMs - t.acceptedMs) / weekMs;
    before += t.before;
    after += t.after;
    if (t.after === 0) neverAgain++;
  }

  let settledInWeek = 0;
  for (const [tid, n] of inWeekByTopic) if (topics.has(tid)) settledInWeek += n;

  const stubborn = [...inWeekByTopic.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([tid, n]) => ({
      topic_id: tid,
      statement: truncateAtSentenceBoundary(statements.get(tid) || "", 320),
      times: n,
    }));

  return {
    week_corrections: weekEvents,
    week_on_accepted: weekLearnedRule,
    rules: topics.size,
    rules_never_again: neverAgain,
    before_per_rule_week: beforeWeeks > 0 ? Math.round((before / beforeWeeks) * 100) / 100 : null,
    after_per_rule_week: afterWeeks > 0 ? Math.round((after / afterWeeks) * 100) / 100 : null,
    week_per_rule: topics.size ? Math.round((settledInWeek / topics.size) * 1000) / 1000 : null,
    stubborn,
  };
}

export async function measureWeek(db: Db, user: UserRow, weekIso: string): Promise<Record<string, unknown>> {
  const { startIso, endIso, startMs, endMs } = weekBounds(weekIso, tzOffsetMs(user));
  const prompts = await countPrompts(db, user.id, startIso, endIso);
  const [learnedRow] = await db
    .select({ n: count() })
    .from(correctionEvents)
    .innerJoin(correctionTopics, eq(correctionTopics.id, correctionEvents.topicId))
    .where(
      and(
        eq(correctionEvents.userId, user.id),
        gte(correctionEvents.saidAt, startIso),
        lt(correctionEvents.saidAt, endIso),
        eq(correctionEvents.alreadyLearned, true),
        ne(correctionTopics.status, "dismissed"),
      ),
    );
  const learned = Number(learnedRow?.n ?? 0);

  const eventRows = await db
    .select({
      topicId: correctionEvents.topicId,
      statement: correctionTopics.statement,
      status: correctionTopics.status,
      acceptedAt: correctionTopics.acceptedAt,
      saidAt: correctionEvents.saidAt,
    })
    .from(correctionEvents)
    .innerJoin(correctionTopics, eq(correctionTopics.id, correctionEvents.topicId))
    .where(
      and(
        eq(correctionEvents.userId, user.id),
        lt(correctionEvents.saidAt, endIso),
        ne(correctionTopics.status, "dismissed"),
      ),
    );

  const rules = ruleMetrics(eventRows, startMs, endMs);
  const corrections = Number(rules.week_corrections ?? 0);
  delete rules.week_corrections;

  return {
    start: startIso,
    end: endIso,
    prompts,
    corrections,
    learned,
    corrections_per_100: per100(corrections, prompts),
    learned_per_100: per100(learned, prompts),
    ...rules,
    guard: await guardStats(db, user.id, startIso, endIso),
  };
}

export async function saveWeek(db: Db, user: UserRow, weekIso: string, trigger: string): Promise<Record<string, unknown>> {
  const metrics = await measureWeek(db, user, weekIso);
  await db
    .insert(learningEvals)
    .values({
      id: randomUUID(),
      userId: user.id,
      week: weekIso,
      metrics,
      trigger,
    })
    .onConflictDoUpdate({
      target: [learningEvals.userId, learningEvals.week],
      set: { metrics, trigger, updatedAt: sql`now()` as unknown as string },
    });
  return metrics;
}

export async function runLearningEval(db: Db, user: UserRow, trigger = "scheduled", nowMs = Date.now()): Promise<string[]> {
  const thisWeek = weekStartDate(nowMs, tzOffsetMs(user));
  const [haveRow] = await db.select({ n: count() }).from(learningEvals).where(eq(learningEvals.userId, user.id));
  const have = Number(haveRow?.n ?? 0);
  const n = have ? RECOMPUTE_WEEKS : BACKFILL_WEEKS;
  const [y, m, d] = thisWeek.split("-").map(Number) as [number, number, number];
  const baseMs = Date.UTC(y, m - 1, d);
  const weeks: string[] = [];
  for (let i = n; i >= 1; i--) {
    weeks.push(new Date(baseMs - i * 7 * 86400_000).toISOString().slice(0, 10));
  }
  for (const w of weeks) {
    await saveWeek(db, user, w, have ? trigger : "backfill");
  }
  return weeks;
}

export async function recentWeeks(db: Db, user: Pick<UserRow, "id">, limit = 12): Promise<LearningEvalRow[]> {
  return db
    .select()
    .from(learningEvals)
    .where(eq(learningEvals.userId, user.id))
    .orderBy(desc(learningEvals.week))
    .limit(limit);
}

function median(vals: number[]): number | null {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function regression(weeks: LearningEvalRow[]): Record<string, unknown> | null {
  const usable = weeks.filter((w) => Number(((w.metrics as Record<string, unknown>) || {}).prompts ?? 0) >= MIN_PROMPTS);
  if (usable.length < 3 || usable[0] !== weeks[0]) return null;
  const latest = (usable[0]!.metrics as Record<string, unknown>) || {};
  const earlier = usable.slice(1, 5).map((w) => (w.metrics as Record<string, unknown>) || {});

  const med = (key: string): number | null => {
    const vals = earlier.map((m) => m[key]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return median(vals);
  };

  const nowLearned = latest.learned_per_100;
  const wasLearned = med("learned_per_100");
  if (typeof nowLearned === "number" && wasLearned !== null && nowLearned - wasLearned >= LEARNED_MIN_POINTS && nowLearned >= LEARNED_RISE * wasLearned) {
    return { metric: "learned_per_100", now: nowLearned, was: Math.round(wasLearned * 100) / 100, week: String(usable[0]!.week) };
  }
  const nowRule = latest.week_per_rule;
  const wasRule = med("week_per_rule");
  if (
    typeof nowRule === "number" &&
    wasRule !== null &&
    Number(latest.week_on_accepted ?? 0) >= RULE_MIN_EVENTS &&
    nowRule > 0 &&
    nowRule >= RULE_RISE * Math.max(wasRule, 0.01)
  ) {
    return { metric: "week_per_rule", now: nowRule, was: Math.round(wasRule * 1000) / 1000, week: String(usable[0]!.week) };
  }
  return null;
}

export function regressionText(drop: Record<string, unknown>): string {
  if (drop.metric === "learned_per_100") {
    return `${drop.week} 那周每 100 次提问里有 ${drop.now} 次在纠正已经学会的规矩，前几周中位数是 ${drop.was}。`;
  }
  return `${drop.week} 那周已采纳的规矩平均每条被纠正 ${drop.now} 次，前几周中位数是 ${drop.was}。`;
}

export type StubbornDiagnosis = "missing_from_profile" | "truncated_or_verbose" | "missing_trigger_action";

export interface StubbornRemediation {
  topic_id?: string | null;
  original: string;
  rewritten: string;
  diagnosis: StubbornDiagnosis;
  times: number;
  memory_id?: string | null;
  applied_at: string;
}

export function autoRemediateStubbornEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  const s =
    user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  return s.auto_remediate_stubborn !== false;
}

const ACTIONABLE_RULE_RE = /(?:当|如果|若|之前|前先|必须|严禁|不得|不要|禁止|务必|优先|一律|每次|交付前|回复前)/;

/**
 * Diagnose why an already-accepted rule keeps getting violated repeatedly:
 * 1) missing_from_profile: rule is absent from the published resident profile (evicted or unlinked);
 * 2) truncated_or_verbose: rule statement is overly long / verbose and risks losing focus or truncation;
 * 3) missing_trigger_action: rule lacks an explicit trigger condition or verifiable self-check action.
 */
export function diagnoseStubbornRule(statement: string, publishedProfileContent: string | null): StubbornDiagnosis {
  const clean = (statement || "").trim();
  const normCore = clean.replace(/[\s，,。.；;：:！!？?、\-*`"'（）()【】]+/g, "").toLowerCase();
  const profNorm = (publishedProfileContent || "")
    .replace(/[\s，,。.；;：:！!？?、\-*`"'（）()【】]+/g, "")
    .toLowerCase();
  const probe = normCore.slice(0, Math.min(18, normCore.length));
  if (publishedProfileContent && probe.length >= 6 && !profNorm.includes(probe)) {
    return "missing_from_profile";
  }
  if (clean.length > 160) {
    return "truncated_or_verbose";
  }
  if (!ACTIONABLE_RULE_RE.test(clean)) {
    return "missing_trigger_action";
  }
  return "missing_trigger_action";
}

const REMEDIATE_COOLDOWN_MS = 14 * 86400_000;

/**
 * Automatic feedback loop from weekly learning evaluation:
 * whenever stubborn rules are repeatedly violated (>= 2 times across recent 2 weeks or during a regression),
 * diagnose root cause, synthesize a crisp trigger+check rule via background LLM (or normalized rule when offline),
 * reinforce it in `user_memories` so Mind Resonance immediately activates it, and record the remediation with a 14-day cooldown.
 */
export async function remediateStubbornRules(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  nowMs = Date.now(),
): Promise<{ applied: StubbornRemediation[]; skipped: number }> {
  if (!autoRemediateStubbornEnabled(user)) return { applied: [], skipped: 0 };
  const weeks = await recentWeeks(db, user, 4);
  if (!weeks.length) return { applied: [], skipped: 0 };
  const latest = weeks[0]!;
  const latestMetrics =
    latest.metrics && typeof latest.metrics === "object" && !Array.isArray(latest.metrics)
      ? ({ ...(latest.metrics as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  // Collect recently remediated statements within 14-day cooldown
  const recentRemediated = new Map<string, number>();
  for (const w of weeks) {
    const m = w.metrics && typeof w.metrics === "object" ? (w.metrics as Record<string, unknown>) : null;
    const rems = Array.isArray(m?.remediations) ? (m!.remediations as Record<string, unknown>[]) : [];
    for (const rem of rems) {
      const orig = String(rem?.original ?? "").trim().toLowerCase();
      const at = parseTs(String(rem?.applied_at ?? ""));
      if (orig && at > 0 && nowMs - at < REMEDIATE_COOLDOWN_MS) {
        recentRemediated.set(orig, at);
      }
    }
  }

  // Aggregate stubborn rules across the latest 2 evaluated weeks
  const counts = new Map<string, { statement: string; times: number; topicId: string | null }>();
  for (const w of weeks.slice(0, 2)) {
    const m = w.metrics && typeof w.metrics === "object" ? (w.metrics as Record<string, unknown>) : null;
    const list = Array.isArray(m?.stubborn) ? (m!.stubborn as Record<string, unknown>[]) : [];
    for (const item of list) {
      const stmt = String(item?.statement ?? "").trim();
      const times = Number(item?.times ?? 0);
      const topicId = typeof item?.topic_id === "string" ? item.topic_id : null;
      if (!stmt || times < 1) continue;
      const key = stmt.toLowerCase();
      const prev = counts.get(key);
      if (prev) prev.times += times;
      else counts.set(key, { statement: stmt, times, topicId });
    }
  }

  const reg = regression(weeks);
  const minTimes = reg ? 1 : 2;
  const targets = [...counts.values()]
    .filter((c) => c.times >= minTimes)
    .sort((a, b) => b.times - a.times)
    .slice(0, 3);

  if (!targets.length) return { applied: [], skipped: 0 };

  const published = await getPublishedProfile(db, user).catch(() => null);
  const applied: StubbornRemediation[] = [];
  let skipped = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const t of targets) {
    if (recentRemediated.has(t.statement.toLowerCase())) {
      skipped++;
      continue;
    }
    const diagnosis = diagnoseStubbornRule(t.statement, published?.content ?? null);
    let rewritten = truncateAtSentenceBoundary(t.statement, 120);
    try {
      const raw = await callPlainChat(
        settings,
        redis,
        [
          {
            role: "system",
            content:
              "You rewrite repeatedly violated AI assistant rules into crisp, actionable, verifiable Chinese imperatives (<= 95 chars). Output ONLY the single rewritten rule sentence with no prefix, quotes, or markdown.",
          },
          {
            role: "user",
            content: `原规矩（近期被反复违犯 ${t.times} 次，诊断原因：${diagnosis}）：\n${t.statement}\n\n请改写为一条「明确触发条件 + 具体动作/交付前自检」的精炼祈使句，保留原意、不要超过 95 字、不要使用 Markdown 符号：`,
          },
        ],
        { maxTokens: 200, timeoutSec: 30, background: true, user },
      );
      const candidate = (raw || "")
        .replace(/^[-*•\d.)\s"'「」]+/, "")
        .replace(/["'「」\s]+$/, "")
        .replace(/\*\*/g, "")
        .split("\n")[0]
        ?.trim();
      if (candidate && candidate.length >= 10 && candidate.length <= 160) {
        rewritten = candidate;
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("learning-eval-service.remediateStubbornRules.L463", diagErr);
    }

    // Reinforce in `user_memories` as a high-confidence correction rule so Mind Resonance surfaces it immediately
    let memoryId: string | null = null;
    try {
      const key = `rule/remediated/${(t.topicId || randomUUID()).slice(0, 12)}`;
      const existing = await db
        .select({ id: userMemories.id })
        .from(userMemories)
        .where(and(eq(userMemories.userId, user.id), eq(userMemories.key, key), eq(userMemories.status, "active")))
        .limit(1);
      if (existing[0]) {
        await db
          .update(userMemories)
          .set({
            content: rewritten,
            embedding: null,
            confidence: 0.95,
            feedbackPos: sql`coalesce(${userMemories.feedbackPos}, 0) + 1`,
            updatedAt: nowIso,
          })
          .where(eq(userMemories.id, existing[0].id));
        memoryId = existing[0].id;
      } else {
        const [ins] = await db
          .insert(userMemories)
          .values({
            id: randomUUID(),
            userId: user.id,
            key,
            category: "rule",
            content: rewritten,
            source: "correction",
            confidence: 0.95,
            feedbackPos: 1,
            feedbackNeg: 0,
            status: "active",
            isFolder: false,
            treePath: "/rule/remediated",
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .returning({ id: userMemories.id });
        memoryId = ins?.id ?? null;
      }
      invalidateActiveUserMemoriesCache(user.id, db);
    } catch (diagErr) {
      logServerDiag("learning-eval-service.remediateStubbornRules.L509", diagErr);
    }

    applied.push({
      topic_id: t.topicId,
      original: t.statement,
      rewritten,
      diagnosis,
      times: t.times,
      memory_id: memoryId,
      applied_at: nowIso,
    });
  }

  if (applied.length) {
    const prevRems = Array.isArray(latestMetrics.remediations)
      ? (latestMetrics.remediations as StubbornRemediation[])
      : [];
    const nextMetrics = { ...latestMetrics, remediations: [...prevRems, ...applied].slice(-12) };
    await db
      .update(learningEvals)
      .set({ metrics: nextMetrics, updatedAt: sql`now()` as unknown as string })
      .where(eq(learningEvals.id, latest.id));
  }
  return { applied, skipped };
}

export async function outcomeSummary(db: Db, user: Pick<UserRow, "id">) {
  const weeks = await recentWeeks(db, user);
  const latest = weeks[0] ?? null;
  const latestUpdatedMs = latest?.updatedAt ? parseTs(latest.updatedAt) : 0;
  const latestM = latest && latest.metrics && typeof latest.metrics === "object" ? (latest.metrics as Record<string, unknown>) : {};
  return {
    latest: latest ? { week: String(latest.week), ...latestM } : null,
    stale: Boolean(latest && latestUpdatedMs > 0 && Date.now() - latestUpdatedMs > 10 * 86400_000),
    remediations: Array.isArray(latestM.remediations) ? latestM.remediations : [],
    trend: [...weeks].reverse().map((w) => {
      const m = (w.metrics as Record<string, unknown>) || {};
      const g = (m.guard && typeof m.guard === "object" ? (m.guard as Record<string, unknown>) : {}) || {};
      return {
        week: String(w.week),
        prompts: m.prompts ?? null,
        corrections_per_100: m.corrections_per_100 ?? null,
        learned_per_100: m.learned_per_100 ?? null,
        week_per_rule: m.week_per_rule ?? null,
        unchecked_rate: g.unchecked_rate ?? null,
      };
    }),
    regression: regression(weeks),
  };
}
