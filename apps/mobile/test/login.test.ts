import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildWechatPollUrl,
  computeRemainingSeconds,
  isValidHttpServerUrl,
  runWithInFlightGuard,
  SERVER_INPUT_DEBOUNCE_MS,
  startActiveOnlyInterval,
  WECHAT_POLL_INTERVAL_MS,
  WECHAT_POLL_RATE_LIMIT_BACKOFF_MS,
  WECHAT_TICKET_DEFAULT_TTL_SEC,
} from "../src/lib/login-helpers";

describe("mobile login WeChat polling, absolute countdown, and self-hosted server helpers", () => {
  it("computes remaining countdown strictly from absolute expiresAt timestamp across background jumps", () => {
    const start = 1_700_000_000_000;
    const expiresAt = start + WECHAT_TICKET_DEFAULT_TTL_SEC * 1000;

    expect(computeRemainingSeconds(expiresAt, start)).toBe(300);
    // 1ms timer jitter never skips a second
    expect(computeRemainingSeconds(expiresAt, start + 1_001)).toBe(299);
    // Returning from WeChat after 75s in background immediately reflects exact remaining seconds
    expect(computeRemainingSeconds(expiresAt, start + 75_000)).toBe(225);
    expect(computeRemainingSeconds(expiresAt, start + 299_500)).toBe(1);
    expect(computeRemainingSeconds(expiresAt, start + 300_000)).toBe(0);
    expect(computeRemainingSeconds(expiresAt, start + 360_000)).toBe(0);
    expect(computeRemainingSeconds(0, start)).toBe(0);
  });

  it("validates complete http(s) server URLs and rejects partial keystrokes while editing", () => {
    expect(isValidHttpServerUrl("https://mem.ihasy.com")).toBe(true);
    expect(isValidHttpServerUrl("http://192.168.1.50:8770")).toBe(true);
    expect(isValidHttpServerUrl("https://memento.corp.example:8443")).toBe(true);

    expect(isValidHttpServerUrl("")).toBe(false);
    expect(isValidHttpServerUrl("https://")).toBe(false);
    expect(isValidHttpServerUrl("http://")).toBe(false);
    expect(isValidHttpServerUrl("mem.ihasy.com")).toBe(false);
    expect(isValidHttpServerUrl("ftp://files.example.com")).toBe(false);
    expect(isValidHttpServerUrl("https://mem.ihasy.com bad")).toBe(false);
  });

  it("runWithInFlightGuard prevents slow overlapping polls and resets cleanly on resolve or error", async () => {
    const inFlightRef = { current: false };
    let resolveSlow!: () => void;
    const slowTask = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSlow = resolve;
        }),
    );

    const first = runWithInFlightGuard(inFlightRef, slowTask);
    expect(inFlightRef.current).toBe(true);

    // Concurrent calls while slow 5s network poll is in flight are dropped immediately
    const second = await runWithInFlightGuard(inFlightRef, slowTask);
    const third = await runWithInFlightGuard(inFlightRef, slowTask);
    expect(second).toBe(false);
    expect(third).toBe(false);
    expect(slowTask).toHaveBeenCalledTimes(1);

    resolveSlow();
    expect(await first).toBe(true);
    expect(inFlightRef.current).toBe(false);

    // Errors still release the guard so subsequent polls recover
    await expect(
      runWithInFlightGuard(inFlightRef, async () => {
        throw new Error("network timeout");
      }),
    ).rejects.toThrow("network timeout");
    expect(inFlightRef.current).toBe(false);

    const afterError = await runWithInFlightGuard(inFlightRef, async () => {});
    expect(afterError).toBe(true);
  });

  it("startActiveOnlyInterval pauses cleanly when app leaves active state", () => {
    vi.useFakeTimers();
    try {
      let active = false;
      const tick = vi.fn();
      const stopWhenBg = startActiveOnlyInterval({
        intervalMs: 1000,
        isActive: () => active,
        onTick: tick,
      });
      vi.advanceTimersByTime(5000);
      expect(tick).not.toHaveBeenCalled();
      stopWhenBg();

      active = true;
      const stopActive = startActiveOnlyInterval({
        intervalMs: 1000,
        isActive: () => active,
        onTick: tick,
      });
      vi.advanceTimersByTime(2000);
      expect(tick).toHaveBeenCalledTimes(2);

      // App switches to WeChat (background) -> stops firing ticks
      active = false;
      vi.advanceTimersByTime(5000);
      expect(tick).toHaveBeenCalledTimes(2);

      stopActive();
    } finally {
      vi.useRealTimers();
    }
  });

  it("buildWechatPollUrl encodes ticket and challenge cleanly without trailing slash issues", () => {
    expect(WECHAT_POLL_INTERVAL_MS).toBe(2000);
    expect(WECHAT_POLL_RATE_LIMIT_BACKOFF_MS).toBeGreaterThanOrEqual(5000);
    expect(buildWechatPollUrl("https://mem.ihasy.com/", "123456", "ch_abc-123")).toBe(
      "https://mem.ihasy.com/api/auth/wechat/poll?ticket=123456&challenge=ch_abc-123",
    );
    expect(buildWechatPollUrl("https://mem.ihasy.com", "123456", "")).toBe(
      "https://mem.ihasy.com/api/auth/wechat/poll?ticket=123456",
    );
  });

  it("login.tsx wires 500ms server debounce, challenge forwarding, 2s poll interval, 429 backoff, and AppState pause/resume", () => {
    expect(SERVER_INPUT_DEBOUNCE_MS).toBe(500);
    const loginSrc = readFileSync(join(__dirname, "../src/app/login.tsx"), "utf8");
    expect(loginSrc).toContain("SERVER_INPUT_DEBOUNCE_MS");
    expect(loginSrc).toContain("debouncedServer");
    expect(loginSrc).toContain("expiresAtRef");
    expect(loginSrc).toContain("computeRemainingSeconds(");
    expect(loginSrc).toContain("pollInFlightRef");
    expect(loginSrc).toContain("runWithInFlightGuard(");
    expect(loginSrc).toContain("startActiveOnlyInterval(");
    expect(loginSrc).toContain("setAppActive(");
    expect(loginSrc).toContain("challengeRef");
    expect(loginSrc).toContain("buildWechatPollUrl(");
    expect(loginSrc).toContain("X-Wechat-Challenge");
    expect(loginSrc).toContain("WECHAT_POLL_INTERVAL_MS");
    expect(loginSrc).toContain("WECHAT_POLL_RATE_LIMIT_BACKOFF_MS");
    expect(loginSrc).toContain("res.status === 429");
    expect(loginSrc).not.toContain("setInterval(");
  });
});
