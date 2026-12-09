// Issue #26: MEMENTO_REMOTE_EXEC is the switch for running anything on a device. With it off, the web terminal, the
// preview proxy to a device's port and scheduled agent runs were still open (only device tasks checked it).
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { deviceTasks, scheduledTasks } from "../src/db/pulled/schema";
import { assertRemoteExec, HttpError, REMOTE_EXEC_DISABLED } from "../src/http";
import { runDueScheduledTasks } from "../src/services/scheduled-tasks";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

describe("assertRemoteExec", () => {
  it("is a 403 with the switch to turn on", () => {
    expect(() => assertRemoteExec({ remoteExec: true })).not.toThrow();
    try {
      assertRemoteExec({ remoteExec: false });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(403);
      expect((e as HttpError).detail).toBe(REMOTE_EXEC_DISABLED);
    }
  });
});

describe.skipIf(!TEST_DB)("with MEMENTO_REMOTE_EXEC off", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let auth: Record<string, string>;
  let userId: string;

  beforeAll(async () => {
    ctx = await setupApp(); // the switch is off unless set to "1"
    const u = await addUser(ctx.db, { role: "owner" });
    userId = u.id;
    auth = { authorization: `Bearer ${await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60)}` };
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const status = async (path: string, init?: RequestInit) => (await ctx.app.request(path, init)).status;

  it("the web terminal is refused", async () => {
    expect(await status("/api/terminal/open", json({ device_id: "any", cwd: "/tmp" }, auth))).toBe(403);
    expect(await status("/api/terminal/term-0123456789abcdef/input", json({ data: "ls\n" }, auth))).toBe(403);
  });

  it("the preview proxy is refused, links handed out before included", async () => {
    expect(await status("/api/preview/ports?device_id=any", { headers: auth })).toBe(403);
    expect(await status("/api/preview/session", json({ device_id: "any", port: 3000 }, auth))).toBe(403);
    expect(await status("/api/preview/t/abcdefghijklmnopqrstuvwxyz012345/")).toBe(403);
  });

  it("scheduled tasks can be listed and turned off, not created, turned on or run", async () => {
    expect(await status("/api/scheduled-tasks", json({ title: "t", device: "any", prompt: "git status", schedule: "daily:09:00" }, auth))).toBe(403);
    const id = crypto.randomUUID();
    await ctx.db.insert(scheduledTasks).values({ id, userId, title: "t", device: "any", prompt: "git status", schedule: "daily:09:00", tzOffsetMin: 480, enabled: false, agent: "claude" } as never);
    expect(await status("/api/scheduled-tasks", { headers: auth })).toBe(200);
    expect(await status(`/api/scheduled-tasks/${id}`, { ...json({ enabled: true }, auth), method: "PATCH" })).toBe(403);
    expect(await status(`/api/scheduled-tasks/${id}`, { ...json({ title: "renamed" }, auth), method: "PATCH" })).toBe(200);
    expect(await status(`/api/scheduled-tasks/${id}/run`, { method: "POST", headers: auth })).toBe(403);
    expect(await status(`/api/scheduled-tasks/${id}`, { method: "DELETE", headers: auth })).toBe(200);
  });

  it("a scheduled run that comes due is skipped, said so, and set for its next time", async () => {
    const id = crypto.randomUUID();
    const due = new Date(Date.now() - 60_000).toISOString();
    await ctx.db.insert(scheduledTasks).values({ id, userId, title: "due", device: "any", prompt: "git status", schedule: "daily:09:00", tzOffsetMin: 480, enabled: true, nextRunAt: due, agent: "claude" } as never);
    const before = (await ctx.db.select().from(deviceTasks)).length;
    expect(await runDueScheduledTasks(ctx.db, new Date(), { remoteExec: false })).toBe(0);
    const [row] = await ctx.db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id));
    expect(row!.lastStatus).toBe("skipped");
    expect(new Date(row!.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
    expect((await ctx.db.select().from(deviceTasks)).length).toBe(before);
  });
});
