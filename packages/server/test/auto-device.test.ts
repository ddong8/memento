import { describe, expect, it } from "vitest";

import { AUTO_DEVICE_IDS, pickAutoDevice } from "../src/services/orchestrator";

// "单机版发送对话，对应的agent没有响应" (2026-12-03): a fresh 单机模式 page starts on 自动, and the TS server
// looked "auto" up as a device name, so every run failed at once as 设备离线. Auto picks a real device.
const dev = (id: string, name: string, hb: string | null, extra: { mergedInto?: string | null } = {}) => ({
  id,
  name,
  collectorTokenHash: `memento-${id}`,
  lastHeartbeat: hb,
  ...extra,
});

describe("auto device pick", () => {
  it("treats the page's no-device values as auto", () => {
    for (const v of ["", "auto", "ask_only", "all"]) expect(AUTO_DEVICE_IDS.has(v)).toBe(true);
    expect(AUTO_DEVICE_IDS.has("DESKTOP-KR9IPP4 (Windows)")).toBe(false);
  });

  it("picks the device with a live task socket first, then the latest heartbeat (Postgres text timestamps)", () => {
    const win = dev("a", "DESKTOP-KR9IPP4 (Windows)", "2026-12-03 09:00:00.1+00");
    const mac = dev("b", "Mac-mini.local (Darwin)", "2026-12-03 09:05:00+00");
    expect(pickAutoDevice([win, mac], () => false)?.id).toBe("b");
    expect(pickAutoDevice([win, mac], (alias) => alias === "memento-a")?.id).toBe("a");
    expect(pickAutoDevice([win, mac], (alias) => alias === "DESKTOP-KR9IPP4")?.id).toBe("a");
  });

  it("skips merged devices, and never-seen devices go last", () => {
    const merged = dev("m", "old", "2026-12-03 10:00:00+00", { mergedInto: "x" });
    const fresh = dev("n", "new", null);
    const seen = dev("s", "seen", "2026-12-01 10:00:00+00");
    expect(pickAutoDevice([merged, fresh, seen], () => false)?.id).toBe("s");
    expect(pickAutoDevice([merged], () => false)).toBeNull();
    expect(pickAutoDevice([], () => false)).toBeNull();
  });
});
