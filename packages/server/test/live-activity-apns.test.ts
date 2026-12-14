import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { normalizeLiveActivityEngine, pushLiveActivityEvent, sendApnsLiveActivity } from "../src/services/notify";

function makeTestApnsSettings(): Settings {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    apnsAuthKey: pem,
    apnsKeyId: `TESTKEY_${Math.random().toString(36).slice(2, 8)}`,
    apnsTeamId: "WHNZV34GK4",
    apnsBundleId: "com.ihasy.memento",
    apnsProduction: true,
  } as Settings;
}

function makeFakeDb(initialPrefs: Record<string, unknown>) {
  let storedPrefs = structuredClone(initialPrefs);
  const updates: Record<string, unknown>[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: "user-1", notifySettings: structuredClone(storedPrefs) }],
        }),
      }),
    }),
    update: () => ({
      set: (values: { notifySettings?: Record<string, unknown> }) => ({
        where: async () => {
          if (values.notifySettings) {
            storedPrefs = structuredClone(values.notifySettings);
            updates.push(structuredClone(values.notifySettings));
          }
        },
      }),
    }),
  } as unknown as Db;
  return { db, getPrefs: () => storedPrefs, updates };
}

describe("APNs Live Activity reliability & engine normalization", () => {
  it("normalizes execution modes and models identically to Web and iOS clients", () => {
    expect(normalizeLiveActivityEngine("antigravity")).toBe("AGY");
    expect(normalizeLiveActivityEngine("AGY")).toBe("AGY");
    expect(normalizeLiveActivityEngine("claude")).toBe("Claude");
    expect(normalizeLiveActivityEngine("Claude")).toBe("Claude");
    expect(normalizeLiveActivityEngine("codex")).toBe("Codex");
    expect(normalizeLiveActivityEngine("workbuddy")).toBe("WB");
    expect(normalizeLiveActivityEngine("WB")).toBe("WB");
    expect(normalizeLiveActivityEngine("gemini")).toBe("Gemini");
    expect(normalizeLiveActivityEngine("shell")).toBe("Shell");
    expect(normalizeLiveActivityEngine("ai", "gemini-2.5-pro")).toBe("AGY");
    expect(normalizeLiveActivityEngine("ai", "claude-sonnet-4")).toBe("Claude");
    expect(normalizeLiveActivityEngine("ai", "gpt-5")).toBe("Codex");
    expect(normalizeLiveActivityEngine(null, null)).toBe("AI");
  });

  it("does NOT prune a valid token when primary APNs host returns BadDeviceToken but fallback host succeeds", async () => {
    const settings = makeTestApnsSettings();
    const tok = "a".repeat(64);
    const { db, updates } = makeFakeDb({
      live_activity_tokens: { "conv-1": tok },
    });

    const calls: string[] = [];
    const postJson = vi.fn(async (host: string) => {
      calls.push(host);
      if (host === "api.push.apple.com") {
        return { status: 400, text: '{"reason":"BadDeviceToken"}' };
      }
      return { status: 200, text: "" };
    });

    const ok = await sendApnsLiveActivity(
      settings,
      db,
      [tok],
      "update",
      { status: "running", currentStep: "执行中", stepCount: 1, toolName: null, elapsedSeconds: 3 },
      { userId: "user-1", postJson },
    );

    expect(ok).toBe(true);
    expect(calls).toEqual(["api.push.apple.com", "api.sandbox.push.apple.com"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(updates).toHaveLength(0);
  });

  it("prunes dead token when all APNs hosts return 410 Unregistered", async () => {
    const settings = makeTestApnsSettings();
    const deadTok = "b".repeat(64);
    const { db, getPrefs } = makeFakeDb({
      live_activity_tokens: { "conv-dead": deadTok },
      live_activity_start_tokens: ["c".repeat(64)],
    });

    const postJson = vi.fn(async () => ({ status: 410, text: '{"reason":"Unregistered"}' }));

    const ok = await sendApnsLiveActivity(
      settings,
      db,
      [deadTok],
      "update",
      { status: "running", currentStep: "执行中", stepCount: 1, toolName: null, elapsedSeconds: 3 },
      { userId: "user-1", postJson },
    );

    expect(ok).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(getPrefs().live_activity_tokens).toEqual({});
    expect(getPrefs().live_activity_start_tokens).toEqual(["c".repeat(64)]);
  });

  it("falls back from a stale per-conversation activity token to push-to-start with normalized engine", async () => {
    const settings = makeTestApnsSettings();
    const staleActTok = "d".repeat(64);
    const startTok = "e".repeat(64);
    const { db } = makeFakeDb({
      live_activity_tokens: { "conv-retry": staleActTok },
      live_activity_start_tokens: [startTok],
    });

    const sentPayloads: Array<{ path: string; aps: Record<string, unknown> }> = [];
    const postJson = vi.fn(async (_host: string, path: string, _headers: Record<string, string>, body: unknown) => {
      const aps = (body as { aps: Record<string, unknown> }).aps;
      sentPayloads.push({ path, aps });
      if (path.endsWith(staleActTok)) {
        return { status: 410, text: '{"reason":"Unregistered"}' };
      }
      return { status: 200, text: "" };
    });

    const ok = await pushLiveActivityEvent(
      { db, settings },
      "user-1",
      "conv-retry",
      "start",
      {
        status: "running",
        currentStep: "正在启动任务...",
        title: "排查灵动岛",
        engine: "antigravity",
        deviceName: "Mac",
        startedAtEpoch: 1797184922,
        postJson,
      },
    );

    expect(ok).toBe(true);
    const startCall = sentPayloads.find((p) => p.path.endsWith(startTok));
    expect(startCall).toBeDefined();
    expect(startCall!.aps.event).toBe("start");
    expect(startCall!.aps["attributes-type"]).toBe("MementoTaskAttributes");
    expect((startCall!.aps.attributes as Record<string, unknown>).engine).toBe("AGY");
  });
});
