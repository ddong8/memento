import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, deviceTasks } from "../src/db/pulled/schema";
import { attachDeviceWebSocket, registerTaskFinishedHook } from "../src/routes/tasks";
import { recoverFinishedTaskHook } from "../src/services/ask-store";
import { askRuns } from "../src/services/ask-runs";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_agent_run_states.py: what a direct agent run saves when it ends badly, and how its
// session carries on (the user's rule: 续接会话接在原会话上). Plus the tasks no run follows any more: stopped before a
// new question starts a second agent in the same session (the TS port never called it, 2026-12-04).
const S_OLD = "0198a3b4-0000-7000-8000-00000000000a";
const S_NEW = "0198a3b4-0000-7000-8000-00000000000b";
const S_ORPHAN = "0198a3b4-0000-7000-8000-00000000000c";
const LIMIT = "You've hit your session limit · resets 11:40am (Asia/Shanghai)";

describe.skipIf(!TEST_DB)("direct agent runs that end badly (a device over a real socket, Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let server: HttpServer;
  let base: string;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let jwt: string;
  let ws: WebSocket;
  let reply: (task: { id: string; payload: Record<string, unknown> }) => Record<string, unknown> | null;
  const dispatched: Record<string, unknown>[] = [];
  const held: { id: string; payload: Record<string, unknown> }[] = [];
  const cancels: string[] = [];

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }) as HttpServer;
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    attachDeviceWebSocket(server, { settings: ctx.settings, db: ctx.db, redis: () => null } as never);
    registerTaskFinishedHook(async (d, taskId, watched) => recoverFinishedTaskHook(d.db, taskId, watched)); // as main.ts
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    owner = await addUser(ctx.db, { role: "owner" });
    jwt = await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60);
    const headers = { "x-collector-token": owner.collectorToken!, "x-device-id": "out-dev", "x-device-name": "OUT (Linux)", "x-device-platform": "Linux", "content-type": "application/json" };
    const hb = (await (await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers, body: "{}" })).json()) as { remote_exec_key: string };
    ws = new WebSocket(`ws://${base}/api/tasks/ws/out-dev`, { headers: { "x-collector-token": owner.collectorToken!, "x-remote-exec-key": hb.remote_exec_key } });
    await new Promise<void>((r) => ws.once("message", () => r()));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; task_id?: string; task?: { id: string; payload: Record<string, unknown> } };
      if (msg.type === "task_cancel" && msg.task_id) cancels.push(msg.task_id);
      if (msg.type !== "task_dispatch" || !msg.task) return;
      dispatched.push(msg.task.payload);
      const r = reply(msg.task);
      if (r) ws.send(JSON.stringify({ type: "task_finished", task_id: msg.task.id, ...r }));
      else held.push(msg.task); // still running on the device
    });
  });
  afterAll(async () => {
    ws?.terminate();
    await new Promise<void>((r) => server?.close(() => r()));
    await ctx?.sql.end();
  });

  const ask = async (convId: string | null, question: string, sessionId?: string) => {
    const res = await fetch(`http://${base}/api/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ question, execution_mode: "claude", device_id: "out-dev", conversation_id: convId, ...(sessionId ? { session_id: sessionId } : {}) }),
    });
    const text = await res.text();
    const id = convId ?? /"type":"conversation_id","id":"([0-9a-f-]+)"/.exec(text)![1]!;
    const [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, id));
    return { text, conv: conv!, cfg: conv!.config as Record<string, unknown>, last: (conv!.turns as { role: string; content: string }[]).at(-1)! };
  };

  it("out of quota says so and keeps the session", async () => {
    reply = () => ({ status: "failed", exit_code: 1, error: LIMIT, stdout: LIMIT, session_id: S_OLD });
    const r = await ask(null, "继续修", S_OLD);
    expect(r.last.content).toContain("额度已用完");
    expect(r.last.content).toContain("11:40am");
    expect(r.cfg.session_id).toBe(S_OLD);
  }, 30_000);

  it("a failed run keeps the session the device ran (a new one when resuming found nothing)", async () => {
    reply = () => ({ status: "failed", exit_code: 1, error: "API Error: 529", session_id: S_NEW });
    const r = await ask(null, "再试一次", S_OLD);
    expect(r.cfg.session_id).toBe(S_NEW);
  }, 30_000);

  it("a session gone from the device is dropped, so the next question starts a new one", async () => {
    reply = () => ({ status: "failed", exit_code: 1, error: `No conversation found with session ID: ${S_OLD}`, session_id: S_OLD });
    const r = await ask(null, "接着做", S_OLD);
    expect(r.text).toContain('"session_reset":true');
    expect(r.cfg.session_id ?? "").toBe("");
  }, 30_000);

  it("a task no run follows is stopped first, its question kept, and the new question goes on in its session", async () => {
    reply = () => ({ status: "succeeded", exit_code: 0, stdout: "好了" });
    const first = await ask(null, "开个头");
    const convId = first.conv.id;
    // A task of this conversation left running on the device with nobody following it (a server restart lost its run)
    const orphan = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({
      id: orphan, deviceId: "out-dev", userId: owner.id, action: "agent", status: "running", sessionId: S_ORPHAN, timeoutSeconds: 7200,
      payload: { conversation_id: convId, user_question: "把构建跑完", session_id: "" , binary: "claude" },
      createdAt: new Date(Date.now() - 7 * 60_000).toISOString(), dispatchedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
    });
    dispatched.length = 0;
    const r = await ask(convId, "构建怎么样了");
    const [old] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, orphan));
    expect(old!.status).toBe("cancelled");
    expect(old!.error).toContain("同一对话有了新的提问");
    expect(dispatched[0]!.session_id).toBe(S_ORPHAN);
    expect(r.text).toContain("「把构建跑完」（7 分钟前开始）");
    expect(r.text).toContain("在它的会话里接着执行");
    const contents = (r.conv.turns as { role: string; content: string }[]).map((t) => t.content);
    expect(contents).toContain("把构建跑完");
    expect(contents.at(-2)).toBe("构建怎么样了");
  }, 30_000);
  it("a restart while the device still runs the answer lets go of it: no cancel, and the reply still lands", async () => {
    reply = () => null;
    held.length = 0;
    cancels.length = 0;
    const ac = new AbortController();
    const res = await fetch(`http://${base}/api/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "把测试全跑一遍", execution_mode: "claude", device_id: "out-dev" }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    let head = "";
    while (!held.length || !/"type":"conversation_id"/.test(head)) head += new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
    const convId = /"type":"conversation_id","id":"([0-9a-f-]+)"/.exec(head)![1]!;
    const task = held[0]!;

    await askRuns.drain(); // what a release (or a restart of the only instance) does first
    ac.abort();
    await new Promise((r) => setTimeout(r, 3500)); // the stream notices within its 3 s poll
    expect(cancels).toEqual([]); // used to be ["<task>"]: every release killed the user's Claude Code (exit 130)
    const [row] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, task.id));
    expect(row!.status).not.toBe("cancelled");
    let [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
    expect((conv!.turns as { content: string }[]).map((t) => t.content)).not.toContain("⏹ 已停止");

    // The device finishes later; nobody follows the task any more, the recovery puts the reply in the conversation
    ws.send(JSON.stringify({ type: "task_finished", task_id: task.id, status: "succeeded", exit_code: 0, stdout: "全部通过" }));
    await vi.waitFor(async () => {
      [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
      expect((conv!.turns as { content: string }[]).some((t) => t.content.includes("全部通过"))).toBe(true);
    }, { timeout: 10_000, interval: 200 });
  }, 30_000);
  it("stopped by the user is saved as stopped, not done, and the device is told to cancel", async () => {
    reply = () => null;
    held.length = 0;
    cancels.length = 0;
    const res = await fetch(`http://${base}/api/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "跑一个很久的任务", execution_mode: "claude", device_id: "out-dev" }),
    });
    const reader = res.body!.getReader();
    let head = "";
    while (!held.length || !/"type":"conversation_id"/.test(head)) head += new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
    const convId = /"type":"conversation_id","id":"([0-9a-f-]+)"/.exec(head)![1]!;
    const task = held[0]!;

    const stop = await fetch(`http://${base}/api/ask/conversations/${convId}/cancel`, { method: "POST", headers: { authorization: `Bearer ${jwt}` } });
    expect(stop.status).toBeLessThan(300);
    // drain the stream to its end
    for (;;) if ((await reader.read()).done) break;
    await vi.waitFor(() => expect(cancels).toContain(task.id), { timeout: 10_000, interval: 100 });
    await vi.waitFor(async () => {
      const [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
      const last = (conv!.turns as { role: string; content: string; toolCalls?: { result?: { status?: string; task_id?: string } }[] }[]).at(-1)!;
      expect(last.content).toBe("⏹ 已停止");
      expect(last.toolCalls?.[0]?.result).toMatchObject({ status: "cancelled", task_id: task.id });
      expect(JSON.stringify(last)).not.toContain("任务执行完成");
    }, { timeout: 10_000, interval: 200 });
  }, 30_000);
});
