import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DIAG_WINDOW_MS,
  extractErrorCode,
  isExpectedFsError,
  logDaemonDiag,
  logDaemonDiagIfUnexpected,
  resetDaemonDiagState,
  sanitizeDiagValue,
  setDaemonDiagForwarder,
  setDaemonDiagSink,
} from "../src/diag-log.js";

function errnoErr(code: string, message = "boom"): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("diag-log", () => {
  afterEach(() => {
    setDaemonDiagSink(null);
    setDaemonDiagForwarder(null);
    resetDaemonDiagState();
    delete process.env.MEMENTO_DIAG_LOG;
  });

  it("classifies expected benign filesystem/stream/process errors as silent", () => {
    for (const code of [
      "ENOENT",
      "ENOTDIR",
      "ESRCH",
      "EPIPE",
      "ERR_STREAM_DESTROYED",
      "ERR_USE_AFTER_CLOSE",
      "ECONNRESET",
      "ECONNABORTED",
      "ECANCELED",
    ]) {
      expect(isExpectedFsError(errnoErr(code))).toBe(true);
    }

    // Nested cause code is also recognized
    const wrapped = new Error("outer", { cause: errnoErr("ENOENT") });
    expect(extractErrorCode(wrapped)).toBe("ENOENT");
    expect(isExpectedFsError(wrapped)).toBe(true);

    // Extra expected codes per call site
    expect(isExpectedFsError(errnoErr("EBUSY"))).toBe(false);
    expect(isExpectedFsError(errnoErr("EBUSY"), ["EBUSY"])).toBe(true);

    // Unexpected errors MUST NOT be treated as expected
    for (const code of ["EACCES", "EPERM", "SQLITE_BUSY", "SQLITE_CORRUPT", "ENOSPC", "EMFILE"]) {
      expect(isExpectedFsError(errnoErr(code))).toBe(false);
    }
    expect(isExpectedFsError(new SyntaxError("Unexpected token"))).toBe(false);
  });

  it("silences expected errors via logDaemonDiagIfUnexpected and logs unexpected ones", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));

    expect(logDaemonDiagIfUnexpected("fs.read", errnoErr("ENOENT", "no such file"))).toBe(false);
    expect(logDaemonDiagIfUnexpected("proc.kill", errnoErr("ESRCH", "no such process"))).toBe(false);
    expect(logDaemonDiagIfUnexpected("json.probe", new SyntaxError("jsonc comment"), undefined, { ignoreSyntaxError: true })).toBe(false);
    expect(lines).toHaveLength(0);

    expect(logDaemonDiagIfUnexpected("fs.read", errnoErr("EACCES", "permission denied"), { path: "/etc/secret" })).toBe(true);
    expect(logDaemonDiagIfUnexpected("db.open", errnoErr("SQLITE_CORRUPT", "malformed db"))).toBe(true);
    expect(logDaemonDiagIfUnexpected("json.state", new SyntaxError("Unexpected token }"))).toBe(true);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("[daemon:diag]");
    expect(lines[0]).toContain("key=fs.read");
    expect(lines[0]).toContain("code=EACCES");
    expect(lines[0]).toContain("path=/etc/secret");
    expect(lines[1]).toContain("code=SQLITE_CORRUPT");
    expect(lines[2]).toContain("key=json.state");
  });

  it("throttles repeated errors per key within windowMs and reports suppressed count on next emission", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));

    const t0 = 1_700_000_000_000;
    expect(logDaemonDiag("sqlite.lock", errnoErr("SQLITE_BUSY", "database is locked"), undefined, { now: t0 })).toBe(true);
    expect(logDaemonDiag("sqlite.lock", errnoErr("SQLITE_BUSY", "database is locked"), undefined, { now: t0 + 1_000 })).toBe(false);
    expect(logDaemonDiag("sqlite.lock", errnoErr("SQLITE_BUSY", "database is locked"), undefined, { now: t0 + 60_000 })).toBe(false);
    // Different key is not blocked by sqlite.lock's window
    expect(logDaemonDiag("watcher.stat", errnoErr("EPERM", "not permitted"), undefined, { now: t0 + 2_000 })).toBe(true);
    expect(lines).toHaveLength(2);

    // After default 5-minute window expires, next occurrence emits with suppressed=2
    expect(
      logDaemonDiag("sqlite.lock", errnoErr("SQLITE_BUSY", "database is locked"), undefined, {
        now: t0 + DEFAULT_DIAG_WINDOW_MS + 1,
      }),
    ).toBe(true);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("key=sqlite.lock");
    expect(lines[2]).toContain("suppressed=2");

    // Resetting state clears throttle immediately
    resetDaemonDiagState();
    expect(
      logDaemonDiag("sqlite.lock", errnoErr("SQLITE_BUSY", "database is locked"), undefined, {
        now: t0 + DEFAULT_DIAG_WINDOW_MS + 2,
      }),
    ).toBe(true);
    expect(lines).toHaveLength(4);
    expect(lines[3]).not.toContain("suppressed=");
  });

  it("sanitizes secrets, JWTs, query tokens, and newlines from messages and context", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));

    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signaturepart12345";
    const err = new Error(`Request failed\nBearer supersecretvalue123\nhttps://example.com/x?token=abc123&ok=1 ${fakeJwt}`);
    logDaemonDiag("http.fetch", err, {
      authHeader: "secret-header",
      authToken: "should-be-hidden",
      csrf_token: "hidden-csrf",
      apiKey: "sk-1234567890abcdef12345",
      author: "alice",
      detail: "line1\nline2\tsk-abcdef1234567890",
      ok: 42,
    });

    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).not.toContain("\n");
    expect(line).not.toContain("secret-header");
    expect(line).not.toContain("supersecretvalue123");
    expect(line).not.toContain("abc123");
    expect(line).not.toContain("should-be-hidden");
    expect(line).not.toContain("hidden-csrf");
    expect(line).not.toContain("sk-1234567890abcdef12345");
    expect(line).not.toContain("sk-abcdef1234567890");
    expect(line).not.toContain("signaturepart12345");
    expect(line).toContain("Bearer [REDACTED]");
    expect(line).toContain("[REDACTED_JWT]");
    expect(line).toContain("authHeader=[REDACTED]");
    expect(line).toContain("authToken=[REDACTED]");
    expect(line).toContain("csrf_token=[REDACTED]");
    expect(line).toContain("apiKey=[REDACTED]");
    expect(line).toContain("author=alice");
    expect(line).toContain("ok=42");
  });

  it("forwards default-sink lines to setDaemonDiagForwarder without throwing", () => {
    const forwarded: string[] = [];
    const stderrSpy = process.stderr.write.bind(process.stderr);
    const capturedStderr: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedStderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      setDaemonDiagForwarder((line) => forwarded.push(line));
      expect(logDaemonDiag("forward.check", errnoErr("EACCES", "denied"))).toBe(true);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toContain("key=forward.check");
      expect(capturedStderr.join("")).toContain("key=forward.check");
    } finally {
      process.stderr.write = stderrSpy;
    }
  });

  it("honors MEMENTO_DIAG_LOG=0 and truncates overlong values safely", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));

    process.env.MEMENTO_DIAG_LOG = "0";
    expect(logDaemonDiag("disabled.key", new Error("ignored"))).toBe(false);
    expect(lines).toHaveLength(0);

    delete process.env.MEMENTO_DIAG_LOG;
    const huge = "x".repeat(500);
    expect(sanitizeDiagValue(huge, 40)).toHaveLength(40);
    expect(sanitizeDiagValue(huge, 40).endsWith("...")).toBe(true);
  });

  it("never throws even if the configured sink throws", () => {
    setDaemonDiagSink(() => {
      throw new Error("sink exploded");
    });
    expect(() => logDaemonDiag("sink.fail", new Error("inner"))).not.toThrow();
  });
});
