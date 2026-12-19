import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DIAG_WINDOW_MS,
  logMcpDiag,
  logMcpDiagIfUnexpected,
  mcpDiagLogger,
  recentMcpDiagEntries,
  resetMcpDiagState,
  setMcpDiagForwarder,
  setMcpDiagSink,
} from "../src/diag-log.js";
import { RemoteClient, RemoteHttpError } from "../src/remote.js";

function errnoErr(code: string, message = "boom"): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("mcp diag-log", () => {
  afterEach(() => {
    setMcpDiagSink(null);
    setMcpDiagForwarder(null);
    resetMcpDiagState();
    delete process.env.MEMENTO_DIAG_LOG;
  });

  it("uses the 'mcp' namespace and suppresses benign OS/stream/abort errors", () => {
    expect(mcpDiagLogger.namespace).toBe("mcp");
    const lines: string[] = [];
    setMcpDiagSink((line) => lines.push(line));

    expect(logMcpDiagIfUnexpected("mcp.cli.readCollectorJson", errnoErr("ENOENT", "missing"))).toBe(false);
    expect(logMcpDiagIfUnexpected("mcp.remote.parseErrorBody", new SyntaxError("Unexpected token"), undefined, { ignoreSyntaxError: true })).toBe(false);
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    expect(logMcpDiagIfUnexpected("mcp.remote.abort", abortErr)).toBe(false);
    expect(lines).toHaveLength(0);

    expect(logMcpDiagIfUnexpected("mcp.cli.readCollectorJson", errnoErr("EACCES", "permission denied"), { path: "/etc/collector.json" })).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[mcp:diag]");
    expect(lines[0]).toContain("key=mcp.cli.readCollectorJson");
    expect(lines[0]).toContain("code=EACCES");
    expect(recentMcpDiagEntries()).toHaveLength(1);
  });

  it("throttles repeated keys within windowMs and redacts credentials", () => {
    const lines: string[] = [];
    setMcpDiagSink((line) => lines.push(line));

    const t0 = 1_700_000_000_000;
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig1234567890abcd";
    expect(
      logMcpDiag("mcp.auth.fail", new Error(`Bearer supersecrettoken123 ${jwt}`), { token: "raw-token", path: "/a/b" }, { now: t0 }),
    ).toBe(true);
    expect(logMcpDiag("mcp.auth.fail", new Error("repeat"), undefined, { now: t0 + 1_000 })).toBe(false);
    expect(logMcpDiag("mcp.auth.fail", new Error("after window"), undefined, { now: t0 + DEFAULT_DIAG_WINDOW_MS + 1 })).toBe(true);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Bearer [REDACTED]");
    expect(lines[0]).toContain("[REDACTED_JWT]");
    expect(lines[0]).toContain("token=[REDACTED]");
    expect(lines[0]).not.toContain("supersecrettoken123");
    expect(lines[0]).not.toContain("raw-token");
    expect(lines[1]).toContain("suppressed=1");
  });

  it("honors MEMENTO_DIAG_LOG=0 and forwards default stderr output to forwarder", () => {
    const lines: string[] = [];
    setMcpDiagSink((line) => lines.push(line));
    process.env.MEMENTO_DIAG_LOG = "0";
    expect(logMcpDiag("mcp.disabled", new Error("skip"))).toBe(false);
    expect(lines).toHaveLength(0);

    delete process.env.MEMENTO_DIAG_LOG;
    setMcpDiagSink(null);
    const forwarded: string[] = [];
    const stderrOrig = process.stderr.write.bind(process.stderr);
    const stderrBuf: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrBuf.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      setMcpDiagForwarder((line) => forwarded.push(line));
      expect(logMcpDiag("mcp.forward", errnoErr("EPERM", "denied"))).toBe(true);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toContain("[mcp:diag]");
      expect(stderrBuf.join("")).toContain("key=mcp.forward");
    } finally {
      process.stderr.write = stderrOrig;
    }
  });

  it("extracts FastAPI 422 validation errors and clamps search limits via @memento/core contracts", async () => {
    const seenUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith("/api/auth/token-exchange")) {
        return new Response(JSON.stringify({ access_token: "jwt-ok" }), { status: 200 });
      }
      if (url.includes("/api/memory/semantic")) {
        return new Response(JSON.stringify({ results: [{ id: "1", title: "ok" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          detail: [{ type: "missing", loc: ["body", "title"], msg: "Field required" }],
        }),
        { status: 422, statusText: "Unprocessable Entity" },
      );
    };

    const client = new RemoteClient("https://example.test", "col-token", undefined, fakeFetch, { retry: { maxRetries: 0 } });
    await expect(client.post("/api/todos", {})).rejects.toThrow(RemoteHttpError);
    await expect(client.post("/api/todos", {})).rejects.toThrow(/HTTP 422.*title: Field required/);

    const hits = await client.search("test", 99999);
    expect(hits).toHaveLength(1);
    const searchUrl = seenUrls.find((u) => u.includes("/api/memory/semantic"))!;
    expect(new URL(searchUrl).searchParams.get("limit")).toBe("500");
  });
});
