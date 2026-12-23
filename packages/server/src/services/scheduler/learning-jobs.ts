// Self-evolution, memory lifecycle, todos & evaluation scheduled jobs.
import { and, desc, eq, inArray } from "drizzle-orm";

import { cacheDeletePrefixes } from "../../cache";
import { skillsInvalidationPrefixes } from "../cache-keys";
import { evalRuns, todos } from "../../db/pulled/schema";
import { pgMs } from "../../pytime";
import * as aiHealth from "../ai-health";
import { decayStalePendingTopics, learnFromCorrections, summarizeNewTopics, sweepAutoAcceptablePendingTopics } from "../correction-service";
import { applyRetrievalTuning, buildSet, needsNewSet, needsRollingRefresh, NoMaterial, recentRuns, regression as evalRegression, runEval } from "../eval-service";
import { deduplicateAndPruneGraph } from "../graph-service";
import * as learningEval from "../learning-eval-service";
import { reconcile, sweepDormant } from "../memory-lifecycle";
import { notifyUser } from "../notify";
import { autoPublishProfileDraft, buildProfileDraft } from "../profile-draft";
import { getDraftProfile, getPublishedProfile, profileSaturation } from "../profile-read";
import { learnFromTasks, reviewSessions } from "../retrospective-service";
import { autoPromoteSkills } from "../skills";
import { dueNow, learnTodos, reminderText } from "../todos";
import { activeUsers, type SchedulerDeps } from "./types";
import { logServerDiagIfUnexpected } from "../../diag-log";

const PUSH_COOLDOWN = 3600;
const EVAL_EVERY_MS = (6 * 24 + 12) * 3600_000;

// 13) learn-corrections (*/10 * * * *)
export async function runLearnCorrections(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const totals = { events: 0, new_topics: 0 };
  for (const user of allUsers) {
    try {
      const res = await learnFromCorrections(deps.db, deps.settings, deps.redis(), user);
      totals.events += res.events;
      totals.new_topics += res.new_topics.length;
      if (res.auto_accepted.length && (await aiHealth.claimAlert(deps.redis(), `learned:auto:${user.id}`, PUSH_COOLDOWN))) {
        await notifyUser(
          deps,
          user.id,
          "learning",
          "Memento 已即时采纳新铁律",
          `${summarizeNewTopics(res.auto_accepted)}。该规则已自动同步写入常驻画像，后续所有交互和终端已即时生效。`,
        );
      } else if (res.new_topics.length && (await aiHealth.claimAlert(deps.redis(), `learned:${user.id}`, PUSH_COOLDOWN))) {
        const verb = res.backfill ? "从最近 30 天里找到" : "刚学到";
        await notifyUser(
          deps,
          user.id,
          "learning",
          `Memento ${verb}新的规矩`,
          `${summarizeNewTopics(res.new_topics)}。到「个人设置 → 常驻画像」确认后，各个 AI 工具下次同步就会用上。`,
        );
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("scheduler.learning-jobs.runLearnCorrections.L51", diagErr);
    }
  }
  return totals;
}

// 14) learn-todos (4,14,24,34,44,54 * * * *)
export async function runLearnTodos(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const totals = { created: 0, closed: 0 };
  for (const user of allUsers) {
    try {
      const res = await learnTodos(deps.db, deps.settings, deps.redis(), user);
      totals.created += res.created.length;
      totals.closed += res.closed;
    } catch (diagErr) {
      logServerDiagIfUnexpected("scheduler.learning-jobs.runLearnTodos.L67", diagErr);
    }
  }
  return totals;
}

// 15) review-sessions (20 2 * * *)
export async function runReviewSessions(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const out: Record<string, unknown> = {};
  for (const user of allUsers) {
    const run: Record<string, unknown> = { at: new Date().toISOString().replace("Z", "+00:00") };
    let sessions: Record<string, unknown>;
    try {
      sessions = await reviewSessions(deps.db, deps.settings, deps.redis(), user);
    } catch (e) {
      sessions = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let tasks: Record<string, unknown>;
    try {
      tasks = await learnFromTasks(deps.db, deps.settings, deps.redis(), user);
    } catch (e) {
      tasks = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let autoPromote: Record<string, unknown>;
    try {
      const promo = await autoPromoteSkills(deps.db, user);
      if (promo.auto_published.length || promo.auto_merged.length || promo.retired_stale > 0) {
        await cacheDeletePrefixes(deps.redis(), skillsInvalidationPrefixes(user.id)).catch((diagErr) => { logServerDiagIfUnexpected("scheduler.learning-jobs.runReviewSessions.L96", diagErr); });
      }
      autoPromote = promo;
    } catch (e) {
      autoPromote = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    run.sessions = sessions;
    run.tasks = tasks;
    run.auto_promote = autoPromote;
    await aiHealth.putJson(deps.redis(), `review_run:${user.id}`, run);
    const parts: string[] = [];
    const sNew = Array.isArray(sessions.skills_new) ? (sessions.skills_new as string[]) : [];
    const autoPub = Array.isArray(autoPromote.auto_published) ? (autoPromote.auto_published as string[]) : [];
    const autoMerged = Array.isArray(autoPromote.auto_merged) ? (autoPromote.auto_merged as string[]) : [];
    if (autoPub.length) parts.push(`自动发布 ${autoPub.length} 个高频技能（${autoPub.slice(0, 3).join("、")}）`);
    if (autoMerged.length) parts.push(`自动合并 ${autoMerged.length} 个技能改进`);
    if (sNew.length) parts.push(`${sNew.length} 个新技能待确认（${sNew.slice(0, 3).join("、")}）`);
    if (Number(sessions.skill_updates ?? 0) > 0) parts.push(`${sessions.skill_updates} 个技能有改进`);
    const pitfalls = Number(sessions.pitfalls_new ?? 0) + Number(tasks.pitfalls_new ?? 0);
    if (pitfalls > 0) parts.push(`记下 ${pitfalls} 个踩过的坑`);
    if (Number(sessions.todos_new ?? 0) > 0) parts.push(`${sessions.todos_new} 条没做完的事进了待办`);
    if (parts.length) {
      const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
      const url = base ? `${base}/memory?tab=skills` : "/memory?tab=skills";
      await notifyUser(deps, user.id, "learning", "Memento 昨晚的复盘", `复盘了 ${sessions.reviewed ?? 0} 个会话：${parts.join("；")}。到「记忆库 → 技能」确认。`, { url });
    }
    out[user.id] = run;
  }
  return out;
}

// 16) memory-lifecycle (10 4 * * *)
export async function runMemoryLifecycle(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const out: Record<string, unknown> = {};
  for (const user of allUsers) {
    const cursorKey = `reconcile_cursor:${user.id}`;
    const cursor = await aiHealth.getJson<string>(deps.redis(), cursorKey);
    const startedMs = Date.now();
    const sinceMs = cursor ? Date.parse(cursor) : null;
    let reconciled: unknown;
    try {
      reconciled = await reconcile(deps.db, deps.settings, deps.redis(), user, Number.isFinite(sinceMs) ? sinceMs : null);
      await aiHealth.putJson(deps.redis(), cursorKey, new Date(startedMs).toISOString(), 90 * 86400);
    } catch (e) {
      reconciled = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let dormant: unknown;
    try {
      dormant = await sweepDormant(deps.db, user);
    } catch (e) {
      dormant = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let decayedTopics: unknown;
    try {
      decayedTopics = await decayStalePendingTopics(deps.db, user);
    } catch (e) {
      decayedTopics = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let sweptCorrections: unknown;
    try {
      const promoted = await sweepAutoAcceptablePendingTopics(deps.db, user, deps.redis());
      sweptCorrections = { auto_accepted: promoted.map((t) => t.statement) };
    } catch (e) {
      sweptCorrections = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let graphHygiene: unknown;
    try {
      graphHygiene = await deduplicateAndPruneGraph(deps.db, user.id);
    } catch (e) {
      graphHygiene = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let profileCompact: unknown = null;
    try {
      const pub = await getPublishedProfile(deps.db, user);
      if (pub && profileSaturation(pub.content).saturated) {
        const draft = await getDraftProfile(deps.db, user);
        if (!draft) {
          const [, status] = await buildProfileDraft(deps.db, deps.settings, deps.redis(), user);
          profileCompact = { triggered: true, status };
        }
      }
      const autoPub = await autoPublishProfileDraft(deps.db, deps.redis(), user);
      if (autoPub.published) {
        profileCompact = { ...(profileCompact && typeof profileCompact === "object" ? (profileCompact as Record<string, unknown>) : {}), auto_published: autoPub };
        const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
        const url = base ? `${base}/memory` : "/memory";
        await notifyUser(
          deps,
          user.id,
          "learning",
          `Memento 已自动更新画像至 v${autoPub.version}`,
          `新草稿已通过完整性校验并自动发布（可在「认知大脑 → 个人画像」一键回退至 v${autoPub.previous_version ?? "上一版"}）。`,
          { url },
        );
      }
    } catch (e) {
      profileCompact = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    const run = {
      at: new Date(startedMs).toISOString().replace("Z", "+00:00"),
      reconcile: reconciled,
      dormant,
      decayed_topics: decayedTopics,
      swept_corrections: sweptCorrections,
      graph_hygiene: graphHygiene,
      profile_compact: profileCompact,
    };
    await aiHealth.putJson(deps.redis(), `lifecycle_run:${user.id}`, run);
    out[user.id] = run;
  }
  return out;
}

// 18) remind-todos (5 9 * * *)
export async function runRemindTodos(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const nowIso = new Date().toISOString();
  let sent = 0;
  for (const user of allUsers) {
    const due = await dueNow(deps.db, user.id);
    const text = reminderText(due);
    const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
    const url = base ? `${base}/daily` : "/daily";
    if (text && (await notifyUser(deps, user.id, "todo", text[0], `${text[1]}\n打开「日报待办」查看。`, { url }))) {
      sent++;
      const ids = [...due.overdue, ...due.today].map((t) => t.id);
      if (ids.length) await deps.db.update(todos).set({ remindedAt: nowIso }).where(inArray(todos.id, ids));
    }
  }
  return { sent };
}

// 20) evaluate-retrieval (40 4 * * *)
export async function runEvaluateRetrieval(deps: SchedulerDeps) {
  const nowMs = Date.now();
  const out: Record<string, unknown> = {};
  for (const user of await activeUsers(deps.db)) {
    const [last] = await deps.db
      .select({ createdAt: evalRuns.createdAt })
      .from(evalRuns)
      .where(and(eq(evalRuns.userId, user.id), eq(evalRuns.trigger, "scheduled")))
      .orderBy(desc(evalRuns.createdAt))
      .limit(1);
    if (last?.createdAt) {
      const ms = pgMs(last.createdAt) ?? Number.NaN;
      if (Number.isFinite(ms) && nowMs - ms < EVAL_EVERY_MS) {
        out[user.id] = { skipped: "ran this week" };
        continue;
      }
    }
    try {
      let run = await runEval(deps.db, deps.settings, deps.redis(), user, "scheduled");
      const rollingNeeded = !needsNewSet(run) && (await needsRollingRefresh(deps.db, user, run, { nowMs }).catch(() => false));
      if (needsNewSet(run) || rollingNeeded) {
        const ver = (await buildSet(deps.db, deps.settings, deps.redis(), user)).set_version;
        run = await runEval(deps.db, deps.settings, deps.redis(), user, "scheduled", ver);
      }
      const recent = await recentRuns(deps.db, user, 6);
      const tuning = await applyRetrievalTuning(deps.db, user, run, recent).catch(() => null);
      out[user.id] = {
        set_version: run.setVersion,
        rolling_refreshed: rollingNeeded,
        hybrid: (run.metrics as Record<string, unknown>)?.hybrid,
        tuning,
      };
      const drop = evalRegression(recent);
      if (drop) {
        const was = Number(drop.was);
        const nowV = Number(drop.now);
        const change =
          drop.metric === "hit5"
            ? `前 5 命中率从最好时的 ${Math.round(was * 100)}% 降到 ${Math.round(nowV * 100)}%`
            : `MRR 从最好时的 ${was.toFixed(2)} 降到 ${nowV.toFixed(2)}`;
        await notifyUser(deps, user.id, "health", "Memento 检索变差了", `评测集 v${drop.set_version} ${change}，到「系统健康」查看。`);
      }
    } catch (e) {
      if (e instanceof NoMaterial) {
        out[user.id] = { skipped: "no documents" };
      } else {
        const msg = ((e as Error).message || String(e)).slice(0, 200);
        out[user.id] = { error: msg };
        if (await aiHealth.claimAlert(deps.redis(), `eval_failed:${user.id}`, 6 * 86400)) {
          await notifyUser(deps, user.id, "health", "Memento 检索评测没跑成", `本周检索评测出错：${msg.slice(0, 120)}。明天凌晨会自动重跑，可到「系统健康」查看。`);
        }
      }
    }
  }
  return out;
}

// 21) evaluate-learning (50 4 * * 1)
export async function runEvaluateLearning(deps: SchedulerDeps) {
  const out: Record<string, unknown> = {};
  for (const user of await activeUsers(deps.db)) {
    try {
      const weeks = await learningEval.runLearningEval(deps.db, user);
      const remediation = await learningEval
        .remediateStubbornRules(deps.db, deps.settings, deps.redis(), user)
        .catch(() => ({ applied: [], skipped: 0 }));
      const drop = learningEval.regression(await learningEval.recentWeeks(deps.db, user, 6));
      out[user.id] = { weeks, regression: drop, remediated: remediation.applied.length };
      if (drop && (await aiHealth.claimAlert(deps.redis(), `learning_eval:${user.id}:${drop.week}`, 30 * 86400))) {
        const remNote = remediation.applied.length ? `已自动强化重写 ${remediation.applied.length} 条高频再犯规矩，` : "";
        await notifyUser(
          deps,
          user.id,
          "health",
          "Memento 学过还犯变多了",
          `${learningEval.regressionText(drop)}${remNote}到「系统健康」看详情。`,
        );
      }
    } catch (e) {
      out[user.id] = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
  }
  return out;
}
