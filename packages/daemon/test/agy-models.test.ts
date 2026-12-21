import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { detectStandaloneAgyQuotaBanner, isTransientAgyError } from "../src/agy-acp-runner/helpers.js";
import {
  agyQuotaMessage,
  isExhausted,
  modelFamily,
  nextAgyModel,
  noteDefaultModel,
  noteQuotaExhausted,
  parseAgyModels,
  quotaResetMs,
  resetAgyQuotaState,
} from "../src/agy-models.js";
import { UniversalStreamParser } from "../src/agent-stream.js";
import { evaluateTaskOutcome, runAgentRecoveryRetries, type RetryContext, type RetryState } from "../src/task-runner-retries.js";

// `agy models` on vps3, 2026-11-11 (agy 1.5.5)
const LISTED = `Fetching available models...
gemini-4-argon-medium\tGemini 4 Argon (Medium)
gemini-4-argon-high\tGemini 4 Argon (High)
gemini-4-argon-low\tGemini 4 Argon (Low)
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)
gemini-3.8-flash-low\tGemini 3.8 Flash (Low)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;
const QUOTA =
  'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 58h12m23s.\nAGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached."}';

afterEach(() => resetAgyQuotaState());

describe("agy model quota", () => {
  it("reads the quota message and when it resets, not a model out of capacity", () => {
    expect(agyQuotaMessage(QUOTA)).toBe("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 58h12m23s.");
    expect(agyQuotaMessage("RESOURCE_EXHAUSTED (code 503): No capacity available")).toBeUndefined();
    expect(quotaResetMs("Resets in 58h12m23s.")).toBe(((58 * 60 + 12) * 60 + 23) * 1000);
    expect(quotaResetMs("Resets in 1d2h")).toBe(26 * 3_600_000);
    expect(quotaResetMs("no time")).toBeUndefined();
  });

  it("detects 5-hour third-party, weekly, and quota exhausted limits without misclassifying 503 No capacity", () => {
    const fiveHr = "⚠ 5-hour third-party usage limit reached. Please try again later. Resets in 1h59m13s.";
    expect(agyQuotaMessage(fiveHr)).toBe("5-hour third-party usage limit reached. Please try again later. Resets in 1h59m13s.");
    expect(quotaResetMs(fiveHr)).toBe(((1 * 60 + 59) * 60 + 13) * 1000);

    const weekly = "Weekly third-party usage limit reached. Resets in 3d4h.";
    expect(agyQuotaMessage(weekly)).toBe("Weekly third-party usage limit reached. Resets in 3d4h.");
    expect(quotaResetMs(weekly)).toBe((3 * 24 + 4) * 3_600_000);

    expect(agyQuotaMessage("Model quota exhausted. Resets in 45m.")).toBe("quota exhausted. Resets in 45m.");
    expect(agyQuotaMessage("UNAVAILABLE (code 503): No capacity available for model gemini-4-neon")).toBeUndefined();
    expect(agyQuotaMessage("RESOURCE_EXHAUSTED (code 503): No capacity available")).toBeUndefined();

    // isTransientAgyError excludes quota exhaustion while keeping 503 capacity / transient errors true
    expect(isTransientAgyError("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 10h.")).toBe(false);
    expect(isTransientAgyError("429: 5-hour third-party usage limit reached. Resets in 1h59m13s.")).toBe(false);
    expect(isTransientAgyError("RESOURCE_EXHAUSTED: quota exhausted")).toBe(false);
    expect(isTransientAgyError("503 No capacity available (attempt 2)")).toBe(true);
    expect(isTransientAgyError("ECONNRESET")).toBe(true);

    // detectStandaloneAgyQuotaBanner matches standalone banners and rejects normal prose
    expect(detectStandaloneAgyQuotaBanner(fiveHr)).toBe("5-hour third-party usage limit reached. Please try again later. Resets in 1h59m13s.");
    expect(detectStandaloneAgyQuotaBanner("⚠️ 5-hour third-party usage limit reached.\nResets in 1h59m13s.")).toBe(
      "5-hour third-party usage limit reached. Resets in 1h59m13s.",
    );
    expect(detectStandaloneAgyQuotaBanner("I added regex matching for 5-hour third-party usage limit reached in agy-models.ts.")).toBeUndefined();
    expect(detectStandaloneAgyQuotaBanner("5-hour third-party usage limit reached.\nHere is how we handle it in code.")).toBeUndefined();
  });

  it("lists the CLI's models and groups thinking levels into one family", () => {
    const models = parseAgyModels(LISTED);
    expect(models).toHaveLength(10);
    expect(models[0]).toEqual({ id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" });
    expect(modelFamily("gemini-4-argon-high")).toBe("gemini-4-argon");
    expect(modelFamily("claude-opus-5-5-low")).toBe("claude-opus-5-5");
    expect(modelFamily("gpt-oss-120b")).toBe("gpt-oss-120b");
  });

  it("goes on with the next family at the asked thinking level", () => {
    const models = parseAgyModels(LISTED);
    expect(nextAgyModel(models, "gemini-4-argon-medium")?.id).toBe("gemini-3.8-flash-medium");
    expect(nextAgyModel(models, "gemini-4-argon-low", "high")?.id).toBe("gemini-3.8-flash-high");
    expect(nextAgyModel(models, "gemini-4-argon-low", "max")?.id).toBe("gemini-3.8-flash-high");
    // A family without the level: medium, else its first
    noteQuotaExhausted("gemini-3.8-flash-low", "Resets in 1h");
    expect(nextAgyModel(models, "gemini-4-argon-low", "high")?.id).toBe("claude-opus-5-5-medium");
  });

  it("skips models out of quota until they reset, the CLI default included", () => {
    const models = parseAgyModels(LISTED);
    const now = Date.now();
    noteDefaultModel("gemini-4-argon-medium");
    noteQuotaExhausted("", "Resets in 2h", now);
    expect(isExhausted("", now)).toBe(true);
    expect(isExhausted("gemini-4-argon-high", now)).toBe(true);
    expect(isExhausted("gemini-3.8-flash-medium", now)).toBe(false);
    noteQuotaExhausted("gemini-3.8-flash-medium", "Resets in 5m", now);
    expect(nextAgyModel(models, "", "", now)?.id).toBe("claude-opus-5-5-medium");
    // Reset: usable again
    expect(isExhausted("gemini-4-argon-medium", now + 3 * 3_600_000)).toBe(false);
    // All out: none
    for (const m of models) noteQuotaExhausted(m.id, "Resets in 1h", now);
    expect(nextAgyModel(models, "", "", now)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "switches to nextAgyModel in Retry 0.5 for officialAgy RESOURCE_EXHAUSTED instead of retrying empty default",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "agy-retry05-"));
      try {
        const fakeAgy = join(dir, "agy");
        writeFileSync(
          fakeAgy,
          `#!/bin/sh\necho "Fetching available models..."\nprintf 'gemini-4-argon-medium\\tGemini 4 Argon (Medium)\\ngemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)\\n'\n`,
        );
        chmodSync(fakeAgy, 0o755);

        const ranModels: Array<string | undefined> = [];
        const notices: string[] = [];
        let reportedLimits = 0;
        const parser = new UniversalStreamParser({ sessionFromStdout: false });
        parser.model = "gemini-4-argon-medium";

        const state: RetryState = {
          exitCode: 1,
          exe: fakeAgy,
          args: [],
          env: { ...process.env },
          parser,
          model: "",
          agyModel: "",
          prompt: "hello",
          officialAgy: true,
          agyAcp: { runner: "agy_acp.mjs", agy: fakeAgy, appDataDir: "antigravity-cli" },
        };
        const ctx: RetryContext = {
          taskId: "t-retry-05",
          action: "agent",
          binary: "agy",
          isAntigravity: true,
          wbRunner: undefined,
          codex: undefined,
          workDir: dir,
          sessionId: "sid-1",
          effort: "medium",
          permissionMode: "full",
          sysAppend: "",
          claudeSettings: undefined,
          stdinPrompt: undefined,
          consoleEncoding: undefined,
          timeoutSeconds: 60,
          forkRequested: false,
          titleText: "",
          userQuestionText: "",
          out: { stdout: "", stderr: "RESOURCE_EXHAUSTED (code 429): temporary model bucket saturated. Resets in 2h." },
          getRunFrom: () => 0,
          isCancelled: () => false,
          log: () => {},
          notice: (t) => notices.push(t),
          reportModelLimits: () => {
            reportedLimits++;
          },
          toOfficialCli: async () => ({ args: [], parser }),
          agyRun: (o) => {
            ranModels.push(o.model);
            return { args: o.model ? ["--model", o.model] : [], parser };
          },
          resetAgyAcpAppDataDir: () => {},
          run: async () => 0,
        };

        await runAgentRecoveryRetries(state, ctx);
        expect(state.exitCode).toBe(0);
        expect(ranModels).toEqual(["gemini-3.8-flash-medium"]);
        expect(state.agyModel).toBe("gemini-3.8-flash-medium");
        expect(isExhausted("gemini-4-argon-medium")).toBe(true);
        expect(reportedLimits).toBe(1);
        expect(notices.join("")).toContain("Gemini 3.8 Flash (Medium)");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("truncates oversized parser.finalText via smartTruncateOutput in evaluateTaskOutcome", () => {
    const parser = new UniversalStreamParser({ sessionFromStdout: false });
    const huge = `HEAD_MARKER\n${"x".repeat(220_000)}\nTAIL_MARKER`;
    parser.feed(JSON.stringify({ type: "memento_event", event: { kind: "text", text: huge } }));
    const outcome = evaluateTaskOutcome({
      taskId: "t-trunc",
      action: "agent",
      binary: "agy",
      isAntigravity: true,
      officialAgy: true,
      isAgyAcp: true,
      agyAcpAppDataDir: "antigravity-cli",
      isRunnerTask: true,
      startedAt: Date.now(),
      exitCode: 0,
      out: { stdout: "", stderr: "" },
      runFrom: 0,
      parser,
      log: () => {},
      notice: () => {},
    });
    expect(outcome.fullOut.length).toBeLessThan(160_000);
    expect(outcome.fullOut).toContain("HEAD_MARKER");
    expect(outcome.fullOut).toContain("TAIL_MARKER");
    expect(outcome.fullOut).toContain("已自动折叠");
  });
});
