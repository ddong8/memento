import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { clearCollectorConfigCache, readCollectorConfig } from "../src/cli.js";
import { RemoteClient } from "../src/remote.js";
import { createServer } from "../src/server.js";

async function connect(remote: RemoteClient) {
  const server = createServer(remote);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("RemoteClient authentication & fallback behavior", () => {
  it("re-reads rotated token via tokenLoader when initial token is rejected", async () => {
    let exchangeAttempts = 0;
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/auth/me") return new Response("{}", { status: 401 });
      if (url.pathname === "/api/auth/token-exchange") {
        exchangeAttempts++;
        if (headers.get("x-collector-token") === "new-token") {
          return Response.json({ access_token: "fresh-jwt" });
        }
        return new Response("{}", { status: 401 });
      }
      if (headers.get("authorization") === "Bearer fresh-jwt" && url.pathname === "/api/todos") {
        return Response.json({ todos: [] });
      }
      return new Response("{}", { status: 401 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example/", "old-token", async () => "new-token", fakeFetch);
    const data = await remote.get<{ todos: unknown[] }>("/api/todos");
    expect(data).toEqual({ todos: [] });
    expect(exchangeAttempts).toBe(2);
  });

  it("retries once with a fresh JWT when an API call returns 401", async () => {
    let jwtVersion = 0;
    let apiCalls = 0;
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/auth/me") return new Response("{}", { status: 401 });
      if (url.pathname === "/api/auth/token-exchange") {
        jwtVersion++;
        return Response.json({ access_token: `jwt-${jwtVersion}` });
      }
      apiCalls++;
      if (apiCalls === 1) return new Response("expired", { status: 401 });
      if (headers.get("authorization") === "Bearer jwt-2") {
        return Response.json({ ok: true });
      }
      return new Response("bad", { status: 401 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-valid", undefined, fakeFetch);
    expect(await remote.get("/api/ping")).toEqual({ ok: true });
    expect(jwtVersion).toBe(2);
    expect(apiCalls).toBe(2);
  });

  it("falls back from semantic search to keyword search when embedder errors", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      seen.push(url.pathname);
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u1" });
      if (url.pathname === "/api/memory/semantic") return new Response("down", { status: 503 });
      if (url.pathname === "/api/search") {
        return Response.json({ results: [{ title: "Fallback Doc", snippet: "hit" }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "valid-jwt", undefined, fakeFetch);
    const results = await remote.search("deploy pipeline", 3);
    expect(results).toHaveLength(1);
    expect(results[0]?.title).toBe("Fallback Doc");
    expect(seen).toContain("/api/memory/semantic");
    expect(seen).toContain("/api/search");
  });

  it("returns actionable message on 502/503 sign-in outage", async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/me") return new Response("bad gateway", { status: 502 });
      return new Response("bad gateway", { status: 502 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-1", undefined, fakeFetch);
    await expect(remote.get("/api/todos")).rejects.toThrow(/returned 502/);
  });

  it("executes todo_add and todo_list tools end-to-end", async () => {
    const stored: { id: string; title: string; status: string }[] = [];
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u1" });
      if (method === "POST" && url.pathname === "/api/todos") {
        const body = JSON.parse(String(init.body)) as { title: string };
        const item = { id: "t1", title: body.title, status: "open" };
        stored.push(item);
        return Response.json({ created: true, todo: item });
      }
      if (method === "GET" && url.pathname === "/api/todos") {
        return Response.json({ open: stored });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("https://mem.example", "jwt-ok", undefined, fakeFetch));
    const added = await client.callTool({ name: "todo_add", arguments: { title: "修复分享链接权限" } });
    expect(JSON.stringify(added)).toContain("修复分享链接权限");
    const listed = await client.callTool({ name: "todo_list", arguments: {} });
    expect(JSON.stringify(listed)).toContain("修复分享链接权限");
  });

  it("invokes configLoader only once per normal request (no double refresh) and re-checks on 401 retry", async () => {
    let loaderCalls = 0;
    let apiCalls = 0;
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") {
        return Response.json({ access_token: "j.w.t" });
      }
      apiCalls++;
      if (url.pathname === "/api/fail-once" && apiCalls === 2) {
        return new Response("expired", { status: 401 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-1", undefined, fakeFetch, {
      configLoader: async () => {
        loaderCalls++;
        return { serverUrl: "https://mem.example", token: "ct-1" };
      },
    });

    // Normal request (even with cold JWT exchange): configLoader is called exactly once
    expect(await remote.get("/api/ping")).toEqual({ ok: true });
    expect(loaderCalls).toBe(1);

    // 401 retry: once at request entry + once on 401 retry = +2 total
    expect(await remote.get("/api/fail-once")).toEqual({ ok: true });
    expect(loaderCalls).toBe(3);
  });

  it("caches unchanged collector.json by (mtimeMs, size) and reloads immediately when the file changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-stat-cache-"));
    try {
      clearCollectorConfigCache();
      const mementoDir = join(home, ".memento");
      mkdirSync(mementoDir, { recursive: true });
      const cfgPath = join(mementoDir, "collector.json");
      writeFileSync(cfgPath, JSON.stringify({ server_url: "https://a.example", token: "tok-a" }), "utf8");
      // Backdate mtime past the 50ms racy-stat guard so stat cache is eligible
      const past = new Date(Date.now() - 10_000);
      utimesSync(cfgPath, past, past);

      expect(await readCollectorConfig({ HOME: home }, "darwin")).toEqual({ server: "https://a.example", token: "tok-a" });
      // Overwriting with identical size + restored past mtime proves cache hit without disk re-read
      writeFileSync(cfgPath, JSON.stringify({ server_url: "https://z.example", token: "tok-z" }), "utf8");
      utimesSync(cfgPath, past, past);
      expect(await readCollectorConfig({ HOME: home }, "darwin")).toEqual({ server: "https://a.example", token: "tok-a" });

      // Modifying the file changes mtimeMs/size -> immediately returns updated values
      writeFileSync(cfgPath, JSON.stringify({ server_url: "https://b.example", token: "tok-b-updated" }), "utf8");
      expect(await readCollectorConfig({ HOME: home }, "darwin")).toEqual({ server: "https://b.example", token: "tok-b-updated" });
    } finally {
      clearCollectorConfigCache();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
