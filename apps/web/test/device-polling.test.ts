import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAST_POLL_MS, SLOW_POLL_MS, startDevicePolling, type PolledDevice } from "../src/lib/ask/device-polling";

// "单机版的第一次登录时显示设备离线" (2026-12-03): the page read the device list once, while the daemon was
// still starting; it now keeps asking until the device is online.
describe("ask page device polling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (responses: PolledDevice[][], visible = () => true) => {
    let list: PolledDevice[] = [{ device_id: "win", online: false, last_heartbeat: "2026-11-30T14:10:35Z" }];
    const fetch = vi.fn(async () => responses.shift() ?? list);
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    let onVis: () => void = () => {};
    const stop = startDevicePolling({ fetch, current: () => list, apply, visible, onVisibilityChange: (fn) => ((onVis = fn), () => {}) });
    return { fetch, apply, stop, list: () => list, visibilityChanged: () => onVis() };
  };

  it("asks every 5 s until the device comes online, then every 30 s", async () => {
    const online = [{ device_id: "win", online: true, last_heartbeat: "2026-12-03T10:00:00Z" }];
    const t = setup([[{ device_id: "win", online: false, last_heartbeat: "2026-11-30T14:10:35Z" }], online]);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.apply).not.toHaveBeenCalled(); // nothing changed: no re-render
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.list()[0]?.online).toBe(true);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 2);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(3);
    t.stop();
  });

  it("a hidden window doesn't ask; coming back asks at once; stop ends it", async () => {
    let shown = false;
    const t = setup([], () => shown);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 3);
    expect(t.fetch).not.toHaveBeenCalled();
    shown = true;
    t.visibilityChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.stop();
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS * 2);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("the ask page uses it, bypassing the 60 s response cache", () => {
    const page = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");
    expect(page).toMatch(/startDevicePolling\(\{\s*fetch: \(\) => api\.getDevicesFresh\(\)/);
  });
});
