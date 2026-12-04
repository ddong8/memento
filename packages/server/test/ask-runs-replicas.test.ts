import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AskRunRegistry, RunConflict } from "../src/services/ask-runs";
import { Cluster, cluster, PREFIX } from "../src/services/cluster";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_multi_replica.py (two api replicas sharing Redis): one run per conversation across
// replicas, a stop from this replica reaches the run on the other, and a run on a replica that died shows as ended
// instead of keeping its conversation (its stop button, its island) "running" (2026-12-04). This process is one
// replica; "pod-b" is a second cluster member on the same Redis holding a run.
const REDIS = process.env.MEMENTO_TEST_REDIS_URL;

describe.skipIf(!TEST_DB || !REDIS)("ask runs across two replicas (real Redis and Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let deps: never;
  let reg: AskRunRegistry;
  let podB: Cluster;
  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db);
    deps = { settings: ctx.settings, db: ctx.db, redis: () => cluster.redis } as never;
    await cluster.start(REDIS!);
    podB = new Cluster("pod-b-test");
    await podB.start(REDIS!);
    reg = new AskRunRegistry();
    reg.bindDeps(deps);
  });
  afterAll(async () => {
    await podB?.stop().catch(() => {});
    await cluster.stop().catch(() => {});
    await ctx?.sql.end();
  });

  /** What pod B's AskRun mirrors to Redis for a run it holds */
  const runOnB = async (convId: string) => {
    const runId = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now() / 1000;
    const summary = { conversation_id: convId, title: "q", question: "q", images: [], execution_mode: "claude", model: null, device_name: "mac", started_at: now, finished_at: null, elapsed_seconds: 0, done: false, cancelled: false, failed: false, current_step: "调用工具: Bash", step_type: "tool", tool_name: "Bash", step_count: 2, events: 3 };
    const r = cluster.redis!;
    await r.hset(`${PREFIX}askrun-meta:${runId}`, { conv: convId, user_id: user.id, pod: podB.podId, request_id: "", active_at: String(now), summary: JSON.stringify(summary) });
    await r.set(`${PREFIX}askrun-cur:${convId}`, runId, "EX", 600);
    return runId;
  };

  it("one run per conversation across replicas: a run held by the other replica blocks a second one here", async () => {
    const convId = crypto.randomUUID();
    await runOnB(convId);
    const seen = await reg.getForConversation(convId);
    expect(seen?.done).toBe(false);
    await expect(reg.start(deps, convId, user, "again", async function* () {})).rejects.toBeInstanceOf(RunConflict);
  });

  it("a stop from this replica reaches the run on the other", async () => {
    const convId = crypto.randomUUID();
    const runId = await runOnB(convId);
    let got: Record<string, unknown> | null = null;
    podB.op("askrun.cancel", async (p) => {
      got = p;
      return true;
    });
    const res = await reg.cancel(convId, user.id);
    expect(res.cancelled).toBe(true);
    expect(got).toMatchObject({ conversation_id: convId, run_id: runId, user_id: user.id });
  });

  it("a run on a replica that died shows as ended, and the conversation takes a new question here", async () => {
    const convId = crypto.randomUUID();
    await runOnB(convId);
    await podB.stop(); // the replica is gone: nobody answers its pings
    const seen = await reg.getForConversation(convId);
    expect(seen?.done).toBe(true);
    const run = await reg.start(deps, convId, user, "after", async function* () {
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    await run.waitDone(3000);
    expect(run.done).toBe(true);
  });
  it("a run handed over at a deploy that nobody took is picked up by the sweep; an expired one is cleared", async () => {
    // What the old replica leaves when it drains: the run to resume, announced on a connection that was closing
    const convId = crypto.randomUUID();
    const runId = crypto.randomUUID().replaceAll("-", "");
    const r = cluster.redis!;
    let resumedWith: Record<string, unknown> | null = null;
    reg.resumers["test_resume"] = (kwargs, ckpt) => {
      resumedWith = { kwargs, ckpt };
      return async function* () {
        yield `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`;
        await new Promise((res) => setTimeout(res, 200));
        yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
      };
    };
    await r.set(`${PREFIX}askrun-handover:${runId}`, JSON.stringify({ run_id: runId, conversation_id: convId, user_id: user.id, question: "全部做完", kind: "test_resume", kwargs: { conv_id: convId }, checkpoint: { task_id: "t-1" } }), "EX", 900);
    await r.sadd(`${PREFIX}askrun-handovers`, runId);
    await r.sadd(`${PREFIX}askrun-handovers`, "expired-run-id");

    await reg.adoptPendingHandovers();
    const run = await reg.getForConversation(convId);
    expect(run?.runId).toBe(runId);
    expect(run?.done).toBe(false); // the page sees it running again, the island with it
    expect(resumedWith).toMatchObject({ ckpt: { task_id: "t-1" } });
    expect(await r.sismember(`${PREFIX}askrun-handovers`, "expired-run-id")).toBe(0);
    expect(await r.sismember(`${PREFIX}askrun-handovers`, runId)).toBe(0);
    await (run as { waitDone: (ms: number) => Promise<void> }).waitDone(3000);
  });
  it("while a run is being handed over at a release, it reads as still going, not finished", async () => {
    // The page asks for the run when its stream ends: "done" there showed the turn finished, then the adopting replica
    // announced it running again ("本来是已经完成的状态，突然就变成任务在运行中", 2026-12-04)
    const r = cluster.redis!;

    // 1) On the old replica, after drain handed it over (the replica still finishing its shutdown)
    const convA = crypto.randomUUID();
    reg.resumers["test_hold"] = () => async function* () {
      await new Promise((res) => setTimeout(res, 60_000));
    };
    const local = await reg.start(deps, convA, user, "长任务", async function* (_d, _u, signal) {
      yield `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`;
      await new Promise((res) => signal.addEventListener("abort", res));
    }, { resume: { kind: "test_hold", kwargs: { conv_id: convA }, checkpoint: {} } });
    await new Promise((res) => setTimeout(res, 50));
    await reg.drain();
    expect(local.summary().done).toBe(false);
    expect(local.summary().current_step).toContain("交给新的服务副本");
    expect((await reg.getForConversation(convA))?.summary().done).toBe(false);
    await r.del(`${PREFIX}askrun-handover:${local.runId}`); // nobody adopts it in this test
    await r.srem(`${PREFIX}askrun-handovers`, local.runId);

    // 2) After the old replica is gone, before a new one has taken it
    const convB = crypto.randomUUID();
    const runId = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now() / 1000;
    const summary = { conversation_id: convB, title: "q", question: "q", images: [], started_at: now, done: false, cancelled: false, failed: false, current_step: "调用工具: Bash" };
    await r.hset(`${PREFIX}askrun-meta:${runId}`, { conv: convB, user_id: user.id, pod: "pod-gone-at-release", request_id: "", active_at: String(now), summary: JSON.stringify(summary) });
    await r.set(`${PREFIX}askrun-cur:${convB}`, runId, "EX", 600);
    await r.set(`${PREFIX}askrun-handover:${runId}`, JSON.stringify({ run_id: runId, conversation_id: convB, user_id: user.id, question: "q", kind: "nobody-resumes-this", kwargs: {} }), "EX", 900);
    const waiting = await reg.getForConversation(convB);
    expect(waiting?.summary()).toMatchObject({ done: false, failed: false });
    expect(waiting?.summary().current_step).toContain("交给新的服务副本");
    await r.del(`${PREFIX}askrun-handover:${runId}`); // no handover waiting: its replica died, it's over
    expect((await reg.getForConversation(convB))?.summary()).toMatchObject({ done: true, failed: true });
  });
});
