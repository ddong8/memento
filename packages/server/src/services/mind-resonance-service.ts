// Mind resonance facade: orchestrates user context injected before an agent/ask works on a request
// (server/server/services/mind_resonance_service.py).
// Submodules live under `./mind-resonance/` (scenarios, retrieval, blueprints, live-rules, render-and-enrich).
import type { Redis } from "ioredis";

import { cacheGet } from "../cache";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { logServerDiagIfUnexpected } from "../diag-log";
import { callEmbeddingServer, resolveUserEmbeddingSettings } from "./embedding";
import {
  matchPublishedSkills,
  termsFor,
  touchRecalled,
  trackInjectedMemories,
  trackSessionInjection,
} from "./guidance-service";
import { cleanText } from "./session-compactor";
import { warmUserBlueprint } from "./user-blueprint-service";

import {
  blueprintQuickSummary,
  fetchProjectBlueprintSummary,
  summarizeBlueprintMarkdown,
  summarizeUserBlueprintMarkdown,
} from "./mind-resonance/blueprints";
import {
  extractLiveCorrectionRules,
  getSessionLiveRules,
  getUserDurableCorrections,
  saveSessionLiveRules,
  saveUserDurableCorrection,
} from "./mind-resonance/live-rules";
import {
  cleanGuardrailOutput,
  dedupeMindResonanceBlocks,
  DEFAULT_RESONANCE_BUDGET_CHARS,
  DELTA_RESONANCE_BUDGET_CHARS,
  enrichCheckRulesResult,
  enrichDeviceListing,
  enrichSearchQueryWithMindset,
  enrichSkillWithMindset,
  enrichTodoCreation,
  renderMindResonanceMarkdown,
  resolveResonanceBudget,
  resonanceSignature,
  validateShellCommandAgainstIronRules,
  type RenderResonanceOptions,
  type ResonancePayload,
} from "./mind-resonance/render-and-enrich";
import {
  fetchGraphEntities,
  fetchPitfalls,
  fetchRawStubbornRules,
  fetchScopedAndGeneralRules,
  isNonEmptyGraphEntity,
  isStubbornRuleRelevant,
  pitfallTerms,
  recordOnlineGraphObservation,
  resolveProjectName,
  termSpecificity,
} from "./mind-resonance/retrieval";
import {
  cosineSimilarity,
  DEFAULT_DOMAIN_SCENARIOS,
  detectScenario,
  detectScenarioForUser,
  getAllScenarios,
  handleScenarioCacheBustMessage,
  invalidateScenarioCache,
  loadDynamicScenariosFromDb,
  registerScenario,
  SCENARIO_CACHE_BUST_CHANNEL,
  startDynamicScenarioReloader,
  stopDynamicScenarioReloader,
  unregisterScenario,
  type DomainScenario,
} from "./mind-resonance/scenarios";

export {
  blueprintQuickSummary,
  cleanGuardrailOutput,
  cosineSimilarity,
  dedupeMindResonanceBlocks,
  DEFAULT_DOMAIN_SCENARIOS,
  DEFAULT_RESONANCE_BUDGET_CHARS,
  DELTA_RESONANCE_BUDGET_CHARS,
  detectScenario,
  enrichCheckRulesResult,
  enrichDeviceListing,
  enrichSearchQueryWithMindset,
  enrichSkillWithMindset,
  enrichTodoCreation,
  extractLiveCorrectionRules,
  getAllScenarios,
  getSessionLiveRules,
  getUserDurableCorrections,
  handleScenarioCacheBustMessage,
  invalidateScenarioCache,
  isNonEmptyGraphEntity,
  isStubbornRuleRelevant,
  loadDynamicScenariosFromDb,
  pitfallTerms,
  recordOnlineGraphObservation,
  registerScenario,
  renderMindResonanceMarkdown,
  resolveResonanceBudget,
  resonanceSignature,
  saveSessionLiveRules,
  saveUserDurableCorrection,
  SCENARIO_CACHE_BUST_CHANNEL,
  startDynamicScenarioReloader,
  stopDynamicScenarioReloader,
  summarizeBlueprintMarkdown,
  termSpecificity,
  unregisterScenario,
  validateShellCommandAgainstIronRules,
};
export type { DomainScenario, RenderResonanceOptions, ResonancePayload };

const DISPATCH_ACTIONS = new Set(["agent", "ask", "chat"]);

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
  const queryVector =
    effSettings && semanticQuery.length >= 4
      ? await callEmbeddingServer(effSettings, redis, [semanticQuery.slice(0, 500)], 3)
          .then((vecs) => vecs?.[0] ?? null)
          .catch((err) => {
            logServerDiagIfUnexpected("mindResonance.senseResonance.embedQuery", err);
            return null;
          })
      : null;
  let matched = await detectScenarioForUser(
    db,
    effSettings,
    redis,
    user.id,
    termsFor(topicAction, qText),
    `${qText} ${topicAction || ""}`,
    { queryVector },
  );
  if (matched.scenario.id === "general_engineering" && project) {
    matched = await detectScenarioForUser(
      db,
      effSettings,
      redis,
      user.id,
      terms,
      `${qText} ${project} ${topicAction || ""}`,
      { queryVector },
    );
  }
  const scenario = matched.scenario;
  if (matched.memoryId) {
    void touchRecalled(db, [matched.memoryId]);
    void trackInjectedMemories(redis, user.id, [matched.memoryId]);
  }
  const effectiveProject = project || scenario.target_project;

  const [durableCorrections, ruleBundle, entitiesData, pitfallsData, matchedSkills, blueprintSummary, cachedUserBp, rawStubborn] =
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
      }).catch((err) => {
        logServerDiagIfUnexpected("mindResonance.senseResonance.matchSkills", err);
        return [];
      }),
      fetchProjectBlueprintSummary(db, user, effectiveProject, rawProjectArg),
      cacheGet(redis, `user:blueprint:v4:${user.id}`).catch((err) => {
        logServerDiagIfUnexpected("mindResonance.senseResonance.userBlueprintCache", err);
        return null;
      }),
      fetchRawStubbornRules(db, redis, user.id),
    ]);
  const { scopedRules, generalRules, knownProjects, recalledRuleIds } = ruleBundle;
  const stubbornCtx = {
    project: effectiveProject,
    scenario,
    query: qText,
    knownProjects,
  };
  const stubbornRules = rawStubborn
    .filter((item) => isStubbornRuleRelevant(item.statement, stubbornCtx))
    .slice(0, 4);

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
