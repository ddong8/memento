import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearMediaTicket,
  ensureMediaTicket,
  getCachedMediaTicket,
  isLikelyScopedTicket,
} from "../src/lib/media-ticket";
import {
  getWebDiagEntries,
  logWebDiag,
  logWebDiagIfUnexpected,
  resetWebDiagState,
} from "../src/lib/diag-log";
import { studioAssetUrl, studioEpisodeVideoUrl, studioPublishBundleUrl } from "../src/lib/studio-api";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("web media-ticket & diag-log", () => {
  afterEach(() => {
    clearMediaTicket();
    resetWebDiagState();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("distinguishes scoped media/stream tickets from full/collector_exchange/refresh JWTs", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", scope: "media_ticket", exp: now + 900 }))).toBe(true);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", scope: "stream_ticket", exp: now + 900 }))).toBe(true);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", scope: "full", exp: now + 900 }))).toBe(false);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", role: "owner", exp: now + 900 }))).toBe(false);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", scope: "collector_exchange", exp: now + 900 }))).toBe(false);
    expect(isLikelyScopedTicket(makeJwt({ sub: "u1", scope: "refresh", exp: now + 900 }))).toBe(false);
    expect(isLikelyScopedTicket("not-a-jwt")).toBe(false);
  });

  it("fetches, caches and clears short-lived media tickets for studio URLs without exposing dr_token", async () => {
    const mainJwt = makeJwt({ sub: "u1", role: "owner", exp: Math.floor(Date.now() / 1000) + 86400 });
    const scopedTicket = makeJwt({ sub: "u1", role: "owner", scope: "media_ticket", exp: Math.floor(Date.now() / 1000) + 900 });

    const store = new Map<string, string>([["dr_token", mainJwt]]);
    vi.stubGlobal("window", { location: { origin: "https://mem.ihasy.com" } });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ticket: scopedTicket,
          scope: "media_ticket",
          expires_in: 900,
          expires_at: Math.floor(Date.now() / 1000) + 900,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    // Before priming, URLs must never include dr_token
    expect(studioAssetUrl("frames/a.png")).not.toContain(mainJwt);
    expect(studioEpisodeVideoUrl("ep1")).not.toContain(mainJwt);

    const ticket = await ensureMediaTicket(mainJwt);
    expect(ticket).toBe(scopedTicket);
    expect(getCachedMediaTicket()).toBe(scopedTicket);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After priming, URLs use ?ticket=<scopedTicket> and never ?token=
    const assetUrl = studioAssetUrl("frames/a.png");
    expect(assetUrl).toContain(`ticket=${encodeURIComponent(scopedTicket)}`);
    expect(assetUrl).not.toContain("token=");
    const videoUrl = studioEpisodeVideoUrl("ep1", "2", true);
    expect(videoUrl).toContain(`ticket=${encodeURIComponent(scopedTicket)}`);
    expect(videoUrl).not.toContain("token=");
    const bundleUrl = studioPublishBundleUrl("ep1");
    expect(bundleUrl).toContain(`ticket=${encodeURIComponent(scopedTicket)}`);
    expect(bundleUrl).not.toContain("token=");

    clearMediaTicket();
    expect(getCachedMediaTicket()).toBeNull();
  });

  it("records sanitized rate-limited diagnostics and skips AbortError", () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(logWebDiagIfUnexpected("fetch.abort", abortErr)).toBe(false);
    expect(getWebDiagEntries()).toHaveLength(0);

    const secretJwt = makeJwt({ sub: "u1", role: "owner" });
    expect(logWebDiag("api.error", new Error(`Bearer ${secretJwt} failed`), { token: secretJwt }, { now: 1000 })).toBe(true);
    const entries = getWebDiagEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.line).not.toContain(secretJwt);
    expect(entries[0]?.line).toContain("[REDACTED]");
  });
});
