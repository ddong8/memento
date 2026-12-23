// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// watchForNewBuild (src/lib/build-update.ts): detects newly deployed builds silently on interval
// and visibilitychange without yanking the active window on Alt+Tab, then applies smoothly on
// route switch (reloadIfNewBuild), user click (applyPendingBuildUpdate), or chunk failure recovery.

let served = "new1";
let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  served = "new1";
  reload = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(served, { status: 200 })));
  Object.defineProperty(window, "location", { value: { reload }, configurable: true });
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const minute = () => vi.advanceTimersByTimeAsync(60_000);

describe("watchForNewBuild", () => {
  it("marks new build available without interrupting active reading, then reloads on applyPendingBuildUpdate or route change", async () => {
    const {
      applyPendingBuildUpdate,
      isNewBuildAvailable,
      subscribeNewBuildAvailable,
      watchForNewBuild,
    } = await import("../src/lib/build-update");
    const onAvailable = vi.fn();
    const unsub = subscribeNewBuildAvailable(onAvailable);
    served = "old0";
    const stop = watchForNewBuild("old0");
    await minute();
    expect(isNewBuildAvailable()).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    served = "new1";
    await minute();
    expect(isNewBuildAvailable()).toBe(true);
    expect(onAvailable).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toMatch(/^\/build-id\?_bc=\d+$/);

    expect(applyPendingBuildUpdate()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    unsub();
    stop();
  });

  it("waits while there is text being written, then reloads on moving to another page", async () => {
    const { watchForNewBuild, reloadIfNewBuild } = await import("../src/lib/build-update");
    document.body.innerHTML = "<textarea></textarea>";
    document.querySelector("textarea")!.value = "还没发出去的问题";
    const stop = watchForNewBuild("old0");
    await minute();
    expect(reload).not.toHaveBeenCalled();
    reloadIfNewBuild();
    expect(reload).not.toHaveBeenCalled();
    document.querySelector("textarea")!.value = "";
    reloadIfNewBuild();
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });

  it("doesn't count a focused checkbox as writing during route-switch reload", async () => {
    const { watchForNewBuild, reloadIfNewBuild } = await import("../src/lib/build-update");
    document.body.innerHTML = '<input type="checkbox" checked>';
    document.querySelector("input")!.focus();
    const stop = watchForNewBuild("old0");
    await minute();
    expect(reload).not.toHaveBeenCalled();
    reloadIfNewBuild();
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does nothing without a build id, or on an answer that isn't one", async () => {
    const { isNewBuildAvailable, watchForNewBuild } = await import("../src/lib/build-update");
    watchForNewBuild("")();
    served = "<!DOCTYPE html><html>bad gateway</html>";
    const stop = watchForNewBuild("old0");
    await minute();
    expect(isNewBuildAvailable()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    stop();
  });

  it("probes gently on foreground return (visibilitychange) without surprise reload, while checkForNewBuildNow still self-heals immediately", async () => {
    const {
      checkForNewBuildNow,
      isNewBuildAvailable,
      reloadIfNewBuild,
      watchForNewBuild,
    } = await import("../src/lib/build-update");
    served = "old0";
    const stop = watchForNewBuild("old0");

    // Simulate desktop/mobile window returning to foreground after a deploy:
    // marks available without unexpectedly reloading the visible window mid-read.
    served = "new2";
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();
    expect(isNewBuildAvailable()).toBe(true);
    expect(reload).not.toHaveBeenCalled();

    // Moving to another page applies the update cleanly
    reloadIfNewBuild();
    expect(reload).toHaveBeenCalledTimes(1);

    // Direct self-heal check (e.g. triggered on lazy KaTeX chunk load error) still reloads immediately
    reload.mockClear();
    const reloaded = await checkForNewBuildNow();
    expect(reloaded).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });
});
