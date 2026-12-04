import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { agentPlans, deviceTasks } from "../src/db/pulled/schema";
import { attachDeviceWebSocket } from "../src/routes/tasks";
import {
  advancePlan,
  cancelPlan,
  type CapabilitySnapshot,
  finishStep,
  modelRoster,
  newStep,
  normalizeSteps,
  type PlanStep,
  retryStep,
  runStep,
  stopPlanRunner,
} from "../src/services/plan-service";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_plan_service.py (collaborative tasks): what a step's result does to it, stopping
// and retrying by hand, who the scheduler gives a step to, and a step run on a real device socket. Porting found
// two things the TS port lost (2026-12-04): a step never learned its device task id (runOnDevice reports
// task_progress, the runner waited for task_started), and a release stopping the runner cancelled the steps'
// device tasks instead of leaving them for the next replica (Python's keeps_device_tasks, 3f5c479a).
const LATER = "2099-01-01T00:00:00Z";

function snapshot(): CapabilitySnapshot {
  const r = modelRoster;
  return {
    devices: [
      {
        device_id: "mac", name: "MacBook", platform: "darwin", workspace: true, running: 0, quota_at: null,
        agents: { claude: r("claude", ["opus"], { remaining_percent: 60 }), codex: r("codex", ["gpt"], {}) },
      },
      {
        device_id: "vps3", name: "vps3", platform: "linux", workspace: true, running: 0, quota_at: null,
        agents: {
          claude: r("claude", [], {}),
          codex: r("codex", [], {}),
          antigravity: r("antigravity", ["g4", "g3"], { limited_models: [{ family: "g4", model: "g4", until: LATER }] }, { defaultModel: "g4" }),
        },
      },
      {
        device_id: "win", name: "Windows", platform: "win32", workspace: false, running: 2, quota_at: null,
        agents: { codex: r("codex", ["gpt"], { limited_models: [{ family: "gpt", model: "gpt", until: LATER }] }) },
      },
    ],
    stats: {},
  } as CapabilitySnapshot;
}

describe.skipIf(!TEST_DB)("collaborative task steps (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let deps: never;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    owner = await addUser(ctx.db, { role: "owner" });
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
  });
  afterAll(async () => {
    await stopPlanRunner();
    await ctx?.sql.end();
  });

  const plan = async (steps: PlanStep[], status = "running") => {
    const id = crypto.randomUUID();
    await ctx.db.insert(agentPlans).values({ id, userId: owner.id, goal: "做个大功能", title: "大功能", status, steps, options: {}, autoStart: true });
    return id;
  };
  const read = async (id: string) => {
    const [p] = await ctx.db.select().from(agentPlans).where(eq(agentPlans.id, id));
    return { plan: p!, steps: p!.steps as PlanStep[] };
  };

  it("a failed step goes back to pending on another model, a stale result changes nothing, the last attempt fails for good", async () => {
    const step = newStep("s1", "t", "p", { agent: "codex", deviceId: "mac", model: "gpt" });
    Object.assign(step, { status: "running", attempts: 1, task_id: "t1" });
    const id = await plan([step]);

    await finishStep(ctx.db, id, "s1", 1, { status: "failed", error: "usage limit", error_type: "usage_limit" });
    let s = (await read(id)).steps[0]!;
    expect(s.status).toBe("pending");
    expect(s.task_id).toBeNull();
    expect(s.history[0]!.error_type).toBe("usage_limit");
    // Out of quota on a model: the same agent is tried again on another model first (TS keeps the agent)
    expect([s.agent, s.model]).toEqual(["codex", ""]);
    expect(s.tried_models).toEqual([["mac", "codex", "gpt"]]);

    await finishStep(ctx.db, id, "s1", 1, { status: "succeeded" });
    expect((await read(id)).steps[0]!.status).toBe("pending");

    await ctx.db.update(agentPlans).set({ steps: [{ ...s, status: "running", attempts: 3, device_id: "vps3", agent: "claude" }] }).where(eq(agentPlans.id, id));
    await finishStep(ctx.db, id, "s1", 3, { status: "timeout", error: "超时" });
    s = (await read(id)).steps[0]!;
    expect(s.status).toBe("failed");
  });

  it("an offline device or missing agent is left out of the step's next try", async () => {
    const step = newStep("s1", "t", "p", { agent: "codex", deviceId: "mac" });
    Object.assign(step, { status: "running", attempts: 1 });
    const id = await plan([step]);
    await finishStep(ctx.db, id, "s1", 1, { status: "failed", error: "设备「MacBook」当前离线或无法连接。" });
    const s = (await read(id)).steps[0]!;
    expect(s.status).toBe("pending");
    expect(s.tried).toEqual([["mac", "codex"]]);
    expect([s.agent, s.device_id]).toEqual(["", ""]);
  });

  it("cancelled and succeeded results; succeeded with a failing exit code is a failure", async () => {
    const steps = ["a", "b", "c"].map((sid) => Object.assign(newStep(sid, sid, "p", { agent: "codex", deviceId: "mac" }), { status: "running", attempts: 1 }));
    const id = await plan(steps);
    await finishStep(ctx.db, id, "a", 1, { status: "cancelled" });
    await finishStep(ctx.db, id, "b", 1, { status: "succeeded", stdout: "ok" });
    await finishStep(ctx.db, id, "c", 1, { status: "succeeded", exit_code: 1, stderr: "boom" });
    const got = (await read(id)).steps;
    expect(got[0]!.status).toBe("cancelled");
    expect([got[1]!.status, got[1]!.result]).toEqual(["succeeded", "ok"]);
    expect([got[2]!.status, got[2]!.error]).toEqual(["pending", "boom"]);
  });

  it("stopping the plan stops the running steps' device tasks and leaves finished steps alone", async () => {
    const tid = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id: tid, deviceId: "nowhere", userId: owner.id, action: "agent", status: "running", payload: {}, timeoutSeconds: 600 });
    const a = Object.assign(newStep("a", "A", "p"), { status: "running", task_id: tid });
    const b = newStep("b", "B", "p");
    const c = Object.assign(newStep("c", "C", "p"), { status: "succeeded" });
    const id = await plan([a, b, c]);
    await cancelPlan(ctx.db, id);
    const { plan: p, steps } = await read(id);
    expect(p.status).toBe("cancelled");
    expect(steps.map((s) => s.status)).toEqual(["cancelled", "cancelled", "succeeded"]);
    const [t] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid));
    expect(t!.status).toBe("cancelled");
  }, 20_000);

  it("retrying a step reopens it, the steps skipped because of it, and the review", async () => {
    const steps = normalizeSteps(
      [{ id: "a", prompt: "a" }, { id: "b", prompt: "b", depends_on: ["a"] }, { id: "c", prompt: "c" }],
      snapshot(),
      { sourceDeviceId: null, code: false },
    );
    expect(steps.map((s) => s.id)).toEqual(["a", "b", "c", "review"]);
    steps.forEach((s, i) => (s.status = ["failed", "skipped", "succeeded", "skipped"][i]!));
    Object.assign(steps[0]!, { attempts: 3, tried: [["mac", "codex"]] });
    const id = await plan(steps, "failed");
    await retryStep(ctx.db, id, "a");
    const { plan: p, steps: got } = await read(id);
    expect(got.map((s) => s.status)).toEqual(["pending", "pending", "succeeded", "pending"]);
    expect([got[0]!.attempts, got[0]!.tried]).toEqual([0, []]);
    expect(p.status).toBe("running");
  });

  it("a retried step whose agent timed out goes to another agent, not another model on the same one", async () => {
    const step = newStep("s2", "测试", "写测试", { agent: "antigravity", deviceId: "vps3" });
    step.history = [{ attempt: 3, agent: "antigravity", device_id: "vps3", model: "g3", status: "timeout", error_type: null }];
    const id = await plan([step]);
    const snap = snapshot(); // g2 still has quota: without the timeout rule the step would stay on Antigravity with it
    snap.devices[1]!.agents.antigravity = modelRoster("antigravity", ["g4", "g3", "g2"], { limited_models: [{ family: "g4", until: LATER }] }, { defaultModel: "g4" });
    await advancePlan(deps, id, { snapshot: snap });
    await stopPlanRunner(); // what advance spawned has no device here: step away before it tries
    const s = (await read(id)).steps[0]!;
    expect(s.status).toBe("running");
    expect(s.agent).not.toBe("antigravity");
  });

  it("a planned model whose quota ran out since is swapped for one with quota left", async () => {
    const step = newStep("s1", "界面", "写界面", { agent: "antigravity", deviceId: "vps3", model: "g3" });
    const id = await plan([step]);
    const snap = snapshot();
    snap.devices[1]!.agents.antigravity = modelRoster(
      "antigravity",
      ["g4", "g3", "g2"],
      { limited_models: ["g4", "g3"].map((family) => ({ family, until: LATER })) },
      { defaultModel: "g4" },
    );
    await advancePlan(deps, id, { snapshot: snap });
    await stopPlanRunner();
    const s = (await read(id)).steps[0]!;
    expect([s.status, s.device_id, s.agent, s.model]).toEqual(["running", "vps3", "antigravity", "g2"]);
  });
});

describe.skipIf(!TEST_DB)("a collaborative step on a real device socket (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let server: HttpServer;
  let ws: WebSocket;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let deps: never;
  const dispatched: { id: string; payload: Record<string, unknown> }[] = [];
  const cancels: string[] = [];

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }) as HttpServer;
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    attachDeviceWebSocket(server, deps);
    const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    owner = await addUser(ctx.db, { role: "owner" });
    const headers = { "x-collector-token": owner.collectorToken!, "x-device-id": "mac-dev", "x-device-name": "MacBook (Darwin)", "x-device-platform": "Darwin", "content-type": "application/json" };
    const hb = (await (await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers, body: "{}" })).json()) as { remote_exec_key: string };
    ws = new WebSocket(`ws://${base}/api/tasks/ws/mac-dev`, { headers: { "x-collector-token": owner.collectorToken!, "x-remote-exec-key": hb.remote_exec_key } });
    await new Promise<void>((r) => ws.once("message", () => r()));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; task_id?: string; task?: { id: string; payload: Record<string, unknown> } };
      if (msg.type === "task_dispatch" && msg.task) dispatched.push(msg.task);
      if (msg.type === "task_cancel" && msg.task_id) cancels.push(msg.task_id);
    });
  });
  afterAll(async () => {
    await stopPlanRunner();
    ws?.terminate();
    await new Promise<void>((r) => server?.close(() => r()));
    await ctx?.sql.end();
  });

  const until = async (check: () => Promise<boolean> | boolean, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("timed out waiting");
  };
  const stepOf = async (id: string) => {
    const [p] = await ctx.db.select().from(agentPlans).where(eq(agentPlans.id, id));
    return (p!.steps as PlanStep[])[0]!;
  };
  const newPlan = async () => {
    const step = Object.assign(newStep("s1", "t", "p", { agent: "codex", deviceId: "mac-dev" }), { status: "running", attempts: 1 });
    const id = crypto.randomUUID();
    await ctx.db.insert(agentPlans).values({ id, userId: owner.id, goal: "做个大功能", title: "大功能", status: "running", steps: [step], options: {}, autoStart: true });
    return id;
  };

  it("records the device task id while it runs, then the result and the device's name", async () => {
    const id = await newPlan();
    dispatched.length = 0;
    const running = runStep(deps, id, "s1", 1, new AbortController().signal);
    await until(() => dispatched.length === 1);
    const task = dispatched[0]!;
    expect(task.payload.binary).toBe("codex");
    await until(async () => (await stepOf(id)).task_id === task.id);
    ws.send(JSON.stringify({ type: "task_finished", task_id: task.id, status: "succeeded", stdout: "完成", exit_code: 0 }));
    await running;
    const s = await stepOf(id);
    expect([s.status, s.result, s.device_name]).toEqual(["succeeded", "完成", "MacBook"]);
  }, 30_000);

  it("a release stopping the runner leaves the device task going; the next pass follows it to its result", async () => {
    const id = crypto.randomUUID();
    await ctx.db.insert(agentPlans).values({ id, userId: owner.id, goal: "做个大功能", title: "大功能", status: "running", steps: [newStep("s1", "t", "p", { agent: "codex", deviceId: "mac-dev" })], options: {}, autoStart: true });
    const snap = { devices: [{ device_id: "mac-dev", name: "MacBook", platform: "darwin", workspace: true, running: 0, quota_at: null, agents: { codex: modelRoster("codex", ["gpt"], {}) } }], stats: {} } as CapabilitySnapshot;
    dispatched.length = 0;
    cancels.length = 0;
    await advancePlan(deps, id, { snapshot: snap }); // starts the step: runStep in the background
    await until(() => dispatched.length === 1);
    const task = dispatched[0]!;
    await until(async () => (await stepOf(id)).task_id === task.id);

    await stopPlanRunner(); // what shutdown does on a release
    await new Promise((r) => setTimeout(r, 3500)); // runOnDevice notices the abort within its 3 s poll
    expect(cancels).toEqual([]);
    const [t] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, task.id));
    expect(t!.status).not.toBe("cancelled");
    expect((await stepOf(id)).status).toBe("running");

    // The replica that takes over: its pass follows the task by its id
    await advancePlan(deps, id);
    ws.send(JSON.stringify({ type: "task_finished", task_id: task.id, status: "succeeded", stdout: "接着做完了", exit_code: 0 }));
    await until(async () => (await stepOf(id)).status === "succeeded", 20_000);
    expect((await stepOf(id)).result).toBe("接着做完了");
  }, 40_000);
});
