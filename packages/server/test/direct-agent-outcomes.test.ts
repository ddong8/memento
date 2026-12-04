import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, deviceTasks } from "../src/db/pulled/schema";
import { attachDeviceWebSocket } from "../src/routes/tasks";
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
  let reply: (task: { id: string; payload: Record<string, unknown> }) => Record<string, unknown>;
  const dispatched: Record<string, unknown>[] = [];

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }) as HttpServer;
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    attachDeviceWebSocket(server, { settings: ctx.settings, db: ctx.db, redis: () => null } as never);
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    owner = await addUser(ctx.db, { role: "owner" });
    jwt = await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60);
    const headers = { "x-collector-token": owner.collectorToken!, "x-device-id": "out-dev", "x-device-name": "OUT (Linux)", "x-device-platform": "Linux", "content-type": "application/json" };
    const hb = (await (await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers, body: "{}" })).json()) as { remote_exec_key: string };
    ws = new WebSocket(`ws://${base}/api/tasks/ws/out-dev`, { headers: { "x-collector-token": owner.collectorToken!, "x-remote-exec-key": hb.remote_exec_key } });
    await new Promise<void>((r) => ws.once("message", () => r()));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; task?: { id: string; payload: Record<string, unknown> } };
      if (msg.type !== "task_dispatch" || !msg.task) return;
      dispatched.push(msg.task.payload);
      ws.send(JSON.stringify({ type: "task_finished", task_id: msg.task.id, ...reply(msg.task) }));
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
});
