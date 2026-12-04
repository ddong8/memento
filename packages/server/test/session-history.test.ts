import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { keepChatImage, prepareAgentImages } from "../src/services/chat-images";
import { foldExchange, normalizeTimeline, type RawMessageRow, type TimelineTurn } from "../src/services/session-timeline";

// "会话的历史消息显示不正常" + "我带了截图啊" (2026-12-03): Claude Code's compaction summary showed as a huge user
// bubble, older session turns were appended after today's, and the screenshot never reached the agent.
const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers ```tsx\nconst a = 1;";

describe("conversation history from an agent session", () => {
  it("doesn't turn Claude Code's compaction summary into a user message", () => {
    const rows: RawMessageRow[] = [
      { lineNumber: 1, role: "user", messageType: "user", content: "修一下登录", metadata: {}, timestamp: "2026-11-12 14:00:00+00" },
      { lineNumber: 2, role: "assistant", messageType: "assistant", content: "好的", metadata: {}, timestamp: "2026-11-12 14:00:05+00" },
      { lineNumber: 3, role: "user", messageType: "user", content: SUMMARY, metadata: {}, timestamp: "2026-11-12 15:00:00+00" },
      { lineNumber: 4, role: "user", messageType: "user", content: "继续", metadata: {}, timestamp: "2026-11-12 15:01:00+00" },
    ];
    const turns = foldExchange(rows, "claude_code");
    expect(turns.map((t) => t.content)).toEqual(["修一下登录", "好的", "继续"]);
  });

  it("drops stored summaries and puts a late older exchange back in time order, replies staying with their question", () => {
    const stored: TimelineTurn[] = [
      { role: "user", content: "11-12 的问题", created_at: "2026-11-12T14:00:00Z" },
      { role: "assistant", content: "11-12 的回答", created_at: "2026-11-12T14:05:00Z" },
      { role: "user", content: "12-03 的问题", created_at: "2026-12-03T11:18:25.838Z" },
      { role: "assistant", content: "12-03 的回答", created_at: "2026-12-03T11:51:00.072Z" },
      { role: "user", content: SUMMARY, created_at: "2026-11-16T06:00:24.687000+00:00" },
      { role: "user", content: "11-13 的旧问题", created_at: "2026-11-13T17:41:52.851000+00:00" },
      { role: "assistant", content: "11-13 的旧回答" },
    ];
    const { turns, changed } = normalizeTimeline(stored);
    expect(changed).toBe(true);
    expect(turns.map((t) => t.content)).toEqual(["11-12 的问题", "11-12 的回答", "11-13 的旧问题", "11-13 的旧回答", "12-03 的问题", "12-03 的回答"]);
  });

  it("leaves an already clean, ordered history untouched", () => {
    const stored: TimelineTurn[] = [
      { role: "user", content: "a", created_at: "2026-12-01T00:00:00Z" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" }, // no time: stays after the one before
      { role: "user", content: "d", created_at: "2026-12-02T00:00:00Z" },
    ];
    const { turns, changed } = normalizeTimeline(stored);
    expect(changed).toBe(false);
    expect(turns).toBe(stored);
  });
});

describe("images for an agent on a device", () => {
  const storageDir = mkdtempSync(join(tmpdir(), "memento-img-"));
  afterAll(() => rmSync(storageDir, { recursive: true, force: true }));
  const settings = { storageDir } as unknown as Settings;
  const db = {} as Db; // the device-version lookup fails → plain image_<n> names
  const conv = "40858dab-df70-409b-a1ee-ec51a8b50e7d";
  const png = `data:image/png;base64,${Buffer.from("fake-png").toString("base64")}`;

  it("sends the data with names, keeps a copy, and tells the agent where the file is", async () => {
    const out = await prepareAgentImages(settings, db, "u1", conv, "memento-dev", [png]);
    expect(out.data).toEqual([png]);
    expect(out.names).toEqual(["image_1.png"]);
    expect(out.paths).toEqual([`/tmp/memento_images/${conv}/image_1.png`]);
    expect(out.note).toContain("【用户上传了图片 #1】");
    expect(out.note).toContain(`/tmp/memento_images/${conv}/image_1.png`);
  });

  it("a path already in storage is read back and sent as data (never the bare path)", async () => {
    await keepChatImage(settings, "u1", conv, "image_6b1157f829e0_1.jpg", Buffer.from("jpeg-bytes"));
    const out = await prepareAgentImages(settings, db, "u1", conv, "memento-dev", [`/tmp/memento_images/${conv}/image_6b1157f829e0_1.jpg`]);
    expect(out.data).toHaveLength(1);
    expect(out.data[0]).toMatch(/^data:image\/jpeg;base64,/);
    expect(Buffer.from(out.data[0]!.split(",")[1]!, "base64").toString()).toBe("jpeg-bytes");
  });

  it("an image it can't read is left out rather than sent as a path", async () => {
    const out = await prepareAgentImages(settings, db, "u1", conv, "memento-dev", [`/tmp/memento_images/${conv}/image_missing_1.png`]);
    expect(out).toEqual({ data: [], names: [], paths: [], note: "" });
  });
});

describe("the same question twice", () => {
  it("keeps one question with the real reply when a stopped run and the session's copy both landed", () => {
    const stored: TimelineTurn[] = [
      { role: "user", content: "还有memento切换到单机版后，单机版发送对话，对应的agent没有响应", created_at: "2026-12-03T09:11:05.992Z", task_id: "a218" },
      { role: "assistant", content: "⏹ 任务已被用户停止。", created_at: "2026-12-03T10:22:23.790Z", task_id: "a218" },
      { role: "user", content: "还有memento切换到单机版后，单机版发送对话，对应的agent没有响应", created_at: "2026-12-03T09:11:06.580Z", line_number: 6870 },
      { role: "assistant", content: "根因：单机网页默认设备是自动……", created_at: "2026-12-03T09:22:38.271Z", line_number: 6871 },
      { role: "user", content: "下一句", created_at: "2026-12-03T10:17:20Z" },
    ];
    const { turns, changed } = normalizeTimeline(stored);
    expect(changed).toBe(true);
    expect(turns.map((t) => t.content)).toEqual(["还有memento切换到单机版后，单机版发送对话，对应的agent没有响应", "根因：单机网页默认设备是自动……", "下一句"]);
    expect(turns[0]).toMatchObject({ task_id: "a218", line_number: 6870 });
  });

  it("the same words asked again much later are two questions", () => {
    const stored: TimelineTurn[] = [
      { role: "user", content: "继续", created_at: "2026-12-03T09:00:00Z" },
      { role: "assistant", content: "好" },
      { role: "user", content: "继续", created_at: "2026-12-03T10:00:00Z" },
      { role: "assistant", content: "好的" },
    ];
    expect(normalizeTimeline(stored).changed).toBe(false);
  });

  it("two subagent prompts that begin alike are two questions, not one", () => {
    const head = "你是子任务执行者。请在仓库 /Users/x/dev/memento 中完成以下工作，完成后汇报改了哪些文件、如何验证、还有哪些没做。任务：";
    const stored: TimelineTurn[] = [
      { role: "user", content: `${head}拆出设备选择区`, created_at: "2026-12-03T09:00:00Z", line_number: 10 },
      { role: "assistant", content: "拆好了" },
      { role: "user", content: `${head}清理 any 类型`, created_at: "2026-12-03T09:01:00Z", line_number: 12 },
      { role: "assistant", content: "清好了" },
    ];
    expect(normalizeTimeline(stored).changed).toBe(false);
  });

  it("the same session line read twice at the same moment folds into one", () => {
    const stored: TimelineTurn[] = [
      { role: "user", content: "看下日志", created_at: "2026-12-03T09:00:00.000Z", line_number: 10 },
      { role: "assistant", content: "好" },
      { role: "user", content: "看下日志", created_at: "2026-12-03T09:00:00.500Z", line_number: 40 },
      { role: "assistant", content: "日志里有 3 条错误" },
    ];
    const { turns, changed } = normalizeTimeline(stored);
    expect(changed).toBe(true);
    expect(turns.filter((t) => t.role === "user")).toHaveLength(1);
  });
});

// A run stopped from the page: the device's result arrives after the stop and used to be thrown away, leaving
// "⏹ 任务已被用户停止" in place of 70 minutes of the agent's work (2026-12-03).
import { askConversations, deviceTasks } from "../src/db/pulled/schema";
import { saveFinishedTask } from "../src/routes/tasks";
import { fillStoppedTurn, recordStoppedOrphans } from "../src/services/ask-store";
import { addUser, setupApp, TEST_DB } from "./helpers";
import { eq } from "drizzle-orm";

describe.skipIf(!TEST_DB)("a stopped run keeps what the agent said (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("saves the late result of a cancelled task and puts the reply into the stopped turn", async () => {
    ctx = await setupApp();
    const u = await addUser(ctx.db);
    const convId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: convId, userId: u.id, title: "t", turns: [], config: {} });
    await ctx.db.insert(deviceTasks).values({
      id: taskId,
      deviceId: "dev-1",
      userId: u.id,
      action: "agent",
      payload: { conversation_id: convId, prompt: "单机版发送对话，agent 没有响应", binary: "claude" },
      status: "running",
      timeoutSeconds: 7200,
    });
    // Stopped from the page: marked cancelled, a placeholder turn written
    await ctx.db.update(deviceTasks).set({ status: "cancelled", finishedAt: new Date().toISOString() }).where(eq(deviceTasks.id, taskId));
    await recordStoppedOrphans(ctx.db, convId, [taskId]);
    let [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
    expect((conv!.turns as TimelineTurn[]).at(-1)!.content).toMatch(/^⏹/);

    // The device's result comes in afterwards
    const stdout = JSON.stringify({ type: "result", subtype: "success", result: "根因：单机网页默认设备是自动，服务端把 auto 当设备名。" });
    expect(await saveFinishedTask(ctx.db, taskId, { status: "cancelled", stdout, events: [{ kind: "text", text: "根因：单机网页默认设备是自动" }], session_id: "8855b66e-e6ac-4f49-a32c-20e08ecdcbab" })).toBe(false);
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId));
    expect(task!.status).toBe("cancelled");
    expect(task!.stdout).toBe(stdout);
    expect(task!.sessionId).toBe("8855b66e-e6ac-4f49-a32c-20e08ecdcbab");

    expect(await fillStoppedTurn(ctx.db, taskId)).toBe(true);
    [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
    const last = (conv!.turns as TimelineTurn[]).at(-1)!;
    expect(last.content).toContain("根因");
    expect(last.content).toMatch(/⏹ 任务已被用户停止。$/);
  });
});

// "按钮和灵动岛与真实回复状态不同步" (2026-12-04): a conversation continuing a Claude Code session got memento's
// running reply copied in half-way (a finished-looking reply while the run still went), and on save the copy stayed,
// ahead of the run's own question and answer.
import { dropCopiesOfRun as dropCopies, mergeSession as mergeS } from "../src/services/session-timeline";
describe("a run in a conversation that continues the agent's session", () => {
  const row = (line: number, role: string, content: string, ts: string, meta: Record<string, unknown> = {}): RawMessageRow => ({ lineNumber: line, role, messageType: role, content, metadata: meta, timestamp: ts });
  const sync = (stored: TimelineTurn[], rows: RawMessageRow[]) => normalizeTimeline(mergeS(stored, foldExchange(rows, "claude_code")).turns).turns;
  const prev: TimelineTurn[] = [
    { role: "user", content: "上一问", created_at: "2026-12-03T22:59:08.360Z" },
    { role: "assistant", content: "上一答", created_at: "2026-12-03T23:24:18.176Z", task_id: "606d", line_number: 8629 },
  ];
  const partial = [
    row(8628, "user", "上一问", "2026-12-03 22:59:08.500+00"),
    row(8629, "assistant", "上一答", "2026-12-03 23:24:00+00"),
    row(8826, "user", "全部做完", "2026-12-03 23:46:15.615+00"),
    row(8827, "assistant", "还剩三块工作，先把文件分类", "2026-12-03 23:47:00+00"),
  ];
  const answer = "还剩三块工作，先把文件分类\n\n……第三批已提交\n\n另外，机器人提交还在跑";
  const save = (stored: TimelineTurn[]) => [
    ...dropCopies(stored, "全部做完", answer, Date.parse("2026-12-03T23:46:12.565Z")),
    { role: "user" as const, content: "全部做完", created_at: "2026-12-03T23:46:12.565Z" },
    { role: "assistant" as const, content: answer, created_at: "2026-12-04T00:28:49.847Z", task_id: "4030" },
  ];
  const shape = (t: TimelineTurn[]) => t.map((x) => `${x.role}:${String(x.content).slice(0, 6)}${x.task_id ? "(run)" : ""}`);

  it("a copy synced half-way through is dropped whole when the run saves, the run's question and answer kept in order", () => {
    const stored = save(sync(prev, partial));
    expect(shape(stored)).toEqual(["user:上一问", "assistant:上一答(run)", "user:全部做完", "assistant:还剩三块工作(run)"]);
    const after = sync(stored, [...partial, row(8829, "assistant", "……第三批已提交", "2026-12-04 00:20:00+00")]);
    expect(shape(after)).toEqual(shape(stored));
  });

  it("a conversation already stored with the half copy beside the run is repaired", () => {
    const broken: TimelineTurn[] = [
      ...prev,
      { role: "assistant", content: "还剩三块工作，先把文件分类", created_at: "2026-12-04T00:28:12Z", line_number: 8827 },
      { role: "user", content: "全部做完", created_at: "2026-12-03T23:46:12.565Z" },
      { role: "assistant", content: answer, created_at: "2026-12-04T00:28:49.847Z", task_id: "4030", line_number: 8827 },
    ];
    const { turns, changed } = normalizeTimeline(broken);
    expect(changed).toBe(true);
    expect(shape(turns)).toEqual(["user:上一问", "assistant:上一答(run)", "user:全部做完", "assistant:还剩三块工作(run)"]);
  });

  it("memento's own turns are never taken for the session's copy", () => {
    const own: TimelineTurn[] = [
      { role: "user", content: "全部做完", created_at: "2026-12-03T23:40:00Z" },
      { role: "assistant", content: "上次的回答", task_id: "older" },
    ];
    expect(dropCopies(own, "全部做完", answer, Date.parse("2026-12-03T23:46:12.565Z"))).toEqual(own);
  });
});

import { askRuns } from "../src/services/ask-runs";
import { syncQuietly } from "../src/services/session-timeline";
describe("syncing the session while memento runs in the conversation", () => {
  it("waits: nothing is read or written until the run is over", async () => {
    const orig = askRuns.getForConversation.bind(askRuns);
    let touched = false;
    const db = new Proxy({}, { get: () => { touched = true; throw new Error("db touched"); } }) as unknown as Db;
    askRuns.getForConversation = (async () => ({ done: false })) as never;
    try {
      expect(await syncQuietly(db, "conv-1")).toBe(false);
      expect(touched).toBe(false);
      askRuns.getForConversation = (async () => ({ done: true })) as never;
      await syncQuietly(db, "conv-1");
      expect(touched).toBe(true); // over: the sync goes ahead (and here meets the fake database)
    } finally {
      askRuns.getForConversation = orig;
    }
  });
});
