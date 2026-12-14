import { describe, expect, it } from "vitest";

import { fetchWithTimeout } from "../src/lib/api";
import {
  FOREGROUND_TOKEN_REFRESH_INTERVAL_MS,
  MAX_SECURE_SNAPSHOT_BYTES,
  refreshStoredToken,
  serializeBoundedSnapshot,
  shouldRefreshTokenOnResume,
} from "../src/lib/session-helpers";

describe("mobile session helpers (timeout, refresh, bounded SecureStore snapshots)", () => {
  it("fetchWithTimeout aborts hanging requests using AbortController", async () => {
    let sawAborted = false;
    await expect(
      fetchWithTimeout(
        "https://mem.ihasy.com/api/auth/refresh",
        { method: "POST" },
        35,
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              sawAborted = true;
              reject(new Error("aborted"));
            });
          }),
      ),
    ).rejects.toThrow("aborted");
    expect(sawAborted).toBe(true);
  });

  it("refreshStoredToken refreshes on 200, clears on 401, and keeps token on 500 or cold-start timeout", async () => {
    const refreshed = await refreshStoredToken("https://mem.ihasy.com/", "old-tok", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ access_token: "fresh-tok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(refreshed).toEqual({ kind: "refreshed", token: "fresh-tok" });

    const unauthorized = await refreshStoredToken("https://mem.ihasy.com", "expired-tok", {
      fetchImpl: async () => new Response(JSON.stringify({ detail: "expired" }), { status: 401 }),
    });
    expect(unauthorized).toEqual({ kind: "unauthorized" });

    const serverErr = await refreshStoredToken("https://mem.ihasy.com", "good-tok", {
      fetchImpl: async () => new Response("bad gateway", { status: 502 }),
    });
    expect(serverErr).toEqual({ kind: "keep-existing", token: "good-tok" });

    // Poor network / hanging server must resolve quickly via timeout rather than blocking splash/blank screen forever
    const t0 = Date.now();
    const timedOut = await refreshStoredToken("https://mem.ihasy.com", "offline-tok", {
      timeoutMs: 40,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
        }),
    });
    expect(timedOut).toEqual({ kind: "keep-existing", token: "offline-tok" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("serializeBoundedSnapshot enforces SecureStore <2KB byte ceiling on large conversation lists and objects", () => {
    const hugeList = Array.from({ length: 30 }, (_, i) => ({
      id: `conv-${i}-${"x".repeat(120)}`,
      title: `超长中文会话标题测试-${i}-${"测试内容".repeat(80)}`,
      time: "2026-12-09 10:00",
      extraBlob: "y".repeat(5000),
    }));
    const serialized = serializeBoundedSnapshot(hugeList);
    expect(serialized).not.toBeNull();
    expect(new TextEncoder().encode(serialized!).length).toBeLessThanOrEqual(MAX_SECURE_SNAPSHOT_BYTES);

    const parsed = JSON.parse(serialized!) as Array<{ id: string; title: string; extraBlob?: string }>;
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThanOrEqual(5);
    expect(parsed[0]!.extraBlob).toBeUndefined();
    expect(parsed[0]!.title.length).toBeLessThanOrEqual(60);

    // Oversized arbitrary object is rejected instead of blowing up SecureStore
    expect(serializeBoundedSnapshot({ huge: "a".repeat(3000) })).toBeNull();
  });

  it("shouldRefreshTokenOnResume throttles rapid foreground switches and triggers refresh after 30 minutes", () => {
    const base = 1_700_000_000_000;
    expect(shouldRefreshTokenOnResume(0, base)).toBe(true);
    expect(shouldRefreshTokenOnResume(base, base + 5 * 60_000)).toBe(false);
    expect(shouldRefreshTokenOnResume(base, base + FOREGROUND_TOKEN_REFRESH_INTERVAL_MS - 1)).toBe(false);
    expect(shouldRefreshTokenOnResume(base, base + FOREGROUND_TOKEN_REFRESH_INTERVAL_MS)).toBe(true);
    expect(shouldRefreshTokenOnResume(base, base + 24 * 60 * 60_000)).toBe(true);
  });
});
