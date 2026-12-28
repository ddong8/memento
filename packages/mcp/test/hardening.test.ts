import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isTransientNetworkError, RemoteClient } from "../src/remote.js";
import {
  ALL_TOOLSETS,
  createServer,
  isValidIsoDate,
  resolveEnabledToolsets,
  TOOL_GROUPS,
  type CreateServerOptions,
} from "../src/server.js";

function stubFetch(
  routes: Record<string, (url: URL, init: RequestInit) => Response | { status?: number; body: unknown } | undefined>,
  calls: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
    const handler = routes[`${method} ${url.pathname}`];
    const out = handler?.(url, init);
    if (!out) return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
    if (out instanceof Response) return out;
    return Response.json(out.body, { status: out.status ?? 200 });
  }) as typeof fetch;
}

async function connect(remote: RemoteClient, options?: CreateServerOptions) {
  const server = createServer(remote, undefined, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hardening-test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, server };
}

const textOf = (res: unknown) => (res as { content: { text: string }[] }).content[0]?.text ?? "";
const isErrorOf = (res: unknown) => Boolean((res as { isError?: boolean }).isError);
const resourceTextOf = (res: { contents: ReadonlyArray<{ text?: string } | { blob: string }> }) => {
  const first = res.contents[0];
  return first && "text" in first ? (first.text ?? "") : "";
};

const instantSleep = async () => {};

describe("MCP toolset gating (MEMENTO_MCP_TOOLSETS / MEMENTO_MCP_DISABLE_TOOLSETS)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("partitions all 29 tools into 6 disjoint logical toolsets and defaults to all enabled", async () => {
    const allGrouped = ALL_TOOLSETS.flatMap((g) => [...TOOL_GROUPS[g]]);
    expect(new Set(allGrouped).size).toBe(allGrouped.length);
    expect(allGrouped).toHaveLength(29);

    const { client } = await connect(new RemoteClient("http://m", "ct-1", undefined, stubFetch({})));
    const listed = (await client.listTools()).tools;
    expect(listed.map((t) => t.name).sort()).toEqual([...allGrouped].sort());
    // Trimmed tool descriptions keep base payload compact even with strict schemas (29 tools)
    expect(JSON.stringify(listed).length).toBeLessThan(19_500);
  });

  it("filters registered tools via MEMENTO_MCP_TOOLSETS and MEMENTO_MCP_DISABLE_TOOLSETS", async () => {
    const remote = new RemoteClient("http://m", "ct-1", undefined, stubFetch({}));

    const memTodos = await connect(remote, { env: { MEMENTO_MCP_TOOLSETS: "memory,todos" } });
    const names1 = (await memTodos.client.listTools()).tools.map((t) => t.name).sort();
    expect(names1).toEqual([...TOOL_GROUPS.memory, ...TOOL_GROUPS.todos].sort());

    const disabled = await connect(remote, { env: { MEMENTO_MCP_DISABLE_TOOLSETS: "devices,tasks,plans" } });
    const names2 = (await disabled.client.listTools()).tools.map((t) => t.name).sort();
    expect(names2).toEqual([...TOOL_GROUPS.memory, ...TOOL_GROUPS.resonance, ...TOOL_GROUPS.todos].sort());

    const combined = await connect(remote, {
      env: { MEMENTO_MCP_TOOLSETS: "memory,todos,tasks", MEMENTO_MCP_DISABLE_TOOLSETS: "tasks" },
    });
    const names3 = (await combined.client.listTools()).tools.map((t) => t.name).sort();
    expect(names3).toEqual([...TOOL_GROUPS.memory, ...TOOL_GROUPS.todos].sort());

    const none = await connect(remote, { env: { MEMENTO_MCP_TOOLSETS: "none" } });
    // When zero tools are registered, McpServer omits the tools capability while keeping resources active
    expect(none.client.getServerCapabilities()?.tools).toBeUndefined();
    expect(none.client.getServerCapabilities()?.resources).toBeDefined();
  });

  it("supports aliases and safely falls back to all toolsets on unknown-only MEMENTO_MCP_TOOLSETS", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect([...resolveEnabledToolsets({ env: { MEMENTO_MCP_TOOLSETS: "learning,todo" } })].sort()).toEqual(["resonance", "todos"]);
    expect([...resolveEnabledToolsets({ env: { MEMENTO_MCP_TOOLSETS: "orchestration" } })].sort()).toEqual(["devices", "plans", "tasks"]);
    expect([...resolveEnabledToolsets({ env: { MEMENTO_MCP_TOOLSETS: "all" } })].sort()).toEqual([...ALL_TOOLSETS].sort());

    const fallback = resolveEnabledToolsets({ env: { MEMENTO_MCP_TOOLSETS: "bogus_group" } });
    expect([...fallback].sort()).toEqual([...ALL_TOOLSETS].sort());
    expect(errSpy).toHaveBeenCalled();
  });
});

describe("MCP strict Zod input validation", () => {
  it("validates ISO calendar dates strictly (including leap years)", () => {
    expect(isValidIsoDate("2026-12-19")).toBe(true);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2025-02-29")).toBe(false);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("2026-04-31")).toBe(false);
    expect(isValidIsoDate("2026/12/19")).toBe(false);
    expect(isValidIsoDate("2026-1-5")).toBe(false);
  });

  it("rejects malformed dates, out-of-range numeric bounds, blank strings, and control-char IDs before calling backend", async () => {
    const calls: string[] = [];
    const fetchImpl = stubFetch(
      {
        "GET /api/daily/2024-02-29": () => ({ body: { total_messages: 0 } }),
        "PUT /api/todos/11111111-2222-3333-4444-555555555555": () => ({
          body: { todo: { id: "11111111-2222-3333-4444-555555555555", title: "ok", status: "open" } },
        }),
      },
      calls,
    );
    const { client } = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const expectValidationError = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      expect(isErrorOf(res), `${name}(${JSON.stringify(args)}) should return isError=true`).toBe(true);
      expect(textOf(res), `${name}(${JSON.stringify(args)}) should explain validation failure`).toMatch(/Input validation error|Invalid/i);
    };

    // Invalid dates rejected by Zod schema
    for (const bad of ["2026-02-30", "2025-02-29", "2026/12/01", "not-a-date"]) {
      await expectValidationError("daily_summary", { date_str: bad });
      await expectValidationError("memory_recall", { date: bad });
      await expectValidationError("todo_add", { title: "test", due: bad });
    }

    // Numeric bounds rejected
    await expectValidationError("memory_search", { query: "abc", limit: 0 });
    await expectValidationError("memory_search", { query: "abc", limit: 500 });
    await expectValidationError("memory_search", { query: "abc", days: -1 });
    await expectValidationError("memory_open", { doc_id: "d1", offset_chars: -10 });
    await expectValidationError("memory_open", { doc_id: "d1", max_chars: 10 });
    await expectValidationError("memory_conversation", { doc_id: "c1", limit: 999 });
    await expectValidationError("memory_conversation", { doc_id: "c1", offset: -1 });
    await expectValidationError("task_start", { device: "mac", agent: "claude", prompt: "hi", timeout_seconds: 5 });
    await expectValidationError("task_status", { task_id: "t1", wait_seconds: 999 });
    await expectValidationError("task_list", { status: "bogus_status" });

    // Blank strings & control characters rejected
    await expectValidationError("memory_search", { query: "   " });
    await expectValidationError("memory_open", { doc_id: "bad\nid" });
    await expectValidationError("task_status", { task_id: "   " });
    await expectValidationError("todo_add", { title: "  " });

    // Backend was never hit by any rejected invalid input
    expect(calls).toHaveLength(0);

    // Valid leap-year date and todo_update empty due ("") to clear due date succeed cleanly
    const leap = await client.callTool({ name: "daily_summary", arguments: { date_str: "2024-02-29" } });
    expect(textOf(leap)).toContain("No activity recorded on 2024-02-29");
    const cleared = await client.callTool({
      name: "todo_update",
      arguments: { todo_id: "11111111-2222-3333-4444-555555555555", due: "" },
    });
    expect(textOf(cleared)).toContain("Updated:");
  });
});

describe("RemoteClient exponential backoff retry & strict write non-retry", () => {
  it("classifies transient network errors accurately", () => {
    expect(isTransientNetworkError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientNetworkError(new Error("read ECONNRESET"))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("boom"), { cause: { code: "UND_ERR_SOCKET" } }))).toBe(true);
    expect(isTransientNetworkError(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isTransientNetworkError(new DOMException("timed out", "TimeoutError"))).toBe(false);
  });

  it("retries idempotent GET on 502/503/504/429 (with Retry-After cap) and transient network glitches with exponential backoff", async () => {
    const delays: number[] = [];
    let attempts = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      attempts++;
      if (attempts === 1) return new Response("bad gateway", { status: 502 });
      if (attempts === 2) return new Response("too many", { status: 429, headers: { "Retry-After": "999" } });
      if (attempts === 3) throw new TypeError("fetch failed");
      return Response.json({ id: "t-ok", status: "succeeded", action: "agent", payload: { binary: "claude" }, stdout: "done!", events: [] });
    }) as typeof fetch;

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: {
        maxRetries: 3,
        baseDelayMs: 50,
        maxDelayMs: 250,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    });

    const { client } = await connect(remote);
    const out = textOf(await client.callTool({ name: "task_status", arguments: { task_id: "t-ok" } }));
    expect(out).toContain("succeeded");
    expect(out).toContain("done!");
    expect(attempts).toBe(4);
    expect(delays).toHaveLength(3);
    // Attempt 0: ~50ms; Attempt 1: Retry-After=999 clamped to maxDelayMs=250; Attempt 2: exp(50*4)=200..250
    expect(delays[0]).toBeGreaterThanOrEqual(50);
    expect(delays[0]).toBeLessThanOrEqual(250);
    expect(delays[1]).toBe(250);
    expect(delays[2]).toBeGreaterThanOrEqual(200);
    expect(delays[2]).toBeLessThanOrEqual(250);
  });

  it("recovers GET on 503/504 for plan_status, device_list, and memory_core", async () => {
    const counts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      counts[url.pathname] = (counts[url.pathname] ?? 0) + 1;
      if (counts[url.pathname] === 1) {
        return new Response("gateway timeout", { status: url.pathname === "/api/plans" ? 504 : 503 });
      }
      if (url.pathname === "/api/plans") return Response.json([{ id: "p1", status: "running", title: "Plan A" }]);
      if (url.pathname === "/api/devices") return Response.json([{ id: "d1", name: "mac-mini", online: true }]);
      if (url.pathname === "/api/plans/capabilities") return Response.json({ devices: [] });
      if (url.pathname === "/api/memory/core/markdown") return Response.json({ markdown: "# Core OK" });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50, sleep: instantSleep },
    });
    const { client } = await connect(remote);

    expect(textOf(await client.callTool({ name: "plan_status", arguments: {} }))).toContain("Plan A");
    expect(textOf(await client.callTool({ name: "device_list", arguments: {} }))).toContain("mac-mini");
    expect(textOf(await client.callTool({ name: "memory_core", arguments: {} }))).toBe("# Core OK");
    expect(counts["/api/plans"]).toBe(2);
    expect(counts["/api/devices"]).toBe(2);
    expect(counts["/api/memory/core/markdown"]).toBe(2);
  });

  it("NEVER retries non-idempotent POST/PUT write requests on 502/503/504/429 or network errors", async () => {
    const writeAttempts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (method === "GET" && url.pathname === "/api/devices") {
        return Response.json([{ id: "1", name: "vps1", device_id: "dev-1", online: true }]);
      }
      const key = `${method} ${url.pathname}`;
      writeAttempts[key] = (writeAttempts[key] ?? 0) + 1;
      if (url.pathname === "/api/todos") return new Response("service unavailable", { status: 503 });
      if (url.pathname.startsWith("/api/todos/")) return new Response("rate limited", { status: 429 });
      if (url.pathname === "/api/memory/observations") return new Response("bad gateway", { status: 502 });
      if (url.pathname.startsWith("/api/tasks/dispatch/")) throw new Error("read ECONNRESET");
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50, sleep: instantSleep },
    });
    const { client } = await connect(remote);

    const r1 = await client.callTool({ name: "todo_add", arguments: { title: "never duplicate" } });
    expect((r1 as { isError?: boolean }).isError).toBe(true);
    const r2 = await client.callTool({
      name: "todo_update",
      arguments: { todo_id: "11111111-2222-3333-4444-555555555555", status: "done" },
    });
    expect((r2 as { isError?: boolean }).isError).toBe(true);
    const r3 = await client.callTool({ name: "memory_store", arguments: { content: "single write only" } });
    expect((r3 as { isError?: boolean }).isError).toBe(true);
    const r4 = await client.callTool({ name: "task_start", arguments: { device: "vps1", agent: "claude", prompt: "deploy" } });
    expect((r4 as { isError?: boolean }).isError).toBe(true);

    expect(writeAttempts["POST /api/todos"]).toBe(1);
    expect(writeAttempts["PUT /api/todos/11111111-2222-3333-4444-555555555555"]).toBe(1);
    expect(writeAttempts["POST /api/memory/observations"]).toBe(1);
    expect(writeAttempts["POST /api/tasks/dispatch/dev-1"]).toBe(1);
  });

  it("does not retry 404 or AbortError on GET requests", async () => {
    let notFoundCalls = 0;
    let abortCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/missing") {
        notFoundCalls++;
        return new Response("missing", { status: 404 });
      }
      if (url.pathname === "/api/aborted") {
        abortCalls++;
        throw new DOMException("aborted by caller", "AbortError");
      }
      return Response.json({});
    }) as typeof fetch;

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50, sleep: instantSleep },
    });

    await expect(remote.get("/api/missing")).rejects.toThrow(/HTTP 404/);
    await expect(remote.get("/api/aborted")).rejects.toThrow(/aborted by caller/);
    expect(notFoundCalls).toBe(1);
    expect(abortCalls).toBe(1);
  });
});

describe("MCP resource handler try/catch fault protection (all 6 resources)", () => {
  it("catches backend failures and malformed inputs in all 6 resources without terminating the MCP session", async () => {
    let failMode = true;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (failMode) {
        if (url.pathname === "/api/memory/core/markdown") throw new Error("ECONNRESET");
        return new Response(JSON.stringify({ detail: "upstream down" }), { status: 500 });
      }
      if (url.pathname === "/api/projects") return Response.json([{ id: "p1", title: "Alive", tool_id: "claude_code", document_count: 1 }]);
      return Response.json({});
    }) as typeof fetch;

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: { maxRetries: 0, sleep: instantSleep },
    });
    const { client } = await connect(remote);

    const rProjects = await client.readResource({ uri: "memory://projects" });
    expect(resourceTextOf(rProjects)).toContain("Failed to load projects");

    const rProject = await client.readResource({ uri: "memory://projects/memento" });
    expect(resourceTextOf(rProject)).toContain("Failed to load project context");

    const rBadUriProject = await client.readResource({ uri: "memory://projects/%E0%A4%A" });
    expect(resourceTextOf(rBadUriProject)).toContain("Failed to load project context");

    const rIdentity = await client.readResource({ uri: "memory://identity/claude_code" });
    expect(resourceTextOf(rIdentity)).toContain("Failed to load identity files");

    const rDailyBadDate = await client.readResource({ uri: "memory://daily/2026-02-30" });
    expect(resourceTextOf(rDailyBadDate)).toContain("Invalid date '2026-02-30'");

    const rDaily = await client.readResource({ uri: "memory://daily/2026-12-19" });
    expect(resourceTextOf(rDaily)).toContain("Failed to load daily summary");

    const rCore = await client.readResource({ uri: "memory://core" });
    expect(resourceTextOf(rCore)).toContain("Failed to load core memory");

    const rResonance = await client.readResource({ uri: "memory://resonance" });
    expect(resourceTextOf(rResonance)).toContain("Failed to load mind resonance");

    // Session stays completely healthy after all 6 resources errored
    failMode = false;
    const recovered = await client.readResource({ uri: "memory://projects" });
    expect(resourceTextOf(recovered)).toContain("Alive");
  });

  it("keeps surviving documents when one file fails inside memory://identity/{tool}", async () => {
    const fetchImpl = stubFetch({
      "GET /api/tools/claude_code/files": () => ({
        body: [
          { id: "id-ok", title: "AGENTS.md" },
          { id: "id-bad", title: "BROKEN.md" },
        ],
      }),
      "GET /api/documents/id-ok": () => ({ body: { title: "AGENTS.md", content: "规则正常" } }),
      "GET /api/documents/id-bad": () => new Response("boom", { status: 500 }),
    });

    const remote = new RemoteClient("http://m", "ct-1", undefined, fetchImpl, {
      retry: { maxRetries: 0, sleep: instantSleep },
    });
    const { client } = await connect(remote);
    const res = await client.readResource({ uri: "memory://identity/claude_code" });
    const body = resourceTextOf(res);
    expect(body).toContain("## AGENTS.md");
    expect(body).toContain("规则正常");
    expect(body).toContain("failed to load 1 identity file");
  });
});
