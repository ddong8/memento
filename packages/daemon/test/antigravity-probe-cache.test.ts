import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findLsMock = vi.fn();

vi.mock("../src/antigravity/language-server.js", async (orig) => {
  const real = await orig<typeof import("../src/antigravity/language-server.js")>();
  return {
    ...real,
    findAntigravityLanguageServer: (...args: unknown[]) => findLsMock(...args),
  };
});

import { discoverAntigravityEnv, resetAntigravityEnvCache } from "../src/antigravity.js";
import { isExpectedFsError, logDaemonDiagIfUnexpected, resetDaemonDiagState, setDaemonDiagSink } from "../src/diag-log.js";

describe("discoverAntigravityEnv negative cache and TimeoutError diag filtering", () => {
  beforeEach(() => {
    findLsMock.mockReset();
    resetAntigravityEnvCache();
    resetDaemonDiagState();
    setDaemonDiagSink(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAntigravityEnvCache();
    setDaemonDiagSink(null);
  });

  it("caches unreachable / csrf-less Antigravity desktop probes for 5 minutes and honors forceRefresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T02:00:00Z"));

    // Antigravity 2.34+ running without exposed CSRF token
    findLsMock.mockResolvedValue({ port: 54321, csrf: "", binary: "/Applications/Antigravity.app/ls" });

    expect(await discoverAntigravityEnv()).toBeNull();
    expect(findLsMock).toHaveBeenCalledTimes(1);

    // Subsequent calls within 5 minutes hit the negative cache without re-probing
    vi.advanceTimersByTime(60_000);
    expect(await discoverAntigravityEnv()).toBeNull();
    expect(findLsMock).toHaveBeenCalledTimes(1);

    // forceRefresh bypasses negative cache immediately
    findLsMock.mockResolvedValue({ port: 54321, csrf: "tok-123", binary: "/Applications/Antigravity.app/ls" });
    expect(await discoverAntigravityEnv(true)).toEqual({
      ANTIGRAVITY_LS_ADDRESS: "localhost:54321",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
      ANTIGRAVITY_LS_BINARY: "/Applications/Antigravity.app/ls",
    });
    expect(findLsMock).toHaveBeenCalledTimes(2);

    // Positive cache expires after 30s; negative result cached again when desktop goes unreachable
    vi.advanceTimersByTime(31_000);
    findLsMock.mockResolvedValue(null);
    expect(await discoverAntigravityEnv()).toBeNull();
    expect(findLsMock).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(4 * 60_000);
    expect(await discoverAntigravityEnv()).toBeNull();
    expect(findLsMock).toHaveBeenCalledTimes(3);

    // After 5 minutes negative cache expires and re-probes
    vi.advanceTimersByTime(61_000);
    expect(await discoverAntigravityEnv()).toBeNull();
    expect(findLsMock).toHaveBeenCalledTimes(4);
  });

  it("treats DOMException TimeoutError and AbortError as expected when listed in extraExpectedCodes", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));

    const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const abortErr = new DOMException("Aborted", "AbortError");
    const wrappedErr = new Error("fetch failed", { cause: timeoutErr });
    const unexpectedErr = new Error("EACCES permission denied");

    expect(isExpectedFsError(timeoutErr, ["TimeoutError", "AbortError"])).toBe(true);
    expect(isExpectedFsError(abortErr, ["TimeoutError", "AbortError"])).toBe(true);
    expect(isExpectedFsError(wrappedErr, ["TimeoutError"])).toBe(true);
    expect(isExpectedFsError(timeoutErr)).toBe(false);

    expect(
      logDaemonDiagIfUnexpected("quotas.antigravityLsRpc", timeoutErr, undefined, {
        extraExpectedCodes: ["ECONNREFUSED", "TimeoutError", "AbortError"],
      }),
    ).toBe(false);
    expect(
      logDaemonDiagIfUnexpected("quotas.antigravityLsRpc", unexpectedErr, undefined, {
        extraExpectedCodes: ["ECONNREFUSED", "TimeoutError", "AbortError"],
      }),
    ).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("quotas.antigravityLsRpc");
  });
});
