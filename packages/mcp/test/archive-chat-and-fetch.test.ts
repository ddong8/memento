import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALL_TOOLSETS,
  buildInstructions,
  createServer,
  RemoteClient,
  resolveEnabledToolsets,
  TOOL_GROUPS,
  type CreateServerOptions,
  type RemoteClientOptions,
  type RemoteCredentials,
  type ToolsetName,
} from "../src/index.js";

async function connect(remote: RemoteClient, options?: CreateServerOptions) {
  const server = createServer(remote, undefined, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "archive-test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (res: unknown) => (res as { content: { text: string }[] }).content[0]?.text ?? "";
const isErrorOf = (res: unknown) => Boolean((res as { isError?: boolean }).isError);

describe("RemoteClient custom fetchImpl via RemoteClientOptions & package index exports", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses options.fetchImpl for both token exchange and API calls without calling global fetch", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("global fetch must not be called when custom fetchImpl is provided");
    });

    const seen: string[] = [];
    const customFetch: typeof fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      seen.push(`${method} ${url.pathname}`);
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/auth/token-exchange") {
        expect(headers.get("x-collector-token")).toBe("ct-inproc");
        return Response.json({ access_token: "hdr.payload.sig" });
      }
      expect(headers.get("authorization")).toBe("Bearer hdr.payload.sig");
      if (method === "GET" && url.pathname === "/api/ping") {
        return Response.json({ ok: true, mode: "in-process" });
      }
      if (method === "POST" && url.pathname === "/api/echo") {
        return Response.json({ echoed: JSON.parse(String(init.body)) });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const opts: RemoteClientOptions = { fetchImpl: customFetch };
    const remote = new RemoteClient("http://in-process.local", "ct-inproc", undefined, undefined, opts);

    expect(await remote.get("/api/ping")).toEqual({ ok: true, mode: "in-process" });
    expect(await remote.post("/api/echo", { hello: "world" })).toEqual({ echoed: { hello: "world" } });
    expect(seen).toEqual(["POST /api/auth/token-exchange", "GET /api/ping", "POST /api/echo"]);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("accepts RemoteClientOptions directly as 3rd or 4th constructor argument for JWT auth too", async () => {
    const globalSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("global fetch must not be called");
    });

    const seen: string[] = [];
    const customFetch: typeof fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      seen.push(`${init.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u-1" });
      if (url.pathname === "/api/projects") return Response.json([{ id: "p-1" }]);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig";
    const remote3 = new RemoteClient("http://inproc.test", jwt, { fetchImpl: customFetch });
    expect(await remote3.get("/api/projects")).toEqual([{ id: "p-1" }]);

    const remote4 = new RemoteClient("http://inproc.test", jwt, undefined, { fetchImpl: customFetch });
    expect(await remote4.get("/api/projects")).toEqual([{ id: "p-1" }]);

    expect(seen).toEqual(["GET /api/auth/me", "GET /api/projects", "GET /api/auth/me", "GET /api/projects"]);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("re-exports RemoteClient, server helpers, toolsets, and types cleanly from src/index.ts", () => {
    const creds: RemoteCredentials = { serverUrl: "http://local", token: "tok" };
    const opts: RemoteClientOptions = { configLoader: async () => creds };
    const serverOpts: CreateServerOptions = { toolsets: ["memory"] };
    const toolset: ToolsetName = "memory";

    expect(typeof RemoteClient).toBe("function");
    expect(typeof createServer).toBe("function");
    expect(ALL_TOOLSETS).toContain(toolset);
    expect(TOOL_GROUPS.memory).toContain("memory_archive_chat");
    expect([...resolveEnabledToolsets(serverOpts)]).toEqual(["memory"]);
    expect(opts.configLoader).toBeDefined();

    const withMemory = buildInstructions(new Set<ToolsetName>(["memory"]));
    expect(withMemory).toContain("memory_archive_chat");
    const withoutMemory = buildInstructions(new Set<ToolsetName>(["todos"]));
    expect(withoutMemory).not.toContain("memory_archive_chat");
  });
});

describe("memory_archive_chat MCP tool", () => {
  it("archives a conversation with summary and messages (happy path)", async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const customFetch: typeof fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (init.method === "POST" && url.pathname === "/api/data/archive-chat") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        requests.push({ path: url.pathname, body });
        return Response.json({
          created: true,
          updated: false,
          doc_id: "doc-arch-001",
          tool_id: "claude_desktop",
          message_count: 2,
          memory_saved: true,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "ct-1", { fetchImpl: customFetch }));
    const res = await client.callTool({
      name: "memory_archive_chat",
      arguments: {
        title: "Remote MCP Architecture Discussion",
        source: "claude_desktop",
        summary: "Decided to add in-process fetchImpl and memory_archive_chat.",
        messages: [
          { role: "user", content: "How should desktop clients archive chats?", timestamp: "2026-12-28T06:00:00Z" },
          { role: "assistant", content: "Call memory_archive_chat with external_id for idempotency." },
        ],
        external_id: "claude-conv-42",
        project: "memento",
        happened_at: "2026-12-28T06:00:00Z",
      },
    });

    expect(isErrorOf(res)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({
      title: "Remote MCP Architecture Discussion",
      source: "claude_desktop",
      summary: "Decided to add in-process fetchImpl and memory_archive_chat.",
      messages: [
        { role: "user", content: "How should desktop clients archive chats?", timestamp: "2026-12-28T06:00:00Z" },
        { role: "assistant", content: "Call memory_archive_chat with external_id for idempotency." },
      ],
      external_id: "claude-conv-42",
      project: "memento",
      happened_at: "2026-12-28T06:00:00Z",
    });

    const out = textOf(res);
    expect(out).toContain("Archived conversation: Remote MCP Architecture Discussion");
    expect(out).toContain("`doc-arch-001`");
    expect(out).toContain("Source: claude_desktop");
    expect(out).toContain("Messages: 2");
    expect(out).toContain("Long-term memory: saved");
    expect(out).toContain("Project: memento");
  });

  it("reports deduplicated updates clearly and supports summary-only or messages-only payloads", async () => {
    const bodies: Record<string, unknown>[] = [];
    let callCount = 0;
    const customFetch: typeof fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (init.method === "POST" && url.pathname === "/api/data/archive-chat") {
        callCount++;
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (callCount === 1) {
          return Response.json({
            updated: true,
            document_id: "doc-existing-77",
            source: "gemini_app",
            message_count: 0,
            memory_saved: true,
          });
        }
        return Response.json({
          created: false,
          id: "doc-existing-88",
          tool_id: "chatgpt",
          message_count: 1,
          memory_saved: false,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "ct-1", { fetchImpl: customFetch }));

    // Summary-only with empty messages array: allowed, omits empty messages from request body, reports updated/dedup
    const res1 = await client.callTool({
      name: "memory_archive_chat",
      arguments: {
        title: "Gemini Brainstorm",
        source: "gemini_app",
        summary: "Key ideas captured.",
        messages: [],
        external_id: "gem-77",
      },
    });
    expect(isErrorOf(res1)).toBe(false);
    expect(bodies[0]).not.toHaveProperty("messages");
    expect(textOf(res1)).toContain("Updated archived conversation (deduplicated)");
    expect(textOf(res1)).toContain("`doc-existing-77`");
    expect(textOf(res1)).toContain("Source: gemini_app");
    expect(textOf(res1)).toContain("Messages: 0");
    expect(textOf(res1)).toContain("Long-term memory: saved");

    // Messages-only (no summary): reports created=false as updated and long-term memory not saved
    const res2 = await client.callTool({
      name: "memory_archive_chat",
      arguments: {
        title: "ChatGPT Transcript",
        source: "chatgpt",
        messages: [{ role: "user", content: "Explain WAL write amplification" }],
        external_id: "gpt-88",
      },
    });
    expect(isErrorOf(res2)).toBe(false);
    expect(bodies[1]).not.toHaveProperty("summary");
    expect(textOf(res2)).toContain("Updated archived conversation (deduplicated)");
    expect(textOf(res2)).toContain("`doc-existing-88`");
    expect(textOf(res2)).toContain("Source: chatgpt");
    expect(textOf(res2)).toContain("Messages: 1");
    expect(textOf(res2)).toContain("Long-term memory: not saved");
  });

  it("rejects calls missing both summary and non-empty messages without hitting the backend", async () => {
    const calls: string[] = [];
    const customFetch: typeof fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({});
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "ct-1", { fetchImpl: customFetch }));

    const noBoth = await client.callTool({
      name: "memory_archive_chat",
      arguments: { title: "Missing body" },
    });
    expect(isErrorOf(noBoth)).toBe(true);
    expect(textOf(noBoth)).toBe("Archive failed: Provide at least summary or non-empty messages");

    const emptyMsgs = await client.callTool({
      name: "memory_archive_chat",
      arguments: { title: "Empty messages only", messages: [] },
    });
    expect(isErrorOf(emptyMsgs)).toBe(true);
    expect(textOf(emptyMsgs)).toBe("Archive failed: Provide at least summary or non-empty messages");

    // Schema rejects invalid source / role before handler runs
    const badSource = await client.callTool({
      name: "memory_archive_chat",
      arguments: { title: "Bad source", source: "unknown_client", summary: "hi" },
    });
    expect(isErrorOf(badSource)).toBe(true);

    expect(calls).toHaveLength(0);
  });

  it("surfaces backend errors cleanly with isError=true and never retries POST /api/data/archive-chat", async () => {
    let postAttempts = 0;
    const customFetch: typeof fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (init.method === "POST" && url.pathname === "/api/data/archive-chat") {
        postAttempts++;
        return new Response(JSON.stringify({ detail: "storage quota exceeded" }), { status: 503 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(
      new RemoteClient("http://m", "ct-1", {
        fetchImpl: customFetch,
        retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50, sleep: async () => {} },
      }),
    );

    const res = await client.callTool({
      name: "memory_archive_chat",
      arguments: { title: "Failing archive", summary: "Important notes" },
    });
    expect(isErrorOf(res)).toBe(true);
    expect(textOf(res)).toContain("Archive failed: HTTP 503");
    expect(textOf(res)).toContain("storage quota exceeded");
    expect(postAttempts).toBe(1);
  });
});
