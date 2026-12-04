import { afterEach, describe, expect, it } from "vitest";

import { waitDeviceAlias } from "../src/services/device-dispatch";
import { wsManager } from "../src/services/ws-manager";

// Ported from server/tests/test_orchestrator_undelivered.py: a device restarting (seen moments ago) gets a few
// seconds to come back before the orchestrator's task fails as offline; one gone for long isn't waited for.
const machine = (seenAgoMs: number | null) =>
  ({ id: crypto.randomUUID(), name: "vps3 (Linux)", collectorTokenHash: "tok-v", lastHeartbeat: seenAgoMs === null ? null : new Date(Date.now() - seenAgoMs).toISOString() }) as never;

describe("waiting for a device that is restarting", () => {
  const orig = wsManager.hasDevice.bind(wsManager);
  afterEach(() => {
    wsManager.hasDevice = orig;
  });

  it("a device reconnecting after a restart is waited for", async () => {
    let calls = 0;
    wsManager.hasDevice = (alias: string) => alias === "tok-v" && ++calls > 6;
    const slept: number[] = [];
    expect(await waitDeviceAlias("tok-v", machine(5_000), { sleep: async (ms) => void slept.push(ms) })).toBe("tok-v");
    expect(slept.length).toBeGreaterThan(0);
  });

  it("a device offline for long, or never seen, isn't waited for", async () => {
    wsManager.hasDevice = () => false;
    let slept = 0;
    const sleep = async () => void slept++;
    expect(await waitDeviceAlias("tok-v", machine(3_600_000), { sleep })).toBeNull();
    expect(await waitDeviceAlias("tok-v", machine(null), { sleep })).toBeNull();
    expect(slept).toBe(0);
  });

  it("gives up after the wait if it never comes back", async () => {
    wsManager.hasDevice = () => false;
    let t = 0;
    expect(await waitDeviceAlias("tok-v", machine(5_000), { waitMs: 2_000, sleep: async (ms) => void (t += ms), nowMs: () => Date.now() + t })).toBeNull();
    expect(t).toBeGreaterThanOrEqual(2_000);
  });
});
