import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agedClaudeUsage,
  agyCliQuotaModels,
  agyUsageSummary,
  quotaGroups,
  claudePlanTier,
  claudeCredentialAccount,
  claudeCredentialService,
  probeClaudeCodeQuota,
  probeCodexQuota,
  probeAntigravityQuota,
  probeAntigravityCliQuota,
  resetAntigravityCliQuotaState,
  resetQuotaRefreshWaves,
  resetQuotasReportCache,
  usableClaudeAccessToken,
  type AgyQuotaSummaryRaw,
} from "../src/quotas.js";
import { agentLoginHint, usageLimitMessage } from "../src/task-runner.js";
import { parseAgyModels } from "../src/agy-models.js";

describe("Real Agent Quotas", () => {
  it("probes Claude Code real utilization from ~/.claude.json fixture", async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const testDir = await mkdtemp(join(tmpdir(), "memento-claude-quota-"));
    try {
      const claudeJson = {
        oauthAccount: {
          accountUuid: "test-uuid",
          emailAddress: "test@example.com",
          billingType: "apple_subscription",
          displayName: "Test User",
        },
        cachedUsageUtilization: {
          utilization: {
            seven_day: {
              utilization: 97,
              resets_at: new Date(Date.now() + 86400000).toISOString(),
            },
          },
        },
      };
      await writeFile(join(testDir, ".claude.json"), JSON.stringify(claudeJson), "utf8");

      const quota = await probeClaudeCodeQuota(testDir);
      expect(quota.tool).toBe("claude_code");
      expect(quota.name).toBe("Claude Code");
      expect(quota.available).toBe(true);
      expect(quota.logged_in).toBe(true);
      expect(quota.plan_name).toContain("Claude Pro");
      // 真实剩余百分比应反映 7 天滑动窗口 (97% 消耗 -> 3% 剩余)
      expect(typeof quota.remaining_percent).toBe("number");
      expect(quota.remaining_percent).toBe(3);
      expect(quota.remaining_percent).toBeLessThan(100);
      expect(typeof quota.details?.seven_day_utilization).toBe("number");
      expect(quota.details?.seven_day_utilization).toBe(97);
      // Claude Code 自己的别名（它解析成当前版本），不写死任何版本号
      const ids = quota.models?.map((m) => m.model_id) ?? [];
      expect(ids).toEqual(expect.arrayContaining(["best", "opus", "sonnet", "haiku"]));
      expect(ids.some((id) => /\d/.test(id))).toBe(false);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  }, 15000);

  it("probes host Claude Code environment gracefully", async () => {
    const quota = await probeClaudeCodeQuota();
    expect(quota.tool).toBe("claude_code");
    expect(quota.name).toBe("Claude Code");
    if (quota.available) {
      expect(quota.logged_in).toBe(true);
      if (quota.remaining_percent != null) {
        expect(typeof quota.remaining_percent).toBe("number");
        expect(quota.remaining_percent).toBeGreaterThanOrEqual(0);
        expect(quota.remaining_percent).toBeLessThanOrEqual(100);
      }
      expect(quota.models?.some((m) => m.model_id === "opus")).toBe(true);
    }
  }, 15000);

  it("probes Codex real plan and does not fake 100% on free tier", async () => {
    const quota = await probeCodexQuota();
    expect(quota.tool).toBe("codex");
    if (quota.available && quota.details?.is_free_tier) {
      expect(quota.remaining_percent).toBeNull();
      expect(quota.plan_name).toContain("Free");
    }
  });

  it("treats an expired Codex id_token as signed in while a refresh_token can renew it", async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const jwt = (expSecondsFromNow: number) =>
      `h.${Buffer.from(JSON.stringify({ email: "a@example.com", exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })).toString("base64url")}.s`;
    const home = await mkdtemp(join(tmpdir(), "memento-codex-quota-"));
    try {
      await mkdir(join(home, ".codex"));
      const write = (tokens: Record<string, string>) =>
        writeFile(join(home, ".codex", "auth.json"), JSON.stringify({ tokens }), "utf8");

      // Real lifetimes: id_token 1 h, access_token 240 h; the CLI renews both on its next run
      await write({ id_token: jwt(-57 * 3600), access_token: jwt(182 * 3600), refresh_token: "r" });
      let quota = await probeCodexQuota(home);
      expect(quota.available).toBe(true);
      expect(quota.logged_in).toBe(true);

      await write({ id_token: jwt(-3600), access_token: jwt(-3600), refresh_token: "r" });
      expect((await probeCodexQuota(home)).logged_in).toBe(true);

      await write({ id_token: jwt(-3600), access_token: jwt(-3600) });
      quota = await probeCodexQuota(home);
      expect(quota.logged_in).toBe(false);
      expect(quota.error).toContain("codex");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("probes Antigravity live user quotas with real fraction", async () => {
    const quota = await probeAntigravityQuota();
    expect(quota.tool).toBe("antigravity");
    if (quota.available) {
      expect(quota.logged_in).toBe(true);
      expect(typeof quota.remaining_percent).toBe("number");
      expect(quota.remaining_percent).toBeLessThanOrEqual(100);
      expect(quota.remaining_percent).toBeGreaterThanOrEqual(0);
      expect(quota.models?.length).toBeGreaterThan(0);
    }
  }, 20000);
});

describe("agent credentials stay read-only", () => {
  it("never redeems a refresh token or rewrites an agent's stored login", () => {
    // Claude Code and Codex refresh tokens are single use: redeeming one outside the CLI signs it out.
    const src = join(import.meta.dirname, "..", "src");
    for (const name of readdirSync(src).filter((n) => n.endsWith(".ts"))) {
      const text = readFileSync(join(src, name), "utf8");
      expect(text, name).not.toMatch(/add-generic-password|delete-generic-password|oauth\/token|grant_type:\s*["']refresh_token/);
    }
  });

  it("uses a still-valid access token and leaves an expired one to Claude Code", () => {
    const now = Date.UTC(2026, 9, 25, 12);
    const creds = (expiresAt?: number) => ({ claudeAiOauth: { accessToken: "at", refreshToken: "rt", ...(expiresAt ? { expiresAt } : {}) } });
    expect(usableClaudeAccessToken(creds(now + 3_600_000), now)).toBe("at");
    expect(usableClaudeAccessToken(creds(now + 30_000), now)).toBeUndefined();
    expect(usableClaudeAccessToken(creds(now - 1), now)).toBeUndefined();
    expect(usableClaudeAccessToken(creds(), now)).toBe("at");
    expect(usableClaudeAccessToken(undefined, now)).toBeUndefined();
    expect(usableClaudeAccessToken({ claudeAiOauth: {} }, now)).toBeUndefined();
  });

  it("reads the keychain item Claude Code itself uses", () => {
    expect(claudeCredentialService({})).toBe("Claude Code-credentials");
    const dir = "/Users/me/.claude-work";
    const suffix = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    expect(claudeCredentialService({ CLAUDE_CONFIG_DIR: dir })).toBe(`Claude Code-credentials-${suffix}`);
    expect(claudeCredentialService({ CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: "" })).toBe("Claude Code-credentials");
    expect(claudeCredentialAccount({ USER: "haixing" })).toBe("haixing");
    expect(claudeCredentialAccount({ USER: "董 海" })).toBe("claude-code-user");
  });
});

describe("agentLoginHint", () => {
  it("names the device and the command when the agent's login is gone", () => {
    const claude = agentLoginHint("claude", "Failed to authenticate: OAuth session expired and could not be refreshed", "mac-mini");
    expect(claude).toContain("mac-mini");
    expect(claude).toContain("claude auth login");
    expect(agentLoginHint("/opt/homebrew/bin/claude", "Not logged in · Please run /login", "m")).toBeDefined();
    const codex = agentLoginHint(
      "codex",
      "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
      "m",
    );
    expect(codex).toContain("codex login");
  });

  it("stays quiet for other failures and other agents", () => {
    expect(agentLoginHint("claude", "Prompt is too long", "m")).toBeUndefined();
    expect(agentLoginHint("claude", "API Error: 529 overloaded", "m")).toBeUndefined();
    expect(agentLoginHint("codex", "thread not found", "m")).toBeUndefined();
    expect(agentLoginHint("agy", "Please run /login", "m")).toBeUndefined();
  });
});

describe("usageLimitMessage", () => {
  it("reads the quota message Claude Code and Codex end on", () => {
    expect(usageLimitMessage("x\nYou've hit your session limit · resets 11:40am (Asia/Shanghai)\n")).toBe(
      "You've hit your session limit · resets 11:40am (Asia/Shanghai)",
    );
    expect(usageLimitMessage("You’ve hit your weekly limit · resets Nov 3")).toBe("You’ve hit your weekly limit · resets Nov 3");
    expect(usageLimitMessage("Claude AI usage limit reached|1761710400")).toBe("usage limit reached|1761710400");
    // The commonest one has a hyphen in its name (2026-12-03/04: five runs ended on it unrecognised)
    expect(usageLimitMessage("You've hit your 5-hour limit · resets 1am (Asia/Shanghai)\nYou've hit your 5-hour limit · resets 1am (Asia/Shanghai)\n")).toBe(
      "You've hit your 5-hour limit · resets 1am (Asia/Shanghai)",
    );
  });

  it("stays quiet for other failures", () => {
    expect(usageLimitMessage("API Error: 529 overloaded")).toBeUndefined();
    // Antigravity's quota is per model and another one goes on (agy-models.ts)
    expect(usageLimitMessage("Individual quota reached. Resets in 58h12m23s.")).toBeUndefined();
    expect(usageLimitMessage("Prompt is too long")).toBeUndefined();
    expect(usageLimitMessage("")).toBeUndefined();
  });
});

describe("quota reads that stay readable", () => {
  it("names the Claude plan, not its rate tier", () => {
    expect(claudePlanTier("pro", "default_claude_ai")).toBe("PRO");
    expect(claudePlanTier(undefined, "default_claude_ai")).toBe("PRO");
    expect(claudePlanTier(undefined, "default_claude_max_5x")).toBe("MAX 5X");
    expect(claudePlanTier("max", "default_claude_max_20x")).toBe("MAX");
  });

  it("starts a remembered usage window over once its reset time has passed", () => {
    const now = Date.UTC(2026, 10, 13, 12);
    const usage = {
      five_hour: { utilization: 80, resets_at: new Date(now - 1000).toISOString() },
      seven_day: { utilization: 60, resets_at: new Date(now + 86_400_000).toISOString() },
    };
    const aged = agedClaudeUsage(usage, now);
    expect(aged.five_hour).toEqual({ utilization: 0, resets_at: null });
    expect(aged.seven_day?.utilization).toBe(60);
  });

  it("gives every model the agy CLI offers the quota it really draws on", () => {
    const list = parseAgyModels(
      "Fetching available models...\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n",
    );
    expect(list.map((m) => m.id)).toEqual(["gemini-4-argon-medium", "gemini-3.8-flash-high", "claude-opus-5-5-low", "gpt-oss-120b-medium"]);
    const { models, defaultId, groups } = agyCliQuotaModels({
      list,
      available: { tieredModelIds: { flashLite: ["gemini-3.5-flash-lite"], flash: ["gemini-3.8-flash-tiered"], pro: ["gemini-3.8-flash-tiered"] }, models: {} },
      quota: {
        buckets: [
          { modelId: "gemini-3.8-flash-tiered", remainingFraction: 0.95419294, resetTime: "2026-11-14T07:42:00Z" },
          { modelId: "claude-opus-5-5-low", remainingFraction: 1, resetTime: "2026-11-14T08:05:56Z" },
          { modelId: "gpt-oss-120b-medium", remainingFraction: 1, resetTime: "2026-11-14T08:05:56Z" },
        ],
      },
      now: Date.parse("2026-11-14T06:00:00Z"),
      summary: {
        groups: [
          {
            displayName: "Claude and GPT models",
            description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
            buckets: [
              { window: "weekly", resetTime: "2026-11-18T15:33:47Z", remainingFraction: 0.42 },
              { window: "5h", resetTime: "2026-11-14T08:05:56Z", remainingFraction: 1 },
            ],
          },
        ],
      },
    });
    expect(defaultId).toBe("gemini-4-argon-medium");
    const pct = Object.fromEntries(models.map((m) => [m.model_id, m.remaining_percent]));
    // The 3.8 Flash levels are on the tier's Flash pool; Claude and GPT on their weekly limit, not the 5-hour one;
    // Gemini 4's own quota isn't reported anywhere, so it doesn't borrow the Flash pool's
    expect(pct).toEqual({ "gemini-4-argon-medium": null, "gemini-3.8-flash-high": 95.4, "claude-opus-5-5-low": 42, "gpt-oss-120b-medium": 42 });
    expect(models.find((m) => m.model_id === "claude-opus-5-5-low")!.reset_time).toBe("2026-11-18T15:33:47Z");
    expect(groups[0]!.buckets.map((b) => b.label)).toEqual(["周额度", "5 小时额度"]);
  });
  it("reads the Gemini models' and Gemini 4 Argon's weekly limits from the CLI's /usage (the quota API only has Claude and GPT)", () => {
    // `agy -p /usage --output-format json` on vps3, 2026-11-19
    const stdout = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t31%\t2026-11-25T08:05:57Z\n",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.3064723610877991, reset_time: "2026-11-25T08:05:57Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.18200726807117462, reset_time: "2026-11-19T11:03:59Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.49340400099754333, reset_time: "2026-11-25T08:53:47Z" },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-11-19T15:46:13Z" },
              ],
            },
            {
              name: "Gemini 4 Argon",
              description: "For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.",
              buckets: [{ id: "gemini-argon-wtu-weekly", name: "Gemini 4 Argon Weekly Limit", window: "weekly", remaining_fraction: 0.0024844000581651926, reset_time: "2026-11-25T08:57:52Z" }],
            },
          ],
        },
      },
    });
    const summary = agyUsageSummary(`Fetching...\n${stdout}\n`);
    expect(agyUsageSummary("Error: not signed in")).toBeUndefined();
    const list = parseAgyModels(
      "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-pro-orchestrator-g1-pro\tOrchestrator (Argon)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n",
    );
    const { models, groups } = agyCliQuotaModels({ list, available: { models: {} }, quota: { buckets: [] }, summary, now: Date.parse("2026-11-19T10:45:00Z") });
    const byId = Object.fromEntries(models.map((m) => [m.model_id, m]));
    // The Gemini group's tighter limit (the 5-hour one here), Argon its own weekly one, Claude its group's weekly one
    for (const id of ["gemini-4-neon-high", "gemini-4-hydrogen-low", "gemini-pro-orchestrator-neon", "gemini-3.8-flash-high"]) {
      expect(byId[id]!.remaining_percent).toBe(18.2);
      expect(byId[id]!.status_text).toBe("18.2% 剩余（5 小时额度）");
    }
    expect(byId["gemini-4-argon-medium"]!).toMatchObject({ remaining_percent: 0.2, reset_time: "2026-11-25T08:57:52Z", status_text: "0.2% 剩余（周额度）" });
    expect(byId["claude-opus-5-5-low"]!.remaining_percent).toBe(49.3);
    // Nothing says which limit it draws on
    expect(byId["gemini-pro-orchestrator-g1-pro"]!.remaining_percent).toBeNull();
    expect(groups).toEqual([
      { name: "Gemini 模型", buckets: [{ label: "周额度", remaining_percent: 30.6, reset_time: "2026-11-25T08:05:57Z" }, { label: "5 小时额度", remaining_percent: 18.2, reset_time: "2026-11-19T11:03:59Z" }] },
      { name: "Claude 和 GPT 模型", buckets: [{ label: "周额度", remaining_percent: 49.3, reset_time: "2026-11-25T08:53:47Z" }, { label: "5 小时额度", remaining_percent: 100, reset_time: "2026-11-19T15:46:13Z" }] },
      { name: "Gemini 4 Argon", buckets: [{ label: "周额度", remaining_percent: 0.2, reset_time: "2026-11-25T08:57:52Z" }] },
    ]);
    // A limit past its reset time is full again; a spent one (no remainingFraction in proto3 JSON) is at 0
    const later = quotaGroups(
      { groups: [{ displayName: "Gemini 4 Argon", description: "", buckets: [{ window: "weekly", resetTime: "2026-11-25T08:57:52Z" }] }, ...(summary?.groups ?? [])] },
      Date.parse("2026-11-19T12:00:00Z"),
    );
    expect(later[0]!.buckets).toEqual([{ fraction: 0, reset: "2026-11-25T08:57:52Z", label: "周额度" }]);
    expect(later[1]!.buckets[1]).toEqual({ fraction: 1, reset: undefined, label: "5 小时额度" });
  });

  it("reads Antigravity quotas via official agy CLI /usage even without an on-disk OAuth token file (macOS/Windows keychain)", async () => {
    const usage = agyUsageSummary(
      JSON.stringify({
        conversation_id: "",
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                description: "Models within this group: Gemini 4 Neon, Gemini 4 Argon, Gemini 3.8 Flash",
                buckets: [
                  { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.94, reset_time: "2099-11-28T09:22:08Z" },
                  { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.858, reset_time: "2099-11-21T19:22:08Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                description: "Models within this group: Claude Opus 5.5, GPT-OSS 120B",
                buckets: [
                  { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.5, reset_time: "2099-11-28T15:47:32Z" },
                  { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0, reset_time: "2099-11-21T20:47:32Z" },
                ],
              },
            ],
          },
        },
      }),
    );
    const models = parseAgyModels(
      "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
    );
    const homeOk = mkdtempSync(join(tmpdir(), "memento-agy-cli-ok-"));
    const homeMissing = mkdtempSync(join(tmpdir(), "memento-agy-cli-miss-"));
    try {
      const quota = await probeAntigravityCliQuota(homeOk, {
        deps: {
          readAccessToken: async () => undefined,
          readUsage: async () => usage,
          readModels: async () => models,
        },
      });
      expect(quota).toBeDefined();
      expect(quota!.available).toBe(true);
      expect(quota!.logged_in).toBe(true);
      expect(quota!.probe_source).toBe("官方 agy CLI");
      expect(quota!.remaining_percent).toBe(85.8);
      expect(quota!.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(85.8);
      expect(quota!.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(0);
      expect((quota!.details?.quota_groups as unknown[])?.length).toBe(2);

      // Returns undefined when neither token file nor agy /usage is available
      const missing = await probeAntigravityCliQuota(homeMissing, {
        deps: {
          readAccessToken: async () => undefined,
          readUsage: async () => undefined,
          readModels: async () => undefined,
        },
      });
      expect(missing).toBeUndefined();
    } finally {
      rmSync(homeOk, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(homeMissing, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("Antigravity CLI quota cache TTL, force refresh, and CloudCode freshness", () => {
  const dirs: string[] = [];

  function tempHome(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  function makeSummary(claudeFraction: number, geminiFraction?: number, claudeDisplay = "Claude and GPT models"): AgyQuotaSummaryRaw {
    const groups: NonNullable<AgyQuotaSummaryRaw["groups"]> = [
      {
        displayName: claudeDisplay,
        description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
        buckets: [{ window: "weekly", remainingFraction: claudeFraction, resetTime: "2099-01-01T00:00:00Z" }],
      },
    ];
    if (geminiFraction !== undefined) {
      groups.push({
        displayName: "Gemini Models",
        description: "Models within this group: Gemini 4 Neon, Gemini 3.8 Flash",
        buckets: [{ window: "5h", remainingFraction: geminiFraction, resetTime: "2099-01-01T00:00:00Z" }],
      });
    }
    return { groups };
  }

  function readDiskCache(home: string): { updated_at: number; usage: AgyQuotaSummaryRaw } {
    return JSON.parse(readFileSync(join(home, ".memento", "antigravity-cli-quota.json"), "utf8")) as {
      updated_at: number;
      usage: AgyQuotaSummaryRaw;
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    resetQuotaRefreshWaves();
    resetQuotasReportCache();
    resetAntigravityCliQuotaState();
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("enforces 60s TTL, triggers non-blocking background refresh with onRefreshed when expired, never overwrites fresh CloudCode summary, and never re-stamps stale disk cache", async () => {
    const home = tempHome("memento-agy-ttl-");
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const models = [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ];
    let cloudcodeClaudeFraction = 0.9;
    let readUsageCalls = 0;
    const readUsageForceArgs: Array<boolean | undefined> = [];
    let pendingResolve: ((v: AgyQuotaSummaryRaw) => void) | undefined;

    const deps = {
      readAccessToken: async () => ({ token: "agy-tok", email: "user@example.com", models }),
      fetchCloudcode: async (method: string) => {
        if (method === "loadCodeAssist") return { paidTier: { id: "pro", name: "Google AI Pro" } };
        if (method === "fetchAvailableModels") return { defaultAgentModelId: "gemini-4-neon-high", models: {} };
        if (method === "retrieveUserQuota") return { buckets: [] };
        if (method === "retrieveUserQuotaSummary") return makeSummary(cloudcodeClaudeFraction);
        return undefined;
      },
      readUsage: async (_h: string, f?: boolean) => {
        readUsageCalls++;
        readUsageForceArgs.push(f);
        if (readUsageCalls === 1) return makeSummary(0.9, 0.8);
        return new Promise<AgyQuotaSummaryRaw>((resolve) => {
          pendingResolve = resolve;
        });
      },
      readModels: async () => models,
    };

    // 1) Initial blocking call populates memory + disk cache at t0
    const r1 = await probeAntigravityCliQuota(home, { deps });
    expect(r1?.available).toBe(true);
    expect(readUsageCalls).toBe(1);
    expect(r1?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(90);
    expect(r1?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(80);
    expect(readDiskCache(home).updated_at).toBe(1_700_000_000_000);

    // 2) Within 60s TTL (t0 + 30s): reuses cached usage without invoking readUsage,
    //    prefers fresh CloudCode summary (35%) over cached usage (90%), and does NOT re-stamp disk cache.
    now += 30_000;
    cloudcodeClaudeFraction = 0.35;
    const r2 = await probeAntigravityCliQuota(home, { nonBlocking: true, deps });
    expect(readUsageCalls).toBe(1);
    expect(r2?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(35);
    expect(r2?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(80);
    expect(readDiskCache(home).updated_at).toBe(1_700_000_000_000);

    // 3) Past 60s TTL (t0 + 65s): nonBlocking returns immediately with fresh CloudCode summary (25%),
    //    does NOT re-stamp stale disk cache, and triggers background readUsage(home, true) + onRefreshed.
    now += 35_000;
    cloudcodeClaudeFraction = 0.25;
    let refreshedCount = 0;
    const r3 = await probeAntigravityCliQuota(home, {
      nonBlocking: true,
      onRefreshed: () => {
        refreshedCount++;
      },
      deps,
    });
    expect(r3?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(25);
    expect(readUsageCalls).toBe(2);
    expect(readUsageForceArgs[1]).toBe(true);
    expect(refreshedCount).toBe(0);
    expect(readDiskCache(home).updated_at).toBe(1_700_000_000_000);
    expect(pendingResolve).toBeDefined();

    // Complete background refresh -> updates memory + disk cache and notifies onRefreshed
    now += 1_000;
    pendingResolve!(makeSummary(0.25, 0.45));
    for (let i = 0; i < 50 && refreshedCount === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(refreshedCount).toBe(1);
    expect(readDiskCache(home).updated_at).toBe(now);

    // 4) Next non-blocking call sees freshly cached Gemini 45% without re-running readUsage
    const r4 = await probeAntigravityCliQuota(home, { nonBlocking: true, deps });
    expect(readUsageCalls).toBe(2);
    expect(r4?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(45);
    expect(r4?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(25);
  });

  it("bypasses fresh < 60s cache on force: true in both non-blocking (background + onRefreshed) and blocking modes", async () => {
    const home = tempHome("memento-agy-force-");
    let now = 1_700_001_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const models = [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ];
    let readUsageCalls = 0;
    const forceFlags: Array<boolean | undefined> = [];
    let releaseBg: ((v: AgyQuotaSummaryRaw) => void) | undefined;

    const deps = {
      readAccessToken: async () => ({ token: "agy-tok", email: "user@example.com", models }),
      fetchCloudcode: async (method: string) => {
        if (method === "loadCodeAssist") return { paidTier: { id: "pro", name: "Google AI Pro" } };
        if (method === "fetchAvailableModels") return { defaultAgentModelId: "gemini-4-neon-high", models: {} };
        if (method === "retrieveUserQuota") return { buckets: [] };
        if (method === "retrieveUserQuotaSummary") return makeSummary(0.4);
        return undefined;
      },
      readUsage: async (_h: string, f?: boolean) => {
        readUsageCalls++;
        forceFlags.push(f);
        if (readUsageCalls === 1) return makeSummary(0.88, 0.88);
        if (readUsageCalls === 2) {
          return new Promise<AgyQuotaSummaryRaw>((resolve) => {
            releaseBg = resolve;
          });
        }
        return makeSummary(0.12, 0.12);
      },
      readModels: async () => models,
    };

    // Seed fresh cache at t0
    await probeAntigravityCliQuota(home, { deps });
    expect(readUsageCalls).toBe(1);
    const t0Disk = readDiskCache(home).updated_at;

    // 5s later (well within 60s TTL): force + nonBlocking triggers background readUsage(home, true)
    now += 5_000;
    let refreshed = 0;
    const rForceNb = await probeAntigravityCliQuota(home, {
      force: true,
      nonBlocking: true,
      onRefreshed: () => {
        refreshed++;
      },
      deps,
    });
    // Immediate return prefers fresh CloudCode summary (40%) over cached usage (88%) and does NOT re-stamp disk cache
    expect(rForceNb?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(40);
    expect(readUsageCalls).toBe(2);
    expect(forceFlags[1]).toBe(true);
    expect(readDiskCache(home).updated_at).toBe(t0Disk);
    expect(refreshed).toBe(0);

    // Resolve background force refresh -> notifies onRefreshed and updates disk cache
    now += 1_000;
    releaseBg!(makeSummary(0.4, 0.33));
    for (let i = 0; i < 50 && refreshed === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(refreshed).toBe(1);
    expect(readDiskCache(home).updated_at).toBe(now);

    // Blocking force: true awaits readUsage(home, true) directly and returns fresh 12%
    now += 2_000;
    const rForceBlocking = await probeAntigravityCliQuota(home, { force: true, nonBlocking: false, deps });
    expect(readUsageCalls).toBe(3);
    expect(forceFlags[2]).toBe(true);
    expect(rForceBlocking?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(12);
    expect(rForceBlocking?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(12);
  });

  it("never lets stale cached usage overwrite fresh CloudCode summary groups (even with different displayName casing)", async () => {
    const home = tempHome("memento-agy-fresh-cc-");
    let now = 1_700_002_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const models = [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ];
    let cloudSummary: AgyQuotaSummaryRaw | undefined = undefined;
    let readUsageCalls = 0;

    const deps = {
      readAccessToken: async () => ({ token: "agy-tok", email: "user@example.com", models }),
      fetchCloudcode: async (method: string) => {
        if (method === "loadCodeAssist") return { paidTier: { id: "pro", name: "Google AI Pro" } };
        if (method === "fetchAvailableModels") return { defaultAgentModelId: "gemini-4-neon-high", models: {} };
        if (method === "retrieveUserQuota") return { buckets: [] };
        if (method === "retrieveUserQuotaSummary") return cloudSummary;
        return undefined;
      },
      readUsage: async () => {
        readUsageCalls++;
        return makeSummary(0.95, 0.92, "Claude and GPT Models");
      },
      readModels: async () => models,
    };

    // Call 1 seeds agyUsageCache with 95% Claude / 92% Gemini
    const r1 = await probeAntigravityCliQuota(home, { deps });
    expect(readUsageCalls).toBe(1);
    expect(r1?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(95);
    expect(r1?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(92);
    const initialDiskTs = readDiskCache(home).updated_at;

    // Call 2 (10s later, blocking, !force): reuses cached usage, while CloudCode returns fresh 15% Claude & 20% Gemini
    now += 10_000;
    cloudSummary = makeSummary(0.15, 0.2, "Claude and GPT models");
    const r2 = await probeAntigravityCliQuota(home, { deps });
    expect(readUsageCalls).toBe(1);
    expect(r2?.models?.find((m) => m.model_id === "claude-opus-5-5-high")?.remaining_percent).toBe(15);
    expect(r2?.models?.find((m) => m.model_id === "gemini-4-neon-high")?.remaining_percent).toBe(20);
    expect((r2?.details?.quota_groups as unknown[])?.length).toBe(2);
    expect(readDiskCache(home).updated_at).toBe(initialDiskTs);
  });
});
