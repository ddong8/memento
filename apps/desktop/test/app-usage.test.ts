// Front app usage summed per day and sent to the server (src/app-usage.ts, split out of main.ts).
import { describe, expect, it, vi } from "vitest";

import { APP_USAGE_SYNC_GAP_MS, AppUsageTracker } from "../src/app-usage";

function tracker(over: { app?: string | null; idle?: number; endpoint?: { base: string; headers: Record<string, string> } | null } = {}) {
  let now = 1_000_000;
  let day = "2026-12-09";
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  const t = new AppUsageTracker({
    frontmostApp: async () => (over.app === undefined ? "Code" : over.app),
    idleSeconds: () => over.idle ?? 0,
    endpoint: async () => (over.endpoint === undefined ? { base: "https://srv", headers: { Authorization: "Bearer x" } } : over.endpoint),
    fetch: fetchMock as unknown as typeof fetch,
    now: () => now,
    today: () => day,
  });
  return { t, fetchMock, advance: (ms: number) => (now += ms), setDay: (d: string) => (day = d) };
}

describe("app usage tracker", () => {
  it("counts the front app while the user is active, not while idle", async () => {
    const { t } = tracker();
    await t.sample();
    await t.sample();
    expect(t.secondsByDay["2026-12-09"]).toEqual({ Code: 60 });
    const idle = tracker({ idle: 300 });
    await idle.t.sample();
    expect(idle.t.secondsByDay).toEqual({});
  });

  it("reports apps used at least 10 seconds, in minutes, most used first", async () => {
    const { t } = tracker();
    t.secondsByDay["2026-12-09"] = { Code: 600, Slack: 5, Chrome: 1800 };
    expect(JSON.parse(t.bodyFor("2026-12-09")!)).toEqual({
      log_date: "2026-12-09",
      app_usages: [
        { name: "Chrome", minutes: 30 },
        { name: "Code", minutes: 10 },
      ],
    });
    expect(t.bodyFor("2026-12-08")).toBeNull();
  });

  it("sends only what changed, at most every 5 minutes unless forced", async () => {
    const { t, fetchMock, advance } = tracker();
    await t.sample();
    await t.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await t.sync(); // unchanged
    expect(fetchMock).toHaveBeenCalledTimes(1);
    t.secondsByDay["2026-12-09"]!.Code = 600; // 1 minute → 10
    await t.sync(); // changed but within the gap
    expect(fetchMock).toHaveBeenCalledTimes(1);
    advance(APP_USAGE_SYNC_GAP_MS);
    await t.sync();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe("https://srv/api/life/rhythm");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer x");
  });

  it("sends a finished day in full and then forgets it", async () => {
    const { t, fetchMock, setDay } = tracker();
    await t.sample();
    setDay("2026-12-10");
    await t.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(t.secondsByDay["2026-12-09"]).toBeUndefined();
  });

  it("keeps the numbers when signed out", async () => {
    const { t, fetchMock } = tracker({ endpoint: null });
    await t.sample();
    await t.sync(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(t.secondsByDay["2026-12-09"]).toEqual({ Code: 30 });
  });

  it("hasPendingSync accurately reports unsynced usage >= 10s before and after sync", async () => {
    const { t, setDay } = tracker();
    expect(t.hasPendingSync()).toBe(false);

    // Below 10s threshold is not reportable
    t.secondsByDay["2026-12-09"] = { Slack: 5 };
    expect(t.hasPendingSync()).toBe(false);

    // Sampling 30s makes today pending until synced
    await t.sample();
    expect(t.hasPendingSync()).toBe(true);

    await t.sync(true);
    expect(t.hasPendingSync()).toBe(false);

    // Adding more usage that changes rounded minutes marks pending again
    t.secondsByDay["2026-12-09"]!.Code = 600;
    expect(t.hasPendingSync()).toBe(true);

    // Roll over to next day: finished day stays pending until synced
    setDay("2026-12-10");
    expect(t.hasPendingSync()).toBe(true);
    await t.sync(true);
    expect(t.hasPendingSync()).toBe(false);
  });
});
