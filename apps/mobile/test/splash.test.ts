import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const splashMocks = vi.hoisted(() => ({
  preventAutoHideAsync: vi.fn(async () => true),
  hideAsync: vi.fn(async () => undefined),
}));

vi.mock("expo-splash-screen", () => ({
  preventAutoHideAsync: splashMocks.preventAutoHideAsync,
  hideAsync: splashMocks.hideAsync,
}));

import {
  armSplashFallbackTimer,
  hideSplashOnce,
  preventSplashAutoHide,
  resetSplashControllerForTest,
  SPLASH_FALLBACK_HIDE_MS,
} from "../src/lib/splash";

describe("mobile splash screen lifecycle controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetSplashControllerForTest();
  });

  afterEach(() => {
    resetSplashControllerForTest();
    vi.useRealTimers();
  });

  it("prevents auto-hide at startup and hides idempotently once content is ready", () => {
    preventSplashAutoHide();
    expect(splashMocks.preventAutoHideAsync).toHaveBeenCalledTimes(1);

    const disarm = armSplashFallbackTimer();
    hideSplashOnce();
    hideSplashOnce();
    vi.advanceTimersByTime(SPLASH_FALLBACK_HIDE_MS * 2);
    disarm();

    expect(splashMocks.hideAsync).toHaveBeenCalledTimes(1);
  });

  it("auto-dismisses after the 3500ms fallback timeout so splash can never hang forever", () => {
    armSplashFallbackTimer();
    vi.advanceTimersByTime(SPLASH_FALLBACK_HIDE_MS - 1);
    expect(splashMocks.hideAsync).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(splashMocks.hideAsync).toHaveBeenCalledTimes(1);

    // Subsequent calls remain no-ops
    hideSplashOnce();
    expect(splashMocks.hideAsync).toHaveBeenCalledTimes(1);
  });
});
