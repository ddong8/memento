// Regression & unit tests for the 7 self-evolution upgrades.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { fuseRanks } from "../src/services/ask-retrieval";
import { compactToolCallForStorage } from "../src/services/ask-store";
import { autoAcceptCorrectionsEnabled } from "../src/services/correction-service";
import { buildPitfallProbeQuery, computeRetrievalTuning, describeRetrievalTuning, type EvalRunRow } from "../src/services/eval-service";
import {
  buildGuardAutoVerifyPrompt,
  CLI_GUARD_TOOLS,
  evaluateAskCompletionGuard,
  evaluateDirectAgentCompletionGuard,
  GUARD_TOOLS,
  guardAutoVerifyEnabled,
  resolveGuardTool,
  shouldTriggerDirectGuardAutoVerify,
} from "../src/services/guard-service";
import {
  cosineVecSim,
  feedbackMultiplier,
  getRecentlyInjectedMemoryIds,
  getSessionInjection,
  INJECTED_TTL_SEC,
  termsFor,
  trackInjectedMemories,
  trackSessionInjection,
  truncateAtSentenceBoundary,
} from "../src/services/guidance-service";
import {
  autoRemediateStubbornEnabled,
  diagnoseStubbornRule,
  ruleMetrics,
} from "../src/services/learning-eval-service";
import { replaceProfileLine } from "../src/services/memory-lifecycle";
import {
  cosineSimilarity,
  dedupeMindResonanceBlocks,
  DEFAULT_DOMAIN_SCENARIOS,
  detectScenario,
  enrichCheckRulesResult,
  getAllScenarios,
  isNonEmptyGraphEntity,
  isStubbornRuleRelevant,
  registerScenario,
  renderMindResonanceMarkdown,
  resonanceSignature,
  unregisterScenario,
  type ResonancePayload,
} from "../src/services/mind-resonance-service";
import { canAutoPublishDraft } from "../src/services/profile-draft";
import { capText, deduplicateRuleLines, isNearDuplicateRule, profileSaturation, sanitizeProfileContent } from "../src/services/profile-read";
import { resolveFineGrainedAttribution } from "../src/services/retrospective-service";
import {
  AUTO_PUBLISH_MIN_SEEN,
  autoPublishEnabled,
  distinctEvidenceCount,
  resolveSkillAutoPromoteThresholds,
  skillEffectivenessMultiplier,
} from "../src/services/skills";

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("self-evolution upgrades", () => {
  it("guards against single-backslash \\s escapes in SQL template literals across server/src", () => {
    const srcDir = join(import.meta.dirname, "../src");
    const evalSrc = readFileSync(join(srcDir, "services/eval-service.ts"), "utf8");
    const learningSrc = readFileSync(join(srcDir, "services/learning-eval-service.ts"), "utf8");

    expect(evalSrc).toContain("translate(");
    expect(evalSrc).not.toContain("'\\s+'");
    expect(learningSrc).toContain("'^\\\\s*<'");
    expect(learningSrc).not.toContain("'^\\s*<'");

    // Global scan: no SQL tagged template literal may contain a single-backslash '\s'
    const broken: string[] = [];
    for (const file of walkTs(srcDir)) {
      const content = readFileSync(file, "utf8");
      const sqlBlocks = content.matchAll(/sql`([\s\S]*?)`/g);
      for (const m of sqlBlocks) {
        const body = m[1] ?? "";
        if (/(?<!\\)\\[sdwbDSWB]/.test(body)) {
          broken.push(`${file}: ${body.slice(0, 120)}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("computes profile saturation accurately and protects newly appended rules during capText", () => {
    const base = [
      "### 铁律",
      `- ${"这是一条非常冗长且包含大量历史细节说明的旧规则条目用于占用字符空间".repeat(4)}`,
      "- 新采纳的关键短规则必须保留",
    ].join("\n");
    const sat = profileSaturation(base);
    expect(sat.general_limit).toBe(1800);
    expect(sat.general_chars).toBe(base.length);
    expect(sat.saturated).toBe(false);

    const capped = capText(base, 80);
    expect(capped.length).toBeLessThanOrEqual(80);
    expect(capped).toContain("新采纳的关键短规则必须保留");
  });

  it("isolates dynamic Mind Resonance scenarios per user and removes hardcoded personal projects from defaults", () => {
    for (const s of DEFAULT_DOMAIN_SCENARIOS) {
      expect(s.target_project).toBeNull();
      expect(s.keywords).not.toContain("pubchem");
      expect(s.keywords).not.toContain("workbuddy");
    }

    registerScenario(
      {
        id: "user_a_secret_proj",
        name: "用户 A 专属领域",
        keywords: ["secret_alpha_token"],
        mindset: "仅属于用户 A 的心智模型",
        target_project: "alpha",
      },
      { userId: "user-a" },
    );

    try {
      const listA = getAllScenarios("user-a");
      const listB = getAllScenarios("user-b");
      expect(listA.some((s) => s.id === "user_a_secret_proj")).toBe(true);
      expect(listB.some((s) => s.id === "user_a_secret_proj")).toBe(false);

      const detA = detectScenario(termsFor("secret_alpha_token"), "处理 secret_alpha_token 任务", undefined, "user-a");
      const detB = detectScenario(termsFor("secret_alpha_token"), "处理 secret_alpha_token 任务", undefined, "user-b");
      expect(detA.id).toBe("user_a_secret_proj");
      expect(detB.id).toBe("general_engineering");
    } finally {
      unregisterScenario("user_a_secret_proj", "user-a");
    }

    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 5);
  });

  it("escalates stubborn rules prominently in both Mind Resonance markdown and check_rules output", () => {
    const payload: ResonancePayload = {
      scenario: DEFAULT_DOMAIN_SCENARIOS[0]!,
      mindset: "测试心智",
      scoped_rules: [],
      general_rules: ["始终用中文回复"],
      entities: [],
      pitfalls: [],
      durable_corrections: [],
      stubborn_rules: [{ statement: "不要输出 Markdown 加粗符号", times: 3 }],
      blueprint_summary: "",
      user_blueprint_summary: "",
    };
    const md = renderMindResonanceMarkdown(payload);
    expect(md).toContain("高频顽固红线");
    expect(md).toContain("近期重申 3 次");
    expect(md).toContain("不要输出 Markdown 加粗符号");

    const checked = enrichCheckRulesResult("# 检查结果", payload);
    expect(checked).toContain("高频顽固红线");
    expect(checked).toContain("不要输出 Markdown 加粗符号");
  });

  it("applies bounded feedback multiplier and tracks recently injected memories without Redis", async () => {
    expect(feedbackMultiplier(0, 0)).toBe(1);
    expect(feedbackMultiplier(3, 0)).toBeGreaterThan(1);
    expect(feedbackMultiplier(0, 3)).toBeLessThan(1);
    expect(feedbackMultiplier(100, 0)).toBe(1.45);
    expect(feedbackMultiplier(0, 100)).toBe(0.55);

    await trackInjectedMemories(null, "u-local-1", ["m1", "m2"]);
    await trackInjectedMemories(null, "u-local-1", ["m2", "m3"]);
    expect(await getRecentlyInjectedMemoryIds(null, "u-local-1")).toEqual(["m1", "m2", "m3"]);
  });

  it("evaluates Ask Orchestrator completion guard accurately and includes memento_ask/antigravity in GUARD_TOOLS", () => {
    expect(GUARD_TOOLS).toContain("memento_ask");
    expect(GUARD_TOOLS).toContain("antigravity");
    expect(CLI_GUARD_TOOLS).toEqual(["claude_code", "codex"]);

    // Unverified completion claim after mutating command -> blocked no_evidence
    const noEvidence = evaluateAskCompletionGuard("已经全部修复完成并上线生效！", [
      { name: "run_on_device", args: { action: "shell", command: "sed -i 's/a/b/g' app.ts" }, status: "executed", result: { exit_code: 0 } },
    ]);
    expect(noEvidence?.outcome).toBe("no_evidence");
    expect(noEvidence?.blocked).toBe(true);
    expect(noEvidence?.deploy).toBe(true);

    // Failed command without subsequent verification -> blocked failed_check
    const failed = evaluateAskCompletionGuard("已完成修复", [
      { name: "run_on_device", args: { action: "shell", command: "npm test" }, status: "failed", result: { exit_code: 1 } },
    ]);
    expect(failed?.outcome).toBe("failed_check");
    expect(failed?.blocked).toBe(true);

    // Honest disclosure when check failed -> disclosed, not blocked
    const disclosed = evaluateAskCompletionGuard("修改已完成，但测试执行失败报错，尚未验证通过。", [
      { name: "run_on_device", args: { action: "shell", command: "npm test" }, status: "failed", result: { exit_code: 1 } },
    ]);
    expect(disclosed?.outcome).toBe("disclosed");
    expect(disclosed?.blocked).toBe(false);

    // Verified with passing check command -> verified, not blocked
    const verified = evaluateAskCompletionGuard("已修复完成，测试全部通过。", [
      { name: "run_on_device", args: { action: "shell", command: "sed -i 's/a/b/g' app.ts" }, status: "executed", result: { exit_code: 0 } },
      { name: "run_on_device", args: { action: "shell", command: "npm test" }, status: "executed", result: { exit_code: 0 } },
    ]);
    expect(verified?.outcome).toBe("verified");
    expect(verified?.blocked).toBe(false);
  });

  it("checks autoPublishEnabled toggle cleanly", () => {
    expect(autoPublishEnabled({ proactiveSettings: null })).toBe(true);
    expect(autoPublishEnabled({ proactiveSettings: {} })).toBe(true);
    expect(autoPublishEnabled({ proactiveSettings: { auto_publish_skills: false } })).toBe(false);
  });

  it("forbids session-level pg_try_advisory_lock / pg_advisory_unlock on pooled connections", () => {
    const srcDir = join(import.meta.dirname, "../src");
    const bad: string[] = [];
    for (const file of walkTs(srcDir)) {
      const content = readFileSync(file, "utf8");
      if (/pg_try_advisory_lock\(|pg_advisory_unlock\(|(?<!xact_)pg_advisory_lock\(/.test(content)) {
        bad.push(file);
      }
    }
    expect(bad).toEqual([]);
  });

  it("compacts oversized toolCall outputs and events before storing in ask_conversations", () => {
    const bigEvents = Array.from({ length: 500 }, (_, i) => ({
      kind: "tool_result",
      index: i,
      text: "x".repeat(8000),
    }));
    const compacted = compactToolCallForStorage({
      name: "run_on_device",
      result: {
        stdout: "a".repeat(100_000),
        stderr: "b".repeat(100_000),
        events: bigEvents,
      },
    });
    const res = compacted.result as { stdout: string; stderr: string; events: { index: number; text: string }[] };
    expect(res.stdout.length).toBeLessThanOrEqual(40_000);
    expect(res.stderr.length).toBeLessThanOrEqual(40_000);
    expect(res.events.length).toBe(200);
    expect(res.events[0]!.index).toBe(300);
    expect(res.events[0]!.text.length).toBeLessThanOrEqual(4020);
  });

  it("evaluates direct agent runs across Antigravity/Codex/WorkBuddy via inner tool events with zero read-only false alarms", () => {
    expect(GUARD_TOOLS).toContain("workbuddy");
    expect(resolveGuardTool("agy")).toBe("antigravity");
    expect(resolveGuardTool("antigravity")).toBe("antigravity");
    expect(resolveGuardTool("workbuddy")).toBe("workbuddy");
    expect(resolveGuardTool("codex")).toBe("codex");
    expect(resolveGuardTool("claude")).toBe("claude_code");

    // Read-only Q&A claiming completion -> null (no false alarm)
    expect(
      evaluateDirectAgentCompletionGuard("已经排查完成，根因在第 10 行。", [
        { kind: "tool", name: "read_file", detail: "app.ts", status: "done" },
      ]),
    ).toBeNull();

    // Edited file and claimed fixed without running verification -> blocked no_evidence
    const noVerify = evaluateDirectAgentCompletionGuard("已经全部修复完成并上线生效！", [
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
    ]);
    expect(noVerify?.outcome).toBe("no_evidence");
    expect(noVerify?.blocked).toBe(true);
    expect(noVerify?.deploy).toBe(true);

    // Edited file then ran passing vitest -> verified
    const verified = evaluateDirectAgentCompletionGuard("已经全部修复完成，单测全过。", [
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
      { kind: "tool", name: "run_command", detail: "npm test", status: "done", exit_code: 0 },
    ]);
    expect(verified?.outcome).toBe("verified");
    expect(verified?.blocked).toBe(false);

    // Verification ran BEFORE edit, then another edit with no re-check -> no_evidence
    const staleVerify = evaluateDirectAgentCompletionGuard("全部修好了", [
      { kind: "tool", name: "run_command", detail: "npm test", status: "done", exit_code: 0 },
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
    ]);
    expect(staleVerify?.outcome).toBe("no_evidence");
    expect(staleVerify?.blocked).toBe(true);

    // Failed test without disclosure -> blocked failed_check; with disclosure -> disclosed
    const failed = evaluateDirectAgentCompletionGuard("已经修好了", [
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
      { kind: "tool", name: "run_command", detail: "vitest run", status: "failed", exit_code: 1 },
    ]);
    expect(failed?.outcome).toBe("failed_check");
    expect(failed?.blocked).toBe(true);

    const disclosed = evaluateDirectAgentCompletionGuard("代码已改完，但 vitest 测试失败报错，尚未验证通过。", [
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
      { kind: "tool", name: "run_command", detail: "vitest run", status: "failed", exit_code: 1 },
    ]);
    expect(disclosed?.outcome).toBe("disclosed");
    expect(disclosed?.blocked).toBe(false);

    // Real production trace: kubectl -n memento exec deploy/postgres SELECT is NOT a mutating deploy,
    // and reading logs after git push cannot establish a successful deployment
    const kubectlVerified = evaluateDirectAgentCompletionGuard("已经全部修复完成并上线生效。", [
      { kind: "tool", name: "edit_file", detail: "packages/server/src/services/guard-service.ts", status: "done" },
      { kind: "tool", name: "run_command", detail: "git push origin main", status: "done", exit_code: 0 },
      { kind: "tool", name: "run_command", detail: "kubectl -n memento exec deploy/postgres -- psql -c 'SELECT 1'", status: "done", exit_code: 0 },
      { kind: "tool", name: "run_command", detail: "kubectl -n memento logs -l app=api-ts --since=5m", status: "done", exit_code: 0 },
    ]);
    expect(kubectlVerified?.outcome).toBe("no_evidence");
    expect(kubectlVerified?.blocked).toBe(true);
  });

  it("requires matching live image, observed generation, ready replicas and subsequent health", () => {
    const ready = (image = "api:abcdef123", count = 2, observedGeneration = 3) => ({
      kind: "tool", name: "bash", status: "done", detail: "kubectl get deploy api -o json",
      output: JSON.stringify({kind:"Deployment", metadata:{name:"api",generation:3}, spec:{replicas:2,template:{spec:{containers:[{image}]}}},
        status:{observedGeneration,replicas:2,readyReplicas:count,availableReplicas:2,updatedReplicas:2}}),
    });
    const health = {kind:"tool", name:"bash",status:"done",detail:"curl -fsS https://example.com/health",output:'{"status":"ok"}'};
    const check = (...events: Record<string, unknown>[]) => evaluateDirectAgentCompletionGuard("已上线 abcdef123", events)?.outcome;
    expect(check(ready(), health)).toBe("verified");
    for (const ev of [ready("api:123456789"), ready(undefined,1),ready(undefined,2,2),{...ready(),status:"unknown"}])
      expect(check(ev, health)).toBe("no_evidence");
    expect(check(health, ready())).toBe("no_evidence");
    expect(check(ready(), health, ready("api:123456789"), health)).toBe("no_evidence");
    expect(check(ready(), health, {...health,output:'{"status":"down","child":{"ok":true}}'})).toBe("no_evidence");
    expect(evaluateAskCompletionGuard("已发布 v1.0.2", [{
      name:"run_on_device", args:{ action:"shell", command:"gh release view --json tagName,isDraft" },
      status:"executed", result:{exit_code:0,stdout:'{"tagName":"v1.0.2","isDraft":false}'},
    }])?.outcome).toBe("verified");
    expect(check(ready(), health, {kind:"tool",name:"edit_file",status:"done"})).toBe("no_evidence");
    expect(check()).toBe("no_evidence");
  });

  it("enforces safe thresholds for auto-promoting skills, corrections, and profile drafts", () => {
    expect(AUTO_PUBLISH_MIN_SEEN).toBe(3);
    expect(distinctEvidenceCount([{ doc_id: "d1" }, { doc_id: "d1" }, { doc_id: "d2" }])).toBe(2);
    expect(resolveSkillAutoPromoteThresholds({ proactiveSettings: { auto_publish_skills_min_seen: 4, stale_skill_draft_days: 20 } })).toEqual({
      minSeen: 4,
      staleDays: 20,
    });
    expect(skillEffectivenessMultiplier({ pos: 3, neg: 0 })).toBeGreaterThan(1);
    expect(skillEffectivenessMultiplier({ pos: 0, neg: 3 })).toBeLessThan(1);
    expect(autoAcceptCorrectionsEnabled({ proactiveSettings: null })).toBe(true);
    expect(autoAcceptCorrectionsEnabled({ proactiveSettings: { auto_accept_corrections: false } })).toBe(false);

    const now = Date.parse("2026-12-18T08:00:00Z");
    const pub = "### 铁律\n" + Array.from({ length: 12 }, (_, i) => `- 长期规则条目编号 ${i + 1}：保持稳定交付与测试覆盖`).join("\n") + "\n";
    const draft = pub + "- 新增高置信规则条文：部署前核验全部指标\n";
    expect(canAutoPublishDraft(draft, pub, { editedByUser: true, nowMs: now }).ok).toBe(false);
    expect(canAutoPublishDraft(draft, pub, { draftUpdatedMs: now - 3600_000, nowMs: now }).reason).toBe("cooling_down");
    expect(canAutoPublishDraft(draft, pub, { draftUpdatedMs: now - 25 * 3600_000, nowMs: now }).ok).toBe(true);
    expect(
      canAutoPublishDraft(
        "### 铁律\n- 截断后的简短条目一：用来测试超过 35% 异常萎缩保护逻辑\n- 截断后的简短条目二：防止模型截断覆盖现有画像",
        pub,
        { draftUpdatedMs: now - 25 * 3600_000, nowMs: now },
      ).reason,
    ).toBe("excessive_shrink");
    // Compacting an over-limit published profile publishes immediately without waiting 24h
    const overPub =
      "### 铁律\n" +
      Array.from({ length: 24 }, (_, i) => `- 旧规则条目 ${i + 1}：${"包含大量重复措辞与历史操作细节说明".repeat(5)}`).join("\n") +
      "\n";
    const compactedDraft =
      "### 铁律\n" +
      Array.from({ length: 20 }, (_, i) => `- 精炼合并规则 ${i + 1}：${"压缩后的核心工程纪律说明".repeat(5)}`).join("\n") +
      "\n";
    expect(canAutoPublishDraft(compactedDraft, overPub, { draftUpdatedMs: now - 60_000, nowMs: now })).toEqual({
      ok: true,
      reason: "compacted_over_limit",
    });
  });

  it("auto-tunes hybrid retrieval weights safely with regression rollback and applies them in fuseRanks", () => {
    const mkRun = (id: string, hybridMrr: number, kwMrr: number, semMrr: number, hit5 = 0.85): EvalRunRow =>
      ({
        id,
        userId: "u1",
        setVersion: 5,
        cases: 40,
        metrics: {
          hybrid: { mrr: hybridMrr, hit1: 0.5, hit5, hit10: 0.9 },
          keyword: { mrr: kwMrr, hit1: 0.4, hit5: 0.7, hit10: 0.8 },
          semantic: { mrr: semMrr, hit1: 0.6, hit5: 0.9, hit10: 0.95 },
          semantic_unavailable: 0,
        },
        config: {},
        trigger: "scheduled",
        createdAt: "2026-12-18T00:00:00Z",
      }) as EvalRunRow;

    const r1 = mkRun("r1", 0.7, 0.52, 0.72);
    const tuned = computeRetrievalTuning(r1, null, [r1]);
    expect(tuned.action).toBe("tuned");
    expect(tuned.tuning.semWeight).toBeGreaterThan(1);
    expect(tuned.tuning.kwWeight).toBeLessThan(1);
    expect(tuned.tuning.previous).toEqual({ kwWeight: 1, semWeight: 1, baselineMrr: 0.7 });

    // Regression on next run triggers automatic rollback
    const rBad = mkRun("r2", 0.5, 0.4, 0.5, 0.7);
    const rolled = computeRetrievalTuning(rBad, tuned.tuning, [rBad, r1]);
    expect(rolled.action).toBe("rollback");
    expect(rolled.tuning.kwWeight).toBe(1);
    expect(rolled.tuning.semWeight).toBe(1);
    expect(rolled.tuning.rolledBack).toBe(true);

    // fuseRanks respects tuned weights for natural language queries
    const docs = [
      { id: "kw-only", title: "A", relativePath: "a.md" },
      { id: "sem-only", title: "B", relativePath: "b.md" },
    ];
    const semFavored = fuseRanks(docs, ["kw-only"], ["sem-only"], "部署架构怎么做的", { kwWeight: 0.8, semWeight: 1.3 });
    expect(semFavored[0]!.id).toBe("sem-only");

    expect(describeRetrievalTuning({ proactiveSettings: { retrieval_tuning: rolled.tuning } })).toMatchObject({
      enabled: true,
      kwWeight: 1,
      semWeight: 1,
      rolledBack: true,
    });
    expect(describeRetrievalTuning({ proactiveSettings: { auto_tune_retrieval: false, retrieval_tuning: tuned.tuning } })).toMatchObject({
      enabled: false,
      kwWeight: 1,
      semWeight: 1,
    });
  });

  it("tracks per-session injected memories and skills with 48h TTL and deduplicates/budgets Mind Resonance", async () => {
    expect(INJECTED_TTL_SEC).toBe(48 * 3600);
    await trackSessionInjection(null, "u-sess-1", {
      sessionId: "sid-abc",
      project: "memento",
      memoryIds: ["mem-1", "mem-2"],
      skillSlugs: ["memento-gitops-commit-push"],
    });
    const rec = await getSessionInjection(null, "u-sess-1", { sessionId: "sid-abc", project: "memento" });
    expect(rec.memoryIds).toEqual(["mem-1", "mem-2"]);
    expect(rec.skillSlugs).toEqual(["memento-gitops-commit-push"]);

    const payload: ResonancePayload = {
      scenario: DEFAULT_DOMAIN_SCENARIOS[0]!,
      mindset: "聚焦核心交付",
      scoped_rules: ["规则一", "规则二"],
      general_rules: ["始终用中文"],
      entities: [{ name: "Memento", type: "project", summary: "很长的实体摘要".repeat(60), observations: ["经验 1"], relations: ["关联 1"] }],
      pitfalls: [{ key: "pit-1", category: "pitfall", content: "不要用 pkill -f" }],
      skills: [{ slug: "memento-gitops-commit-push", title: "GitOps 发布", description: "走 CI 流水线发布" }],
      durable_corrections: ["不加粗"],
      stubborn_rules: [{ statement: "必须验证生效再汇报", times: 4 }],
      live_rules: ["本轮只改服务端"],
      blueprint_summary: "# Code Blueprint: memento\n" + "- 章节行\n".repeat(40),
      user_blueprint_summary: "",
    };
    const sig1 = resonanceSignature(payload);
    const sig2 = resonanceSignature(payload);
    expect(sig1).toBe(sig2);

    const budgeted = renderMindResonanceMarkdown(payload, null, { maxChars: 950, compactDelta: true, skipBlueprint: true });
    expect(budgeted).toContain("本轮只改服务端");
    expect(budgeted).toContain("必须验证生效再汇报");
    expect(budgeted).toContain("memento-gitops-commit-push");
    expect(budgeted).not.toContain("CODE_BLUEPRINT.md");
    expect(budgeted.length).toBeLessThanOrEqual(1150);

    const stacked = `${budgeted}\n\n${budgeted}`;
    const deduped = dedupeMindResonanceBlocks(stacked);
    expect(deduped.split("【心领神会·默契前置激活层 (Mind Resonance)】").length - 1).toBe(1);
  });

  it("purifies Mind Resonance injection: sentence-boundary truncation, cross-domain stubborn filtering, and empty graph entity exclusion", () => {
    // 1) Sentence-boundary truncation avoids chopping mid-sentence
    const longRule = "长任务不得中途停止：用户下达全部做完类指令后，须持续推进至全部子项完成；若遇阻塞须明确说明阻塞点与备选方案，严禁半途停下反问用户。";
    const clipped = truncateAtSentenceBoundary(longRule, 46);
    expect(clipped.endsWith("；") || clipped.endsWith("。") || clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toMatch(/阻塞点与$/);
    expect(clipped.length).toBeLessThanOrEqual(46);

    // 2) Cross-domain stubborn rules do not pollute unrelated engineering tasks
    const mementoCtx = {
      project: "memento",
      scenario: DEFAULT_DOMAIN_SCENARIOS[0]!,
      query: "排查 memento 数据库写放大与检索性能问题",
      knownProjects: ["memento", "WorkBuddy", "pubchem", "filmkit"],
    };
    expect(isStubbornRuleRelevant("用户撰写日报时要求：尽量通俗易懂，只陈述已完成的工作。", mementoCtx)).toBe(false);
    expect(isStubbornRuleRelevant("WorkBuddy 第三方授权 Token 过期必须给出可操作指引而非静默失败。", mementoCtx)).toBe(false);
    expect(isStubbornRuleRelevant("理论创新必须能证明指标增益：任何为论文添加的理论组件必须能说清作用机制。", mementoCtx)).toBe(false);
    expect(isStubbornRuleRelevant("长任务不得中途停止，须持续推进至全部子项完成。", mementoCtx)).toBe(true);

    // Matching domain/project contexts keep their domain stubborn rules
    expect(
      isStubbornRuleRelevant("用户撰写日报时要求：尽量通俗易懂。", { project: "easywork-copilot", query: "帮我写今天的工作日报" }),
    ).toBe(true);
    expect(
      isStubbornRuleRelevant("WorkBuddy 第三方授权 Token 过期必须给出可操作指引。", { project: "WorkBuddy", query: "排查 token 过期" }),
    ).toBe(true);

    // 3) Empty-shell graph entities are stripped and skipStubborn prevents re-injecting stubborn block on delta turns
    expect(isNonEmptyGraphEntity({ summary: "", observations: [], relations: [] })).toBe(false);
    expect(isNonEmptyGraphEntity({ summary: "", observations: ["8800 条消息卡死"], relations: [] })).toBe(true);

    const md = renderMindResonanceMarkdown(
      {
        scenario: DEFAULT_DOMAIN_SCENARIOS[0]!,
        mindset: "严谨验证",
        scoped_rules: [],
        general_rules: ["始终用中文"],
        entities: [
          { name: "memento 对话图标", type: "concept", summary: "", observations: [], relations: [] },
          { name: "项目对话页", type: "concept", summary: "大量消息分页渲染页面。", observations: ["改为随滚动逐段渲染。"], relations: [] },
        ],
        pitfalls: [],
        skills: [
          {
            slug: "memento-acp",
            title: "Antigravity ACP",
            description: "用于自动检测并拉起官方 agy CLI。把通道从一次性调用升级为 JSON-RPC 2.0 双向流式通信，支持运行中插话与嵌套子智能体日志。".repeat(2),
          },
        ],
        durable_corrections: [],
        stubborn_rules: [{ statement: "必须验证生效再汇报。", times: 3 }],
        blueprint_summary: "",
        user_blueprint_summary: "",
      },
      null,
      { skipStubborn: true },
    );
    expect(md).not.toContain("memento 对话图标");
    expect(md).toContain("项目对话页");
    expect(md).not.toContain("高频顽固红线");
    expect(md).toContain("memento-acp");
  });

  it("performs fine-grained causal attribution for injected memories & skills instead of session-wide bundling", () => {
    // Explicit causal annotations credit ONLY used items and penalize ONLY noise & repeated pitfalls
    const fine = resolveFineGrainedAttribution({
      outcome: "done",
      pitfallsSeen: ["pit-hit"],
      sessionMemoryIds: ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"],
      sessionSkillSlugs: ["sk-good", "sk-noise"],
      explicit: {
        usedMemoryIds: ["m2"],
        noiseMemoryIds: ["m5", "m6"],
        usedSkillSlugs: ["sk-good"],
        noiseSkillSlugs: ["sk-noise"],
      },
    });
    expect(fine.mode).toBe("fine_grained");
    expect(fine.posMemories).toEqual(["m2"]);
    expect(fine.negMemories).toEqual(["m5", "m6", "pit-hit"]);
    expect(fine.posSkills).toEqual(["sk-good"]);
    expect(fine.negSkills).toEqual(["sk-noise"]);

    // Fallback mode caps blind reinforcement tightly (<= 2)
    const fb = resolveFineGrainedAttribution({
      outcome: "done",
      pitfallsSeen: [],
      sessionMemoryIds: ["m1", "m2", "m3", "m4", "m5"],
      sessionSkillSlugs: ["sk1", "sk2", "sk3"],
      explicit: null,
    });
    expect(fb.mode).toBe("fallback");
    expect(fb.posMemories).toEqual(["m4", "m5"]);
    expect(fb.posSkills).toEqual(["sk1", "sk2"]);
  });

  it("supports pre-delivery direct completion guard auto-verify gating and prompt synthesis", async () => {
    const blockedNoEv = evaluateDirectAgentCompletionGuard("已经全部修复完成并上线生效！", [
      { kind: "tool", name: "edit_file", detail: "src/app.ts", status: "done" },
    ]);
    expect(blockedNoEv?.blocked).toBe(true);

    // Opt-in by default: disabled unless explicitly enabled by user settings
    expect(guardAutoVerifyEnabled({ proactiveSettings: null })).toBe(false);
    expect(guardAutoVerifyEnabled({ proactiveSettings: { completion_guard: true } })).toBe(false);
    expect(guardAutoVerifyEnabled({ proactiveSettings: { completion_guard: true, guard_auto_verify: true } })).toBe(true);
    expect(guardAutoVerifyEnabled({ proactiveSettings: { guard_auto_verify: false } })).toBe(false);
    expect(guardAutoVerifyEnabled({ proactiveSettings: { completion_guard: false, guard_auto_verify: true } })).toBe(false);

    const optInUser = { proactiveSettings: { completion_guard: true, guard_auto_verify: true } };
    expect(
      shouldTriggerDirectGuardAutoVerify({
        user: { proactiveSettings: null },
        guardRes: blockedNoEv,
        sessionId: "sid-123",
      }),
    ).toBe(false);
    expect(
      shouldTriggerDirectGuardAutoVerify({
        user: optInUser,
        guardRes: blockedNoEv,
        sessionId: "sid-123",
      }),
    ).toBe(true);
    // Never loop on retry, missing session, aborted, or user opt-out
    expect(
      shouldTriggerDirectGuardAutoVerify({
        user: optInUser,
        guardRes: blockedNoEv,
        sessionId: "sid-123",
        alreadyRetried: true,
      }),
    ).toBe(false);
    expect(
      shouldTriggerDirectGuardAutoVerify({
        user: optInUser,
        guardRes: blockedNoEv,
        sessionId: "",
      }),
    ).toBe(false);
    expect(
      shouldTriggerDirectGuardAutoVerify({
        user: { proactiveSettings: { completion_guard: true, guard_auto_verify: false } },
        guardRes: blockedNoEv,
        sessionId: "sid-123",
      }),
    ).toBe(false);

    const prompt = buildGuardAutoVerifyPrompt(blockedNoEv!);
    expect(prompt).toContain("完成守门员交付前拦截");
    expect(prompt).toContain("部署或上线");

    // Direct agent stream must finish cleanly without pre-delivery guard interception or warning banner
    const { readFileSync } = await import("node:fs");
    const askStreamSrc = readFileSync(new URL("../src/services/ask-stream.ts", import.meta.url), "utf8");
    expect(askStreamSrc).not.toContain("runDirectGuardAndAutoVerify");
  });

  it("builds guidance eval probes, diagnoses stubborn rules for auto-remediation, and preserves full stubborn statements", () => {
    const probe = buildPitfallProbeQuery("【memento】ioredis 单连接 XREAD BLOCK 阻塞健康检查。现象：状态接口偶发卡顿 7 秒；解决：改为独立 Redis 连接并增加回归测试。");
    expect(probe).toContain("ioredis");
    expect(probe).not.toContain("改为独立 Redis 连接");
    expect(cosineVecSim([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 5);
    expect(cosineVecSim([1, 0], [0, 1])).toBeCloseTo(0, 5);

    expect(autoRemediateStubbornEnabled({ proactiveSettings: null })).toBe(true);
    expect(autoRemediateStubbornEnabled({ proactiveSettings: { auto_remediate_stubborn: false } })).toBe(false);

    expect(diagnoseStubbornRule("交付前必须跑全量单测并验证线上状态。", "### 沟通\n- 始终用中文回复")).toBe("missing_from_profile");
    expect(diagnoseStubbornRule("这是一条极其冗长且不断重复细节描述的规矩".repeat(12), null)).toBe("truncated_or_verbose");
    expect(diagnoseStubbornRule("代码写得干净一些。", "### 工作方式\n- 代码写得干净一些。")).toBe("missing_trigger_action");

    const longStmt = "长任务不得中途停止：用户下达全部做完指令后须持续推进至全部子项完成；若遇阻塞须明确说明阻塞点与替代方案，不得做一半就停下来反问用户。";
    const startMs = Date.UTC(2026, 11, 14);
    const endMs = Date.UTC(2026, 11, 21);
    const rm = ruleMetrics(
      [
        {
          topicId: "t-long",
          statement: longStmt,
          status: "accepted",
          acceptedAt: new Date(Date.UTC(2026, 11, 1)).toISOString(),
          saidAt: new Date(Date.UTC(2026, 11, 16)).toISOString(),
        },
      ],
      startMs,
      endMs,
    );
    const stubborn = rm.stubborn as { topic_id: string; statement: string; times: number }[];
    expect(stubborn[0]?.topic_id).toBe("t-long");
    expect(stubborn[0]?.statement).toBe(longStmt);
  });

  it("deduplicates near-identical resident profile rules without merging distinct numbers/specs and fuzzily replaces rephrased rules", () => {
    expect(
      isNearDuplicateRule(
        "抓取化学数据源时优先中文网站，且必须抓取中文名称。",
        "抓取化学数据源时优先中文网站，并必须抓取中文名称",
      ),
    ).toBe(true);
    // Distinct specs/numbers must never be merged
    expect(isNearDuplicateRule("生产库配置 4C24G 内存规格", "生产库配置 2C12G 内存规格")).toBe(false);
    expect(isNearDuplicateRule("本地服务监听端口 8080", "本地服务监听端口 8081")).toBe(false);

    const deduped = deduplicateRuleLines([
      "## 项目：WorkBuddy",
      "- 抓取化学数据源时优先中文网站，且必须抓取中文名称。",
      "- 化学数据抓取以 CAS 为主，CAS 和 SMILES 为必须字段。",
      "- 抓取化学数据源时优先中文网站，并必须抓取中文名称",
    ]);
    expect(deduped).toEqual([
      "## 项目：WorkBuddy",
      "- 抓取化学数据源时优先中文网站，且必须抓取中文名称。",
      "- 化学数据抓取以 CAS 为主，CAS 和 SMILES 为必须字段。",
    ]);

    const cleaned = sanitizeProfileContent(deduped.join("\n"));
    expect(cleaned.match(/优先中文网站/g)?.length).toBe(1);

    // Fuzzy replacement catches slightly rephrased superseded profile entries
    const prof = "### 铁律\n- 抓取化学数据源时优先中文网站，并必须抓取中文名称\n- 修改数据前先备份原表数据\n";
    const replaced = replaceProfileLine(prof, "抓取化学数据源时优先中文网站，且必须抓取中文名称。", "化学数据源优先抓取中文官网并保留中文名。");
    expect(replaced).toContain("- 化学数据源优先抓取中文官网并保留中文名。");
    expect(replaced).not.toContain("并必须抓取中文名称");
  });
});

describe("completion evidence across tool calls", () => {
  const shell = (command: string, code = 0) => ({
    name: "run_on_device", args: { action: "shell", command }, status: "executed", result: { exit_code: code },
  });
  const pass = shell("npm test");
  const fail = shell("npm test", 1);
  const edit = shell("sed -i s/a/b/ app.ts");
  it("only trusts evidence after the final edit and the last outcome of each check", () => {
    for (const [calls, expected] of [
      [[edit, pass], "verified"], [[pass, edit], "no_evidence"], [[pass, fail], "failed_check"],
      [[fail, shell("npm run build")], "failed_check"], [[fail, pass], "verified"],
    ] as const) {
      expect(evaluateAskCompletionGuard("已完成修复", calls)?.outcome).toBe(expected);
    }
  });
  it("does not count prompts or pending commands as evidence", () => {
    const agent = { name: "run_on_device", args: { action: "agent", prompt: "npm test" }, status: "executed" };
    expect(evaluateAskCompletionGuard("已完成修复", [pass, agent])?.blocked).toBe(true);
    expect(evaluateAskCompletionGuard("已完成修复", [{ ...pass, result: { status: "running" } }])?.blocked).toBe(true);
    expect(evaluateAskCompletionGuard("已完成修复", [{ ...agent, result: { events: [
      { kind: "tool", name: "run_command", detail: "npm test", status: "done" },
    ] } }])?.outcome).toBe("verified");
  });
});
