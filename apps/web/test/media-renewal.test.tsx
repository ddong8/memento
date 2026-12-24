// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deviceRelayUrl } from "../src/lib/file-devices";
import { clearMediaTicket, ensureMediaTicket, getCachedMediaTicket, startMediaTicketRenewal } from "../src/lib/media-ticket";
import { readyMediaSource, useFreshMediaSource, useMediaSource } from "../src/lib/media-source";
import { resetRefreshFlight, setStoredRefreshToken, trySingleFlightRefresh } from "../src/lib/server-endpoint";
import { studioAssetUrl } from "../src/lib/studio-api";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let token = "main-login-credential";
let stop: (() => void) | undefined;
const origin = Date.UTC(2026, 11, 19, 12);
const relay = () => deviceRelayUrl("/tmp/图 1.png", "图 1.png", { id: "source" });
const ticket = (index: number) => "header." + Buffer.from(JSON.stringify({ scope: "media_ticket", index })).toString("base64url") + ".sig";
const issue = (index: number, ttl: number) => Response.json({
  ticket: ticket(index), expires_at: Math.floor(Date.now() / 1000) + ttl, expires_in: ttl,
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(origin);
  token = "main-login-credential";
  vi.stubGlobal("localStorage", { getItem: (k: string) => k === "dr_token" ? token : null });
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});
afterEach(() => {
  stop?.();
  stop = undefined;
  clearMediaTicket();
  Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([900, 60])("renews before expiry with a %is TTL, including the first request 5 seconds after original expiry", async ttl => {
  let issued = 0;
  const fetch = vi.fn(async () => issue(++issued, ttl));
  vi.stubGlobal("fetch", fetch);
  stop = startMediaTicketRenewal();
  await ensureMediaTicket();
  const expectedAt = (ttl - Math.min(90, ttl / 3)) * 1000;
  await vi.advanceTimersByTimeAsync(expectedAt - 1);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(ttl * 1000 + 5000 - expectedAt);
  expect(new URL(relay()).searchParams.get("ticket")).toBe(ticket(2));
  expect(new URL(studioAssetUrl("sample.png")).searchParams.get("ticket")).toBe(ticket(2));
  expect(relay()).not.toContain(token);
  expect(fetch).toHaveBeenCalledTimes(2);
  stop();
  stop = undefined;
  await vi.advanceTimersByTimeAsync(3600_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("waits for a single ticket on cold open or wake, preserving the path and never forwarding it to other origins", async () => {
  let release!: (value: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
  vi.stubGlobal("fetch", fetch);
  stop = startMediaTicketRenewal();
  const cold = readyMediaSource(relay());
  const cover = readyMediaSource(studioAssetUrl("cover.png"));
  expect(fetch).toHaveBeenCalledTimes(1);
  release(issue(1, 900));
  const first = (await cold)!;
  expect(new URL(first).searchParams.get("ticket")).toBe(ticket(1));
  expect((await cover)!).toContain(ticket(1));
  // Simulate OS sleep: no normal timer callbacks fire.
  vi.setSystemTime(origin + 905_000);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("pageshow"));
  const wake = readyMediaSource(first + "#t=5");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(getCachedMediaTicket()).toBeNull();
  release(issue(2, 900));
  const url = new URL((await wake)!);
  expect(url.hash).toBe("#t=5");
  expect(url.searchParams.get("path")).toBe("/tmp/图 1.png");
  expect(url.searchParams.getAll("ticket")).toEqual([ticket(2)]);
  for (const external of ["https://example.org/api/devices/foo/files/stream/a", "//example.org/api/studio/assets", "/p2p/media/example", "/api/media/video/v?sig=s", "blob:local"]) {
    expect(await readyMediaSource(external)).toBe(external);
  }
});

it("does not mount an unauthenticated native source or restart playback on routine renewal", async () => {
  let release!: (value: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
  const raw = relay();
  function Preview() {
    const src = useMediaSource(raw);
    return <video src={src ?? undefined} />;
  }
  const box = document.createElement("div");
  const root = createRoot(box);
  try {
    stop = startMediaTicketRenewal();
    await act(async () => { root.render(<Preview />); });
    const video = box.querySelector("video")!;
    expect(video.hasAttribute("src")).toBe(false);
    await act(async () => { release(issue(1, 900)); await ensureMediaTicket(); });
    expect(video.getAttribute("src")).toContain(ticket(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(810_000);
      release(issue(2, 900));
      await ensureMediaTicket();
    });
    expect(video.getAttribute("src")).toContain(ticket(1));
    expect(await readyMediaSource(raw)).toContain(ticket(2));
  } finally {
    act(() => root.unmount());
  }
});

it("keeps the still valid ticket on transient failure, retries, and drops all pending work at logout", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(issue(1, 60))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => issue(2, 60));
  vi.stubGlobal("fetch", fetch);
  stop = startMediaTicketRenewal();
  await ensureMediaTicket();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(getCachedMediaTicket()).toBe(ticket(1));
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(getCachedMediaTicket()).toBe(ticket(2));
  token = "";
  clearMediaTicket();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(getCachedMediaTicket()).toBeNull();
});

it("does not resurrect an old ticket if a different session wins the request race", async () => {
  let resolveOld!: (v: Response) => void;
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(issue(2, 60));
  vi.stubGlobal("fetch", fetch);
  const previous = ensureMediaTicket();
  token = "second-login";
  expect(await ensureMediaTicket()).toBe(ticket(2));
  resolveOld(issue(1, 60));
  expect(await previous).toBeNull();
  expect(getCachedMediaTicket()).toBe(ticket(2));
});

it("does not turn an existing signed share into an authenticated request", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const shared = relay() + "&share_token=share&file_sig=file";
  expect(await readyMediaSource(shared)).toBe(shared);
  expect(await readyMediaSource(studioAssetUrl("x") + "&sig=public")).toContain("sig=public");
  expect(fetch).not.toHaveBeenCalled();
});

it("aborts a pending open on logout instead of reusing the old URL", async () => {
  let request: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_url, init) => new Promise((_resolve, reject) => {
    request = init.signal as AbortSignal;
    request.addEventListener("abort", () => reject(request!.reason));
  })));
  const pending = readyMediaSource(relay() + "&ticket=previous");
  token = "";
  clearMediaTicket();
  expect(request?.aborted).toBe(true);
  expect(await pending).toBeNull();
  expect(getCachedMediaTicket()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("can recover when a stalled request times out and the browser comes back online", async () => {
  const fetch = vi.fn()
    .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }))
    .mockResolvedValueOnce(issue(2, 900));
  vi.stubGlobal("fetch", fetch);
  stop = startMediaTicketRenewal();
  const pending = readyMediaSource(relay());
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await pending).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("online"));
  expect(await readyMediaSource(relay())).toContain(ticket(2));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps download links signed with the latest rotated ticket while streaming sources stay stable", async () => {
  let release!: (value: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
  const raw = studioAssetUrl("bundle.zip").replace("assets?path=bundle.zip", "episodes/ep1/publish/bundle.zip");
  function DownloadProbe() {
    const streamSrc = useMediaSource(raw);
    const downloadHref = useFreshMediaSource(raw);
    return (
      <>
        <video src={streamSrc ?? undefined} />
        <a href={downloadHref ?? undefined}>download</a>
      </>
    );
  }
  const box = document.createElement("div");
  const root = createRoot(box);
  try {
    stop = startMediaTicketRenewal();
    await act(async () => { root.render(<DownloadProbe />); });
    const video = box.querySelector("video")!;
    const link = box.querySelector("a")!;
    expect(link.hasAttribute("href")).toBe(false);
    await act(async () => { release(issue(1, 900)); await ensureMediaTicket(); });
    expect(video.getAttribute("src")).toContain(ticket(1));
    expect(link.getAttribute("href")).toContain(ticket(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(810_000);
      release(issue(2, 900));
      await ensureMediaTicket();
    });
    expect(video.getAttribute("src")).toContain(ticket(1));
    expect(link.getAttribute("href")).toContain(ticket(2));
  } finally {
    act(() => root.unmount());
  }
});

it("force-refreshes a ticket on explicit 401 recovery even before local expiry or during transient backoff", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(issue(1, 900))
    .mockResolvedValueOnce(issue(2, 900))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(issue(3, 900));
  vi.stubGlobal("fetch", fetch);
  const raw = relay();
  expect(await readyMediaSource(raw)).toContain(ticket(1));
  expect(fetch).toHaveBeenCalledTimes(1);
  // Still well before local expiry (900s TTL), force:true must still mint a fresh ticket.
  expect(await readyMediaSource(raw, { force: true })).toContain(ticket(2));
  expect(fetch).toHaveBeenCalledTimes(2);
  // Transient 503 sets backoff; explicit force:true recovery must bypass the 15s backoff window.
  await ensureMediaTicket(undefined, { force: true });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await readyMediaSource(raw, { force: true })).toContain(ticket(3));
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("preserves a valid cached media ticket across same-session sliding JWT refresh and clears it on revocation", async () => {
  const store = new Map<string, string>([
    ["dr_token", "main-login-credential"],
    ["dr_refresh_token", "refresh-1"],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
      if (k === "dr_token") token = v;
    },
    removeItem: (k: string) => {
      store.delete(k);
      if (k === "dr_token") token = "";
    },
  });
  resetRefreshFlight();
  setStoredRefreshToken("refresh-1");

  let mediaCalls = 0;
  let refreshStatus = 200;
  const mediaAuthHeaders: string[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/auth/refresh")) {
      if (refreshStatus !== 200) return new Response("revoked", { status: refreshStatus });
      return Response.json({ access_token: "rotated-login-credential", refresh_token: "refresh-2" });
    }
    mediaCalls += 1;
    mediaAuthHeaders.push((init?.headers as Record<string, string>)?.Authorization || "");
    return issue(mediaCalls, mediaCalls === 1 ? 60 : 900);
  });
  vi.stubGlobal("fetch", fetch);

  stop = startMediaTicketRenewal();
  expect(await ensureMediaTicket()).toBe(ticket(1));
  expect(mediaCalls).toBe(1);

  // Sliding refresh rotates the access JWT for the same session: must NOT discard ticket(1) or double-mint!
  const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: "main-login-credential" });
  expect(refreshed.status).toBe("refreshed");
  expect(getCachedMediaTicket()).toBe(ticket(1));
  expect(mediaCalls).toBe(1);

  // Scheduled renewal at ~40s rotates ticket(1) -> ticket(2) using the rotated access JWT
  await vi.advanceTimersByTimeAsync(40_000);
  expect(mediaCalls).toBe(2);
  expect(mediaAuthHeaders).toEqual(["Bearer main-login-credential", "Bearer rotated-login-credential"]);
  expect(getCachedMediaTicket()).toBe(ticket(2));

  // Revocation on refresh must immediately wipe the cached media ticket
  refreshStatus = 401;
  const revoked = await trySingleFlightRefresh();
  expect(revoked.status).toBe("revoked");
  expect(getCachedMediaTicket()).toBeNull();
});
