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

  it("clears cached token and JWT immediately when configLoader reports empty token after desktop logout", async () => {
    let currentToken = "ct-active";
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/auth/token-exchange") {
        return headers.get("x-collector-token") === "ct-active"
          ? Response.json({ access_token: "hdr.payload.sig" })
          : new Response("{}", { status: 401 });
      }
      if (headers.get("authorization") === "Bearer hdr.payload.sig" && url.pathname === "/api/ping") {
        return Response.json({ ok: true });
      }
      return new Response("{}", { status: 401 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-active", undefined, fakeFetch, {
      configLoader: async () => ({ serverUrl: "https://mem.example", token: currentToken }),
    });

    // Signed in: succeeds and caches JWT
    expect(await remote.get("/api/ping")).toEqual({ ok: true });

    // User logs out in desktop app: collector.json now has token: ""
    currentToken = "";
    await expect(remote.get("/api/ping")).rejects.toThrow(/尚未登录 Memento/);
  });

  it("throws actionable Chinese re-login guidance on expired JWT without calling /api/auth/token-exchange", async () => {
    const calls: string[] = [];
    const expiredJwt = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.expiredsig";
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/api/auth/me") return new Response(JSON.stringify({ detail: "expired" }), { status: 401 });
      return new Response("should not be called", { status: 500 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", expiredJwt, undefined, fakeFetch);
    await expect(remote.get("/api/todos")).rejects.toThrow(/登录已过期.*重新登录/);
    expect(calls).toEqual(["/api/auth/me"]);
    expect(calls).not.toContain("/api/auth/token-exchange");
  });

  it("attaches actionable Chinese re-login guidance on terminal 401/403 and does not swallow auth errors in search()", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/memory/semantic") {
        return new Response(JSON.stringify({ detail: "forbidden scope" }), { status: 403 });
      }
      if (url.pathname === "/api/search") {
        return Response.json({ results: [{ title: "Should not fallback on 403" }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-1", undefined, fakeFetch);
    await expect(remote.search("secret query")).rejects.toThrow(/HTTP 403.*forbidden scope.*登录已过期.*重新登录/);
    expect(calls).toContain("/api/memory/semantic");
    expect(calls).not.toContain("/api/search");
  });

  it("falls back to /api/search when /api/memory/semantic returns 404 or network timeout", async () => {
    let mode: "404" | "timeout" = "404";
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/memory/semantic") {
        if (mode === "404") return new Response("not implemented", { status: 404 });
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (url.pathname === "/api/search") {
        return Response.json({ results: [{ title: `Fallback-${mode}` }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-1", undefined, fakeFetch);
    expect(await remote.search("q1")).toEqual([{ title: "Fallback-404" }]);
    mode = "timeout";
    expect(await remote.search("q2")).toEqual([{ title: "Fallback-timeout" }]);
  });

  it("prevents concurrent 401 token-exchange cascades by only clearing jwt when it matches the failed token", async () => {
    let exchangeCount = 0;
    let firstJwtServed = false;
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      if (url.pathname === "/api/auth/token-exchange") {
        exchangeCount++;
        await new Promise((r) => setTimeout(r, 20));
        return Response.json({ access_token: `jwt-${exchangeCount}` });
      }
      const auth = headers.get("authorization");
      if (url.pathname === "/api/warm") {
        firstJwtServed = true;
        return Response.json({ warm: true });
      }
      if (auth === "Bearer jwt-1") {
        // Stagger 401 arrival so some requests fail during the refresh and others fail AFTER jwt-2 is already cached!
        const delayMs = url.pathname.endsWith("/slow") ? 60 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
        return new Response("expired", { status: 401 });
      }
      if (auth === "Bearer jwt-2") {
        return Response.json({ ok: url.pathname });
      }
      return new Response("unexpected jwt", { status: 401 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-valid", undefined, fakeFetch);
    // Prime jwt-1
    expect(await remote.get("/api/warm")).toEqual({ warm: true });
    expect(firstJwtServed).toBe(true);
    expect(exchangeCount).toBe(1);

    // Fire 5 concurrent requests using now-expired jwt-1 (mix of fast and slow 401 arrivals)
    const results = await Promise.all([
      remote.get("/api/r1"),
      remote.get("/api/r2"),
      remote.get("/api/r3"),
      remote.get("/api/r4/slow"),
      remote.get("/api/r5/slow"),
    ]);
    expect(results).toEqual([
      { ok: "/api/r1" },
      { ok: "/api/r2" },
      { ok: "/api/r3" },
      { ok: "/api/r4/slow" },
      { ok: "/api/r5/slow" },
    ]);
    // Only ONE refresh exchange (jwt-2) occurred across all 5 concurrent 401s!
    expect(exchangeCount).toBe(2);
  });
});
