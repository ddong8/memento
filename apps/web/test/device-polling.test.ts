import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDeviceWarmupGuard,
  FAST_POLL_MS,
  SLOW_POLL_MS,
  startDevicePolling,
  type PolledDevice,
} from "../src/lib/ask/device-polling";

// "单机版的第一次登录时显示设备离线" (2026-12-03) and
// "从单机版切换到官方云服务版后，首次登录，本机的设备显示不在线" (2026-12-05):
// the page read the device list once (or backed off to 30 s because other cloud devices were already online)
// while the local daemon was still starting; it now reacts immediately to SSE/daemon wakeups and keeps fast
// polling during post-login warmup until this machine is online.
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

  it("keeps fast 5 s polling during warmup when other cloud devices are online but this computer is still offline", async () => {
    let list: PolledDevice[] = [
      { device_id: "vps3", online: true, last_heartbeat: "2026-12-05T12:20:30Z" },
      { device_id: "mac-local", online: false, last_heartbeat: "2026-12-04T13:10:09Z" },
    ];
    const responses: PolledDevice[][] = [
      list,
      [
        { device_id: "vps3", online: true, last_heartbeat: "2026-12-05T12:20:35Z" },
        { device_id: "mac-local", online: true, last_heartbeat: "2026-12-05T12:20:41Z" },
      ],
    ];
    const fetch = vi.fn(async () => responses.shift() ?? list);
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    const stop = startDevicePolling({
      fetch,
      current: () => list,
      apply,
      visible: () => true,
      onVisibilityChange: () => () => {},
      shouldPollFast: createDeviceWarmupGuard({ warmupMs: 30_000, localDeviceId: () => "mac-local" }),
    });

    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(false);

    // Even though vps3 was already online, fast 5 s polling continued until mac-local came online
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(true);

    // Once mac-local is online, drops to slow 30 s cadence
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 2);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(3);
    stop();
  });

  it("wakes up immediately on external device_status / daemon events and queues one follow-up if triggered mid-fetch", async () => {
    let list: PolledDevice[] = [
      { device_id: "vps3", online: true },
      { device_id: "mac-local", online: false },
    ];
    let resolveFirst: ((v: PolledDevice[]) => void) | null = null;
    let call = 0;
    const fetch = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<PolledDevice[]>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve([
        { device_id: "vps3", online: true },
        { device_id: "mac-local", online: true },
      ]);
    });
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    let triggerExt: () => void = () => {};
    const stop = startDevicePolling({
      fetch,
      current: () => list,
      apply,
      visible: () => true,
      onVisibilityChange: () => () => {},
      subscribe: (trigger) => {
        triggerExt = trigger;
        return () => {};
      },
    });

    // External wakeup before the 5 s timer fires -> starts fetch #1 immediately
    triggerExt();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Second SSE event arrives while fetch #1 is still in flight -> queued, not dropped
    triggerExt();
    resolveFirst!([
      { device_id: "vps3", online: true },
      { device_id: "mac-local", online: false },
    ]);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(true);
    stop();
  });

  it("the ask page uses it, bypassing the 60 s response cache", () => {
    const page = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");
    expect(page).toMatch(/startDevicePolling\(\{\s*fetch: \(\) => api\.getDevicesFresh\(\)/);
    expect(page).toContain("createDeviceWarmupGuard(");
    expect(page).toContain("subscribeDeviceWakeups(");
  });

  it("wires live device_status & quota invalidation across live-events, DevicesView, Sidebar and quota popover", () => {
    const live = readFileSync(join(__dirname, "../src/lib/live-events.ts"), "utf8");
    const devicesView = readFileSync(join(__dirname, "../src/components/devices/DevicesView.tsx"), "utf8");
    const sidebar = readFileSync(join(__dirname, "../src/components/layout/Sidebar.tsx"), "utf8");
    const popover = readFileSync(join(__dirname, "../src/components/quota/AgentQuotaPopover.tsx"), "utf8");
    expect(live).toContain('event.type === "device_status"');
    expect(live).toContain('invalidateApiCache("/api/devices")');
    expect(live).toContain('invalidateApiCache("/api/agent/quotas")');
    expect(devicesView).toContain("startDevicePolling(");
    expect(devicesView).toContain("useRouteShown(");
    expect(sidebar).toContain("subscribeDeviceWakeups(");
    expect(popover).toContain("skipCache: true");
  });
});
