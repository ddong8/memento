import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { acpSpawnEnv, formatAcpFailureMessage } from "../src/acp-runner/protocol.js";
import { probeCapabilities } from "../src/capabilities.js";
import { resetExecutionEnvironmentCache } from "../src/exec-env.js";
import { geminiApiKeyFile, readSavedGeminiApiKey, syncLocalGeminiApiKey } from "../src/gemini-env.js";
import { IngestClient } from "../src/ingest.js";
import {
  parseGeminiListModelsOutput,
  probeGeminiCliModels,
  probeGeminiCliQuota,
  resetGeminiCliModelsCache,
} from "../src/quotas/gemini.js";
import { prepareAcpAgentLaunch } from "../src/task-runner/agent-launch.js";

const RUNNER = fileURLToPath(new URL("../assets/acp_runner.mjs", import.meta.url));

const REAL_GEMINI_LIST_MODELS_OUTPUT = [
  "Available Gemini Models:",
  "",
  "auto (Auto)",
  "  Description:   Let Gemini CLI decide the best model for the task: gemini-2.5-pro, gemini-3.5-flash",
  "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
  "",
  "gemini-2.5-pro (gemini-2.5-pro)",
  "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
  "",
  "gemini-3.5-flash (gemini-3.5-flash)",
  "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
  "",
  "gemini-3.1-flash-lite (gemini-3.1-flash-lite)",
  "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
  "",
].join("\n");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetGeminiCliModelsCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Gemini CLI ACP spawn env & failure diagnostics", () => {
  it("acpSpawnEnv injects GEMINI_CLI_TRUST_WORKSPACE=true and NO_BROWSER=true for gemini without mutating input or overriding user values", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/usr/bin", FOO: "bar" };

    // By agentId
    const byId = acpSpawnEnv("gemini", "/custom/wrapper", base);
    expect(byId).not.toBe(base);
    expect(byId.GEMINI_CLI_TRUST_WORKSPACE).toBe("true");
    expect(byId.NO_BROWSER).toBe("true");
    expect(byId.FOO).toBe("bar");
    expect(base.GEMINI_CLI_TRUST_WORKSPACE).toBeUndefined();
    expect(base.NO_BROWSER).toBeUndefined();

    // Case-insensitive agentId
    const byUpperId = acpSpawnEnv("Gemini", "/custom/wrapper", base);
    expect(byUpperId.GEMINI_CLI_TRUST_WORKSPACE).toBe("true");
    expect(byUpperId.NO_BROWSER).toBe("true");

    // By executable basename across POSIX & Windows (.cmd / .exe)
    for (const cmd of [
      "/opt/homebrew/bin/gemini",
      "gemini",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd",
      "C:\\Tools\\GEMINI.EXE",
    ]) {
      const env = acpSpawnEnv("", cmd, base);
      expect(env.GEMINI_CLI_TRUST_WORKSPACE, cmd).toBe("true");
      expect(env.NO_BROWSER, cmd).toBe("true");
    }

    // Preserves explicit user env values
    const explicit: NodeJS.ProcessEnv = {
      GEMINI_CLI_TRUST_WORKSPACE: "false",
      NO_BROWSER: "0",
    };
    const preserved = acpSpawnEnv("gemini", "/opt/homebrew/bin/gemini", explicit);
    expect(preserved.GEMINI_CLI_TRUST_WORKSPACE).toBe("false");
    expect(preserved.NO_BROWSER).toBe("0");

    // Does not modify non-gemini agents
    const opencodeEnv = acpSpawnEnv("opencode", "/usr/local/bin/opencode", base);
    expect(opencodeEnv).toBe(base);
    expect(opencodeEnv.GEMINI_CLI_TRUST_WORKSPACE).toBeUndefined();
    expect(opencodeEnv.NO_BROWSER).toBeUndefined();
  });

  it("formatAcpFailureMessage returns actionable Chinese guidance for Gemini CLI exit code 41 and auth errors", () => {
    const expectedGuidance =
      "Gemini CLI 尚未配置有效鉴权（2026 年 6 月起个人免费/Pro/Ultra 订阅已迁至 Antigravity）。如需在 Memento 远程调用 Gemini CLI，请配置 GEMINI_API_KEY（AI Studio）、Vertex AI 或重新登录企业版 Gemini Code Assist。";

    expect(formatAcpFailureMessage("Gemini CLI", "gemini", "", "", 41)).toBe(expectedGuidance);
    expect(formatAcpFailureMessage("Gemini CLI", "", "", "Error: Please set an Auth method in settings.json", 1)).toBe(
      expectedGuidance,
    );
    expect(formatAcpFailureMessage("Agent", "gemini", "Manual authorization is required for headless mode", "", null)).toBe(
      expectedGuidance,
    );
    expect(formatAcpFailureMessage("Gemini CLI", "gemini", "", "Set GEMINI_API_KEY or GOOGLE_GENAI_USE_GCA", 1)).toBe(
      expectedGuidance,
    );

    // Non-auth Gemini failure preserves standard formatting
    const genericGemini = formatAcpFailureMessage("Gemini CLI", "gemini", "network timeout", "ETIMEDOUT", 1);
    expect(genericGemini).toContain("Gemini CLI 出错：network timeout");
    expect(genericGemini).toContain("ETIMEDOUT");
    expect(genericGemini).not.toBe(expectedGuidance);

    // Non-Gemini auth failure keeps standard login hint
    const opencodeAuth = formatAcpFailureMessage("OpenCode", "opencode", "Unauthorized request", "please login", 41);
    expect(opencodeAuth).toContain("OpenCode 出错：Unauthorized request");
    expect(opencodeAuth).toContain("（OpenCode 可能还没登录）");
    expect(opencodeAuth).not.toBe(expectedGuidance);

    // Non-Gemini unexpected exit without errMessage
    const exitOnly = formatAcpFailureMessage("Cursor", "cursor", "", "fatal crash", 2);
    expect(exitOnly).toBe("Cursor 意外退出（2）：fatal crash");
  });

  it("bundled acp_runner.mjs injects Gemini trust env and emits clear Chinese guidance on exit 41", async () => {
    const dir = makeTempDir("memento-gemini-runner-");
    const envCaptureFile = join(dir, "captured-env.json");
    const fakeGemini = join(dir, "fake-gemini.mjs");
    writeFileSync(
      fakeGemini,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({`,
        "  trust: process.env.GEMINI_CLI_TRUST_WORKSPACE,",
        "  noBrowser: process.env.NO_BROWSER,",
        "}));",
        'process.stderr.write("Please set an Auth method in your configuration\\n");',
        "process.exit(41);",
      ].join("\n"),
      "utf8",
    );

    const { code, events } = await new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, MEMENTO_ACP_AGENT_ID: "gemini" };
      delete env.GEMINI_CLI_TRUST_WORKSPACE;
      delete env.NO_BROWSER;
      const child = spawn(
        process.execPath,
        [RUNNER, "--cmd", process.execPath, "--arg", fakeGemini, "-C", dir, "--label", "Gemini CLI", "--", "hello"],
        { stdio: ["pipe", "pipe", "pipe"], env },
      );
      const collected: Record<string, unknown>[] = [];
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          collected.push((JSON.parse(line) as { event: Record<string, unknown> }).event);
        } catch {
          // ignore non-JSON lines
        }
      });
      child.on("exit", (exitCode) => resolve({ code: exitCode, events: collected }));
    });

    expect(code).toBe(41);
    const captured = JSON.parse(readFileSync(envCaptureFile, "utf8")) as { trust?: string; noBrowser?: string };
    expect(captured).toEqual({ trust: "true", noBrowser: "true" });
    const errEvent = events.find((e) => e.kind === "error");
    expect(errEvent?.message).toContain("Gemini CLI 尚未配置有效鉴权");
    expect(errEvent?.message).toContain("GEMINI_API_KEY");
  }, 15_000);
});

describe("Gemini CLI model discovery & quota probe", () => {
  it("parseGeminiListModelsOutput parses real gemini --list-models output cleanly", () => {
    const withNoise = [
      "\u001b[1mAvailable Gemini Models:\u001b[0m",
      "",
      "auto (Auto)",
      "  Description:   Let Gemini CLI decide the best model for the task: gemini-2.5-pro, gemini-3.5-flash",
      "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
      "  Other field:   should be ignored",
      "",
      "gemini-2.5-pro (gemini-2.5-pro)",
      "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
      "",
      "gemini-3.5-flash (gemini-3.5-flash)",
      "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
      "",
      "gemini-3.1-flash-lite (gemini-3.1-flash-lite)",
      "  Context limit: 1,048,576 input tokens / 65,536 output tokens",
      "",
      "gemini-2.5-pro (gemini-2.5-pro)",
      "  Context limit: duplicate should be skipped",
    ].join("\n");

    const models = parseGeminiListModelsOutput(withNoise);
    expect(models).toEqual([
      {
        id: "auto",
        name: "Auto",
        desc: "Let Gemini CLI decide the best model for the task: gemini-2.5-pro, gemini-3.5-flash · Context limit: 1,048,576 input tokens / 65,536 output tokens",
      },
      {
        id: "gemini-2.5-pro",
        name: "gemini-2.5-pro",
        desc: "Context limit: 1,048,576 input tokens / 65,536 output tokens",
      },
      {
        id: "gemini-3.5-flash",
        name: "gemini-3.5-flash",
        desc: "Context limit: 1,048,576 input tokens / 65,536 output tokens",
      },
      {
        id: "gemini-3.1-flash-lite",
        name: "gemini-3.1-flash-lite",
        desc: "Context limit: 1,048,576 input tokens / 65,536 output tokens",
      },
    ]);

    expect(parseGeminiListModelsOutput("")).toEqual([]);
    expect(parseGeminiListModelsOutput("Available Gemini Models:\n\n")).toEqual([]);
  });

  it("probeGeminiCliModels discovers models via CLI, caches for 10 min, and handles failure gracefully", async () => {
    const dir = makeTempDir("memento-gemini-models-");
    const countFile = join(dir, "count.txt");
    const binPath = join(dir, process.platform === "win32" ? "gemini.cmd" : "gemini");
    if (process.platform === "win32") {
      writeFileSync(
        binPath,
        `@echo off\r\necho 1>>"${countFile}"\r\necho Available Gemini Models:\r\necho auto (Auto)\r\necho gemini-2.5-pro (gemini-2.5-pro)\r\n`,
        "utf8",
      );
    } else {
      writeFileSync(
        binPath,
        [
          "#!/bin/sh",
          `echo 1 >> "${countFile}"`,
          'if [ "$GEMINI_CLI_TRUST_WORKSPACE" != "true" ] || [ "$NO_BROWSER" != "true" ]; then exit 55; fi',
          "cat <<'EOF'",
          REAL_GEMINI_LIST_MODELS_OUTPUT,
          "EOF",
        ].join("\n"),
        "utf8",
      );
      chmodSync(binPath, 0o755);
    }

    const first = await probeGeminiCliModels(binPath, {});
    expect(first.map((m) => m.id)).toContain("auto");
    expect(first.map((m) => m.id)).toContain("gemini-2.5-pro");

    // Second call uses 10-min in-memory cache
    const second = await probeGeminiCliModels(binPath, {});
    expect(second).toEqual(first);
    const lines = readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    expect(lines).toHaveLength(1);

    // Gracefully returns [] on missing executable
    const missing = await probeGeminiCliModels(join(dir, "does-not-exist"), {});
    expect(missing).toEqual([]);
  });

  it("probeGeminiCliQuota returns undefined when neither gemini binary nor API key is present", async () => {
    const home = makeTempDir("memento-gemini-none-");
    const result = await probeGeminiCliQuota(home, { env: {}, binPath: null });
    expect(result).toBeUndefined();
  });

  it("probeGeminiCliQuota detects GEMINI_API_KEY / GOOGLE_API_KEY channel as available", async () => {
    const home = makeTempDir("memento-gemini-apikey-");
    const stubModels = parseGeminiListModelsOutput(REAL_GEMINI_LIST_MODELS_OUTPUT);

    const quota = await probeGeminiCliQuota(home, {
      env: { GEMINI_API_KEY: "AIza-test-key" },
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });

    expect(quota).toBeDefined();
    expect(quota?.tool).toBe("gemini");
    expect(quota?.name).toBe("Gemini CLI");
    expect(quota?.available).toBe(true);
    expect(quota?.logged_in).toBe(true);
    expect(quota?.plan_name).toBe("Gemini API Key");
    expect(quota?.tier).toBe("API");
    expect(quota?.quota_type).toBe("token_payg");
    expect(quota?.quota_desc).toBe("AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）");
    expect(quota?.probe_source).toBe("GEMINI_API_KEY");
    expect(quota?.models?.map((m) => m.model_id)).toEqual([
      "auto",
      "gemini-2.5-pro",
      "gemini-3.5-flash",
      "gemini-3.1-flash-lite",
    ]);

    // Also works when only GOOGLE_API_KEY is set without binary
    const keyOnly = await probeGeminiCliQuota(home, {
      env: { GOOGLE_API_KEY: "AIza-google-key" },
      binPath: null,
    });
    expect(keyOnly?.available).toBe(true);
    expect(keyOnly?.plan_name).toBe("Gemini API Key");
    expect(keyOnly?.models).toEqual([]);
  });

  it("probeGeminiCliQuota detects Vertex AI channel via env or settings.json", async () => {
    const home = makeTempDir("memento-gemini-vertex-");
    const stubModels = [{ id: "gemini-2.5-pro", name: "gemini-2.5-pro", desc: "" }];

    const byEnv = await probeGeminiCliQuota(home, {
      env: { GOOGLE_GENAI_USE_VERTEXAI: "true" },
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });
    expect(byEnv?.available).toBe(true);
    expect(byEnv?.logged_in).toBe(true);
    expect(byEnv?.plan_name).toBe("Vertex AI");
    expect(byEnv?.tier).toBe("VERTEX");
    expect(byEnv?.quota_type).toBe("token_payg");
    expect(byEnv?.quota_desc).toBe("Google Cloud Vertex AI 独立通道（与 Antigravity 额度独立）");
    expect(byEnv?.probe_source).toBe("Vertex AI");
    expect(byEnv?.models?.map((m) => m.model_id)).toEqual(["gemini-2.5-pro"]);

    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ selectedAuthType: "vertex-ai" }), "utf8");
    const bySettings = await probeGeminiCliQuota(home, {
      env: {},
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });
    expect(bySettings?.available).toBe(true);
    expect(bySettings?.tier).toBe("VERTEX");
  });

  it("probeGeminiCliQuota reports clear Chinese errors for expired OAuth and unconfigured installations", async () => {
    const homeExpired = makeTempDir("memento-gemini-expired-");
    mkdirSync(join(homeExpired, ".gemini"), { recursive: true });
    writeFileSync(
      join(homeExpired, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      "utf8",
    );
    writeFileSync(join(homeExpired, ".gemini", "google_accounts.json"), JSON.stringify({ active: "dev@example.com" }), "utf8");
    writeFileSync(join(homeExpired, ".gemini", "oauth_creds.json"), JSON.stringify({ expiry_date: Date.now() - 60_000 }), "utf8");

    const expired = await probeGeminiCliQuota(homeExpired, {
      env: {},
      binPath: "/usr/local/bin/gemini",
      listModels: async () => [],
    });
    expect(expired?.available).toBe(false);
    expect(expired?.logged_in).toBe(false);
    expect(expired?.account_email).toBe("dev@example.com");
    expect(expired?.error).toBe(
      "Gemini CLI 登录凭据已过期（个人订阅已迁至 Antigravity），请配置 GEMINI_API_KEY、Vertex AI 或在终端重新登录企业版 Code Assist",
    );

    // Unconfigured installation (binary present, no settings/env)
    const homeUnconfigured = makeTempDir("memento-gemini-unconfigured-");
    mkdirSync(join(homeUnconfigured, ".gemini"), { recursive: true });
    writeFileSync(
      join(homeUnconfigured, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "user@corp.com" }),
      "utf8",
    );
    const unconfigured = await probeGeminiCliQuota(homeUnconfigured, {
      env: {},
      binPath: "/usr/local/bin/gemini",
      listModels: async () => [],
    });
    expect(unconfigured?.available).toBe(false);
    expect(unconfigured?.logged_in).toBe(false);
    expect(unconfigured?.account_email).toBe("user@corp.com");
    expect(unconfigured?.error).toBe(
      "Gemini CLI 尚未配置有效鉴权（个人订阅已迁至 Antigravity），请配置 GEMINI_API_KEY、Vertex AI 或登录企业版 Code Assist",
    );
  });

  it("probeGeminiCliQuota detects valid GCA OAuth (epoch ms and epoch s) with email and models", async () => {
    const home = makeTempDir("memento-gemini-gca-");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      "utf8",
    );
    writeFileSync(join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: "corp@example.com" }), "utf8");
    // Test epoch seconds as well as epoch milliseconds
    writeFileSync(
      join(home, ".gemini", "oauth_creds.json"),
      JSON.stringify({ expiry_date: Math.floor(Date.now() / 1000) + 3600 }),
      "utf8",
    );

    const stubModels = parseGeminiListModelsOutput(REAL_GEMINI_LIST_MODELS_OUTPUT);
    const gca = await probeGeminiCliQuota(home, {
      env: {},
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });

    expect(gca?.available).toBe(true);
    expect(gca?.logged_in).toBe(true);
    expect(gca?.account_email).toBe("corp@example.com");
    expect(gca?.plan_name).toBe("Gemini Code Assist");
    expect(gca?.tier).toBe("GCA");
    expect(gca?.quota_type).toBe("dynamic_rate_limit");
    expect(gca?.quota_desc).toBe("Gemini Code Assist 独立通道（与 Antigravity 额度独立）");
    expect(gca?.probe_source).toBe("~/.gemini/oauth_creds.json");
    expect(gca?.models).toHaveLength(4);
    expect(gca?.models?.[0]?.model_id).toBe("auto");
  });

  it("probeCapabilities populates real Gemini CLI models via probeGeminiCliModels when no ACP cache exists", async () => {
    const tmp = makeTempDir("memento-gemini-cap-models-");
    const fakeHome = join(tmp, "home");
    const binDir = join(tmp, "bin");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const fakeGemini = join(binDir, process.platform === "win32" ? "gemini.cmd" : "gemini");
    if (process.platform === "win32") {
      writeFileSync(
        fakeGemini,
        "@echo off\r\necho Available Gemini Models:\r\necho auto (Auto)\r\necho gemini-2.5-pro (gemini-2.5-pro)\r\n",
        "utf8",
      );
    } else {
      writeFileSync(
        fakeGemini,
        ["#!/bin/sh", "cat <<'EOF'", REAL_GEMINI_LIST_MODELS_OUTPUT, "EOF"].join("\n"),
        "utf8",
      );
      chmodSync(fakeGemini, 0o755);
    }

    const prevPath = process.env.PATH;
    const sep = process.platform === "win32" ? ";" : ":";
    process.env.PATH = prevPath ? `${binDir}${sep}${prevPath}` : binDir;
    resetExecutionEnvironmentCache();
    try {
      const caps = await probeCapabilities(fakeHome, { force: true });
      const gemini = caps.gemini;
      expect(gemini).toBeDefined();
      const models = gemini?.models as Array<{ id: string; name: string; is_default?: boolean }>;
      expect(Array.isArray(models)).toBe(true);
      expect(models[0]?.is_default).toBe(true);
      expect(models[0]?.id).toBe("");
      expect(models.length).toBeGreaterThan(1);
      expect(models.slice(1).every((m) => m.id.trim().length > 0)).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      resetExecutionEnvironmentCache();
    }
  }, 15_000);
});

describe("Memento-managed Gemini CLI API key sync & runtime injection", () => {
  it("syncLocalGeminiApiKey writes atomically with 0600 perms on POSIX, detects unchanged, and removes cleanly", async () => {
    const home = makeTempDir("memento-gemini-env-");
    const envFile = geminiApiKeyFile(home);

    expect(readSavedGeminiApiKey(home)).toBeUndefined();
    expect(await syncLocalGeminiApiKey(null, home)).toBe("unchanged");

    // Initial write
    expect(await syncLocalGeminiApiKey("AIzaSyManagedKey_1234567890", home)).toBe("updated");
    expect(existsSync(envFile)).toBe(true);
    expect(readFileSync(envFile, "utf8")).toBe("GEMINI_API_KEY=AIzaSyManagedKey_1234567890\n");
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyManagedKey_1234567890");
    if (process.platform !== "win32") {
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
    }

    // Same key -> unchanged
    expect(await syncLocalGeminiApiKey("  AIzaSyManagedKey_1234567890  ", home)).toBe("unchanged");

    // Rotated key -> updated
    expect(await syncLocalGeminiApiKey("AIzaSyRotatedKey_0987654321", home)).toBe("updated");
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyRotatedKey_0987654321");
    if (process.platform !== "win32") {
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
    }

    // Clear -> removed, second clear -> unchanged
    expect(await syncLocalGeminiApiKey("", home)).toBe("removed");
    expect(existsSync(envFile)).toBe(false);
    expect(readSavedGeminiApiKey(home)).toBeUndefined();
    expect(await syncLocalGeminiApiKey(null, home)).toBe("unchanged");
  });

  it("readSavedGeminiApiKey parses GEMINI_API_KEY=..., export/quoted forms, raw single-line keys, and never throws", () => {
    const home = makeTempDir("memento-gemini-parse-");
    const envFile = geminiApiKeyFile(home);
    mkdirSync(join(home, ".memento"), { recursive: true });

    // Quoted export form with comments
    writeFileSync(envFile, '# comment\nexport GEMINI_API_KEY="AIzaSyQuotedKey_111"\n', "utf8");
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyQuotedKey_111");

    // Plain single-line key
    writeFileSync(envFile, "  AIzaSyBareKey_222  \n", "utf8");
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyBareKey_222");

    // Empty / comment-only
    writeFileSync(envFile, "# nothing here\n\n", "utf8");
    expect(readSavedGeminiApiKey(home)).toBeUndefined();

    // Directory in place of file -> graceful undefined, never throws
    rmSync(envFile, { force: true });
    mkdirSync(envFile, { recursive: true });
    expect(readSavedGeminiApiKey(home)).toBeUndefined();
  });

  it("probeGeminiCliQuota picks up Memento-managed key when env vars are absent and preserves explicit env precedence", async () => {
    const home = makeTempDir("memento-gemini-managed-quota-");
    const stubModels = parseGeminiListModelsOutput(REAL_GEMINI_LIST_MODELS_OUTPUT);
    await syncLocalGeminiApiKey("AIzaSyManagedQuotaKey_555", home);

    // Picks up managed key even if stale expired OAuth exists
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      "utf8",
    );
    writeFileSync(join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ expiry_date: Date.now() - 60_000 }), "utf8");

    const managed = await probeGeminiCliQuota(home, {
      env: {},
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });
    expect(managed?.available).toBe(true);
    expect(managed?.logged_in).toBe(true);
    expect(managed?.plan_name).toBe("Gemini API Key");
    expect(managed?.tier).toBe("API");
    expect(managed?.quota_type).toBe("token_payg");
    expect(managed?.quota_desc).toBe("Memento 托管的 AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）");
    expect(managed?.probe_source).toBe("Memento 安全托管密钥");
    expect(managed?.models?.map((m) => m.model_id)).toEqual([
      "auto",
      "gemini-2.5-pro",
      "gemini-3.5-flash",
      "gemini-3.1-flash-lite",
    ]);

    // Explicit env GEMINI_API_KEY still takes precedence
    const explicit = await probeGeminiCliQuota(home, {
      env: { GEMINI_API_KEY: "AIzaSyExplicitEnvKey" },
      binPath: "/usr/local/bin/gemini",
      listModels: async () => stubModels,
    });
    expect(explicit?.available).toBe(true);
    expect(explicit?.probe_source).toBe("GEMINI_API_KEY");
    expect(explicit?.quota_desc).toBe("AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）");
  });

  it("IngestClient.fetchGeminiCliRuntimeKey sends collector token and gracefully returns null on 404 or network error", async () => {
    const config = {
      serverUrl: "https://mem.example.com",
      token: "ct-device-token-123",
      deviceId: "dev-1",
      deviceName: "Mac",
      platform: "Darwin",
      extraWatchDirs: [],
    };

    let capturedUrl = "";
    let capturedToken = "";
    const okClient = new IngestClient(config, () => {}, async (input, init) => {
      capturedUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedToken = headers["X-Collector-Token"] ?? "";
      return new Response(
        JSON.stringify({ configured: true, api_key: "AIzaSyFetchedKey_999", updated_at: "2026-12-28T09:00:00Z" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const fetched = await okClient.fetchGeminiCliRuntimeKey();
    expect(capturedUrl).toBe("https://mem.example.com/api/profile/llm/gemini-cli/runtime");
    expect(capturedToken).toBe("ct-device-token-123");
    expect(fetched).toEqual({
      configured: true,
      api_key: "AIzaSyFetchedKey_999",
      updated_at: "2026-12-28T09:00:00Z",
    });

    // 404 from older server -> null
    const oldServerClient = new IngestClient(config, () => {}, async () => new Response("Not Found", { status: 404 }));
    expect(await oldServerClient.fetchGeminiCliRuntimeKey()).toBeNull();

    // Network failure -> null
    const errClient = new IngestClient(config, () => {}, async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await errClient.fetchGeminiCliRuntimeKey()).toBeNull();
  });

  it("prepareAcpAgentLaunch injects saved GEMINI_API_KEY for gemini when env lacks it without overriding explicit env", async () => {
    const home = makeTempDir("memento-gemini-launch-");
    await syncLocalGeminiApiKey("AIzaSyLaunchKey_777", home);

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const geminiEnv: NodeJS.ProcessEnv = {};
      await prepareAcpAgentLaunch({
        agentExe: "/usr/local/bin/gemini",
        acp: { id: "gemini", label: "Gemini CLI", bins: ["gemini"], args: ["--acp"] },
        workDir: home,
        sessionId: "",
        model: "",
        permissionMode: "full",
        sysAppend: "",
        prompt: "hi",
        env0: geminiEnv,
      });
      expect(geminiEnv.GEMINI_API_KEY).toBe("AIzaSyLaunchKey_777");

      // Does not override existing GOOGLE_API_KEY
      const withGoogleKey: NodeJS.ProcessEnv = { GOOGLE_API_KEY: "AIzaSyExistingGoogleKey" };
      await prepareAcpAgentLaunch({
        agentExe: "/usr/local/bin/gemini",
        acp: { id: "gemini", label: "Gemini CLI", bins: ["gemini"], args: ["--acp"] },
        workDir: home,
        sessionId: "",
        model: "",
        permissionMode: "full",
        sysAppend: "",
        prompt: "hi",
        env0: withGoogleKey,
      });
      expect(withGoogleKey.GEMINI_API_KEY).toBeUndefined();
      expect(withGoogleKey.GOOGLE_API_KEY).toBe("AIzaSyExistingGoogleKey");

      // Does not inject for non-gemini ACP agents
      const otherEnv: NodeJS.ProcessEnv = {};
      await prepareAcpAgentLaunch({
        agentExe: "/usr/local/bin/opencode",
        acp: { id: "opencode", label: "OpenCode", bins: ["opencode"], args: ["acp"] },
        workDir: home,
        sessionId: "",
        model: "",
        permissionMode: "full",
        sysAppend: "",
        prompt: "hi",
        env0: otherEnv,
      });
      expect(otherEnv.GEMINI_API_KEY).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });
});
