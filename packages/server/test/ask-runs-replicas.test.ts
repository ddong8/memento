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
    // A draining replica MUST refuse to adopt any handover (prevents zombie-pod handover theft during rolling deploys)
    expect(reg.isDraining()).toBe(true);
    expect(await reg.tryAdopt(local.runId)).toBe(false);
    expect(await r.exists(`${PREFIX}askrun-handover:${local.runId}`)).toBe(1);
    await reg.adoptPendingHandovers();
    expect(await r.exists(`${PREFIX}askrun-handover:${local.runId}`)).toBe(1);
    reg.resetDrainingForTests();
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
    // listForUser (used by /api/ask/runs and /api/ask/runs/active) must ALSO keep a handing-over run active instead of marking it lost
    await r.zadd(`${PREFIX}askrun-user:${user.id}`, String(now), runId);
    const listedDuringHandover = await reg.listForUser(user.id, true);
    expect(listedDuringHandover.find((x) => x.conversation_id === convB)).toMatchObject({ done: false, failed: false });
    expect(listedDuringHandover.find((x) => x.conversation_id === convB)?.current_step).toContain("交给新的服务副本");
    await r.del(`${PREFIX}askrun-handover:${runId}`); // no handover waiting: its replica died, it's over
    expect((await reg.getForConversation(convB))?.summary()).toMatchObject({ done: true, failed: true });
    await r.zrem(`${PREFIX}askrun-user:${user.id}`, runId);
  });

  // The claim on the conversation (ask_runs.py CLAIM) was lost in the move to TypeScript: every look from the other
  // replica pinged the run's replica (a miss of 800 ms marked a live run lost), and two replicas could each start a
  // run of the same conversation (2026-12-04).
  it("a run holds the conversation's claim while it goes and lets go of it at its end", async () => {
    const convId = crypto.randomUUID();
    const r = cluster.redis!;
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const run = await reg.start(deps, convId, user, "q", async function* () {
      yield `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`;
      await held;
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    expect(await r.get(`${PREFIX}askrun:${convId}`)).toBe(`${cluster.podId}/${run.runId}`);
    release();
    await run.waitDone(3000);
    await new Promise((res) => setTimeout(res, 50));
    expect(await r.get(`${PREFIX}askrun:${convId}`)).toBeNull();
  });

  it("the other replica's claim blocks a second run here even before its run shows in Redis", async () => {
    const convId = crypto.randomUUID();
    const podC = new Cluster("pod-c-test"); // pod B is gone by now (the test above stopped it)
    await podC.start(REDIS!);
    try {
      await podC.claim(`askrun:${convId}`, 60, `${podC.podId}/run-on-c`);
      // Compared, not printed: a run that started holds the db handle and printing it runs vitest out of memory
      const outcome = await reg.start(deps, convId, user, "again", async function* () {}).then(
        () => "started",
        (e: unknown) => (e instanceof RunConflict ? "conflict" : String(e)),
      );
      expect(outcome).toBe("conflict");
    } finally {
      await podC.stop().catch(() => {});
    }
  });

  it("a claim left by a replica that is gone doesn't hold up a new question", async () => {
    const convId = crypto.randomUUID();
    await cluster.redis!.set(`${PREFIX}askrun:${convId}`, "pod-crashed-test/old-run", "EX", 60);
    const run = await reg.start(deps, convId, user, "q", async function* () {
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    await run.waitDone(3000);
    expect(run.done).toBe(true);
  });

  it("a run whose replica holds its claim reads as alive without pinging that replica", async () => {
    // Its replica busy past the ping's 800 ms reads the same as gone: the claim is what says it's alive
    const convId = crypto.randomUUID();
    const runId = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now() / 1000;
    const r = cluster.redis!;
    const summary = { conversation_id: convId, title: "q", question: "q", images: [], started_at: now, done: false, cancelled: false, failed: false, current_step: "调用工具: Bash" };
    await r.hset(`${PREFIX}askrun-meta:${runId}`, { conv: convId, user_id: user.id, pod: "pod-not-answering", request_id: "", active_at: String(now), summary: JSON.stringify(summary) });
    await r.set(`${PREFIX}askrun-cur:${convId}`, runId, "EX", 600);
    await r.set(`${PREFIX}askrun:${convId}`, `pod-not-answering/${runId}`, "EX", 60);
    const started = Date.now();
    const seen = await reg.getForConversation(convId);
    expect(seen?.summary()).toMatchObject({ done: false, failed: false });
    expect(Date.now() - started).toBeLessThan(500);
    // Even if K_META.pod still points to the old pod while another live pod already claimed `<newPod>/<runId>`,
    // isRemoteAlive must treat it as alive (not lost) and follow the new owner seamlessly.
    await r.set(`${PREFIX}askrun:${convId}`, `pod-adopted-next/${runId}`, "EX", 60);
    const duringSwitch = await reg.getForConversation(convId);
    expect(duringSwitch?.summary()).toMatchObject({ done: false, failed: false });
    await r.del(`${PREFIX}askrun:${convId}`);
    expect((await reg.getForConversation(convId))?.summary()).toMatchObject({ done: true, failed: true });
  });

  it("watching a run on the other replica doesn't hold up this replica's other Redis commands", async () => {
    // The stream's XREAD BLOCK went out on the shared connection: everything else of this replica waited behind it
    // for up to 5 s (2026-12-04, 2–7 s run-status answers on the replica not running the run)
    const convId = crypto.randomUUID();
    const runId = await runOnB(convId);
    const r = cluster.redis!;
    await r.set(`${PREFIX}askrun:${convId}`, `${podB.podId}/${runId}`, "EX", 60);
    const remote = await reg.get(runId);
    expect(remote).not.toBeNull();
    const ctrl = new AbortController();
    const reading = (async () => {
      const frames: string[] = [];
      for await (const f of remote!.stream(0, ctrl.signal)) frames.push(f);
      return frames;
    })();
    await new Promise((res) => setTimeout(res, 150)); // the read is blocked waiting for frames now
    const t0 = Date.now();
    await r.get(`${PREFIX}askrun-cur:${convId}`);
    await reg.getForConversation(convId);
    expect(Date.now() - t0).toBeLessThan(500);
    const t1 = Date.now();
    ctrl.abort(); // the page went away: the read ends now, not when its 5 s block runs out
    await reading;
    expect(Date.now() - t1).toBeLessThan(1000);
    await r.del(`${PREFIX}askrun:${convId}`);
  });

  it("a long (>30 min) run whose K_CUR/K_USER expired is still found via its live claim and renews indexes on refresh", async () => {
    const r = cluster.redis!;

    // 1) Remote replica's run: K_CUR expired after 30 min, but the cluster claim (renewed every 20s) + K_META are still alive
    const convRemote = crypto.randomUUID();
    const runId = await runOnB(convRemote);
    await r.set(`${PREFIX}askrun:${convRemote}`, `${podB.podId}/${runId}`, "EX", 60);
    await r.del(`${PREFIX}askrun-cur:${convRemote}`);

    // Fallback to claim finds the run (no 404!), blocks duplicate start, and self-heals K_CUR
    const found = await reg.getForConversation(convRemote);
    expect(found?.runId).toBe(runId);
    expect(found?.done).toBe(false);
    await new Promise((res) => setTimeout(res, 50));
    expect(await r.get(`${PREFIX}askrun-cur:${convRemote}`)).toBe(runId);
    const conflictOutcome = await reg.start(deps, convRemote, user, "dup", async function* () {}).then(
      () => "started",
      (e: unknown) => (e instanceof RunConflict ? "conflict" : String(e)),
    );
    expect(conflictOutcome).toBe("conflict");
    await r.del(`${PREFIX}askrun:${convRemote}`, `${PREFIX}askrun-cur:${convRemote}`, `${PREFIX}askrun-meta:${runId}`);

    // 2) Local run: even if K_CUR & K_USER expired/evicted mid-run, refreshMirrorIndexes() restores both
    const convLocal = crypto.randomUUID();
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const local = await reg.start(deps, convLocal, user, "超长任务", async function* () {
      yield `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`;
      await held;
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    await cluster.flush();
    await r.del(`${PREFIX}askrun-cur:${convLocal}`, `${PREFIX}askrun-user:${user.id}`);
    expect(await r.get(`${PREFIX}askrun-cur:${convLocal}`)).toBeNull();

    local.refreshMirrorIndexes();
    await cluster.flush();
    expect(await r.get(`${PREFIX}askrun-cur:${convLocal}`)).toBe(local.runId);
    expect(await r.zscore(`${PREFIX}askrun-user:${user.id}`, local.runId)).not.toBeNull();

    release();
    await local.waitDone(3000);
  });

  it("an adopted run preserves original started_at and continues Redis stream frame IDs without XADD collision", async () => {
    const r = cluster.redis!;
    const convId = crypto.randomUUID();
    const runId = crypto.randomUUID().replaceAll("-", "");
    const origStartedAt = Math.floor(Date.now() / 1000) - 600;

    // Seed pre-handover frames 0-1, 0-2 and meta from the draining old replica
    await r.xadd(`${PREFIX}askrun-frames:${runId}`, "0-1", "f", `data: ${JSON.stringify({ type: "delta", text: "before-1" })}\n\n`);
    await r.xadd(`${PREFIX}askrun-frames:${runId}`, "0-2", "f", `data: ${JSON.stringify({ type: "delta", text: "before-2" })}\n\n`);
    await r.hset(`${PREFIX}askrun-meta:${runId}`, {
      conv: convId,
      user_id: user.id,
      pod: "old-replica",
      request_id: "",
      active_at: String(origStartedAt + 590),
      summary: JSON.stringify({
        conversation_id: convId,
        title: "接手测试",
        question: "接手测试",
        images: [],
        started_at: origStartedAt,
        finished_at: null,
        elapsed_seconds: 590,
        done: false,
        cancelled: false,
        failed: false,
        current_step: "调用工具: Bash",
        step_type: "tool",
        tool_name: "Bash",
        step_count: 7,
        events: 2,
      }),
    });
    // Omit frame_offset & started_at on purpose to verify backwards-compatible fallback from Redis stream & meta too
    await r.set(
      `${PREFIX}askrun-handover:${runId}`,
      JSON.stringify({ run_id: runId, conversation_id: convId, user_id: user.id, question: "接手测试", kind: "test_adopt_seq", kwargs: { conv_id: convId }, checkpoint: {} }),
      "EX",
      900,
    );
    await r.sadd(`${PREFIX}askrun-handovers`, runId);

    reg.resumers["test_adopt_seq"] = () => async function* () {
      yield `data: ${JSON.stringify({ type: "delta", text: "after-3" })}\n\n`;
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    };

    const adopted = await reg.tryAdopt(runId);
    expect(adopted).toBe(true);
    const local = reg.getLocal(runId);
    expect(local).not.toBeNull();
    expect(local!.startedAt).toBe(origStartedAt);
    expect(local!.currentStepCount).toBe(7);
    await local!.waitDone(3000);
    await cluster.flush();

    // Redis stream must contain 0-1, 0-2, 0-3, 0-4 (no XADD ID collision!) plus end marker
    const entries = (await r.xrange(`${PREFIX}askrun-frames:${runId}`, "-", "+")) as [string, string[]][];
    const dataIds = entries.filter(([, kv]) => kv[0] === "f").map(([id]) => id);
    expect(dataIds).toEqual(["0-1", "0-2", "0-3", "0-4"]);

    // Local stream(0) replays pre-handover frames from Redis followed by post-handover local frames in exact ID order
    const replayed: string[] = [];
    for await (const f of local!.stream(0)) {
      if (!f.startsWith(":")) replayed.push(f);
    }
    expect(replayed.map((f) => f.split("\n")[0])).toEqual(["id: 1", "id: 2", "id: 3", "id: 4"]);
    expect(replayed.map((f) => (JSON.parse(f.split("\n")[1]!.slice(6)) as { text?: string; type: string }).text ?? "done")).toEqual([
      "before-1",
      "before-2",
      "after-3",
      "done",
    ]);
  });

  it("shares GitHub release cache in Redis across cold replicas and refreshes stale entries via SWR", async () => {
    const { vi } = await import("vitest");
    const { fetchLatestGithubRelease, resetReleaseCache } = await import("../src/routes/updates");
    const r = cluster.redis!;
    const repo = `ddong8/memento-redis-cache-${crypto.randomUUID().slice(0, 8)}`;
    const redisKey = `memento:update:gh_release:${repo}`;
    const testSettings = { ...ctx.settings, githubRepo: repo, updateCacheTtl: 300 };

    let fetchCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          tag_name: fetchCalls === 1 ? "v1.0.182" : "v1.0.183",
          name: "Release",
          body: "notes",
          published_at: "2026-12-05T00:00:00Z",
          assets: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    try {
      resetReleaseCache();
      await r.del(redisKey);

      // 1) Replica A cold miss -> fetches GitHub once & populates Redis
      const first = await fetchLatestGithubRelease(testSettings, false, r);
      expect(first?.tag_name).toBe("v1.0.182");
      expect(fetchCalls).toBe(1);

      // 2) Replica B cold local memory -> hits Redis shared cache with ZERO GitHub HTTP calls
      resetReleaseCache();
      const second = await fetchLatestGithubRelease(testSettings, false, r);
      expect(second?.tag_name).toBe("v1.0.182");
      expect(fetchCalls).toBe(1);

      // 3) Stale entry in Redis -> returns cached payload immediately (SWR) and refreshes in background
      resetReleaseCache();
      const staleTime = Date.now() / 1000 - 600;
      await r.set(
        redisKey,
        JSON.stringify({ time: staleTime, data: { tag_name: "v1.0.182", assets: [] } }),
        "EX",
        3600,
      );
      const swr = await fetchLatestGithubRelease(testSettings, false, r);
      expect(swr?.tag_name).toBe("v1.0.182");

      // Wait briefly for SWR background refresh to settle and update Redis
      for (let i = 0; i < 20 && fetchCalls < 2; i++) {
        await new Promise((res) => setTimeout(res, 20));
      }
      expect(fetchCalls).toBe(2);
      await new Promise((res) => setTimeout(res, 30));
      const updatedRaw = await r.get(redisKey);
      expect(updatedRaw).toBeTruthy();
      expect((JSON.parse(updatedRaw!) as { data: { tag_name: string } }).data.tag_name).toBe("v1.0.183");
    } finally {
      fetchSpy.mockRestore();
      resetReleaseCache();
      await r.del(redisKey).catch(() => {});
    }
  });
});
