import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AskRunRegistry, RunConflict, setStallSeconds, STALLED, type RunStreamFactory } from "../src/services/ask-runs";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_runs.py: a run outlives its readers, readers resume where they left off, a stop
// ends it, one run per conversation, a run stuck without even a ping is ended (the Python server's STALL_SECONDS,
// missing in the TS port: a hung run kept its stop button and Dynamic Island "running" for good), and background
// work is said as such, never "完成" (2026-12-04).
const frame = (p: Record<string, unknown>) => `data: ${JSON.stringify(p)}\n\n`;
const dataLine = (f: string) => f.split("\n").find((l) => l.startsWith("data: "));
const types = (frames: string[]) =>
  frames
    .map(dataLine)
    .filter((l): l is string => Boolean(l))
    .map((l) => (JSON.parse(l.slice(6)) as { type: string }).type);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe.skipIf(!TEST_DB)("ask runs (against Postgres for the user row)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let deps: never;
  let reg: AskRunRegistry;
  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db);
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    reg = new AskRunRegistry();
  });
  afterAll(async () => {
    setStallSeconds(900);
    await ctx?.sql.end();
  });
  const conv = () => crypto.randomUUID();
  const collect = async (gen: AsyncGenerator<string>, limit?: number) => {
    const out: string[] = [];
    for await (const f of gen) {
      if (f.startsWith(":")) continue;
      out.push(f);
      if (limit && out.length >= limit) break;
    }
    return out;
  };

  it("retains ordered replay cursors across multiple wraps", async () => {
    const run = await reg.start(deps, conv(), user, "stream", async function* () {
      for (let i = 0; i < 8020; i++) yield frame({ type: "delta", text: String(i) });
    });
    await run.waitDone(10000);
    if (!("frames" in run)) throw new Error("expected local run");
    const count = run.nextFrameSeq;
    expect(count).toBeGreaterThan(8000);
    expect(run.frames).toHaveLength(4000);
    const tail = await collect(run.stream(count - 3));
    expect(tail.map(line => line.split("\n")[0])).toEqual([count - 2, count - 1, count].map(id => "id: " + id));
  }, 15000);

  it("keeps going after its reader goes away (a phone sent to the background)", async () => {
    const g = gate();
    let saved = false;
    const factory: RunStreamFactory = async function* () {
      yield frame({ type: "conversation_id", id: "c1" });
      await g.p;
      yield frame({ type: "delta", text: "hello" });
      saved = true;
      yield frame({ type: "done" });
    };
    const run = await reg.start(deps, conv(), user, "q", factory, { requestId: crypto.randomUUID() });
    const first = await collect(run.stream(0), 1);
    expect(types(first)).toEqual(["conversation_id"]);
    g.open();
    await run.waitDone(2000);
    expect([run.done, saved]).toEqual([true, true]);
    if (!("frames" in run)) throw new Error("expected local AskRun");
    expect(types(run.frames)).toEqual(["conversation_id", "delta", "done"]);
    expect(run.summary()).toMatchObject({ done: true, current_step: "任务完成", step_type: "done" });
  });

  it("a reader coming back resumes after the last frame it saw", async () => {
    const factory: RunStreamFactory = async function* () {
      for (let i = 0; i < 3; i++) yield frame({ type: "delta", text: String(i) });
    };
    const run = await reg.start(deps, conv(), user, "q", factory);
    await run.waitDone(2000);
    const all = await collect(run.stream(0));
    expect(all.map((f) => f.split("\n")[0])).toEqual(["id: 1", "id: 2", "id: 3"]);
    const resumed = await collect(run.stream(1));
    expect(resumed.map((f) => f.split("\n")[0])).toEqual(["id: 2", "id: 3"]);
    expect(types(resumed)).toEqual(["delta", "delta"]);
  });

  it("one run per conversation; the same request attaches to it", async () => {
    const g = gate();
    const factory: RunStreamFactory = async function* () {
      await g.p;
      yield frame({ type: "done" });
    };
    const c = conv();
    const req = crypto.randomUUID();
    const run = await reg.start(deps, c, user, "q", factory, { requestId: req });
    await expect(reg.start(deps, c, user, "again", factory)).rejects.toBeInstanceOf(RunConflict);
    expect(await reg.start(deps, c, user, "retry", factory, { requestId: req })).toBe(run);
    g.open();
    await run.waitDone(2000);
  });

  it("a stop ends it: the generator is told, readers get the end, the conversation takes a new question", async () => {
    let cleaned = false;
    const factory: RunStreamFactory = async function* (_d, _u, signal) {
      try {
        yield frame({ type: "tool_call" });
        while (!signal.aborted) await sleep(10);
      } finally {
        cleaned = true;
      }
    };
    const c = conv();
    const run = await reg.start(deps, c, user, "q", factory);
    await sleep(30);
    expect((await reg.cancel(c, user.id)).cancelled).toBe(true);
    await run.waitDone(2000);
    expect([run.done, cleaned, run.summary().cancelled]).toEqual([true, true, true]);
    expect(types(run.frames)).toContain("cancelled");
    const again = await reg.start(deps, c, user, "again", async function* () { yield frame({ type: "done" }); });
    await again.waitDone(2000);
    expect(again.done).toBe(true);
  });

  it("a stop before the run's first step still ends it, and the conversation takes a new question", async () => {
    const factory: RunStreamFactory = async function* (_d, _u, signal) {
      yield frame({ type: "tool_call" });
      while (!signal.aborted) await sleep(10);
    };
    const c = conv();
    const run = await reg.start(deps, c, user, "q", factory, { requestId: crypto.randomUUID() });
    expect((await reg.cancel(c, user.id)).cancelled).toBe(true); // no await between start and stop
    await run.waitDone(2000);
    expect(run.done).toBe(true);
    expect(run.summary().cancelled).toBe(true);
    const again = await reg.start(deps, c, user, "again", async function* () { yield frame({ type: "done" }); });
    await again.waitDone(2000);
    expect(again.done).toBe(true);
  });

  it("pings reach live readers but are not kept for replay", async () => {
    const run = await reg.start(deps, conv(), user, "q", async function* () {
      yield ": ping\n\n";
      yield frame({ type: "ping" });
      yield frame({ type: "done" });
    });
    await run.waitDone(2000);
    expect(types(run.frames)).not.toContain("ping");
    expect(types(run.frames).at(-1)).toBe("done");
  });

  it("a run's summary carries its agent, model, device and title, and follows its steps to the end", async () => {
    const step = gate();
    const release = gate();
    const run = await reg.start(
      deps,
      conv(),
      user,
      "Check git status",
      async function* () {
        yield frame({ type: "thinking", text: "let me think" });
        yield frame({ type: "tool_call", name: "run_command", args: { command: "git status" } });
        step.open();
        await release.p;
        yield frame({ type: "delta", text: "all done" });
        yield frame({ type: "done" });
      },
      { executionMode: "claude", model: "claude-sonnet-5-5", deviceName: "work-laptop", title: "Git Status Conversation" },
    );
    await step.p;
    await sleep(20);
    const mid = run.summary();
    expect(mid).toMatchObject({ execution_mode: "claude", model: "claude-sonnet-5-5", device_name: "work-laptop", title: "Git Status Conversation", done: false, step_type: "tool" });
    expect(mid.current_step).toContain("run_command");
    release.open();
    await run.waitDone(2000);
    expect(run.summary()).toMatchObject({ done: true, current_step: "任务完成", step_type: "done" });
  });

  it("a finished run still shows among the user's recent runs, but not among the active ones", async () => {
    const c = conv();
    const run = await reg.start(deps, c, user, "q", async function* () { yield frame({ type: "done" }); });
    await run.waitDone(2000);
    expect((await reg.listForUser(user.id, true)).some((r) => r.conversation_id === c)).toBe(false);
    const recent = (await reg.listForUser(user.id, false)).find((r) => r.conversation_id === c);
    expect(recent?.done).toBe(true);
  });

  it("pings keep a quiet run alive; one silent past the stall limit is ended, said so, and the conversation is free", async () => {
    setStallSeconds(0.3);
    let stopPinging = false;
    const factory: RunStreamFactory = async function* () {
      yield frame({ type: "conversation_id", id: "c20" });
      while (!stopPinging) {
        yield frame({ type: "ping" }); // waiting on a device: nothing to say for a long time
        await sleep(50);
      }
      await new Promise(() => {}); // then stuck for good, not even pinging
    };
    const c = conv();
    const run = await reg.start(deps, c, user, "q", factory);
    await sleep(700);
    expect(run.done).toBe(false); // pings count as progress
    stopPinging = true;
    await run.waitDone(3000);
    expect(run.done).toBe(true);
    expect(run.summary()).toMatchObject({ failed: true, current_step: STALLED });
    expect(types(run.frames).at(-1)).toBe("error");
    // A reader attached now gets the end instead of waiting forever
    expect(types(await collect(run.stream(0))).at(-1)).toBe("error");
    setStallSeconds(900);
    const again = await reg.start(deps, c, user, "again", async function* () { yield frame({ type: "done" }); });
    await again.waitDone(2000);
    expect(again.done).toBe(true);
  });

  it("background work is said as such, never 完成; when it returns the run goes back to thinking", async () => {
    const atBg = gate();
    const goOn = gate();
    const cleared = gate();
    const finish = gate();
    const factory: RunStreamFactory = async function* () {
      yield frame({ type: "tool_call", name: "run_on_device", args: { prompt: "视频超分完成了吗？没完成就等它完成" } });
      yield frame({ type: "task_event", event: { kind: "background", tasks: [{ id: "t1", description: "等待 ffmpeg 超分完成" }] } });
      atBg.open();
      await goOn.p;
      yield frame({ type: "task_event", event: { kind: "background", tasks: [] } });
      cleared.open();
      await finish.p;
      yield frame({ type: "done" });
    };
    const run = await reg.start(deps, conv(), user, "视频超分完成了吗", factory);
    await atBg.p;
    await sleep(10);
    expect(run.summary().step_type).toBe("background");
    expect(run.summary().current_step).toContain("后台运行中");
    expect(run.summary().current_step).not.toContain("完成");
    goOn.open();
    await cleared.p;
    await sleep(10);
    expect(run.summary()).toMatchObject({ step_type: "thinking", current_step: "后台结果已返回，继续推理中..." });
    finish.open();
    await run.waitDone(2000);
  });
});

import { publishEvent, subscribeStream } from "../src/services/sse";
import { askRuns } from "../src/services/ask-runs";
import { createAccessToken } from "../src/auth/jwt";
// The page, the history drawer and the running monitor listen for "ask_run" (start/end) and "ask_run_step"
// (/api/events/stream). The TS port sent "ask_run_started"/"ask_run_finished" and no steps: nothing arrived, they fell
// back to slow polling and showed a run's state late (2026-12-04).
describe.skipIf(!TEST_DB)("a run's start, steps and end reach the user's open pages", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("as ask_run and ask_run_step, to that user only", async () => {
    ctx = await setupApp();
    const me = await addUser(ctx.db);
    const other = await addUser(ctx.db);
    const deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    const ac = new AbortController();
    const read = async (stream: ReadableStream<Uint8Array>, into: { type: string; data: Record<string, unknown> }[]) => {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value);
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (line) into.push(JSON.parse(line.slice(6)));
          }
        }
      } catch {
        /* aborted */
      }
    };
    const mine: { type: string; data: Record<string, unknown> }[] = [];
    const theirs: { type: string; data: Record<string, unknown> }[] = [];
    void read(subscribeStream(me.id, Date.now() / 1000, ac.signal), mine);
    void read(subscribeStream(other.id, Date.now() / 1000, ac.signal), theirs);
    const reg = new AskRunRegistry();
    const c = crypto.randomUUID();
    const run = await reg.start(deps, c, me, "修一下登录", async function* () {
      yield frame({ type: "tool_call", name: "run_command", args: { command: "git status" } });
      await sleep(20);
      yield frame({ type: "done" });
    });
    await run.waitDone(2000);
    await sleep(50);
    ac.abort();
    const runs = mine.filter((e) => e.type === "ask_run");
    expect(runs.map((e) => e.data.done)).toEqual([false, true]);
    expect(runs[0]!.data).toMatchObject({ conversation_id: c, title: "修一下登录" });
    expect(mine.some((e) => e.type === "ask_run_step" && e.data.conversation_id === c && String(e.data.current_step).includes("run_command"))).toBe(true);
    expect(theirs.filter((e) => e.type.startsWith("ask_run"))).toEqual([]);
  });

  it("high-frequency ask_run_step events and other users never evict critical ask_run replay events", async () => {
    const me = await addUser(ctx.db);
    const noisyOther = await addUser(ctx.db);
    const floor = Date.now() / 1000 - 0.001;
    const convId = crypto.randomUUID();

    // Critical lifecycle event for `me`
    publishEvent("ask_run", { conversation_id: convId, done: false }, me.id);
    // Flood >60 high-frequency step updates for `me` AND >60 events for another user
    for (let i = 1; i <= 80; i++) {
      publishEvent("ask_run_step", { conversation_id: convId, step_count: i, current_step: `step-${i}` }, me.id);
      publishEvent("ask_run", { conversation_id: crypto.randomUUID(), done: i % 2 === 0 }, noisyOther.id);
    }

    const ac = new AbortController();
    const replayed: { type: string; data: Record<string, unknown> }[] = [];
    const reader = subscribeStream(me.id, floor, ac.signal).getReader();
    const dec = new TextDecoder();
    let buf = "";
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        sleep(60).then(() => ({ value: undefined, done: true as const })),
      ]);
      if (next.done || !next.value) break;
      buf += dec.decode(next.value);
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (line) replayed.push(JSON.parse(line.slice(6)));
      }
      if (replayed.some((e) => e.type === "ask_run") && replayed.some((e) => e.type === "ask_run_step")) break;
    }
    ac.abort();

    // Critical ask_run start event survived 160 subsequent events; steps collapsed to only the latest step-80
    expect(replayed.filter((e) => e.type === "ask_run" && e.data.conversation_id === convId)).toHaveLength(1);
    const steps = replayed.filter((e) => e.type === "ask_run_step" && e.data.conversation_id === convId);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.data.current_step).toBe("step-80");
  });

  it("conversation detail returns active_run atomically and bypasses 304 while a run is active", async () => {
    const owner = await addUser(ctx.db, { role: "owner" });
    const tok = await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, ctx.settings.accessTokenExpireMinutes);
    const headers = { authorization: `Bearer ${tok}` };

    const created = await ctx.app.request("/api/ask/conversations/ensure-by-session", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ session_id: `sess-atomic-${crypto.randomUUID()}`, execution_mode: "claude" }),
    });
    expect(created.status).toBe(200);
    const { id: convId } = (await created.json()) as { id: string };

    // 1) Idle: active_run is null, ETag is present and If-None-Match yields 304
    const idleRes = await ctx.app.request(`/api/ask/conversations/${convId}`, { headers });
    expect(idleRes.status).toBe(200);
    const idleEtag = idleRes.headers.get("etag");
    expect(idleEtag).toBeTruthy();
    expect(((await idleRes.json()) as { active_run: unknown }).active_run).toBeNull();

    const idle304 = await ctx.app.request(`/api/ask/conversations/${convId}`, {
      headers: { ...headers, "if-none-match": idleEtag! },
    });
    expect(idle304.status).toBe(304);

    // 2) Active run: even with matching idle ETag, must return 200 + active_run (no-store, no stale 304)
    const g = gate();
    const deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    const run = await askRuns.start(deps, convId, owner, "原子检查", async function* () {
      yield frame({ type: "task_progress", status: "running" });
      await g.p;
      yield frame({ type: "done" });
    });
    try {
      const activeRes = await ctx.app.request(`/api/ask/conversations/${convId}`, {
        headers: { ...headers, "if-none-match": idleEtag! },
      });
      expect(activeRes.status).toBe(200);
      expect(activeRes.headers.get("etag")).toBeNull();
      expect(activeRes.headers.get("cache-control")).toContain("no-store");
      const activeBody = (await activeRes.json()) as { active_run: { done: boolean; question: string } | null };
      expect(activeBody.active_run).toMatchObject({ done: false, question: "原子检查" });
    } finally {
      g.open();
      await run.waitDone(2000);
    }

    // 3) After run finishes: active_run returns to null and ETag resumes
    const doneRes = await ctx.app.request(`/api/ask/conversations/${convId}`, { headers });
    expect(doneRes.status).toBe(200);
    expect(doneRes.headers.get("etag")).toBeTruthy();
    expect(((await doneRes.json()) as { active_run: unknown }).active_run).toBeNull();
  });

  it("appendConversationTurns uses in-DB JSONB fast path for long compacted conversations and falls back for session-copy dedup", async () => {
    const { eq } = await import("drizzle-orm");
    const { askConversations } = await import("../src/db/pulled/schema");
    const { appendConversationTurns, loadConversationTurns, replaceConversationTurnsTx } = await import("../src/services/ask-store");

    const owner = await addUser(ctx.db, { role: "owner" });
    const convId = crypto.randomUUID();
    const heavyTurn = (idx: number) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: `answer-${idx}`,
      ...(idx % 2 === 1
        ? {
            toolCalls: [
              {
                id: `tc-${idx}`,
                name: "run_on_device",
                status: "executed",
                result: {
                  status: "succeeded",
                  stdout: `answer-${idx}`,
                  events: [
                    { kind: "thinking", text: "heavy thinking blob" },
                    { kind: "tool", name: "Bash", detail: "x".repeat(600), output: "y".repeat(800), status: "done" },
                  ],
                },
              },
            ],
          }
        : {}),
    });

    // Seed 42 turns with _turns_compacted=true: indices 0..1 already slim, indices 2..41 rich (40 turns).
    // Appending 2 new turns slides indices 2..3 out of the 40-turn rich window.
    const initialTurns = Array.from({ length: 42 }, (_, i) => heavyTurn(i));
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: owner.id,
      title: "fast path append",
      turns: initialTurns,
      messageCount: initialTurns.length,
      config: { _turns_compacted: true, execution_mode: "claude" },
    });

    const res1 = await appendConversationTurns(ctx.db, convId, {
      question: "new question 42",
      answer: "new answer 43",
      executionMode: "claude",
    });
    expect(res1.messageCount).toBe(44);

    const [afterFast] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId)).limit(1);
    expect(afterFast!.turnsStorage).toBe("table");
    expect(afterFast!.turns).toEqual([]);
    const turns1 = (await loadConversationTurns(ctx.db, convId, afterFast!.turnsStorage)) as Array<{
      content: string;
      toolCalls?: Array<{ result?: Record<string, unknown> }>;
    }>;
    expect(turns1).toHaveLength(44);
    expect(turns1[42]!.content).toBe("new question 42");
    expect(turns1[43]!.content).toBe("new answer 43");
    // Boundary turn index 3 slid out of the last 40 turns -> events stripped & duplicate stdout cleared in-DB!
    const boundaryResult = turns1[3]!.toolCalls?.[0]?.result;
    expect(boundaryResult).toBeDefined();
    expect("events" in boundaryResult!).toBe(false);
    expect(boundaryResult!.stdout).toBe("");
    // Turn index 5 is still inside the last 40 turns (4..43) -> kept rich verbatim!
    const richResult = turns1[5]!.toolCalls?.[0]?.result;
    expect(Array.isArray(richResult?.events)).toBe(true);
    expect((richResult!.events as unknown[]).length).toBe(2);

    // Fallback check: insert a session-imported copy (line_number set, no task_id) matching the next run's question.
    // appendConversationTurns must detect it in tail rows and drop the duplicate copy cleanly.
    const dupAt = new Date().toISOString();
    const withSessionCopy = [
      ...turns1,
      { role: "user", content: "dedup question", created_at: dupAt, line_number: 99 },
      { role: "assistant", content: "stale session copy", created_at: dupAt, line_number: 100 },
    ];
    await ctx.db.transaction(async (tx) => {
      await replaceConversationTurnsTx(tx, convId, withSessionCopy);
    });

    const res2 = await appendConversationTurns(ctx.db, convId, {
      question: "dedup question",
      answer: "authoritative run answer",
      userCreatedAt: dupAt,
      executionMode: "claude",
    });
    expect(res2.messageCount).toBe(46); // 44 + 2 (session copy of 2 turns dropped, replaced by authoritative 2 turns)
    const turns2 = (await loadConversationTurns(ctx.db, convId)) as Array<{ role: string; content: string }>;
    expect(turns2.filter((t) => t.role === "user" && t.content === "dedup question")).toHaveLength(1);
    expect(turns2.at(-1)!.content).toBe("authoritative run answer");
  });
});
