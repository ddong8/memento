import { describe, expect, it } from "vitest";

import { versionBehind } from "../src/components/devices/DevicesView";

// Devices on an older release are marked 待升级 (they install it by themselves when idle) — two Macs sat on
// 1.0.175 while 1.0.179 was out (2026-12-03)
describe("device behind the latest release", () => {
  it("compares dotted versions", () => {
    expect(versionBehind("1.0.175", "1.0.179")).toBe(true);
    expect(versionBehind("1.0.179", "1.0.179")).toBe(false);
    expect(versionBehind("1.0.180", "1.0.179")).toBe(false);
    expect(versionBehind("1.0.99", "1.0.100")).toBe(true);
    expect(versionBehind(null, "1.0.179")).toBe(false);
    expect(versionBehind("node-1.0.5", null)).toBe(false);
  });
});
