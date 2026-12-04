import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { machines } from "../src/db/pulled/schema";
import {
  decorateQuotaReport,
  QUOTA_STALE_MS,
  setQuotaTimingsForTests,
} from "../src/routes/quotas";
import {
  clearDeviceReportsForTests,
  deviceKeyMatches,
  getCachedDeviceCapabilities,
  getCachedDeviceQuotas,
  recordOwner,
  setCachedDeviceQuotas,
  setDeviceCapabilities,
} from "../src/services/device-reports";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

describe("quota matching and freshness (pure)", () => {
  afterEach(() => {
    clearDeviceReportsForTests();
  });

  it("never cross-matches substring-overlapping device names such as Mac vs Mac-mini", () => {
    expect(deviceKeyMatches("Mac-mini", "Mac")).toBe(false);
    expect(deviceKeyMatches("Mac-mini (Darwin)", "Mac")).toBe(false);
    expect(deviceKeyMatches("tok-10", "tok-1")).toBe(false);
    expect(deviceKeyMatches("Mac-mini (Darwin)", "Mac-mini")).toBe(true);
    expect(deviceKeyMatches("MAC-MINI (Darwin)", "mac-mini")).toBe(true);

    const owner = { id: "u1", role: "viewer" } as Parameters<typeof getCachedDeviceQuotas>[1];
    recordOwner(["tok-mini", "Mac-mini (Darwin)", "Mac-mini", "m-mini"], "u1");
    setCachedDeviceQuotas(
      "tok-mini",
      { tools: { claude_code: { available: true, remaining_percent: 88 } } },
      "Mac-mini (Darwin)",
      "m-mini",
    );
    setDeviceCapabilities(["tok-mini", "Mac-mini (Darwin)", "Mac-mini", "m-mini"], {
      environment: { platform: "darwin", arch: "arm64" },
    });

    // Mac has not reported: must never receive Mac-mini's quotas or capabilities
    expect(getCachedDeviceQuotas("Mac", owner)).toBeNull();
    expect(getCachedDeviceQuotas("Mac (Darwin)", owner)).toBeNull();
    expect(getCachedDeviceQuotas("tok-m", owner)).toBeNull();
    expect(getCachedDeviceCapabilities("Mac", null, owner)).toBeNull();

    // Exact / normalized hostname of Mac-mini resolves cleanly
    expect(getCachedDeviceQuotas("Mac-mini", owner)).toMatchObject({ device_id: "tok-mini" });
    expect(getCachedDeviceQuotas("Mac-mini (Darwin)", owner)).toMatchObject({ device_id: "tok-mini" });
    expect(getCachedDeviceCapabilities("Mac-mini", null, owner)).toMatchObject({
      environment: { platform: "darwin" },
    });
  });

  it("auto lookup prefers online devices over offline devices with newer timestamps", () => {
    const owner = { id: "u1", role: "viewer" } as Parameters<typeof getCachedDeviceQuotas>[1];
    recordOwner(["tok-off", "Win (Windows)"], "u1");
    recordOwner(["tok-on", "Mac (Darwin)"], "u1");
    setCachedDeviceQuotas("tok-on", { tools: { claude_code: { available: true, remaining_percent: 60 } } }, "Mac (Darwin)", null, "2026-12-04T10:00:00+00:00");
    setCachedDeviceQuotas("tok-off", { tools: { claude_code: { available: true, remaining_percent: 90 } } }, "Win (Windows)", null, "2026-12-04T10:05:00+00:00");

    const picked = getCachedDeviceQuotas("auto", owner, undefined, {
      preferOnline: (r) => r.device_id === "tok-on",
    });
    expect(picked?.device_id).toBe("tok-on");
  });

  it("decorateQuotaReport marks offline and >15m stale reports accurately", () => {
    const nowMs = Date.parse("2026-12-04T12:00:00Z");
    const freshIso = new Date(nowMs - 2 * 60_000).toISOString();
    const staleIso = new Date(nowMs - QUOTA_STALE_MS - 60_000).toISOString();

    const live = decorateQuotaReport({ updated_at: freshIso, tools: {} }, { online: true, nowMs });
    expect(live.device_online).toBe(true);
    expect(live.stale).toBe(false);
    expect(live.stale_reason).toBeUndefined();

    const offline = decorateQuotaReport({ updated_at: freshIso, tools: {} }, { online: false, nowMs });
    expect(offline.device_online).toBe(false);
    expect(offline.stale).toBe(true);
    expect(String(offline.stale_reason)).toContain("离线");

    const aged = decorateQuotaReport({ updated_at: staleIso, tools: {} }, { online: true, nowMs });
    expect(aged.device_online).toBe(true);
    expect(aged.stale).toBe(true);
    expect(String(aged.stale_reason)).toContain("15 分钟");
  });
});

describe.skipIf(!TEST_DB)("quota API routes reflect real online state, wait for fresh probe, and isolate names (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let viewer: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  const miniId = crypto.randomUUID();
  const macId = crypto.randomUUID();

  beforeAll(async () => {
    ctx = await setupApp();
    viewer = await addUser(ctx.db, { role: "viewer" });
    auth = { authorization: `Bearer ${await createAccessToken(viewer.id, viewer.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(machines).values([
      { id: miniId, name: "Mac-mini (Darwin)", collectorTokenHash: "tok-mac-mini", userId: viewer.id },
      { id: macId, name: "Mac (Darwin)", collectorTokenHash: "tok-mac", userId: viewer.id },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearDeviceReportsForTests();
    setQuotaTimingsForTests();
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("marks offline cached quotas as device_online=false and stale=true, and prevents Mac from inheriting Mac-mini", async () => {
    recordOwner(["tok-mac-mini", "Mac-mini (Darwin)", "Mac-mini", miniId], viewer.id);
    setCachedDeviceQuotas(
      "tok-mac-mini",
      { tools: { antigravity: { tool: "antigravity", name: "Google Antigravity", available: true, remaining_percent: 77 } } },
      "Mac-mini (Darwin)",
      miniId,
    );

    // Mac-mini is offline -> cached numbers returned, explicitly marked offline + stale
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(false);
    const offlineRes = await ctx.app.request("/api/agent/quotas?device_id=Mac-mini", { headers: auth });
    expect(offlineRes.status).toBe(200);
    const offlineBody = (await offlineRes.json()) as Record<string, unknown>;
    expect(offlineBody.device_id).toBe("tok-mac-mini");
    expect(offlineBody.device_online).toBe(false);
    expect(offlineBody.stale).toBe(true);
    expect(String(offlineBody.stale_reason)).toContain("离线");

    // Mac (prefix of Mac-mini) has never reported -> returns fallback, NEVER Mac-mini's 77%
    const macRes = await ctx.app.request("/api/agent/quotas?device_id=Mac", { headers: auth });
    expect(macRes.status).toBe(200);
    const macBody = (await macRes.json()) as Record<string, unknown>;
    expect(macBody.is_fallback).toBe(true);
    expect(macBody.device_online).toBe(false);
    expect(macBody.device_id).not.toBe("tok-mac-mini");

    // When Mac-mini comes back online with fresh cache -> device_online=true, stale=false
    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac-mini");
    const onlineRes = await ctx.app.request(`/api/agent/quotas?device_id=${miniId}`, { headers: auth });
    expect(onlineRes.status).toBe(200);
    const onlineBody = (await onlineRes.json()) as Record<string, unknown>;
    expect(onlineBody.device_online).toBe(true);
    expect(onlineBody.stale).toBe(false);
  });

  it("GET /api/agent/quotas marks >15m cached report on an online device as stale and kicks a background probe", async () => {
    recordOwner(["tok-mac-mini", "Mac-mini (Darwin)", "Mac-mini", miniId], viewer.id);
    const oldIso = new Date(Date.now() - QUOTA_STALE_MS - 120_000).toISOString();
    setCachedDeviceQuotas(
      "tok-mac-mini",
      { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 55 } } },
      "Mac-mini (Darwin)",
      miniId,
      oldIso,
    );
    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac-mini");
    const sendSpy = vi.spyOn(wsManager, "sendJson").mockResolvedValue(true);

    const res = await ctx.app.request("/api/agent/quotas?device_id=tok-mac-mini", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.device_online).toBe(true);
    expect(body.stale).toBe(true);
    expect(String(body.stale_reason)).toContain("15 分钟");
    expect(sendSpy).toHaveBeenCalledWith("tok-mac-mini", { type: "get_agent_quotas" });
  });

  it("POST /api/agent/quotas/refresh waits for updated_at to advance instead of returning the old cache at 100ms", async () => {
    setQuotaTimingsForTests({ refreshWaitMs: 800, pollIntervalMs: 25 });
    recordOwner(["tok-mac-mini", "Mac-mini (Darwin)", "Mac-mini", miniId], viewer.id);
    const oldIso = "2026-12-04T09:00:00+00:00";
    setCachedDeviceQuotas(
      "tok-mac-mini",
      { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 40 } } },
      "Mac-mini (Darwin)",
      miniId,
      oldIso,
    );

    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac-mini");
    vi.spyOn(wsManager, "sendJson").mockImplementation(async (target) => {
      expect(target).toBe("tok-mac-mini");
      setTimeout(() => {
        setCachedDeviceQuotas(
          "tok-mac-mini",
          { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 92 } } },
          "Mac-mini (Darwin)",
          miniId,
        );
      }, 90);
      return true;
    });

    // Query by machine UUID as a non-admin viewer: must still resolve collectorTokenHash WS alias and wait for new report
    const res = await ctx.app.request(`/api/agent/quotas/refresh?device_id=${miniId}`, {
      method: "POST",
      headers: auth,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      refreshed: boolean;
      device_online: boolean;
      stale: boolean;
      updated_at: string;
      tools: { claude_code: { remaining_percent: number } };
    };
    expect(body.refreshed).toBe(true);
    expect(body.device_online).toBe(true);
    expect(body.stale).toBe(false);
    expect(body.updated_at).not.toBe(oldIso);
    expect(body.tools.claude_code.remaining_percent).toBe(92);
  });

  it("POST /api/agent/quotas/refresh returns refreshed=false immediately when device is offline or does not reply", async () => {
    setQuotaTimingsForTests({ refreshWaitMs: 120, pollIntervalMs: 25 });
    recordOwner(["tok-mac-mini", "Mac-mini (Darwin)", "Mac-mini", miniId], viewer.id);
    setCachedDeviceQuotas(
      "tok-mac-mini",
      { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 40 } } },
      "Mac-mini (Darwin)",
      miniId,
    );

    // 1) Offline -> returns immediately without waiting, refreshed=false, device_online=false
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(false);
    const offRes = await ctx.app.request("/api/agent/quotas/refresh?device_id=Mac-mini", {
      method: "POST",
      headers: auth,
    });
    const offBody = (await offRes.json()) as Record<string, unknown>;
    expect(offBody.refreshed).toBe(false);
    expect(offBody.device_online).toBe(false);
    expect(offBody.stale).toBe(true);

    // 2) Online but daemon never replies before deadline -> refreshed=false, returns last cached
    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac-mini");
    vi.spyOn(wsManager, "sendJson").mockResolvedValue(true);
    const timeoutRes = await ctx.app.request("/api/agent/quotas/refresh?device_id=Mac-mini", {
      method: "POST",
      headers: auth,
    });
    const timeoutBody = (await timeoutRes.json()) as Record<string, unknown>;
    expect(timeoutBody.refreshed).toBe(false);
    expect(timeoutBody.device_online).toBe(true);
  });

  it("GET /api/agent/quotas?device_id=auto prefers online device over an offline device with a newer report", async () => {
    recordOwner(["tok-mac-mini", "Mac-mini (Darwin)", "Mac-mini", miniId], viewer.id);
    recordOwner(["tok-mac", "Mac (Darwin)", "Mac", macId], viewer.id);
    setCachedDeviceQuotas(
      "tok-mac",
      { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 61 } } },
      "Mac (Darwin)",
      macId,
      new Date(Date.now() - 60_000).toISOString(),
    );
    setCachedDeviceQuotas(
      "tok-mac-mini",
      { tools: { claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 95 } } },
      "Mac-mini (Darwin)",
      miniId,
      new Date().toISOString(),
    );
    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac");

    const res = await ctx.app.request("/api/agent/quotas?device_id=auto", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.device_id).toBe("tok-mac");
    expect(body.device_online).toBe(true);
    expect(body.stale).toBe(false);
  });
});
