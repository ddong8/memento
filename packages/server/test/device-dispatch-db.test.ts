import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { accessLogs, deviceTasks, documents, machines, tools } from "../src/db/pulled/schema";
import { deliverTask, OFFLINE_ERROR, SEND_FAILED_ERROR, wsAlias } from "../src/services/device-dispatch";
import { findMachineByIdOrHash } from "../src/services/user-filter";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_device_dispatch.py and test_device_filter.py: a task row goes to its device right
// away — running when the device has it (a quick result is never overwritten), failed with the reason when it's
// offline or the connection just dropped; the dispatch endpoint sends what it creates, audits it, refuses actions a
// device would run as an agent; finding a device by token, name (with or without its platform), or id; and unlinking
// a device while keeping its data (2026-12-04).
describe.skipIf(!TEST_DB)("sending tasks to devices (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  afterEach(() => vi.restoreAllMocks());

  const setup = async (role = "admin") => {
    const u = await addUser(ctx.db, { role });
    const token = `tok-${crypto.randomUUID().slice(0, 8)}`;
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac-mini (Darwin)", collectorTokenHash: token, userId: u.id }).returning();
    const auth = { authorization: `Bearer ${await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
    return { u, m: m!, token, auth };
  };
  const task = async (deviceId: string, userId: string) =>
    (await ctx.db.insert(deviceTasks).values({ id: crypto.randomUUID(), deviceId, userId, action: "shell", payload: { command: "ls" }, timeoutSeconds: 60, status: "queued" }).returning())[0]!;
  const connected = (aliases: string[], sendOk = true) => {
    vi.spyOn(wsManager, "hasDevice").mockImplementation((a: string) => aliases.includes(a));
    return vi.spyOn(wsManager, "sendTask").mockResolvedValue(sendOk);
  };

  it("any alias the device registered under is found", async () => {
    const { m, token } = await setup();
    connected(["mac-mini"]);
    expect(wsAlias(token, m)).toBe("mac-mini");
    expect(wsAlias(token)).toBeNull();
  });

  it("a connected device gets the task and it's running; a quick result already in isn't overwritten", async () => {
    const { u, m, token } = await setup();
    const send = connected([token]);
    const t = await task(token, u.id);
    const out = await deliverTask(ctx.db, t, m);
    expect(out.sent).toBe(true);
    expect(send).toHaveBeenCalledWith(token, { id: t.id, action: "shell", payload: { command: "ls" }, timeout_seconds: 60 });
    expect([out.task.status, Boolean(out.task.dispatchedAt)]).toEqual(["running", true]);

    const quick = await task(token, u.id);
    send.mockImplementation(async () => {
      await ctx.db.update(deviceTasks).set({ status: "succeeded" }).where(eq(deviceTasks.id, quick.id)); // finished before the send returned
      return true;
    });
    expect((await deliverTask(ctx.db, quick, m)).task.status).toBe("succeeded");
  });

  it("an offline device fails the task at once; a send that fails says the connection just dropped", async () => {
    const { u, m, token } = await setup();
    const send = connected([]);
    const off = await deliverTask(ctx.db, await task(token, u.id), m);
    expect(off.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect([off.task.status, off.task.error, Boolean(off.task.finishedAt)]).toEqual(["failed", OFFLINE_ERROR, true]);
    vi.restoreAllMocks();
    connected([token], false);
    expect((await deliverTask(ctx.db, await task(token, u.id), m)).task.error).toBe(SEND_FAILED_ERROR);
  });

  it("the dispatch endpoint sends what it creates and audits the command; agent-only actions are refused", async () => {
    const { u, m, token, auth } = await setup();
    const send = connected([token]);
    const res = await ctx.app.request(`/api/tasks/dispatch/${token}`, { method: "POST", headers: auth, body: JSON.stringify({ action: "shell", payload: { command: "ls" } }) });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { id: string };
    const [t] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, out.id));
    expect([t!.deviceId, t!.machineId, t!.status]).toEqual([token, m.id, "running"]);
    expect(send).toHaveBeenCalledTimes(1);
    const [log] = await ctx.db.select().from(accessLogs).where(and(eq(accessLogs.userId, u.id), eq(accessLogs.action, "device_task.dispatch")));
    expect((log!.metadata as Record<string, unknown>).preview ?? (log!.metadata as Record<string, Record<string, unknown>>).detail?.preview).toBe("ls");
    for (const action of ["resync", "update", "rediscover"]) {
      const r = await ctx.app.request(`/api/tasks/dispatch/${token}`, { method: "POST", headers: auth, body: JSON.stringify({ action }) });
      expect(r.status, action).toBe(400);
    }
    expect(await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id))).toHaveLength(1);
  });

  it("a device is found by its token, its name with or without the platform, or its id; placeholders find nothing", async () => {
    const { u, m, token } = await setup("user");
    const [mb] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "donghaixingdeMacBook-Pro.local (Darwin)", collectorTokenHash: `tok-${crypto.randomUUID().slice(0, 8)}`, userId: u.id }).returning();
    for (const ignored of [null, "", "auto", "ask_only", "all"]) expect(await findMachineByIdOrHash(ctx.db, ctx.settings, ignored, u)).toBeNull();
    expect((await findMachineByIdOrHash(ctx.db, ctx.settings, token, u))!.id).toBe(m.id);
    expect((await findMachineByIdOrHash(ctx.db, ctx.settings, "mac-mini (Darwin)", u))!.id).toBe(m.id);
    expect((await findMachineByIdOrHash(ctx.db, ctx.settings, "donghaixingdeMacBook-Pro.local", u))!.id).toBe(mb!.id);
    expect((await findMachineByIdOrHash(ctx.db, ctx.settings, m.id, u))!.id).toBe(m.id);
    const stranger = await addUser(ctx.db);
    expect(await findMachineByIdOrHash(ctx.db, ctx.settings, token, stranger)).toBeNull(); // another account's device
  });

  it("unlinking a device keeping its data archives it without deleting anything; unarchive restores it", async () => {
    const { m, auth } = await setup("user");
    await ctx.db.insert(documents).values({ id: crypto.randomUUID(), toolId: "claude_code", machineId: m.id, relativePath: "p/a.jsonl", category: "conversation", contentType: "jsonl", contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 });
    const del = await ctx.app.request(`/api/devices/${m.id}?keep_data=true`, { method: "DELETE", headers: auth });
    expect(await del.json()).toMatchObject({ status: "archived", keep_data: true, documents_deleted: 0 });
    let row = (await ctx.db.select().from(machines).where(eq(machines.id, m.id)))[0]!;
    expect([row.isArchived, Boolean(row.archivedAt)]).toEqual([true, true]);
    expect(await ctx.db.select().from(documents).where(eq(documents.machineId, m.id))).toHaveLength(1);
    expect(await (await ctx.app.request(`/api/devices/${m.id}/unarchive`, { method: "POST", headers: auth })).json()).toMatchObject({ status: "unarchived" });
    row = (await ctx.db.select().from(machines).where(eq(machines.id, m.id)))[0]!;
    expect([row.isArchived, row.archivedAt]).toEqual([false, null]);
    expect(await (await ctx.app.request(`/api/devices/${m.id}/archive`, { method: "POST", headers: auth })).json()).toMatchObject({ status: "archived" });
  });
});
