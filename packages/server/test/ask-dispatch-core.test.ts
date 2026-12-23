import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { invalidateUserCache } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { askConversations, deviceTasks, documents, machines, tools, users } from "../src/db/pulled/schema";
import { markUsageLimit, usageLimitMessage } from "../src/services/agent-limits";
import { askRuns, type AskRun } from "../src/services/ask-runs";
import {
  getOrCreateConversation,
  inferConversationConfig,
  reconcileSessionDevice,
} from "../src/services/ask-store";
import { directAgentStream, nextSession } from "../src/services/ask-stream";
import * as askStream from "../src/services/ask-stream";
import * as deviceDispatch from "../src/services/device-dispatch";
import { syncConversation, syncNativeSessionTitle } from "../src/services/session-timeline";
import {
  clearDeviceReportsForTests,
  getDeviceEnvironmentSummary,
  setDeviceCapabilities,
} from "../src/services/device-reports";
import { ORPHAN_STOPPED, runOnDevice, stopOrphanedAgentTasks } from "../src/services/orchestrator";
import * as sessionCompactor from "../src/services/session-compactor";
import { wsManager } from "../src/services/ws-manager";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_provider_precheck.py, test_ask_routes.py, test_ask_cascade.py,
// test_agent_limits.py, test_resume_compact_default.py, and test_device_env_fingerprint.py.

const LIMIT_TEXT = "You've hit your session limit · resets 11:40am (Asia/Shanghai)";

describe("ask cascade, agent limits, and device env fingerprint (pure)", () => {
  afterEach(() => {
    clearDeviceReportsForTests();
  });

  it("inferConversationConfig preserves explicit empty choices and AI mode", () => {
    const dispatched = { name: "run_on_device", args: { action: "agent", binary: "claude", session_id: "s1", project_id: "p1" } };

    // An answer saved as ai is not misread as the agent it dispatched
    const cfgAi = inferConversationConfig({
      config: { execution_mode: "ai" },
      turns: [{ role: "assistant", content: "a", execution_mode: "ai", toolCalls: [dispatched] }],
    });
    expect(cfgAi.execution_mode).toBe("ai");

    // Legacy answers without execution_mode still infer from their calls
    const cfgLegacy = inferConversationConfig({
      config: { execution_mode: "ai" },
      turns: [{ role: "assistant", content: "a", toolCalls: [dispatched] }],
    });
    expect(cfgLegacy.execution_mode).toBe("claude");

    // Latest recorded mode wins (ai after claude stays ai)
    const cfgMixed = inferConversationConfig({
      config: { execution_mode: "ai" },
      turns: [
        { role: "assistant", content: "a", execution_mode: "claude", toolCalls: [dispatched] },
        { role: "assistant", content: "b", execution_mode: "ai", toolCalls: [dispatched] },
      ],
    });
    expect(cfgMixed.execution_mode).toBe("ai");

    // Cleared session_id / project_id stay "" even when older turns had agent_session_id or toolCalls
    const cfgCleared = inferConversationConfig({
      config: { execution_mode: "claude", session_id: "", project_id: "" },
      turns: [
        { role: "assistant", content: "完成", agent_session_id: "old-agent-sid", toolCalls: [dispatched] },
      ],
    });
    expect(cfgCleared.session_id).toBe("");
    expect(cfgCleared.project_id).toBe("");

    // Unset session_id / project_id are filled in from turns
    const cfgUnset = inferConversationConfig({
      config: { execution_mode: "claude" },
      turns: [{ role: "assistant", content: "完成", toolCalls: [dispatched] }],
    });
    expect(cfgUnset.session_id).toBe("s1");
    expect(cfgUnset.project_id).toBe("p1");
  });

  it("usageLimitMessage and markUsageLimit detect quota exhaustion without misclassifying 503/529", () => {
    expect(usageLimitMessage({ action: "agent", error: "API Error: 529 overloaded" })).toBeNull();
    // Older devices sent Claude's 5-hour limit (hyphen in its name) as the plain error, often twice
    expect(
      usageLimitMessage({ action: "agent", status: "failed", error: "You've hit your 5-hour limit · resets 6:20pm (Asia/Shanghai)\nYou've hit your 5-hour limit · resets 6:20pm (Asia/Shanghai)" }),
    ).toBe("You've hit your 5-hour limit · resets 6:20pm (Asia/Shanghai)");
    expect(usageLimitMessage({ action: "agent", error: "RESOURCE_EXHAUSTED (code 503): No capacity available" })).toBeNull();
    expect(usageLimitMessage(null)).toBeNull();

    const r = markUsageLimit({ action: "agent", status: "still_running", error: `x ${LIMIT_TEXT}` });
    expect([r.status, r.error_type, r.error]).toEqual(["failed", "usage_limit", LIMIT_TEXT]);

    const ok = { action: "agent", status: "succeeded", stdout: "done" };
    expect(markUsageLimit({ ...ok })).toEqual(ok);
  });

  it("nextSession preserves reported sessions on failure, forgets expired ones, and falls back properly", () => {
    expect(nextSession({ status: "failed", session_id: "new" }, "old", null)).toBe("new");
    expect(nextSession({ status: "succeeded", session_id: "s" }, null, null)).toBe("s");

    const gone = { status: "failed", error: "No conversation found with session ID: old", session_id: "old" };
    expect(nextSession(gone, "old", null)).toBe("");
    expect(nextSession({ status: "failed", stderr: "session not found" }, null, "old")).toBe("");
    expect(nextSession({ ...gone, session_id: "fresh" }, "old", null)).toBe("fresh");
    expect(nextSession({ status: "failed", error: "boom" }, "old", null)).toBeNull();
    expect(nextSession({ status: "succeeded" }, null, "orig")).toBe("orig");
    expect(nextSession(null, null, null)).toBeNull();
  });

  it("getDeviceEnvironmentSummary returns null for non-concrete devices and returns concrete device profiles", () => {
    setDeviceCapabilities(["tok-fp-vps", "fp-vps (Linux)", "mid-fp-vps"], {
      environment: { platform: "linux", arch: "arm64", shell: "/bin/bash", username: "opc" },
    });
    setDeviceCapabilities(["tok-fp-mac", "fp-mac.local (Darwin)", "mid-fp-mac"], {
      environment: { platform: "darwin", arch: "arm64", shell: "/bin/zsh", username: "fp-mac-user" },
    });
    for (const dev of [null, "", "auto", "ask_only", "all"]) {
      expect(getDeviceEnvironmentSummary(dev)).toBeNull();
    }
    expect(getDeviceEnvironmentSummary("fp-mac.local (Darwin)")).toContain("darwin (arm64)");
    expect(getDeviceEnvironmentSummary("tok-fp-vps")).toContain("linux (arm64)");
  });
});

describe.skipIf(!TEST_DB)("ask precheck, routes, cascade, resume/compact, and env fingerprint (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let macId: string;
  let pcId: string;
  const deps = () => ({ settings: ctx.settings, db: ctx.db, redis: () => null });

  beforeAll(async () => {
    ctx = await setupApp({
      MEMENTO_AI_API_KEY: "",
      MEMENTO_AI_FALLBACK_API_KEY: "",
      MEMENTO_AI_PROVIDERS: "",
      MEMENTO_REMOTE_EXEC: "1",
    });
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values([
      { id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 },
      { id: "codex", displayName: "Codex", totalFiles: 0, totalSizeBytes: 0 },
      { id: "antigravity", displayName: "Antigravity", totalFiles: 0, totalSizeBytes: 0 },
    ]);
    const [mac] = await ctx.db
      .insert(machines)
      .values({ id: crypto.randomUUID(), name: "mini.local (Darwin)", collectorTokenHash: "tok-mini", userId: user.id })
      .returning();
    const [pc] = await ctx.db
      .insert(machines)
      .values({ id: crypto.randomUUID(), name: "pc-win (Windows)", collectorTokenHash: "tok-pc", userId: user.id })
      .returning();
    macId = mac!.id;
    pcId = pc!.id;
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearDeviceReportsForTests();
  });

  it("POST /api/ask pre-checks AI provider: 503 when none or disabled, passes when user enables custom model", async () => {
    // 1) No system key and no user model -> 503
    const r1 = await ctx.app.request("/api/ask", json({ question: "今天做了什么", execution_mode: "ai" }, auth));
    expect(r1.status).toBe(503);

    // 2) Saved but disabled user model -> still 503
    await ctx.db
      .update(users)
      .set({ llmSettings: { custom_enabled: false, base_url: "https://llm.example/v1", model: "m", api_key: "k" } })
      .where(eq(users.id, user.id));
    invalidateUserCache(user.id);
    const r2 = await ctx.app.request("/api/ask", json({ question: "今天做了什么", execution_mode: "ai" }, auth));
    expect(r2.status).toBe(503);

    // 3) Enabled user model -> passes precheck and reaches runResponse
    await ctx.db
      .update(users)
      .set({ llmSettings: { custom_enabled: true, base_url: "https://llm.example/v1", model: "m", api_key: "k" } })
      .where(eq(users.id, user.id));
    invalidateUserCache(user.id);
    vi.spyOn(askRuns, "start").mockResolvedValue({
      stream: async function* () {
        yield 'data: {"type":"done"}\n\n';
      },
    } as unknown as AskRun);
    const r3 = await ctx.app.request("/api/ask", json({ question: "今天做了什么", execution_mode: "ai" }, auth));
    expect(r3.status).toBe(200);

    await ctx.db.update(users).set({ llmSettings: {} }).where(eq(users.id, user.id));
    invalidateUserCache(user.id);
  });

  it("GET /api/ask/conversations/recent-active wins over :conv_id and returns active run summary without DB turns", async () => {
    vi.spyOn(askRuns, "listForUser").mockResolvedValueOnce([]);
    const idle = await ctx.app.request("/api/ask/conversations/recent-active", { headers: auth });
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ id: null, active_run: false });

    vi.spyOn(askRuns, "listForUser").mockResolvedValueOnce([
      {
        conversation_id: "c-1",
        title: "项目时间线",
        question: "q",
        images: [],
        execution_mode: "claude",
        model: null,
        device_name: "Mac mini",
        started_at: 1,
        finished_at: null,
        elapsed_seconds: 1,
        done: false,
        cancelled: false,
        failed: false,
        current_step: "thinking",
        step_type: "thinking",
        tool_name: null,
        step_count: 1,
        events: 1,
      },
    ]);
    const busy = await ctx.app.request("/api/ask/conversations/recent-active", { headers: auth });
    expect(busy.status).toBe(200);
    expect(await busy.json()).toEqual({
      id: "c-1",
      title: "项目时间线",
      device_id: "Mac mini",
      execution_mode: "claude",
      active_run: true,
    });
  });

  it("new conversation without conversation_id is never hijacked by an existing session_id", async () => {
    const existing = await getOrCreateConversation(ctx.db, user, {
      title: "旧对话",
      config: { execution_mode: "claude", session_id: "stale_session_123" },
    });
    const fresh = await getOrCreateConversation(ctx.db, user, {
      title: "你好，这是新对话",
      config: { execution_mode: "claude", session_id: "stale_session_123" },
    });
    expect(fresh.id).not.toBe(existing.id);
  });

  it("reconcileSessionDevice drops mismatched tool, routes auto to holder, and respects allowCrossDevice", async () => {
    await ctx.db.insert(documents).values([
      {
        id: crypto.randomUUID(),
        toolId: "antigravity",
        machineId: pcId,
        relativePath: "agy/s-agy.json",
        category: "conversation",
        contentType: "json",
        contentHash: "h1",
        fileSizeBytes: 10,
        metadata: { cascade_id: "sess-agy" },
        visibility: "private",
        needsReview: false,
        embeddingStatus: "pending",
        embeddingAttempts: 0,
        knowledgeStatus: "pending",
        knowledgeAttempts: 0,
      },
      {
        id: crypto.randomUUID(),
        toolId: "claude_code",
        machineId: pcId,
        relativePath: "cc/s-cc.jsonl",
        category: "conversation",
        contentType: "jsonl",
        contentHash: "h2",
        fileSizeBytes: 10,
        metadata: { session_id: "sess-cc-pc" },
        visibility: "private",
        needsReview: false,
        embeddingStatus: "pending",
        embeddingAttempts: 0,
        knowledgeStatus: "pending",
        knowledgeAttempts: 0,
      },
    ]);
    // Wrong tool (antigravity session in claude mode) -> dropped
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "tok-pc", "sess-agy")).toEqual([null, "tok-pc"]);
    // Same device -> kept
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "tok-pc", "sess-cc-pc")).toEqual(["sess-cc-pc", "tok-pc"]);
    // Another device with allowCrossDevice=false -> dropped; allowCrossDevice=true -> kept for carry/compact
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "tok-mini", "sess-cc-pc")).toEqual([null, "tok-mini"]);
    expect(
      await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "tok-mini", "sess-cc-pc", { allowCrossDevice: true }),
    ).toEqual(["sess-cc-pc", "tok-mini"]);
    // Auto routes to session holder
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "auto", "sess-cc-pc")).toEqual(["sess-cc-pc", "tok-pc"]);
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", null, "sess-cc-pc")).toEqual(["sess-cc-pc", "tok-pc"]);
    // Unsynced session left alone
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "tok-mini", "unsynced-sid")).toEqual(["unsynced-sid", "tok-mini"]);
  });

  it("POST /api/ask respects cleared choices (\"\"), falls back when omitted, and shell never resumes a session", async () => {
    const convId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "cascade-test",
      deviceId: "tok-mini",
      cwd: "/old",
      config: { execution_mode: "claude", session_id: "old-sess", project_id: "old-proj", cwd: "/old" },
      turns: [],
    });

    const captured: Array<Record<string, unknown>> = [];
    vi.spyOn(askStream, "directAgentStream").mockImplementation(async function* (_d, _u, opts) {
      captured.push(opts as unknown as Record<string, unknown>);
      yield 'data: {"type":"done"}\n\n';
    });
    vi.spyOn(askRuns, "start").mockImplementation(async (d, _c, u, _q, factory) => {
      const gen = factory(d, u, new AbortController().signal);
      for await (const _ of gen) {
        /* drain */
      }
      return {
        stream: async function* () {
          yield 'data: {"type":"done"}\n\n';
        },
      } as unknown as AskRun;
    });

    // 1) Explicit "" clears session_id, project_id, cwd (does NOT fall back)
    const r1 = await ctx.app.request(
      "/api/ask",
      json({ question: "继续", conversation_id: convId, execution_mode: "claude", device_id: "tok-mini", session_id: "", project_id: "", cwd: "" }, auth),
    );
    expect(r1.status).toBe(200);
    expect([captured[0]?.sessionId, captured[0]?.projectId, captured[0]?.cwd]).toEqual([null, null, null]);

    // Restore saved config for next check
    await ctx.db
      .update(askConversations)
      .set({ cwd: "/old", config: { execution_mode: "claude", session_id: "old-sess", project_id: "old-proj", cwd: "/old" } })
      .where(eq(askConversations.id, convId));

    // 2) Omitted fields fall back to conversation's saved values
    const r2 = await ctx.app.request(
      "/api/ask",
      json({ question: "继续", conversation_id: convId, execution_mode: "claude", device_id: "tok-mini" }, auth),
    );
    expect(r2.status).toBe(200);
    expect([captured[1]?.sessionId, captured[1]?.projectId, captured[1]?.cwd]).toEqual(["old-sess", "old-proj", "/old"]);

    // 3) Shell mode never resumes a session
    const r3 = await ctx.app.request(
      "/api/ask",
      json({ question: "ls", conversation_id: convId, execution_mode: "shell", device_id: "tok-mini", session_id: "sess-x" }, auth),
    );
    expect(r3.status).toBe(200);
    expect(captured[2]?.sessionId).toBeNull();
  });

  it("directAgentStream handles in-place resume, explicit compact, cross-device session_home / snapshot, workspace spec, and env fingerprint", async () => {
    const convId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: convId, userId: user.id, title: "resume-test", turns: [] });

    setDeviceCapabilities(["tok-mini", "mini.local (Darwin)", macId], {
      environment: { platform: "darwin", arch: "arm64", shell: "/bin/zsh", username: "mac-user", features: ["session_sync"] },
    });
    setDeviceCapabilities(["tok-pc", "pc-win (Windows)", pcId], {
      environment: { platform: "win32", arch: "x64", shell: "powershell", username: "win-user", features: ["session_sync"] },
    });

    vi.spyOn(sessionCompactor, "buildCompactedContinuation").mockResolvedValue({
      injected_context: "【前序会话核心记忆快照】摘要内容",
    } as Awaited<ReturnType<typeof sessionCompactor.buildCompactedContinuation>>);

    async function runOnce(opts: Partial<Parameters<typeof directAgentStream>[2]>, homeMachineId: string | null, pcOnline: boolean) {
      let insertedPayload: Record<string, unknown> = {};
      vi.spyOn(sessionCompactor, "sessionMachineId").mockResolvedValue(homeMachineId);
      vi.spyOn(wsManager, "isOnline").mockImplementation((d) => d === "tok-mini" || (pcOnline && d === "tok-pc"));
      vi.spyOn(wsManager, "subscribeTask").mockImplementation(async (tid) => {
        const [row] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
        insertedPayload = (row?.payload ?? {}) as Record<string, unknown>;
        const newSid = insertedPayload.compact_mode ? "new-5678-session" : insertedPayload.session_id ?? "fresh-1";
        let sent = false;
        return {
          get: async () => {
            if (sent) return null;
            sent = true;
            return { type: "task_finished", status: "succeeded", stdout: "ok", exit_code: 0, session_id: newSid };
          },
          push: () => {},
          close: () => {},
        } as unknown as Awaited<ReturnType<typeof wsManager.subscribeTask>>;
      });
      vi.spyOn(wsManager, "unsubscribeTask").mockResolvedValue();
      vi.spyOn(deviceDispatch, "deliverTask").mockImplementation(async (_db, task) => ({ sent: true, task }));

      const frames: string[] = [];
      for await (const f of directAgentStream(deps(), user, {
        convId,
        convTitle: "resume-test",
        question: "继续",
        device: "tok-mini",
        executionMode: "claude",
        cwd: "/work",
        sessionId: "sess-1",
        ...opts,
      })) {
        frames.push(f);
      }
      return { payload: insertedPayload, text: frames.join("") };
    }

    // 1) Same device (or unknown home): goes on in place, no compact, no new session note, no env fingerprint on resumed session
    for (const home of [macId, null]) {
      const { payload, text } = await runOnce({ compactMode: null }, home, false);
      expect(payload.session_id).toBe("sess-1");
      expect(payload.compact_mode).toBeUndefined();
      expect(payload.session_home).toBeUndefined();
      expect(text).not.toContain("瘦身续接");
      expect(text).not.toContain("已新开会话");
      expect(String(payload.system_prompt_append ?? "")).not.toContain("【目标设备就绪环境指纹画像】");
    }

    // 2) Explicit compactMode=true: builds snapshot, drops session_id, emits [瘦身续接] and 已新开会话
    {
      const { payload, text } = await runOnce({ compactMode: true }, macId, false);
      expect(payload.session_id).toBeUndefined();
      expect(payload.compact_mode).toBe(true);
      expect(payload.parent_session_id).toBe("sess-1");
      expect(String(payload.prompt)).toMatch(/^【前序会话核心记忆快照】/);
      expect(String(payload.prompt)).toMatch(/继续$/);
      expect(text).toContain("[瘦身续接] 这次从原会话 sess-1");
      expect(text).toContain("已新开会话 `new-5678`，接续自 `sess-1`");
    }

    // 3) Another device online + claude + session_sync -> session_home set, no compact
    {
      const { payload } = await runOnce({ compactMode: null }, pcId, true);
      expect(payload.session_id).toBe("sess-1");
      expect(payload.session_home).toBe(pcId);
      expect(payload.compact_mode).toBeUndefined();
    }

    // 4) Another device online + codex without codex_session_sync -> fallback snapshot + [跨设备续接]
    {
      const { payload, text } = await runOnce({ compactMode: null, executionMode: "codex" }, pcId, true);
      expect(payload.session_home).toBeUndefined();
      expect(payload.compact_mode).toBe(true);
      expect(payload.compact_reason).toBe("elsewhere");
      expect(text).toContain("[跨设备续接] 原会话 sess-1 不在这台设备上");
    }

    // 4b) Another device online + codex WITH codex_session_sync on both devices -> session_home set, no compact
    {
      setDeviceCapabilities(["tok-mini", "mini.local (Darwin)", macId], {
        environment: { platform: "darwin", arch: "arm64", shell: "/bin/zsh", username: "mac-user", features: ["session_sync", "codex_session_sync"] },
      });
      setDeviceCapabilities(["tok-pc", "pc-win (Windows)", pcId], {
        environment: { platform: "win32", arch: "x64", shell: "powershell", username: "win-user", features: ["session_sync", "codex_session_sync"] },
      });
      const { payload } = await runOnce({ compactMode: null, executionMode: "codex" }, pcId, true);
      expect(payload.session_id).toBe("sess-1");
      expect(payload.session_home).toBe(pcId);
      expect(payload.compact_mode).toBeUndefined();
    }

    // 4c) Another device online + workbuddy: snapshot fallback without workbuddy_session_sync, direct carry when both advertise it
    {
      const { payload: fallbackPayload } = await runOnce({ compactMode: null, executionMode: "workbuddy" }, pcId, true);
      expect(fallbackPayload.session_home).toBeUndefined();
      expect(fallbackPayload.compact_mode).toBe(true);

      setDeviceCapabilities(["tok-mini", "mini.local (Darwin)", macId], {
        environment: { platform: "darwin", arch: "arm64", shell: "/bin/zsh", username: "mac-user", features: ["session_sync", "codex_session_sync", "workbuddy_session_sync"] },
      });
      setDeviceCapabilities(["tok-pc", "pc-win (Windows)", pcId], {
        environment: { platform: "win32", arch: "x64", shell: "powershell", username: "win-user", features: ["session_sync", "codex_session_sync", "workbuddy_session_sync"] },
      });
      const { payload } = await runOnce({ compactMode: null, executionMode: "workbuddy" }, pcId, true);
      expect(payload.session_id).toBe("sess-1");
      expect(payload.session_home).toBe(pcId);
      expect(payload.compact_mode).toBeUndefined();
    }

    // 5) Another device offline + claude -> snapshot + [跨设备续接]
    {
      const { payload, text } = await runOnce({ compactMode: null }, pcId, false);
      expect(payload.session_id).toBeUndefined();
      expect(payload.compact_mode).toBe(true);
      expect(text).toContain("[跨设备续接] 原会话 sess-1 不在这台设备上");
    }

    // 6) Explicit compactMode=false on another device -> keeps raw session_id
    {
      const { payload } = await runOnce({ compactMode: false }, pcId, false);
      expect(payload.session_id).toBe("sess-1");
      expect(payload.compact_mode).toBeUndefined();
    }

    // 7) Brand-new session + sourceDeviceId=tok-pc -> attaches workspace spec + Mac env fingerprint (not PC's)
    {
      const { payload } = await runOnce({ sessionId: null, sourceDeviceId: "tok-pc", portableContext: "【调用方】" }, null, true);
      expect(payload.workspace).toEqual({
        source_device_id: "tok-pc",
        source_path: "/work",
        source_name: "pc-win",
      });
      const sys = String(payload.system_prompt_append ?? "");
      expect(sys.startsWith("【调用方】")).toBe(true);
      expect(sys).toContain("【目标设备就绪环境指纹画像】");
      expect(sys).toContain("darwin (arm64)");
      expect(sys).not.toContain("win-user");
    }
  });

  it("orchestrator runOnDevice appends device env fingerprint AFTER caller's systemPromptAppend and skips it when resuming", async () => {
    setDeviceCapabilities(["tok-mini", "mini.local (Darwin)", macId], {
      environment: { platform: "darwin", arch: "arm64", shell: "/bin/zsh", username: "mac-user" },
    });
    vi.spyOn(wsManager, "hasDevice").mockImplementation((d) => d === "tok-mini");
    vi.spyOn(deviceDispatch, "deliverTask").mockImplementation(async (_db, task) => ({ sent: true, task }));
    vi.spyOn(wsManager, "subscribeTask").mockResolvedValue({
      get: async () => ({ type: "task_finished", status: "succeeded", stdout: "done", exit_code: 0 }),
      push: () => {},
      close: () => {},
    } as unknown as Awaited<ReturnType<typeof wsManager.subscribeTask>>);
    vi.spyOn(wsManager, "unsubscribeTask").mockResolvedValue();

    const r1 = await runOnDevice(deps(), user, {
      device: "tok-mini",
      action: "agent",
      binary: "claude",
      prompt: "hi",
      systemPromptAppend: "【调用方】",
    });
    const [t1] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, String(r1.task_id))).limit(1);
    const append1 = String(((t1?.payload ?? {}) as Record<string, unknown>).system_prompt_append ?? "");
    expect(append1.startsWith("【调用方】")).toBe(true);
    expect(append1).toContain("【目标设备就绪环境指纹画像】");
    expect(append1).toContain("darwin (arm64)");

    // Resumed session gets no env fingerprint
    const r2 = await runOnDevice(deps(), user, {
      device: "tok-mini",
      action: "agent",
      binary: "claude",
      prompt: "hi",
      sessionId: crypto.randomUUID(),
      systemPromptAppend: "【调用方】",
    });
    const [t2] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, String(r2.task_id))).limit(1);
    const append2 = String(((t2?.payload ?? {}) as Record<string, unknown>).system_prompt_append ?? "");
    expect(append2).not.toContain("【目标设备就绪环境指纹画像】");
  });

  it("stopOrphanedAgentTasks cancels running agent tasks of the conversation and leaves still_running alone", async () => {
    const convId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const bgId = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values([
      { id: runId, userId: user.id, deviceId: "tok-mini", action: "agent", status: "running", payload: { conversation_id: convId }, timeoutSeconds: 300, alerts: [], events: [] },
      { id: bgId, userId: user.id, deviceId: "tok-mini", action: "agent", status: "still_running", payload: { conversation_id: convId }, timeoutSeconds: 300, alerts: [], events: [] },
    ]);
    const cancelSpy = vi.spyOn(wsManager, "cancelWhenBack").mockResolvedValue(true);

    const stopped = await stopOrphanedAgentTasks(deps(), user.id, convId);
    expect(stopped.map((t) => t.id)).toEqual([runId]);
    expect(cancelSpy).toHaveBeenCalledWith("tok-mini", runId);

    const [afterRun] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, runId)).limit(1);
    const [afterBg] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, bgId)).limit(1);
    expect(afterRun?.status).toBe("cancelled");
    expect(afterRun?.error).toBe(ORPHAN_STOPPED);
    expect(afterRun?.finishedAt).toBeTruthy();
    expect(afterBg?.status).toBe("still_running");
  });

  it("reconcileSessionDevice routes built-in ACP tools to their holder and blocks cross-tool mismatches", async () => {
    await ctx.db
      .insert(tools)
      .values([
        { id: "cursor", displayName: "Cursor", totalFiles: 0, totalSizeBytes: 0 },
        { id: "gemini", displayName: "Gemini CLI", totalFiles: 0, totalSizeBytes: 0 },
      ])
      .onConflictDoNothing();
    const sid = `cur-${crypto.randomUUID()}`;
    await ctx.db.insert(documents).values({
      id: crypto.randomUUID(),
      machineId: pcId,
      toolId: "cursor",
      category: "conversation",
      relativePath: `projects/-repo/agent-transcripts/${sid}/${sid}.jsonl`,
      title: "Cursor 会话",
      contentType: "jsonl",
      contentHash: crypto.randomUUID(),
      fileSizeBytes: 10,
      metadata: { session_id: sid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });

    // Auto device routes cursor session straight to PC holding it
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "cursor", "auto", sid)).toEqual([sid, "tok-pc"]);
    // Cross-tool mismatch (cursor session under gemini or claude) is dropped
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "gemini", "auto", sid)).toEqual([null, "auto"]);
    expect(await reconcileSessionDevice(ctx.db, user, ctx.settings, "claude", "auto", sid)).toEqual([null, "auto"]);

    // inferConversationConfig also recognizes ACP binaries
    const cfg = inferConversationConfig({
      config: { execution_mode: "ai" },
      turns: [{ role: "assistant", content: "ok", toolCalls: [{ name: "run_on_device", args: { action: "agent", binary: "cursor", session_id: sid } }] }],
    });
    expect(cfg.execution_mode).toBe("cursor");
  });

  it("PATCH /api/ask/conversations/:id syncs renamed title to documents and pushes session_rename to the holding device", async () => {
    await ctx.db.insert(tools).values({ id: "codex", displayName: "Codex", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const sid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      machineId: macId,
      toolId: "codex",
      category: "conversation",
      relativePath: `sessions/2026/12/06/rollout-${sid}.jsonl`,
      title: "原标题",
      contentType: "jsonl",
      contentHash: crypto.randomUUID(),
      fileSizeBytes: 10,
      metadata: { session_id: sid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "原标题",
      deviceId: "tok-mini",
      config: { execution_mode: "codex", session_id: sid },
      turns: [],
    });

    const sendSpy = vi.spyOn(wsManager, "sendJson").mockResolvedValue(true);
    const res = await ctx.app.request(`/api/ask/conversations/${convId}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "双向同步新标题" }),
    });
    expect(res.status).toBe(200);

    const [updatedDoc] = await ctx.db.select({ title: documents.title }).from(documents).where(eq(documents.id, docId)).limit(1);
    expect(updatedDoc?.title).toBe("双向同步新标题");
    expect(sendSpy).toHaveBeenCalledWith("tok-mini", {
      type: "session_rename",
      tool: "codex",
      session_id: sid,
      title: "双向同步新标题",
    });

    // Offline device fallback: when wsManager.sendJson returns false, enqueue & coalesce session_rename for /api/devices/commands
    sendSpy.mockResolvedValue(false);
    const resOffline1 = await ctx.app.request(`/api/ask/conversations/${convId}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "离线第一次改名" }),
    });
    expect(resOffline1.status).toBe(200);
    const resOffline2 = await ctx.app.request(`/api/ask/conversations/${convId}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "离线最终改名" }),
    });
    expect(resOffline2.status).toBe(200);

    const cmdsRes = await ctx.app.request("/api/devices/commands", {
      headers: { "x-device-id": "tok-mini", "x-collector-token": user.collectorToken! },
    });
    expect(cmdsRes.status).toBe(200);
    const cmds = (await cmdsRes.json()) as Array<{ action: string; payload?: Record<string, unknown> }>;
    const renames = cmds.filter((c) => c.action === "session_rename" && c.payload?.session_id === sid);
    expect(renames).toHaveLength(1);
    expect(renames[0]!.payload).toEqual({ tool: "codex", session_id: sid, title: "离线最终改名" });
  });

  it("reverse native rename propagates from syncNativeSessionTitle and syncConversation to ask_conversations.title", async () => {
    await ctx.db.insert(tools).values({ id: "codex", displayName: "Codex", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const sid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      machineId: macId,
      toolId: "codex",
      category: "conversation",
      relativePath: `sessions/2026/12/06/rollout-${sid}.jsonl`,
      title: "原生初始标题",
      contentType: "jsonl",
      contentHash: "hash-1",
      fileSizeBytes: 10,
      metadata: { session_id: sid },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "已有正常标题",
      deviceId: "tok-mini",
      config: { execution_mode: "codex", session_id: sid, document_id: docId, _timeline_hash: "hash-1", _timeline_fmt: 7, _synced_doc_title: "原生初始标题" },
      turns: [],
    });

    // 1) Out-of-band native Desktop rename via syncNativeSessionTitle (POST /api/ingest/sync-titles backend)
    const r1 = await syncNativeSessionTitle(ctx.db, null, {
      userId: user.id,
      machineId: macId,
      toolId: "codex",
      sessionId: sid,
      title: "桌面端改的新名字",
    });
    expect(r1).toEqual({ docsUpdated: 1, convsUpdated: 1 });
    const [c1] = await ctx.db.select({ title: askConversations.title, config: askConversations.config }).from(askConversations).where(eq(askConversations.id, convId)).limit(1);
    expect(c1?.title).toBe("桌面端改的新名字");
    expect((c1?.config as Record<string, unknown>)?._synced_doc_title).toBe("桌面端改的新名字");

    // 2) File-based native rename (e.g. Claude Code /rename updating documents.title) synced by syncConversation even if hash unchanged
    await ctx.db.update(documents).set({ title: "CLI 二次改名" }).where(eq(documents.id, docId));
    const changed = await syncConversation(ctx.db, convId, { docId, sessionId: sid });
    expect(changed).toBe(true);
    const [c2] = await ctx.db.select({ title: askConversations.title }).from(askConversations).where(eq(askConversations.id, convId)).limit(1);
    expect(c2?.title).toBe("CLI 二次改名");
  });
});
