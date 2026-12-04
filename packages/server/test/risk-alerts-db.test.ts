import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deviceTasks, machines } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_risk_alerts.py (the async half): pushes never go to private addresses, risky pushes
// are capped per task (in this process and across replicas through Redis), a risky tool use is recorded on its task,
// streamed and pushed while a safe one or another device's task does nothing, and which finished tasks push a
// notice. Porting found IPv4-mapped IPv6 addresses (::ffff:127.0.0.1) taken for public ones (2026-12-04).
const pushed = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("../src/services/notify", async (orig) => {
  const real = await orig<typeof import("../src/services/notify")>();
  // Without the first argument (deps: the database and all), which a failing diff would try to print
  return { ...real, notifyUser: vi.fn(async (_deps: unknown, ...a: unknown[]) => (pushed.calls.push(a), true)) };
});
const notify = await import("../src/services/notify");
const { hostForCheck } = await import("../src/services/public-address");
const { handleAgentToolUse, handleTaskFinished } = await import("../src/services/task-alerts");
const REDIS = process.env.MEMENTO_TEST_REDIS_URL;

describe("pushes stay off private addresses", () => {
  it.each([
    ["10.0.0.5", false], ["127.0.0.1", false], ["192.168.1.87", false], ["172.20.0.1", false], ["169.254.1.1", false], ["100.64.0.1", false],
    ["::1", false], ["fd00::1", false], ["fe80::1", false],
    // IPv4 inside IPv6: a name with an AAAA record like these reached loopback / the LAN
    ["::ffff:127.0.0.1", false], ["::ffff:7f00:1", false], ["::ffff:10.0.0.5", false], ["::ffff:c0a8:157", false], ["::127.0.0.1", false],
    ["198.18.3.38", false], ["192.0.2.1", false], ["0.0.0.0", false], ["2001:db8::1", false],
    ["104.21.1.1", true], ["::ffff:104.21.1.1", true], ["2606:4700::1111", true],
  ])("%s public=%s", (ip, ok) => {
    expect(notify.isPublicIp(ip)).toBe(ok);
  });

  it("a bracketed IPv6 literal is checked as the address, not looked up as a name", () => {
    expect(hostForCheck(new URL("http://[::ffff:127.0.0.1]/").hostname)).toBe("::ffff:7f00:1");
    expect(notify.isPublicIp(hostForCheck("[::ffff:7f00:1]"))).toBe(false);
    expect(hostForCheck("api.day.app")).toBe("api.day.app");
  });

  it("a push URL on loopback is refused before any request", async () => {
    expect(await notify.sendBark("https://127.0.0.1/KEY", "t", "b")).toBe(false);
    expect(await notify.sendBark("https://localhost/KEY", "t", "b")).toBe(false);
    expect(await notify.sendBark("https://[::ffff:127.0.0.1]/KEY", "t", "b")).toBe(false);
  });
});

describe("risky pushes per task", () => {
  const capped = async (redis: Redis | null) => {
    const tid = crypto.randomUUID();
    const allowed: boolean[] = [];
    for (let i = 0; i < 8; i++) allowed.push(await notify.allowRiskyPush(redis, tid));
    expect(allowed.filter(Boolean)).toHaveLength(5);
    await notify.forgetTask(redis, tid);
    expect(await notify.allowRiskyPush(redis, tid)).toBe(true);
    await notify.forgetTask(redis, tid);
  };
  it("are capped in this process", () => capped(null));
  it.skipIf(!REDIS)("are capped across replicas through Redis", async () => {
    const r = new Redis(REDIS!);
    try {
      await capped(r);
    } finally {
      r.disconnect();
    }
  });
});

describe.skipIf(!TEST_DB)("alerts on a task (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let deps: never;
  beforeAll(async () => {
    ctx = await setupApp();
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    pushed.calls.length = 0;
  });
  const task = async (action: string, payload: Record<string, unknown>, over: Partial<typeof deviceTasks.$inferInsert> = {}) => {
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "Mac-mini.local (Darwin)", collectorTokenHash: `t-${crypto.randomUUID().slice(0, 8)}`, userId: u.id }).returning();
    const machineId = m!.id;
    const [t] = await ctx.db.insert(deviceTasks).values({ id: crypto.randomUUID(), deviceId: "d", machineId, userId: u.id, action, status: "running", payload, timeoutSeconds: 600, ...over }).returning();
    return { t: t!, u, machineId };
  };

  it("a risky tool use is recorded on its task and pushed to its owner", async () => {
    const { t, u, machineId } = await task("agent", { prompt: "x" });
    await handleAgentToolUse(deps, machineId, "Mac-mini.local (Darwin)", { task_id: t.id, tool: "Bash", input: { command: "git push origin main" }, cwd: "/p" });
    const [row] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, t.id));
    expect((row!.alerts as unknown[]).length).toBe(1);
    const [owner, kind, title, body] = pushed.calls[0]!;
    expect([owner, kind]).toEqual([u.id, "risky"]);
    expect(String(title)).toContain("推送代码到远端");
    expect(String(body)).toContain("Mac-mini：git push origin main");
  });

  it("a safe tool use does nothing; another device's task is ignored", async () => {
    const { t, machineId } = await task("agent", { prompt: "x" });
    await handleAgentToolUse(deps, machineId, "m", { task_id: t.id, tool: "Bash", input: { command: "ls" }, cwd: "/p" });
    await handleAgentToolUse(deps, crypto.randomUUID(), "m", { task_id: t.id, tool: "Bash", input: { command: "sudo rm -rf /" }, cwd: "/" });
    const [row] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, t.id));
    expect(row!.alerts).toEqual([]);
    expect(pushed.calls).toEqual([]);
  });

  it("an agent task nobody watched pushes its completion, with the risky steps counted", async () => {
    const { t } = await task("agent", { prompt: "修复登录 bug\n细节..." }, { status: "succeeded", alerts: [{ label: "x" }] });
    await handleTaskFinished(deps, t.id, "succeeded", "Mac-mini.local (Darwin)", false);
    const [, kind, title, body] = pushed.calls[0]!;
    expect([kind, title, body]).toEqual(["task_done", "✅ 任务完成", "Mac-mini：修复登录 bug（期间 1 次危险操作）"]);
  });

  it("one that went to the background says so", async () => {
    const { t } = await task("agent", { prompt: "编译大型模块" }, { status: "still_running" });
    await handleTaskFinished(deps, t.id, "still_running", "Mac-mini.local (Darwin)", false);
    const [, kind, title, body] = pushed.calls[0]!;
    expect([kind, title]).toEqual(["task_running", "⏳ 任务已转入后台运行"]);
    expect(String(body)).toContain("后台任务正在执行中");
  });

  it("watched-in-the-background, cancelled and shell tasks don't push", async () => {
    const agent = (await task("agent", { prompt: "x" }, { status: "succeeded" })).t;
    await handleTaskFinished(deps, agent.id, "succeeded", "m", true);
    expect(pushed.calls).toHaveLength(1); // watched but no conversation shows it: still told
    await handleTaskFinished(deps, agent.id, "still_running", "m", true);
    await handleTaskFinished(deps, agent.id, "cancelled", "m", false);
    const shell = (await task("shell", { command: "ls" }, { status: "succeeded" })).t;
    await handleTaskFinished(deps, shell.id, "succeeded", "m", false);
    expect(pushed.calls).toHaveLength(1);
  });
});
