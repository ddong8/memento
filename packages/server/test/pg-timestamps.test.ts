import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { deviceTasks } from "../src/db/pulled/schema";
import { pgMs } from "../src/pytime";
import { pickFreshest } from "../src/services/blueprint-pick";
import { runCloseStaleTasks } from "../src/services/scheduler";
import { addUser, setupApp, TEST_DB } from "./helpers";

// The database hands timestamps back as "2026-12-03 10:00:00.123+00": Date.parse reads that as NaN, and NaN compares
// false with everything. close-stale-tasks never closed a task that way; device online-by-heartbeat in AI
// orchestration, entity recency, todo times, blueprint freshness and more read nothing (2026-12-04).
describe("timestamps as the database writes them", () => {
  it("are read like ISO text", () => {
    expect(pgMs("2026-12-03 10:00:00.123+00")).toBe(Date.parse("2026-12-03T10:00:00.123Z"));
    expect(pgMs("2026-12-03 10:00:00+00")).toBe(Date.parse("2026-12-03T10:00:00Z"));
    expect(pgMs("2026-12-03 18:00:00+08")).toBe(Date.parse("2026-12-03T10:00:00Z"));
    expect(pgMs("2026-12-03 10:00:00.123456+00")).toBe(Date.parse("2026-12-03T10:00:00.123Z"));
    expect(pgMs("2026-12-03T10:00:00+00:00")).toBe(Date.parse("2026-12-03T10:00:00Z"));
    expect([pgMs(null), pgMs(""), pgMs("not a time")]).toEqual([null, null, null]);
  });

  it("the freshest blueprint copy is told by its sync time when the commits tie", () => {
    const body = (c: string) => `# Code Blueprint: x\n\n> [!NOTE]\n> **Living Blueprint Auto-Generated** · Branch: \`main\` · Commit: \`${c}\` · Updated: \`2026-11-09\`\n`;
    const rows = [
      { content: body("31ea7d9d"), syncedAt: "2026-11-09 01:00:00+00", tag: "older" },
      { content: body("31ea7d9d"), syncedAt: "2026-11-09 02:00:00+00", tag: "newer" },
    ];
    expect(pickFreshest(rows, (r) => r.content, (r) => r.syncedAt)!.tag).toBe("newer");
  });
});

describe.skipIf(!TEST_DB)("closing tasks no device will report on (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("closes a running task past its timeout and the grace hour, leaves one still within it", async () => {
    ctx = await setupApp();
    const u = await addUser(ctx.db);
    const mk = async (hoursAgo: number, status: string, timeoutSeconds: number) => {
      const id = crypto.randomUUID();
      const at = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
      await ctx.db.insert(deviceTasks).values({ id, deviceId: "d", userId: u.id, action: "shell", status, payload: {}, timeoutSeconds, createdAt: at, dispatchedAt: status === "queued" ? null : at });
      return id;
    };
    const stale = await mk(30, "running", 60);
    const longRun = await mk(2, "running", 7200);
    const queuedLong = await mk(26, "queued", 300);
    const queuedFresh = await mk(5, "queued", 300);
    const res = await runCloseStaleTasks({ db: ctx.db, settings: ctx.settings, redis: () => null } as never);
    expect(res.closed).toBe(2);
    const status = async (id: string) => (await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, id)))[0]!;
    expect((await status(stale)).status).toBe("timeout");
    expect((await status(stale)).error).toContain("已由服务端结束");
    expect((await status(queuedLong)).status).toBe("timeout");
    expect([(await status(longRun)).status, (await status(queuedFresh)).status]).toEqual(["running", "queued"]);
  });
});
