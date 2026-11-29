import { describe, expect, it } from "vitest";

import {
  buildRecoveryHandoff,
  classifyAgentFailure,
  extractWorktreeFromEvents,
  findWaitingQuestion,
} from "../src/services/agent-limits";
import { resolveAgentBinary } from "../src/services/orchestrator";
import {
  agentBinary,
  normalizeSteps,
  pickFallbackModel,
  suggestRecoveryCandidates,
  type CapabilitySnapshot,
} from "../src/services/plan-service";
import { resolveDelegationMeta } from "../src/routes/tasks";

describe("AI orchestrator, failure recovery & multi-agent plan enhancements", () => {
  it("classifies all common agent failure modes and waiting approval questions", () => {
    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        error: "You've hit your Opus limit until 5pm",
      }).category,
    ).toBe("usage_limit");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        stderr: "HTTP 401 Unauthorized: please log in again",
      }).category,
    ).toBe("auth_expired");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        error: "Agent CLI executable not found on device: opencode",
      }).category,
    ).toBe("binary_missing");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        error: "SESSION_UNAVAILABLE abc123: session not found",
      }).category,
    ).toBe("session_corrupted");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        error: "设备「Mac mini」当前离线或无法连接。",
      }).category,
    ).toBe("device_offline");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "timeout",
        error: "任务执行超过 600 秒超时",
      }).category,
    ).toBe("timeout");

    expect(
      classifyAgentFailure({
        action: "agent",
        status: "failed",
        stderr: "CONFLICT (content): Merge conflict in apps/web/src/app/ask/page.tsx",
      }).category,
    ).toBe("workspace_conflict");

    const blocked = classifyAgentFailure({
      action: "agent",
      status: "running",
      events: [{ kind: "question", id: "q-1", question: "是否允许运行 rm -rf dist?", options: [{ label: "允许" }, { label: "拒绝" }], status: "waiting" }],
    });
    expect(blocked.category).toBe("approval_blocked");
    expect(blocked.waiting_question?.id).toBe("q-1");
    expect(findWaitingQuestion([{ kind: "question", id: "q-1", question: "ok?", status: "answered" }])).toBeNull();
  });

  it("extracts worktree info and constructs structured Auto-Recovery Handoff context", () => {
    const events = [{ kind: "worktree", status: "created", branch: "memento/task-abcd1234", path: "/tmp/wt/demo", repo: "/repo" }];
    expect(extractWorktreeFromEvents(events)).toEqual({
      status: "created",
      branch: "memento/task-abcd1234",
      path: "/tmp/wt/demo",
      repo: "/repo",
    });

    const handoff = buildRecoveryHandoff(
      {
        id: "task-99",
        action: "agent",
        status: "failed",
        error: "You've hit your Opus limit",
        stderr: "rate limit hit on opus",
        stdout: "Finished refactoring parser.ts",
        payload: { binary: "claude", model: "claude-opus-4-6", prompt: "重构 parser 并补测试" },
        events,
      },
      "改用 Sonnet 继续跑完测试",
    );
    expect(handoff).toContain("Auto-Recovery Handoff");
    expect(handoff).toContain("usage_limit");
    expect(handoff).toContain("memento/task-abcd1234");
    expect(handoff).toContain("Finished refactoring parser.ts");
    expect(handoff).toContain("改用 Sonnet 继续跑完测试");
  });

  it("maps agent binaries properly including antigravity -> agy and custom ACP pass-through", () => {
    expect(resolveAgentBinary("antigravity")).toBe("agy");
    expect(resolveAgentBinary("claude_code")).toBe("claude");
    expect(resolveAgentBinary("opencode")).toBe("opencode");
    expect(resolveAgentBinary("my-custom-acp")).toBe("my-custom-acp");
    expect(agentBinary("antigravity")).toBe("agy");
    expect(agentBinary("gemini")).toBe("gemini");
    expect(agentBinary("my-custom-acp")).toBe("my-custom-acp");
  });

  it("supports all built-in/custom ACP agents in plans and ranks model-downgrade -> agent-switch -> device-switch recovery", () => {
    const snapshot: CapabilitySnapshot = {
      devices: [
        {
          device_id: "mac-1",
          name: "Mac mini",
          platform: "darwin",
          workspace: true,
          running: 0,
          quota_at: null,
          agents: {
            claude: {
              usable: true,
              models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
              model: "claude-opus-4-6",
              out: {},
              limited: [],
              remaining_percent: 35,
            },
            codex: {
              usable: true,
              models: ["gpt-5.3-codex"],
              model: "gpt-5.3-codex",
              out: {},
              limited: [],
              remaining_percent: 88,
            },
            gemini: {
              usable: true,
              models: ["gemini-2.5-pro"],
              model: "gemini-2.5-pro",
              out: {},
              limited: [],
              remaining_percent: null,
            },
            "custom-acp": {
              usable: true,
              models: ["custom-m1"],
              model: "custom-m1",
              out: {},
              limited: [],
              remaining_percent: null,
            },
          },
        },
        {
          device_id: "win-1",
          name: "Windows PC",
          platform: "win32",
          workspace: true,
          running: 0,
          quota_at: null,
          agents: {
            claude: {
              usable: true,
              models: ["claude-sonnet-4-6"],
              model: "claude-sonnet-4-6",
              out: {},
              limited: [],
              remaining_percent: 90,
            },
          },
        },
      ],
      stats: {},
    };

    // normalizeSteps keeps gemini as gemini (not forced to antigravity) and accepts custom-acp
    const steps = normalizeSteps(
      [
        { id: "s1", title: "Gemini 文档分析", prompt: "分析目录", agent: "gemini", device: "Mac mini" },
        { id: "s2", title: "自定义 ACP", prompt: "生成代码", agent: "custom-acp", device: "Mac mini" },
      ],
      snapshot,
      { review: false },
    );
    expect(steps.map((s) => s.agent)).toEqual(["gemini", "custom-acp"]);

    // pickFallbackModel downgrades claude-opus-4-6 -> claude-sonnet-4-6 -> claude-haiku-4-5 -> null
    const claudeInfo = snapshot.devices[0]!.agents.claude!;
    expect(pickFallbackModel(claudeInfo, [], "claude-opus-4-6")).toBe("claude-sonnet-4-6");
    expect(pickFallbackModel(claudeInfo, ["claude-opus-4-6", "claude-sonnet-4-6"], "claude-sonnet-4-6")).toBe("claude-haiku-4-5");
    expect(pickFallbackModel(claudeInfo, ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"], "claude-haiku-4-5")).toBeNull();

    // Recovery candidates rank switch_model first, then same-device switch_agent, then switch_device
    const candidates = suggestRecoveryCandidates(snapshot, {
      failedDeviceId: "mac-1",
      failedAgent: "claude",
      failedModel: "claude-opus-4-6",
      failureCategory: "usage_limit",
      limit: 5,
    });
    expect(candidates[0]).toMatchObject({ strategy: "switch_model", device_id: "mac-1", agent: "claude", model: "claude-sonnet-4-6" });
    expect(candidates.some((c) => c.strategy === "switch_agent" && c.device_id === "mac-1" && c.agent === "codex")).toBe(true);
    expect(candidates.some((c) => c.strategy === "switch_device" && c.device_id === "win-1")).toBe(true);

    // When auth expired on claude, skip switch_model and go straight to switch_agent / switch_device
    const authCandidates = suggestRecoveryCandidates(snapshot, {
      failedDeviceId: "mac-1",
      failedAgent: "claude",
      failedModel: "claude-opus-4-6",
      failureCategory: "auth_expired",
      limit: 5,
    });
    expect(authCandidates.some((c) => c.strategy === "switch_model")).toBe(false);
    expect(authCandidates[0]?.strategy).toBe("switch_agent");
  });

  it("enforces delegation depth ceiling when claimed depth exceeds limit", async () => {
    await expect(
      resolveDelegationMeta({} as never, { id: "u1", role: "user" } as never, {} as never, { delegation_depth: 3 }, 2),
    ).rejects.toThrow(/嵌套委派深度超过上限/);

    const ok = await resolveDelegationMeta({} as never, { id: "u1", role: "user" } as never, {} as never, {}, 2);
    expect(ok).toEqual({});
  });
});
