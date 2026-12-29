import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";

import { taskToolKind, taskToolLabel } from "@memento/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexStreamParser } from "../src/agent-stream.js";
import { codexArgs } from "../src/task-adapters.js";
import {
  materializeTaskImages,
  materializeTaskImagesWithPaths,
  resolveImageBaseDir,
} from "../src/task-runner-attachments.js";
import { runAgentRecoveryRetries, type RetryContext, type RetryState } from "../src/task-runner-retries.js";
import { prepareCodexAgentLaunch } from "../src/task-runner/agent-launch.js";
import { prepareTaskPromptAndEnv } from "../src/task-runner/workspace-prep.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

describe("Codex v2 launch wiring", () => {
  const pathsToClean: string[] = [];

  afterEach(() => {
    while (pathsToClean.length) {
      const p = pathsToClean.pop()!;
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("materializeTaskImagesWithPaths writes images and returns exact local file paths", () => {
    const convId = `codex-img-test-${Date.now()}`;
    const res = materializeTaskImagesWithPaths({
      payload: {
        images: [TINY_PNG_DATA_URL, `data:image/jpeg;base64,${TINY_PNG_B64}`],
        image_names: ["image_screen_1.png", "invalid/../name.jpg"],
      },
      prompt: `请分析 /tmp/memento_images/${convId}/image_screen_1.png`,
      taskId: "task-img-1",
      conversationId: convId,
      log: () => {},
    });

    expect(res.imagePaths).toHaveLength(2);
    pathsToClean.push(dirname(res.imagePaths[0]!));

    expect(res.imagePaths[0]).toMatch(/image_screen_1\.png$/);
    expect(res.imagePaths[1]).toMatch(/image_2\.jpg$/);
    for (const imgPath of res.imagePaths) {
      expect(existsSync(imgPath)).toBe(true);
      expect(readFileSync(imgPath)).toEqual(Buffer.from(TINY_PNG_B64, "base64"));
    }

    // Thin wrapper keeps exact prompt behavior
    const promptOnly = materializeTaskImages({
      payload: { images: [TINY_PNG_DATA_URL], image_names: ["image_screen_1.png"] },
      prompt: `请分析 /tmp/memento_images/${convId}/image_screen_1.png`,
      taskId: "task-img-1",
      conversationId: convId,
      log: () => {},
    });
    expect(promptOnly).toBe(res.prompt);

    // Empty images returns empty imagePaths cleanly
    const empty = materializeTaskImagesWithPaths({
      payload: {},
      prompt: "hello",
      taskId: "task-img-empty",
      conversationId: convId,
      log: () => {},
    });
    expect(empty).toEqual({ prompt: "hello", imagePaths: [] });
  });

  it("codexArgs builds --image, --developer-instructions, --developer-instructions-file, --compact-before-turn, and --compact-only", () => {
    const base = {
      runner: "/r/codex_app.mjs",
      codex: "/bin/codex",
      workDir: "/repo",
      sessionId: "01a16bcf-623c-7741-8cda-e17297cccf40",
      model: "gpt-5.4",
      effort: "high",
      prompt: "fix bug",
    };

    expect(
      codexArgs({
        ...base,
        developerInstructions: "Always reply in Chinese",
        developerInstructionsFile: "/tmp/dev.txt",
        images: [" /tmp/a.png ", "", "   ", "/tmp/b.jpg"],
        compactBeforeTurn: true,
      }),
    ).toEqual([
      "/r/codex_app.mjs",
      "--codex",
      "/bin/codex",
      "-C",
      "/repo",
      "--resume",
      "01a16bcf-623c-7741-8cda-e17297cccf40",
      "--effort",
      "high",
      "--model",
      "gpt-5.4",
      "--developer-instructions",
      "Always reply in Chinese",
      "--developer-instructions-file",
      "/tmp/dev.txt",
      "--image",
      "/tmp/a.png",
      "--image",
      "/tmp/b.jpg",
      "--compact-before-turn",
      "--",
      "fix bug",
    ]);

    // compactBeforeTurn and compactOnly require a sessionId; compactOnly with empty prompt omits `--`
    expect(
      codexArgs({
        runner: "/r/codex_app.mjs",
        codex: "/bin/codex",
        sessionId: "01a16bcf-623c-7741-8cda-e17297cccf40",
        compactOnly: true,
        prompt: "",
      }),
    ).toEqual([
      "/r/codex_app.mjs",
      "--codex",
      "/bin/codex",
      "--resume",
      "01a16bcf-623c-7741-8cda-e17297cccf40",
      "--compact-only",
    ]);

    expect(
      codexArgs({
        runner: "/r/codex_app.mjs",
        codex: "/bin/codex",
        compactBeforeTurn: true,
        compactOnly: true,
        prompt: "hi",
      }),
    ).toEqual(["/r/codex_app.mjs", "--codex", "/bin/codex", "--", "hi"]);
  });

  it("prepareCodexAgentLaunch injects sysAppend into env0, passes imagePaths and compactBeforeTurn, and cancels codexIdleCompactor on resume", async () => {
    const env0: NodeJS.ProcessEnv = {};
    const cancel = vi.fn();
    const sessionId = "01a16bcf-623c-7741-8cda-e17297cccf40";

    const launched = await prepareCodexAgentLaunch({
      taskId: "task-codex-1",
      exe: "/usr/local/bin/codex",
      workDir: "/repo",
      sessionId,
      model: "gpt-5.4",
      effort: "medium",
      fork: false,
      permissionMode: "full",
      prompt: "inspect screenshot",
      sysAppend: "Mind Resonance: concise Chinese",
      imagePaths: ["/tmp/memento_images/c1/image_1.png", "/tmp/memento_images/c1/image_2.jpg"],
      compactBeforeTurn: true,
      env0,
      codexIdleCompactor: { cancel },
      skipLimitedModel: (_tid, _agent, m) => m,
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(sessionId);
    expect(env0.MEMENTO_CODEX_DEVELOPER_INSTRUCTIONS).toBe("Mind Resonance: concise Chinese");
    expect(launched.codexDevInstructionsFile).toBeUndefined();
    expect(launched.args).not.toContain("--developer-instructions");
    expect(launched.args).not.toContain("--developer-instructions-file");
    expect(launched.args).toContain("--compact-before-turn");
    expect(launched.args.filter((a) => a === "--image")).toHaveLength(2);
    expect(launched.args).toContain("/tmp/memento_images/c1/image_1.png");
    expect(launched.args).toContain("/tmp/memento_images/c1/image_2.jpg");

    // Without env0, short sysAppend falls back to --developer-instructions CLI flag
    const cliFallback = await prepareCodexAgentLaunch({
      taskId: "task-codex-2",
      exe: "/usr/local/bin/codex",
      workDir: "/repo",
      sessionId: "",
      model: "gpt-5.4",
      effort: "",
      fork: false,
      permissionMode: "full",
      prompt: "hello",
      sysAppend: "Short instruction",
      skipLimitedModel: (_tid, _agent, m) => m,
    });
    expect(cliFallback.args).toContain("--developer-instructions");
    expect(cliFallback.args).toContain("Short instruction");

    // Oversized sysAppend (>24,000 chars) spills to temp UTF-8 file and passes --developer-instructions-file
    const hugeSysAppend = "规则条目：始终验证边界条件。\n".repeat(2000);
    expect(hugeSysAppend.length).toBeGreaterThan(24_000);
    const envHuge: NodeJS.ProcessEnv = {};
    const hugeLaunched = await prepareCodexAgentLaunch({
      taskId: "task-codex-huge",
      exe: "/usr/local/bin/codex",
      workDir: "/repo",
      sessionId: "",
      model: "gpt-5.4",
      effort: "",
      fork: false,
      permissionMode: "full",
      prompt: "hello",
      sysAppend: hugeSysAppend,
      env0: envHuge,
      skipLimitedModel: (_tid, _agent, m) => m,
    });
    expect(envHuge.MEMENTO_CODEX_DEVELOPER_INSTRUCTIONS).toBeUndefined();
    expect(hugeLaunched.codexDevInstructionsFile).toBeTruthy();
    pathsToClean.push(hugeLaunched.codexDevInstructionsFile!);
    expect(hugeLaunched.args).toContain("--developer-instructions-file");
    expect(hugeLaunched.args).toContain(hugeLaunched.codexDevInstructionsFile);
    expect(readFileSync(hugeLaunched.codexDevInstructionsFile!, "utf8")).toBe(hugeSysAppend);
  });

  it("prepareTaskPromptAndEnv returns materialized imagePaths and puts sourceExecHint into sysAppend for codex", async () => {
    const convId = `codex-prep-${Date.now()}`;
    const expectedDir = `${resolveImageBaseDir()}/${convId}`;
    pathsToClean.push(expectedDir);

    const prep = await prepareTaskPromptAndEnv({
      taskId: "task-prep-1",
      action: "agent",
      payload: { images: [TINY_PNG_DATA_URL], image_names: ["image_prep_1.png"] },
      binary: "codex",
      workDir: undefined,
      sessionId: "existing-session",
      convEnvId: convId,
      rawSysAppend: "Base mind rule",
      initialPrompt: "Check this screenshot",
      wsRun: {
        spec: { sourceDeviceId: "dev-1", sourceName: "MacBook", sourcePath: "/repo" },
        mirror: { workDir: "/tmp/mirror" },
      } as never,
      ensureSourceExec: () =>
        ({
          register: async () => ({ url: "http://127.0.0.1:9999", command: "memento-source" }),
        }) as never,
      setEditOnly: () => {},
      log: () => {},
    });

    expect(prep.imagePaths).toHaveLength(1);
    expect(prep.imagePaths[0]).toMatch(/image_prep_1\.png$/);
    expect(prep.sysAppend).toContain("Base mind rule");
    expect(prep.sysAppend).toContain("memento-source");
    expect(prep.prompt).toBe("Check this screenshot");
  });

  it("runAgentRecoveryRetries preserves imagePaths across Codex active-writer fork and session-not-found retries", async () => {
    const recordedArgs: string[][] = [];
    const state: RetryState = {
      exitCode: 1,
      exe: process.execPath,
      args: [],
      env: {},
      parser: new CodexStreamParser(),
      model: "gpt-5.4",
      agyModel: "gpt-5.4",
      prompt: "check ui",
      officialAgy: false,
      agyAcp: undefined,
    };
    const ctx: RetryContext = {
      taskId: "task-retry-1",
      action: "agent",
      binary: "codex",
      isAntigravity: false,
      wbRunner: undefined,
      codex: { runner: "/r/codex_app.mjs", codex: "/bin/codex" },
      workDir: "/repo",
      sessionId: "01a16bcf-623c-7741-8cda-e17297cccf40",
      effort: "high",
      permissionMode: "full",
      sysAppend: "",
      imagePaths: ["/tmp/img1.png", "/tmp/img2.png"],
      claudeSettings: undefined,
      stdinPrompt: undefined,
      consoleEncoding: undefined,
      timeoutSeconds: 300,
      forkRequested: false,
      titleText: "",
      userQuestionText: "",
      out: { stdout: "", stderr: "session already has an active writer\nthread not found" },
      getRunFrom: () => 0,
      isCancelled: () => false,
      log: () => {},
      notice: () => {},
      reportModelLimits: () => {},
      toOfficialCli: async () => ({ args: [], parser: new CodexStreamParser() }),
      agyRun: () => ({ args: [], parser: new CodexStreamParser() }),
      resetAgyAcpAppDataDir: () => {},
      run: async (spec) => {
        recordedArgs.push(spec.args);
        return 1;
      },
    };

    await runAgentRecoveryRetries(state, ctx);
    expect(recordedArgs).toHaveLength(2);
    // Retry 1: fork with --image preserved
    expect(recordedArgs[0]).toContain("--fork");
    expect(recordedArgs[0]).toContain("/tmp/img1.png");
    expect(recordedArgs[0]).toContain("/tmp/img2.png");
    // Retry 2: fresh session with --image preserved
    expect(recordedArgs[1]).not.toContain("--resume");
    expect(recordedArgs[1]).toContain("/tmp/img1.png");
    expect(recordedArgs[1]).toContain("/tmp/img2.png");
  });

  it("maps Codex v2 tool kinds and zh/en labels in @memento/core", () => {
    expect(taskToolKind("Plan")).toBe("todo");
    expect(taskToolKind("Diff")).toBe("edit");
    expect(taskToolKind("ImageView")).toBe("read");
    expect(taskToolKind("ImageGen")).toBe("write");
    expect(taskToolKind("Plan: 3 steps")).toBe("todo");

    expect(taskToolLabel("Plan", "zh")).toBe("制定计划");
    expect(taskToolLabel("Diff", "zh")).toBe("本轮改动");
    expect(taskToolLabel("ImageView", "zh")).toBe("查看图片");
    expect(taskToolLabel("ImageGen", "zh")).toBe("生成图片");

    expect(taskToolLabel("Plan", "en-US")).toBe("Plan");
    expect(taskToolLabel("Diff", "en-US")).toBe("Turn diff");
    expect(taskToolLabel("ImageView", "en-US")).toBe("View image");
    expect(taskToolLabel("ImageGen", "en-US")).toBe("Generate image");
  });
});
