import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX,
  detectStandaloneAgyModelCatalogBanner,
  isAgyModelCatalogUnavailableError,
} from "../src/agy-acp-runner/helpers.js";
import { configureAcpModel } from "../src/agy-acp-runner/session-setup.js";
import {
  evaluateTaskOutcome,
  parseAgyCatalogRetryDelaysMs,
  runAgentRecoveryRetries,
  type RetryContext,
  type RetryState,
} from "../src/task-runner-retries.js";

describe("Antigravity cloud model-catalog outage detection & model-preserving backoff recovery", () => {
  it("detectStandaloneAgyModelCatalogBanner catches real executor-init failure banners and ignores normal prose", () => {
    const prodBanner = "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found";
    expect(detectStandaloneAgyModelCatalogBanner(prodBanner)).toBe(
      "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
    );
    expect(isAgyModelCatalogUnavailableError(prodBanner)).toBe(true);

    expect(
      detectStandaloneAgyModelCatalogBanner("unknown model key MODEL_PLACEHOLDER_M999: model not found"),
    ).toBe("unknown model key MODEL_PLACEHOLDER_M999: model not found");
    expect(
      detectStandaloneAgyModelCatalogBanner(
        "⚠ failed to get model config:\nfailed to get load code assist response: Post https://daily-cloudcode-pa.googleapis.com: EOF",
      ),
    ).toContain("failed to get model config:");

    // Normal prose discussing the error must never false-positive
    expect(
      detectStandaloneAgyModelCatalogBanner(
        "我已查明报错原因：当网络抖动时会返回 failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found。",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyModelCatalogBanner(
        "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n下面是我帮你整理的修复步骤：",
      ),
    ).toBeUndefined();
    expect(detectStandaloneAgyModelCatalogBanner("")).toBeUndefined();
  });

  it("configureAcpModel distinguishes empty cloud model catalog from genuinely unknown model IDs", async () => {
    // Case 1: loadCodeAssist failed -> availableModels=[] -> set_model throws Unknown model ID
    const emptyCatalogReq = vi.fn(async (method: string) => {
      if (method === "session/set_model") throw new Error("Unknown model ID: gemini-4-neon-xhigh");
      return {};
    });
    const emptyWithRequested = await configureAcpModel({
      request: emptyCatalogReq,
      sessionId: "sid-1",
      sessionRes: { sessionId: "sid-1", models: { availableModels: [], currentModelId: "" } },
      requestedModel: "gemini-4-neon-xhigh",
      requestedEffort: "xhigh",
      startupTimeoutMs: 5_000,
    });
    expect(emptyWithRequested.error).toContain(AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX);
    expect(emptyWithRequested.error).not.toContain("invalid model selection");
    expect(isAgyModelCatalogUnavailableError(emptyWithRequested.error ?? "")).toBe(true);

    // Case 2: default model (no requestedModel) with empty catalog still allows session/prompt to run
    // (compatible with minimal ACP servers; real agy executor failure banner is caught in main.ts)
    const emptyDefault = await configureAcpModel({
      request: vi.fn(async () => ({})),
      sessionId: "sid-2",
      sessionRes: { sessionId: "sid-2", models: { availableModels: [], currentModelId: "" } },
      requestedModel: "",
      requestedEffort: "",
      startupTimeoutMs: 5_000,
    });
    expect(emptyDefault.error).toBeUndefined();

    // Case 3: catalog WAS loaded with real models, user asked for legacy/nonexistent alias -> genuine invalid model selection
    const loadedRes = await configureAcpModel({
      request: vi.fn(async () => ({})),
      sessionId: "sid-3",
      sessionRes: {
        sessionId: "sid-3",
        models: {
          availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }],
          currentModelId: "gemini-4-neon-high",
        },
      },
      requestedModel: "pro",
      requestedEffort: "",
      startupTimeoutMs: 5_000,
    });
    expect(loadedRes.error).toContain("invalid model selection");
    expect(isAgyModelCatalogUnavailableError(loadedRes.error ?? "")).toBe(false);
  });

  function makeRetryHarness(opts: {
    initialStderr: string;
    model: string;
    runImpl: (attempt: number, runModel: string | undefined) => { exitCode: number; stderr: string };
    env?: NodeJS.ProcessEnv;
  }) {
    const out = { stdout: "", stderr: opts.initialStderr };
    let runFrom = 0;
    const notices: string[] = [];
    const sleeps: number[] = [];
    const invokedModels: Array<string | undefined> = [];
    let attempt = 0;

    const state: RetryState = {
      exitCode: 1,
      exe: "agy",
      args: [],
      env: opts.env ?? {},
      parser: undefined,
      model: opts.model,
      agyModel: opts.model,
      prompt: "检查问题",
      officialAgy: true,
      agyAcp: { runner: "agy_acp.mjs", agy: "agy", appDataDir: "antigravity" },
    };

    const ctx: RetryContext = {
      taskId: "task-catalog-1",
      action: "agent",
      binary: "agy",
      isAntigravity: true,
      wbRunner: undefined,
      codex: undefined,
      workDir: "/tmp",
      sessionId: "f4f30422-fea9-4d41-9547-f8ce8aa9451b",
      effort: "xhigh",
      permissionMode: "full",
      sysAppend: "",
      claudeSettings: undefined,
      stdinPrompt: undefined,
      consoleEncoding: null,
      timeoutSeconds: 120,
      forkRequested: false,
      titleText: "",
      userQuestionText: "",
      out,
      getRunFrom: () => runFrom,
      isCancelled: () => false,
      log: () => {},
      notice: (text) => {
        notices.push(text);
        out.stderr += text;
      },
      reportModelLimits: () => {},
      toOfficialCli: async () => ({ args: [], parser: undefined as never }),
      agyRun: (o) => {
        invokedModels.push(o.model);
        return { args: o.model ? ["--model", o.model] : [], parser: undefined as never };
      },
      resetAgyAcpAppDataDir: () => {},
      run: async () => {
        attempt += 1;
        runFrom = out.stderr.length;
        const res = opts.runImpl(attempt, invokedModels[invokedModels.length - 1]);
        out.stderr += res.stderr;
        return res.exitCode;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    };

    return { state, ctx, notices, sleeps, invokedModels };
  }

  it("retries cloud model-catalog outages with exponential backoff while preserving the requested model", async () => {
    expect(parseAgyCatalogRetryDelaysMs({})).toEqual([2_000, 5_000, 10_000]);
    expect(parseAgyCatalogRetryDelaysMs({ MEMENTO_AGY_CATALOG_RETRY_DELAYS_MS: "100, 250" })).toEqual([100, 250]);

    const h = makeRetryHarness({
      model: "gemini-4-neon-xhigh",
      initialStderr: `${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} Antigravity 启动时未能从云端加载可用模型目录`,
      runImpl: (attempt) =>
        attempt < 2
          ? { exitCode: 1, stderr: `${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} still loading` }
          : { exitCode: 0, stderr: "" },
    });

    await runAgentRecoveryRetries(h.state, h.ctx);

    expect(h.state.exitCode).toBe(0);
    expect(h.sleeps).toEqual([2_000, 5_000]);
    // Every retry strictly preserved the user's selected model instead of downgrading to default
    expect(h.invokedModels).toEqual(["gemini-4-neon-xhigh", "gemini-4-neon-xhigh"]);
    expect(h.state.agyModel).toBe("gemini-4-neon-xhigh");
    expect(h.notices.some((n) => n.includes("云端目录重试") && n.includes("gemini-4-neon-xhigh"))).toBe(true);
    expect(h.notices.some((n) => n.includes("模型自适应"))).toBe(false);
  });

  it("does not fall through to default-model downgrade when cloud model catalog stays unavailable across all retries", async () => {
    const h = makeRetryHarness({
      model: "gemini-4-neon-xhigh",
      initialStderr: `${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} availableModels=0 (Unknown model ID: gemini-4-neon-xhigh)`,
      runImpl: () => ({
        exitCode: 1,
        stderr: `${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} availableModels=0 (Unknown model ID: gemini-4-neon-xhigh)`,
      }),
    });

    await runAgentRecoveryRetries(h.state, h.ctx);

    expect(h.state.exitCode).toBe(1);
    expect(h.sleeps).toEqual([2_000, 5_000, 10_000]);
    expect(h.invokedModels).toEqual(["gemini-4-neon-xhigh", "gemini-4-neon-xhigh", "gemini-4-neon-xhigh"]);
    expect(h.notices.some((n) => n.includes("模型自适应"))).toBe(false);
  });

  it("still falls back to default model on genuine invalid model selection when catalog WAS loaded", async () => {
    const h = makeRetryHarness({
      model: "pro",
      initialStderr: 'invalid model selection (--model "pro"): model pro is not recognized as a known model',
      runImpl: () => ({ exitCode: 0, stderr: "" }),
    });

    await runAgentRecoveryRetries(h.state, h.ctx);

    expect(h.state.exitCode).toBe(0);
    expect(h.sleeps).toEqual([]);
    expect(h.invokedModels).toEqual([undefined]);
    expect(h.notices.some((n) => n.includes("模型自适应"))).toBe(true);
  });

  it("evaluateTaskOutcome rejects exit-0 executor model-key failure banner as non-zero effectiveExitCode", () => {
    const failedOutcome = evaluateTaskOutcome({
      taskId: "t-fake-ok",
      action: "agent",
      binary: "agy",
      isAntigravity: true,
      officialAgy: true,
      isAgyAcp: true,
      agyAcpAppDataDir: "antigravity",
      isRunnerTask: true,
      startedAt: Date.now() - 10_000,
      exitCode: 0,
      out: {
        stdout: "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
        stderr: "session id: f4f30422-fea9-4d41-9547-f8ce8aa9451b",
      },
      runFrom: 0,
      parser: undefined,
      log: () => {},
      notice: () => {},
    });
    expect(failedOutcome.effectiveExitCode).toBe(1);

    // Main ACP runner wires standalone model-catalog banner detection
    const mainSrc = readFileSync(join(__dirname, "../src/agy-acp-runner/main.ts"), "utf8");
    expect(mainSrc).toContain("detectStandaloneAgyModelCatalogBanner(currentTurnText)");
  });
});
