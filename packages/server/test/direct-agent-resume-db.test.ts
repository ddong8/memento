// Ported from server/tests/test_agent_run_states.py (test_resume_follows_the_task_already_on_the_device,
// test_attach_picks_up_a_task_that_ended_during_the_handover, test_attach_refuses_a_task_of_another_user,
// test_attach_to_a_missing_task_fails_instead_of_dispatching): a replica that takes a direct agent run over at a
// release follows the task the old one dispatched, never dispatches it again, and gives up at once on a task that
// is gone instead of holding the run until its two-hour timeout (missing in the TS port until 2026-12-09).
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { askConversations, deviceTasks } from "../src/db/pulled/schema";
import { loadConversationTurns } from "../src/services/ask-store";
import { directAgentStream } from "../src/services/ask-stream";
import { addUser, setupApp, TEST_DB } from "./helpers";

type Ctx = Awaited<ReturnType<typeof setupApp>>;

describe.skipIf(!TEST_DB)("taking a direct agent run over", () => {
  let ctx: Ctx;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let other: Awaited<ReturnType<typeof addUser>>;

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    owner = await addUser(ctx.db, { role: "owner" });
    other = await addUser(ctx.db);
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const newConv = async () => {
    const id = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id, userId: owner.id, title: "t", turns: [], messageCount: 0 });
    return id;
  };

  const addTask = async (over: Partial<typeof deviceTasks.$inferInsert> = {}) => {
    const id = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id, deviceId: "dev-x", userId: owner.id, action: "agent", payload: {}, status: "running", timeoutSeconds: 7200, ...over });
    return id;
  };

  const resume = async (convId: string, taskId: string) => {
    const deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    const frames: Record<string, unknown>[] = [];
    const started = Date.now();
    for await (const f of directAgentStream(deps, owner, {
      convId,
      question: "跑测试",
      device: "dev-x",
      executionMode: "claude",
      checkpoint: {
        task_id: taskId,
        call_id: "direct_abcd1234",
        call: { id: "direct_abcd1234", tool_call_id: "direct_abcd1234", name: "run_on_device", args: { action: "claude" }, status: "running" },
        action: "agent",
        user_created_at: "2026-10-28T01:00:00+00:00",
        started_at: 1000,
      },
      resume: true,
    })) {
      if (f.startsWith("data: ")) frames.push(JSON.parse(f.slice(6)) as Record<string, unknown>);
    }
    return { frames, ms: Date.now() - started };
  };

  const lastTurn = async (convId: string) => {
    const turns = (await loadConversationTurns(ctx.db, convId)) as { role: string; content: string; created_at?: string; toolCalls?: { id?: string }[] }[];
    return turns.at(-1);
  };

  it("picks up a task that ended during the handover, without dispatching it again", async () => {
    const conv = await newConv();
    const task = await addTask({ status: "succeeded", stdout: "全部通过", exitCode: 0, finishedAt: new Date().toISOString() });
    const { frames } = await resume(conv, task);
    const types = frames.map((f) => f.type);
    expect(types).not.toContain("conversation_id");
    expect(types).not.toContain("tool_call");
    const result = frames.find((f) => f.type === "tool_result")!.result as Record<string, unknown>;
    expect(result).toMatchObject({ task_id: task, status: "succeeded", stdout: "全部通过" });
    const [row] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, task));
    expect(row!.status).toBe("succeeded"); // untouched: not queued again
    const turn = await lastTurn(conv);
    expect(turn?.role).toBe("assistant");
    expect(turn?.content).toContain("全部通过");
  }, 15_000);

  it("gives up at once on a task that is gone", async () => {
    const conv = await newConv();
    const { frames, ms } = await resume(conv, crypto.randomUUID());
    expect(ms).toBeLessThan(2500);
    const result = frames.find((f) => f.type === "tool_result")!.result as Record<string, unknown>;
    expect(result).toMatchObject({ status: "failed", error: "要继续跟进的设备任务不存在" });
    expect((await lastTurn(conv))?.content).toContain("要继续跟进的设备任务不存在");
  });

  it("refuses another user's task and shows nothing of it", async () => {
    const conv = await newConv();
    const task = await addTask({ userId: other.id, status: "succeeded", stdout: "别人的输出", finishedAt: new Date().toISOString() });
    const { frames } = await resume(conv, task);
    expect(JSON.stringify(frames)).not.toContain("别人的输出");
    expect((frames.find((f) => f.type === "tool_result")!.result as Record<string, unknown>).status).toBe("failed");
  });
});
