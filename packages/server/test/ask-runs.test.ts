import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AskRunRegistry, RunConflict, setStallSeconds, STALLED, type RunStreamFactory } from "../src/services/ask-runs";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_runs.py: a run outlives its readers, readers resume where they left off, a stop
// ends it, one run per conversation, a run stuck without even a ping is ended (the Python server's STALL_SECONDS,
// missing in the TS port: a hung run kept its stop button and Dynamic Island "running" for good), and background
// work is said as such, never "完成" (2026-12-04).
const frame = (p: Record<string, unknown>) => `data: ${JSON.stringify(p)}\n\n`;
const types = (frames: string[]) => frames.filter((f) => f.startsWith("data: ")).map((f) => (JSON.parse(f.slice(6)) as { type: string }).type);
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
    expect(types(run.frames)).toEqual(["conversation_id", "delta", "done"]);
    expect(run.summary()).toMatchObject({ done: true, current_step: "任务完成", step_type: "done" });
  });

  it("a reader coming back resumes after the last frame it saw", async () => {
    const factory: RunStreamFactory = async function* () {
      for (let i = 0; i < 3; i++) yield frame({ type: "delta", text: String(i) });
    };
    const run = await reg.start(deps, conv(), user, "q", factory);
    await run.waitDone(2000);
    expect(types(await collect(run.stream(1)))).toEqual(["delta", "delta"]);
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
