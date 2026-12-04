import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { machines } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_pulse_service.py: the proactive pulse — an offline device alerted once per outage (a
// connected one with a late heartbeat, or one gone for days, not at all), only active devices looked at, missions
// stepping in quiet hours while nothing is pushed, the morning brief once a day, no brief on an empty model reply.
// Run without Redis, as the desktop app's embedded server does: the once-only guards used to fail open there and push
// every minute (2026-12-04).
const sent = vi.hoisted(() => ({ notes: [] as { kind: string; title: string; body: string }[], connected: new Set<string>(), brief: "今天有 2 台设备在线。" as string | null, missions: 0 }));
vi.mock("../src/services/notify", async (orig) => ({
  ...(await orig<typeof import("../src/services/notify")>()),
  notifyUser: vi.fn(async (_d: unknown, _u: string, kind: string, title: string, body: string) => void sent.notes.push({ kind, title, body })),
}));
vi.mock("../src/services/device-dispatch", async (orig) => ({
  ...(await orig<typeof import("../src/services/device-dispatch")>()),
  wsAlias: (deviceId: string) => (sent.connected.has(deviceId) ? deviceId : null),
}));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async () => sent.brief),
}));
vi.mock("../src/services/mission-service", async (orig) => ({
  ...(await orig<typeof import("../src/services/mission-service")>()),
  advanceUserMissions: vi.fn(async () => void sent.missions++),
}));
const pulse = await import("../src/services/pulse-runner");

const NOW = Date.parse("2026-11-08T06:00:00Z"); // 14:00 at UTC+8, outside quiet hours
const MIN = 60_000;

describe.skipIf(!TEST_DB)("the proactive pulse (Postgres, no Redis)", () => {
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
    sent.notes.length = 0;
    sent.connected.clear();
    sent.brief = "今天有 2 台设备在线。";
    sent.missions = 0;
  });

  const user = (proactiveSettings: Record<string, unknown> = {}) => addUser(ctx.db, { proactiveSettings });
  const device = async (userId: string, name: string, minutesAgo: number, over: Partial<typeof machines.$inferInsert> = {}) => {
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), userId, name, collectorTokenHash: `tok-${crypto.randomUUID().slice(0, 8)}`, lastHeartbeat: new Date(NOW - minutesAgo * MIN).toISOString(), ...over }).returning();
    return m!;
  };

  it("an outage is alerted once (pulses a minute apart), and the next outage again", async () => {
    const u = await user();
    const m = await device(u.id, "laptop", 6);
    await pulse.checkDeviceAlerts(deps, u, NOW);
    await pulse.checkDeviceAlerts(deps, u, NOW + 1 * MIN);
    await pulse.checkDeviceAlerts(deps, u, NOW + 4 * MIN); // still down, the same outage
    expect(sent.notes).toHaveLength(1);
    expect(sent.notes[0]!.body).toContain("laptop");
    await ctx.db.update(machines).set({ lastHeartbeat: new Date(NOW + 2 * 60 * MIN).toISOString() }).where(eq(machines.id, m.id));
    await pulse.checkDeviceAlerts(deps, u, NOW + (2 * 60 + 7) * MIN); // back for a while, then down again
    expect(sent.notes).toHaveLength(2);
  });

  it("a connected device with a late heartbeat, a fresh one, one gone for days, and an unlinked one get no alert", async () => {
    const u = await user();
    const late = await device(u.id, "late-heartbeat", 8);
    sent.connected.add(late.collectorTokenHash);
    await device(u.id, "fresh", 2);
    await device(u.id, "gone-for-days", 60 * 24 * 3);
    await device(u.id, "unlinked", 6, { isArchived: true });
    await pulse.checkDeviceAlerts(deps, u, NOW);
    expect(sent.notes).toEqual([]);
  });

  it("online means connected, or heard from in the last three minutes", async () => {
    const u = await user();
    const [connected, recent, stale] = [await device(u.id, "a", 30), await device(u.id, "b", 2), await device(u.id, "c", 4)];
    sent.connected.add(connected.collectorTokenHash);
    expect([connected, recent, stale].map((m) => pulse.isOnline(m, NOW))).toEqual([true, true, false]);
  });

  it("missions step in quiet hours, but nothing is pushed", async () => {
    const u = await user({ quiet_hours_start: "13:00", quiet_hours_end: "15:00" });
    await device(u.id, "laptop", 6);
    await pulse.pulseUser(deps, u, NOW);
    expect(sent.missions).toBe(1);
    expect(sent.notes).toEqual([]);
  });

  it("the morning brief goes out once a day, even without Redis", async () => {
    const u = await user({ device_alert_enabled: false });
    const morning = Date.parse("2026-11-08T01:00:00Z"); // 09:00 at UTC+8
    for (let i = 0; i < 5; i++) await pulse.pulseUser(deps, u, morning + i * MIN); // one pulse a minute
    expect(sent.notes.filter((n) => n.kind === "todo")).toHaveLength(1);
    expect(sent.notes[0]!.title).toContain("晨间简报");
  });

  it("an empty model reply sends no brief", async () => {
    const u = await user();
    sent.brief = null;
    await pulse.sendMorningBrief(deps, u, new Date(NOW + 8 * 3600_000));
    expect(sent.notes).toEqual([]);
  });
});

describe("once-only guards without Redis", () => {
  it("a claimed cooldown says no until it runs out; a record reads back until it expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const aiHealth = await import("../src/services/ai-health");
      const name = `business-blueprint-auto:${crypto.randomUUID()}`;
      expect(await aiHealth.claimAlert(null, name, 7 * 86400)).toBe(true);
      expect(await aiHealth.claimAlert(null, name, 7 * 86400)).toBe(false); // used to be true every minute
      vi.setSystemTime(Date.now() + 7 * 86400_000 + 1000);
      expect(await aiHealth.claimAlert(null, name, 7 * 86400)).toBe(true);
      await aiHealth.putJson(null, `cursor:${name}`, { at: 3 }, 60);
      expect(await aiHealth.getJson(null, `cursor:${name}`)).toEqual({ at: 3 });
      vi.setSystemTime(Date.now() + 61_000);
      expect(await aiHealth.getJson(null, `cursor:${name}`)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
