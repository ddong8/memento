import { describe, expect, it } from "vitest";

import {
  createDiagLogger,
  extractErrorCode,
  isAbortError,
  isExpectedBenignError,
  sanitizeDiagValue,
} from "../src/diag-log.js";

describe("core diag-log", () => {
  it("redacts JWTs, bearer tokens, API keys, query secrets and sensitive context keys", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature12345";
    expect(sanitizeDiagValue(`Authorization: Bearer ${jwt}`)).toBe("Authorization: Bearer [REDACTED]");
    expect(sanitizeDiagValue(`https://mem.ihasy.com/api/devices/a/files?path=/tmp/x&token=${jwt}`)).toBe(
      "https://mem.ihasy.com/api/devices/a/files?path=/tmp/x&token=[REDACTED]",
    );
    expect(sanitizeDiagValue(`ticket=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abc123456789`)).toContain("[REDACTED_JWT]");

    const lines: string[] = [];
    const logger = createDiagLogger("test-sub", { defaultWindowMs: 60_000 });
    logger.setSink((line) => lines.push(line));
    const ok = logger.log(
      "auth.fail",
      new Error(`Bearer supersecret123456 failed`),
      { token: "secret-val", userId: "u-42", apiKey: "sk-1234567890abcdef" },
      { now: 1000 },
    );
    expect(ok).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[test-sub:diag] key=auth.fail");
    expect(lines[0]).toContain("token=[REDACTED]");
    expect(lines[0]).toContain("apiKey=[REDACTED]");
    expect(lines[0]).toContain("userId=u-42");
    expect(lines[0]).not.toContain("supersecret123456");
    expect(lines[0]).not.toContain("secret-val");
  });

  it("throttles repeated logs per key and reports suppressed count after window expires", () => {
    const lines: string[] = [];
    const logger = createDiagLogger("server", { defaultWindowMs: 10_000 });
    logger.setSink((line) => lines.push(line));

    expect(logger.log("cache.read", new Error("boom"), undefined, { now: 1000 })).toBe(true);
    expect(logger.log("cache.read", new Error("boom"), undefined, { now: 2000 })).toBe(false);
    expect(logger.log("cache.read", new Error("boom"), undefined, { now: 3000 })).toBe(false);
    expect(logger.log("cache.read", new Error("boom"), undefined, { now: 12_000 })).toBe(true);

    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("suppressed=2");
    expect(logger.recentEntries()).toHaveLength(2);
  });

  it("classifies expected benign OS/Abort errors cleanly", () => {
    const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    const permErr = Object.assign(new Error("denied"), { code: "EACCES" });

    expect(extractErrorCode(enoent)).toBe("ENOENT");
    expect(isAbortError(abortErr)).toBe(true);
    expect(isExpectedBenignError(enoent)).toBe(true);
    expect(isExpectedBenignError(abortErr)).toBe(true);
    expect(isExpectedBenignError(permErr)).toBe(false);

    const lines: string[] = [];
    const logger = createDiagLogger("web");
    logger.setSink((line) => lines.push(line));

    expect(logger.logIfUnexpected("fs.read", enoent)).toBe(false);
    expect(logger.logIfUnexpected("net.fetch", abortErr)).toBe(false);
    expect(logger.logIfUnexpected("json.parse", new SyntaxError("bad json"), undefined, { ignoreSyntaxError: true })).toBe(false);
    expect(logger.logIfUnexpected("fs.read", permErr)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("code=EACCES");
  });
});
