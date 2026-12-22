import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { agentMissions, deviceTasks, machines } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_mission_service.py: how a background mission takes its steps — waits, model replies
// it can't use, device commands and approvals, agent work that carries its session on (2026-12-04).
const chat = vi.hoisted(() => ({ reply: null as null | string | (() => Promise<string>), calls: [] as string[] }));
const online = vi.hoisted(() => ({ tokens: new Set<string>() }));
const sent = vi.hoisted(() => ({ delivered: [] as { task: Record<string, unknown>; machine: Record<string, unknown> }[], notes: [] as { kind: string; url?: string }[] }));

vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => {
    chat.calls.push(messages[0]!.content);
    const r = chat.reply;
    return typeof r === "function" ? r() : r;
  }),
}));
vi.mock("../src/services/device-dispatch", async (orig) => ({
  ...(await orig<typeof import("../src/services/device-dispatch")>()),
  wsAlias: (deviceId: string) => (online.tokens.has(deviceId) ? deviceId : null),
  deliverTask: vi.fn(async (_db: unknown, task: Record<string, unknown>, machine: Record<string, unknown>) => {
    sent.delivered.push({ task, machine });
    return { sent: true };
  }),
}));
vi.mock("../src/services/notify", async (orig) => ({
  ...(await orig<typeof import("../src/services/notify")>()),
  notifyUser: vi.fn(async (_d: unknown, _u: string, kind: string, _t: string, _b: string, extra?: { url?: string }) => {
    sent.notes.push({ kind, url: extra?.url });
  }),
}));

const ms = await import("../src/services/mission-service");

describe.skipIf(!TEST_DB)("background missions (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let deps: never;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    chat.reply = null;
    chat.calls.length = 0;
    online.tokens.clear();
    sent.delivered.length = 0;
    sent.notes.length = 0;
  });

  const user = (proactiveSettings: Record<string, unknown> = {}) => addUser(ctx.db, { proactiveSettings }); // no saved settings: the defaults apply
  const mission = async (u: { id: string }, context: Record<string, unknown> = {}, currentStep = 1, over: Partial<typeof agentMissions.$inferInsert> = {}) => {
    const [m] = await ctx.db
      .insert(agentMissions)
      .values({ id: crypto.randomUUID(), userId: u.id, title: "检查构建", goal: "让测试全部通过", status: "running", riskLevel: "low", currentStep, steps: [{ step: 0, type: "init" }], context, ...over })
      .returning();
    return m!;
  };
  const machine = async (u: { id: string }, name: string, token: string, minutesAgo = 1, over: Partial<typeof machines.$inferInsert> = {}) => {
    const [m] = await ctx.db
      .insert(machines)
      .values({ id: crypto.randomUUID(), userId: u.id, name, collectorTokenHash: token, lastHeartbeat: new Date(Date.now() - minutesAgo * 60_000).toISOString(), ...over })
      .returning();
    return m!;
  };
  const reload = async (id: string) => (await ctx.db.select().from(agentMissions).where(eq(agentMissions.id, id)))[0]!;
  const steps = (m: { steps: unknown }) => m.steps as Record<string, unknown>[];
  const context = (m: { context: unknown }) => m.context as Record<string, unknown>;
  const secondsUntil = (iso: unknown) => (Date.parse(String(iso)) - Date.now()) / 1000;
  const tok = () => `tok-${crypto.randomUUID().slice(0, 8)}`;

  it("a wait is honored without asking the model", async () => {
    const u = await user();
    const later = new Date(Date.now() + 10 * 60_000).toISOString();
    const m = await mission(u, { wait_until: later });
    expect(await ms.stepMission(deps, m)).toBe(false);
    expect(chat.calls).toEqual([]);
    const got = await reload(m.id);
    expect(context(got).wait_until).toBe(later);
    expect(got.lastHeartbeat).not.toBeNull();
  });

  it("a wait is capped at an hour", async () => {
    const u = await user();
    const m = await mission(u);
    chat.reply = '```json\n{"action": "wait", "seconds": 99999}\n```';
    expect(await ms.stepMission(deps, m)).toBe(true);
    const got = await reload(m.id);
    expect(steps(got).at(-1)).toMatchObject({ type: "wait", seconds: 3600, step: 2 });
    expect(got.currentStep).toBe(2);
    const left = secondsUntil(context(got).wait_until);
    expect(left).toBeGreaterThan(59 * 60);
    expect(left).toBeLessThanOrEqual(3600);
  });

  it("unusable replies back off (1, 2, 4, 8 minutes) and the fifth fails the mission with a link to the missions page", async () => {
    const u = await user();
    let m = await mission(u);
    chat.reply = "好的，我来看看";
    for (let failures = 1; failures < 5; failures++) {
      const { wait_until: _w, ...rest } = context(m);
      await ctx.db.update(agentMissions).set({ context: rest }).where(eq(agentMissions.id, m.id));
      expect(await ms.stepMission(deps, await reload(m.id))).toBe(false);
      m = await reload(m.id);
      expect(context(m).decision_failures).toBe(failures);
      const pause = secondsUntil(context(m).wait_until);
      expect(pause).toBeGreaterThan(60 * 2 ** (failures - 1) - 5);
      expect(pause).toBeLessThanOrEqual(60 * 2 ** (failures - 1));
      expect(m.status).toBe("running");
    }
    const { wait_until: _w, ...rest } = context(m);
    await ctx.db.update(agentMissions).set({ context: rest }).where(eq(agentMissions.id, m.id));
    expect(await ms.stepMission(deps, await reload(m.id))).toBe(true);
    m = await reload(m.id);
    expect(m.status).toBe("failed");
    expect(steps(m).at(-1)!.type).toBe("error");
    expect(sent.notes).toHaveLength(1);
    expect(sent.notes[0]!.url).toMatch(/\/profile\?tab=proactive$/);
  });

  it("a good reply clears the failure count", async () => {
    const u = await user();
    const m = await mission(u, { decision_failures: 3 });
    chat.reply = '{"action": "wait", "seconds": 30}';
    await ms.stepMission(deps, m);
    expect(context(await reload(m.id))).not.toHaveProperty("decision_failures");
  });

  it("a mission stops after the most steps without asking the model", async () => {
    const u = await user();
    const m = await mission(u, {}, 60);
    expect(await ms.stepMission(deps, m)).toBe(true);
    expect(chat.calls).toEqual([]);
    expect((await reload(m.id)).status).toBe("failed");
  });

  it("finish succeeds and links to the missions page", async () => {
    const u = await user();
    const m = await mission(u);
    chat.reply = '{"action": "finish", "summary": "全部通过"}';
    expect(await ms.stepMission(deps, m)).toBe(true);
    const got = await reload(m.id);
    expect([got.status, got.summary]).toEqual(["succeeded", "全部通过"]);
    expect(sent.notes[0]!.url).toMatch(/\/profile\?tab=proactive$/);
  });

  it("a safe command goes to the online device (never an archived or merged one) and is sent", async () => {
    const u = await user();
    const m = await mission(u);
    const offT = tok(), onT = tok(), arcT = tok();
    await machine(u, "mac-mini", offT, 0);
    const on = await machine(u, "laptop", onT, 30);
    await machine(u, "old-box", arcT, 0, { isArchived: true });
    online.tokens = new Set([onT, arcT]);
    chat.reply = '{"action": "exec_shell", "command": "git status", "reason": "看改动"}';
    expect(await ms.stepMission(deps, m)).toBe(true);
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id));
    expect([task!.action, task!.deviceId, task!.machineId]).toEqual(["shell", onT, on.id]);
    expect(task!.payload).toEqual({ command: "git status", mission_id: m.id });
    const got = await reload(m.id);
    expect(context(got).active_device_task_id).toBe(task!.id);
    expect(steps(got).at(-1)).toMatchObject({ type: "exec_shell", device_name: "laptop" });
    expect(sent.delivered.map((d) => d.machine.id)).toEqual([on.id]);
  });

  it("the device the model names wins when it is online; an unknown name falls back to the first online one", async () => {
    const u = await user();
    const a = tok(), b = tok();
    const first = await machine(u, "laptop (Darwin)", a, 1);
    const named = await machine(u, "mac-mini (Darwin)", b, 2);
    online.tokens = new Set([a, b]);
    for (const [hint, want] of [["Mac-Mini", named], [b, named], ["gone-box", first]] as const) {
      chat.reply = JSON.stringify({ action: "exec_shell", command: "uptime", device_id: hint });
      const m = await mission(u);
      await ms.stepMission(deps, m);
      expect(steps(await reload(m.id)).at(-1)!.device_name, hint).toBe(want.name);
    }
  });

  it("with no device online the mission looks again in five minutes", async () => {
    const u = await user();
    await machine(u, "laptop", tok());
    const m = await mission(u);
    chat.reply = '{"action": "exec_shell", "command": "git status", "reason": "看改动"}';
    expect(await ms.stepMission(deps, m)).toBe(false);
    expect(sent.delivered).toEqual([]);
    expect(await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id))).toEqual([]);
    const got = await reload(m.id);
    expect(String(steps(got).at(-1)!.message)).toContain("没有在线的设备");
    const pause = secondsUntil(context(got).wait_until);
    expect(pause).toBeGreaterThan(300 - 5);
    expect(pause).toBeLessThanOrEqual(300);
  });

  it("a dangerous command waits for approval and keeps the named device", async () => {
    const u = await user();
    const m = await mission(u);
    chat.reply = '{"action": "exec_shell", "command": "rm -rf build", "reason": "清理", "device_id": "mac-mini"}';
    expect(await ms.stepMission(deps, m)).toBe(true);
    expect(sent.delivered).toEqual([]);
    const got = await reload(m.id);
    expect(got.status).toBe("waiting_approval");
    expect(got.approvalToken).toBeTruthy();
    expect(got.pendingAction).toMatchObject({ command: "rm -rf build", device_id: "mac-mini", risk_level: "danger" });
    expect(sent.notes[0]!.kind).toBe("risky");
    expect(sent.notes[0]!.url).toContain(got.approvalToken!);
  });

  it("a warned command needs approval only when auto-approve is off", async () => {
    for (const [settings, want] of [[{ auto_approve_safe: false }, "waiting_approval"], [{}, "running"]] as const) {
      const u = await user(settings);
      const t = tok();
      await machine(u, "laptop", t);
      online.tokens = new Set([t]);
      sent.delivered.length = 0;
      const m = await mission(u);
      chat.reply = '{"action": "exec_shell", "command": "git push origin main"}';
      await ms.stepMission(deps, m);
      expect((await reload(m.id)).status, JSON.stringify(settings)).toBe(want);
      expect(sent.delivered.length).toBe(want === "running" ? 1 : 0);
    }
  });

  it("a running device task is waited for, then recorded", async () => {
    const u = await user();
    const tid = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id: tid, deviceId: "d", userId: u.id, action: "shell", status: "running", payload: {}, timeoutSeconds: 600 });
    const m = await mission(u, { active_device_task_id: tid });
    expect(await ms.stepMission(deps, m)).toBe(false);
    expect(chat.calls).toEqual([]);

    await ctx.db.update(deviceTasks).set({ status: "succeeded", exitCode: 0, stdout: "On branch main" }).where(eq(deviceTasks.id, tid));
    chat.reply = '{"action": "wait", "seconds": 5}';
    expect(await ms.stepMission(deps, await reload(m.id))).toBe(true);
    const got = await reload(m.id);
    expect(steps(got).find((s) => s.type === "device_task_result")).toMatchObject({ exit_code: 0, output_preview: "On branch main" });
    expect(context(got)).not.toHaveProperty("active_device_task_id");
  });

  it("approval (right token only) sends the pending command to the named device; rejection cancels", async () => {
    const u = await user();
    const a = tok(), b = tok();
    await machine(u, "laptop", a, 1);
    const mini = await machine(u, "mac-mini", b, 5);
    online.tokens = new Set([a, b]);
    const pending = { action: "exec_shell", command: "rm -rf build", reason: "清理", device_id: "mac-mini" };
    const m = await mission(u, {}, 1, { status: "waiting_approval", approvalToken: "secret-token", pendingAction: pending });
    expect(await ms.approveMission(deps, m.id, "wrong-token", null)).toBe(false);
    expect(await ms.approveMission(deps, m.id, "secret-token", null)).toBe(true);
    const got = await reload(m.id);
    expect([got.status, got.approvalToken, got.pendingAction]).toEqual(["running", null, null]);
    expect(steps(got).at(-2)!.type).toBe("approved");
    expect(steps(got).at(-1)).toMatchObject({ type: "exec_shell", command: "rm -rf build", device_name: "mac-mini" });
    expect(sent.delivered.map((d) => d.machine.id)).toEqual([mini.id]);

    const r = await mission(u, {}, 1, { status: "waiting_approval", approvalToken: "secret-token", pendingAction: { action: "exec_shell", command: "rm -rf build" } });
    expect(await ms.rejectMission(deps, r.id, null, u.id, "不要删")).toBe(true);
    const rej = await reload(r.id);
    expect([rej.status, rej.pendingAction]).toEqual(["cancelled", null]);
    expect(steps(rej).at(-1)).toMatchObject({ type: "rejected", reason: "不要删" });
  });

  it("work for an agent goes to Claude Code, and the next step resumes its session where it is", async () => {
    const u = await user();
    const a = tok(), b = tok();
    await machine(u, "laptop", a, 1);
    const mini = await machine(u, "mac-mini", b, 2);
    online.tokens = new Set([a, b]);
    const m = await mission(u);
    chat.reply = '{"action": "run_agent", "prompt": "修好失败的测试", "cwd": "/Users/me/repo", "device_id": "mac-mini"}';
    expect(await ms.stepMission(deps, m)).toBe(true);
    expect(chat.calls[0]).toContain("laptop, mac-mini"); // the model is told which devices it can use
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id));
    expect([task!.action, task!.deviceId, task!.timeoutSeconds]).toEqual(["agent", b, 7200]);
    expect(task!.payload).toMatchObject({ prompt: "修好失败的测试", binary: "claude", cwd: "/Users/me/repo", mission_id: m.id });
    expect(task!.payload).not.toHaveProperty("session_id");
    expect(steps(await reload(m.id)).at(-1)).toMatchObject({ type: "run_agent", device_name: "mac-mini" });

    // Its result: the answer's end is kept, and the session it ran in
    await ctx.db.update(deviceTasks).set({ status: "succeeded", exitCode: 0, stdout: "x".repeat(5000) + "全部通过", sessionId: "sess-9", machineId: mini.id }).where(eq(deviceTasks.id, task!.id));
    chat.reply = '{"action": "run_agent", "prompt": "再跑一遍确认"}';
    expect(await ms.stepMission(deps, await reload(m.id))).toBe(true);
    const got = await reload(m.id);
    const result = steps(got).find((s) => s.type === "device_task_result")!;
    expect(String(result.output_preview).endsWith("全部通过")).toBe(true);
    expect(String(result.output_preview)).toHaveLength(3000);
    const next = (await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id))).find((t) => t.id !== task!.id)!;
    // Same session, on the device it is on (no device named)
    expect(next.payload).toMatchObject({ session_id: "sess-9" });
    expect(next.deviceId).toBe(b);
    expect(next.payload).not.toHaveProperty("session_home");
  });

  it("an agent step sent to another device fetches the session from where it is", async () => {
    const u = await user();
    const a = tok(), b = tok();
    await machine(u, "laptop", a, 1);
    const mini = await machine(u, "mac-mini", b, 2);
    online.tokens = new Set([a, b]);
    const m = await mission(u, { agent_session_id: "sess-9", agent_machine_id: mini.id });
    chat.reply = '{"action": "run_agent", "prompt": "继续", "device_id": "laptop"}';
    await ms.stepMission(deps, m);
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id));
    expect(task!.deviceId).toBe(a);
    expect(task!.payload).toMatchObject({ session_id: "sess-9", session_home: mini.id });
  });

  it("an agent step waits for approval when auto-approve is off, and approval hands it over", async () => {
    const u = await user({ auto_approve_safe: false });
    const t = tok();
    await machine(u, "laptop", t);
    online.tokens = new Set([t]);
    const m = await mission(u);
    chat.reply = '{"action": "run_agent", "prompt": "重构登录"}';
    expect(await ms.stepMission(deps, m)).toBe(true);
    expect(sent.delivered).toEqual([]);
    const got = await reload(m.id);
    expect(got.status).toBe("waiting_approval");
    expect(got.pendingAction).toMatchObject({ action: "run_agent" });
    expect(steps(got).at(-1)!.prompt).toBe("重构登录");
    expect(await ms.approveMission(deps, m.id, got.approvalToken, null)).toBe(true);
    expect(sent.delivered).toHaveLength(1);
    expect(sent.delivered[0]!.task.payload).toMatchObject({ prompt: "重构登录", binary: "claude" });
  });

  it("a device reporting the task steps its mission right away; a task no mission waits on wakes nothing", async () => {
    const u = await user();
    const tid = crypto.randomUUID();
    const m = await mission(u, { active_device_task_id: tid });
    await ctx.db.insert(deviceTasks).values({ id: tid, deviceId: "d", userId: u.id, action: "shell", status: "succeeded", exitCode: 0, stdout: "ok", payload: { mission_id: m.id }, timeoutSeconds: 600 });
    chat.reply = '{"action": "wait", "seconds": 5}';
    await ms.wakeForTask(deps, tid);
    expect(chat.calls).toHaveLength(1);
    expect(context(await reload(m.id))).not.toHaveProperty("active_device_task_id");

    await ctx.db.update(agentMissions).set({ context: { active_device_task_id: crypto.randomUUID() } }).where(eq(agentMissions.id, m.id));
    await ms.wakeForTask(deps, tid);
    expect(chat.calls).toHaveLength(1);
  });

  it("steps of one mission never overlap", async () => {
    const u = await user();
    const m = await mission(u);
    let release!: () => void;
    chat.reply = () => new Promise<string>((r) => (release = () => r('{"action": "wait", "seconds": 5}')));
    const first = ms.stepMissionLocked(deps, m);
    await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
    expect(await ms.stepMissionLocked(deps, m)).toBe(false); // the first still holds it
    release();
    expect(await first).toBe(true);
    expect(chat.calls).toHaveLength(1);
  });
});
