import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createConfiguredRemote, readCollectorConfig } from "../src/cli.js";
import { RemoteClient } from "../src/remote.js";
import { createServer } from "../src/server.js";

type RouteHandler = (url: URL, init: RequestInit) => { status?: number; body: unknown } | Response | undefined;

function makeStubFetch(
  routes: Record<string, RouteHandler>,
  opts?: {
    calls?: string[];
    acceptToken?: string;
    jwt?: string;
  },
): typeof fetch {
  const acceptToken = opts?.acceptToken ?? "ct-1";
  const jwt = opts?.jwt ?? "hdr.eyJzdWIiOiJ1MSJ9.sig";
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    opts?.calls?.push(`${method} ${url.origin}${url.pathname}${url.search}`);
    const headers = new Headers(init.headers);

    if (url.pathname === "/api/auth/me") {
      return new Response("{}", { status: headers.get("authorization") === `Bearer ${jwt}` ? 200 : 401 });
    }
    if (url.pathname === "/api/auth/token-exchange") {
      return headers.get("x-collector-token") === acceptToken
        ? Response.json({ access_token: jwt })
        : new Response(JSON.stringify({ detail: "collector token invalid" }), { status: 401 });
    }
    if (headers.get("authorization") !== `Bearer ${jwt}`) {
      return new Response(JSON.stringify({ detail: "unauthorized" }), { status: 401 });
    }

    const handler = routes[`${method} ${url.pathname}`];
    const out = handler?.(url, init);
    if (!out) return new Response(JSON.stringify({ detail: `not found: ${url.pathname}` }), { status: 404 });
    if (out instanceof Response) return out;
    return Response.json(out.body, { status: out.status ?? 200 });
  }) as typeof fetch;
}

async function connect(remote: RemoteClient) {
  const server = createServer(remote);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (res: unknown) => (res as { content: { text: string }[] }).content[0]?.text ?? "";
const isErrorOf = (res: unknown) => Boolean((res as { isError?: boolean }).isError);

describe("MCP local/standalone compatibility & RemoteClient hardening", () => {
  it("skips /api/auth/me 401 for non-JWT collector tokens and coalesces concurrent ensureJwt calls", async () => {
    const calls: string[] = [];
    let exchanges = 0;
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push(`${init.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/auth/token-exchange") {
        exchanges++;
        await new Promise((r) => setTimeout(r, 30));
        return Response.json({ access_token: "aaa.bbb.ccc" });
      }
      if (url.pathname === "/api/projects") return Response.json([]);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const remote = new RemoteClient("https://mem.example", "ct-collector-opaque", undefined, fetchImpl);
    await Promise.all([remote.get("/api/projects"), remote.get("/api/projects"), remote.get("/api/projects")]);
    expect(calls).not.toContain("GET /api/auth/me");
    expect(exchanges).toBe(1);
  });

  it("authenticates 3-segment JWT directly via /api/auth/me without calling token-exchange", async () => {
    const calls: string[] = [];
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature123";
    const remote = new RemoteClient(
      "https://mem.example",
      jwt,
      undefined,
      makeStubFetch({ "GET /api/projects": () => ({ body: [] }) }, { calls, jwt }),
    );
    expect(await remote.get("/api/projects")).toEqual([]);
    expect(calls.some((c) => c.includes("/api/auth/me"))).toBe(true);
    expect(calls.some((c) => c.includes("/api/auth/token-exchange"))).toBe(false);
  });

  it("follows server switches dynamically via configLoader without restarting MCP", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-switch-"));
    try {
      const mementoDir = join(home, ".memento");
      mkdirSync(mementoDir, { recursive: true });
      const cfgPath = join(mementoDir, "collector.json");
      writeFileSync(cfgPath, JSON.stringify({ server_url: "https://cloud.example", token: "ct-cloud" }), "utf8");

      const seenOrigins: string[] = [];
      const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const headers = new Headers(init.headers);
        if (url.pathname === "/api/auth/token-exchange") {
          const tok = headers.get("x-collector-token");
          if (url.origin === "https://cloud.example" && tok === "ct-cloud") return Response.json({ access_token: "c.j.w" });
          if (url.origin === "http://127.0.0.1:8001" && tok === "ct-local") return Response.json({ access_token: "l.j.w" });
          return new Response("{}", { status: 401 });
        }
        seenOrigins.push(url.origin);
        return Response.json({ origin: url.origin });
      }) as typeof fetch;

      const remote = await createConfiguredRemote([], { HOME: home }, "darwin", fetchImpl);
      expect(await remote.get("/api/ping")).toEqual({ origin: "https://cloud.example" });
      expect(remote.baseUrl).toBe("https://cloud.example");

      // Desktop switches to standalone local server
      writeFileSync(cfgPath, JSON.stringify({ server_url: "http://127.0.0.1:8001", token: "ct-local" }), "utf8");
      expect(await remote.get("/api/ping")).toEqual({ origin: "http://127.0.0.1:8001" });
      expect(remote.baseUrl).toBe("http://127.0.0.1:8001");
      expect(seenOrigins).toEqual(["https://cloud.example", "http://127.0.0.1:8001"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts cleanly without token, returns actionable Chinese login guidance with isError, and lazily picks up login later", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-lazy-login-"));
    try {
      const mementoDir = join(home, ".memento");
      mkdirSync(mementoDir, { recursive: true });
      const fetchImpl = makeStubFetch({ "GET /api/projects": () => ({ body: [{ id: "p1", title: "Alpha", tool_id: "claude_code" }] }) }, { acceptToken: "ct-later" });

      const remote = await createConfiguredRemote([], { HOME: home }, "darwin", fetchImpl);
      const client = await connect(remote);

      // Before login: does not crash, returns clear Chinese guidance + isError=true
      const unauth = await client.callTool({ name: "memory_project_map", arguments: {} });
      expect(isErrorOf(unauth)).toBe(true);
      expect(textOf(unauth)).toContain("尚未登录 Memento");

      // User signs in via Desktop app (writes collector.json)
      writeFileSync(join(mementoDir, "collector.json"), JSON.stringify({ server_url: "http://127.0.0.1:8001", token: "ct-later" }), "utf8");
      const authed = await client.callTool({ name: "memory_project_map", arguments: {} });
      expect(isErrorOf(authed)).toBe(false);
      expect(textOf(authed)).toContain("Alpha");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to legacy config.json and config.toml when collector.json is absent", async () => {
    const home1 = mkdtempSync(join(tmpdir(), "mcp-legacy-json-"));
    const home2 = mkdtempSync(join(tmpdir(), "mcp-legacy-toml-"));
    try {
      mkdirSync(join(home1, ".memento"), { recursive: true });
      writeFileSync(join(home1, ".memento", "config.json"), JSON.stringify({ server_url: "http://127.0.0.1:9001", token: "tok-json" }), "utf8");
      expect(await readCollectorConfig({ HOME: home1 }, "darwin")).toEqual({ server: "http://127.0.0.1:9001", token: "tok-json" });

      mkdirSync(join(home2, ".memento"), { recursive: true });
      writeFileSync(join(home2, ".memento", "config.toml"), 'server_url = "https://legacy.example"\ntoken = "tok-toml"\n', "utf8");
      expect(await readCollectorConfig({ HOME: home2 }, "darwin")).toEqual({ server: "https://legacy.example", token: "tok-toml" });
    } finally {
      rmSync(home1, { recursive: true, force: true });
      rmSync(home2, { recursive: true, force: true });
    }
  });

  it("surfaces server JSON detail on non-2xx errors and sets isError=true", async () => {
    const fetchImpl = makeStubFetch({
      "GET /api/documents/doc%2F1": () => new Response(JSON.stringify({ detail: "文档无权限访问" }), { status: 403, statusText: "Forbidden" }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));
    const res = await client.callTool({ name: "memory_open", arguments: { doc_id: "doc/1" } });
    expect(isErrorOf(res)).toBe(true);
    expect(textOf(res)).toContain("HTTP 403");
    expect(textOf(res)).toContain("文档无权限访问");
  });
});

describe("MCP tools & resources comprehensive coverage", () => {
  it("covers memory_recall, memory_context, memory_store, daily_summary, memory_graph, memory_check_rule, memory_pitfall, memory_conversation", async () => {
    const calls: string[] = [];
    const nowIso = new Date().toISOString();
    const fetchImpl = makeStubFetch(
      {
        "GET /api/daily/2026-12-08": () => ({
          body: {
            total_messages: 12,
            overview: {
              tool_stats: { claude_code: 9, codex: 3 },
              conversations: [{ id: "c1", tool_id: "claude_code", title: "重构记忆检索", user_messages: 5, assistant_messages: 7 }],
            },
            summaries: [{ title: "今日进展", summary: "完成了 MCP 重构与测试补齐。" }],
          },
        }),
        "GET /api/tools": () => ({ body: [{ id: "claude_code" }] }),
        "GET /api/tools/claude_code/files": () => ({
          body: [
            { id: "f1", title: "优化守护进程", relative_path: "projects/memento/a.jsonl", synced_at: nowIso },
            { id: "f2", title: "meta", relative_path: "projects/memento/a.meta.json", synced_at: nowIso },
          ],
        }),
        "GET /api/projects": () => ({
          body: [{ id: "p-mem", title: "Memento", tool_id: "claude_code", document_count: 5 }],
        }),
        "GET /api/projects/p-mem": () => ({
          body: {
            id: "p-mem",
            title: "Memento",
            tool_id: "claude_code",
            codebase_blueprint: "# Code Blueprint\n## 0. 速览\n- 全 TS 架构\n## 1. 细节\n- 详情",
            documents: [
              { id: "d1", category: "memory", title: "AGENTS.md", relative_path: "AGENTS.md", content: "必须先查蓝图", ai_summary: "规范" },
              { id: "d2", category: "conversation", title: "讨论", relative_path: "conv.jsonl" },
            ],
          },
        }),
        "POST /api/memory/observations": (_u, init) => {
          const body = JSON.parse(String(init.body)) as { entity_name?: string };
          return { body: { entity_id: "ent-12345678", entity_name: body.entity_name || "Note" } };
        },
        "GET /api/memory/search": () => ({
          body: [
            { type: "entity", id: "ent-1", name: "Memento", entity_type: "project" },
            { type: "entity", id: "ent-2", name: "Memento Daemon", entity_type: "component" },
          ],
        }),
        "GET /api/memory/entities/ent-1": () => ({
          body: {
            name: "Memento",
            entity_type: "project",
            summary: "跨设备 AI 记忆平台",
            outgoing_relations: [{ relation: "uses", target_name: "MCP", target_type: "protocol" }],
            incoming_relations: [{ relation: "extends", source_name: "WorkBuddy", source_type: "tool" }],
            observations: [{ observed_at: "2026-12-08T00:00:00Z", content: "支持单机与云端无感切换" }],
          },
        }),
        "GET /api/learning/check": (u) => ({
          body: { markdown: `# Check ${u.searchParams.get("action")}\n- 禁止硬编码密钥` },
        }),
        "POST /api/learning/pitfalls": () => ({ body: { saved: true } }),
        "GET /api/conversations/conv%2F99/messages": () => ({
          body: {
            total: 2,
            messages: [
              { role: "user", timestamp: "2026-12-08T10:00:00Z", content: "检查 MCP 切服问题" },
              { role: "assistant", timestamp: "2026-12-08T10:00:05Z", thinking: "先查 remote.ts", tool_name: "read_file", content: "已定位问题" },
            ],
          },
        }),
      },
      { calls },
    );

    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    // memory_recall (by days & project filter, excludes .meta.json noise)
    const recallDays = textOf(await client.callTool({ name: "memory_recall", arguments: { project: "memento", days: 7 } }));
    expect(recallDays).toContain("优化守护进程");
    expect(recallDays).not.toContain("a.meta.json");

    // memory_recall (by date)
    const recallDate = textOf(await client.callTool({ name: "memory_recall", arguments: { date: "2026-12-08" } }));
    expect(recallDate).toContain("重构记忆检索");

    // memory_context (also warms findProject TTL cache)
    const ctx1 = textOf(await client.callTool({ name: "memory_context", arguments: { project_name: "memento" } }));
    expect(ctx1).toContain("全 TS 架构");
    expect(ctx1).toContain("必须先查蓝图");
    expect(ctx1).toContain("Other documents (1)");
    await client.callTool({ name: "memory_context", arguments: { project_name: "memento" } });
    // Second findProject hit the 15s TTL cache
    expect(calls.filter((c) => c.endsWith("/api/projects"))).toHaveLength(1);

    // memory_store
    const stored = textOf(await client.callTool({ name: "memory_store", arguments: { content: "切服无需重启", entity_name: "Memento" } }));
    expect(stored).toContain("Memento");
    expect(stored).toContain("ent-1234");

    // daily_summary
    const daily = textOf(await client.callTool({ name: "daily_summary", arguments: { date_str: "2026-12-08" } }));
    expect(daily).toContain("Total messages**: 12");
    expect(daily).toContain("完成了 MCP 重构与测试补齐");

    // memory_graph
    const graph = textOf(await client.callTool({ name: "memory_graph", arguments: { entity_name: "Memento" } }));
    expect(graph).toContain("跨设备 AI 记忆平台");
    expect(graph).toContain("uses → **MCP**");
    expect(graph).toContain("**WorkBuddy** (tool) → extends");
    expect(graph).toContain("Memento Daemon");

    // memory_check_rule
    const rule = textOf(await client.callTool({ name: "memory_check_rule", arguments: { action_type: "deploy", project_name: "memento" } }));
    expect(rule).toContain("禁止硬编码密钥");

    // memory_pitfall
    const pit = textOf(await client.callTool({ name: "memory_pitfall", arguments: { title: "切服卡死", symptom: "401", fix: "动态重载配置" } }));
    expect(pit).toBe("Saved.");

    // memory_conversation with encoded doc_id: thinking hidden by default, shown when include_thinking=true
    const convDefault = textOf(await client.callTool({ name: "memory_conversation", arguments: { doc_id: "conv/99" } }));
    expect(convDefault).toContain("检查 MCP 切服问题");
    expect(convDefault).not.toContain("_thinking_: 先查 remote.ts");
    expect(convDefault).toContain("tool: `read_file`");

    const convThinking = textOf(
      await client.callTool({ name: "memory_conversation", arguments: { doc_id: "conv/99", include_thinking: true } }),
    );
    expect(convThinking).toContain("_thinking_: 先查 remote.ts");
  });

  it("device_logs returns cached logs immediately for offline devices without waiting 30s", async () => {
    const calls: string[] = [];
    const fetchImpl = makeStubFetch(
      {
        "GET /api/devices": () => ({
          body: [{ id: "dev-off", name: "win-laptop", device_id: "d-win", online: false }],
        }),
        "GET /api/devices/dev-off/logs": () => ({
          body: { uploaded_at: "2026-12-08T08:00:00Z", lines: ["line 1", "line 2", "line 3"] },
        }),
      },
      { calls },
    );
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));
    const started = Date.now();
    const out = textOf(await client.callTool({ name: "device_logs", arguments: { device: "win-laptop", lines: 20 } }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out).toContain("device is offline; showing last cached log");
    expect(out).toContain("line 3");
    expect(calls.some((c) => c.includes("upload_logs"))).toBe(false);
  });

  it("falls back to local ~/.memento/USER_BLUEPRINT.md when remote user blueprint is empty", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "mcp-local-ubp-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
      mkdirSync(join(tempHome, ".memento"), { recursive: true });
      writeFileSync(
        join(tempHome, ".memento", "USER_BLUEPRINT.md"),
        "# 个人全域蓝图\n\n## 0. 速览\n- 本地回退成功\n\n## 1. 详情\n- 长文本",
        "utf8",
      );
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;
      const fetchImpl = makeStubFetch({
        "GET /api/profile/blueprint": () => ({ body: { markdown: "" } }),
      });
      const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));
      const out = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "me" } }));
      expect(out).toContain("本地回退成功");
      expect(out).not.toContain("长文本");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("loads memory://identity/{tool} documents concurrently and encodes path segments", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = makeStubFetch({
      "GET /api/tools/claude%20code/files": () => ({
        body: [
          { id: "id/1", title: "AGENTS.md" },
          { id: "id/2", title: "SOUL.md" },
        ],
      }),
      "GET /api/documents/id%2F1": () =>
        (async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
          return Response.json({ title: "AGENTS.md", content: "规则正文" });
        })() as unknown as Response,
      "GET /api/documents/id%2F2": () =>
        (async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
          return Response.json({ title: "SOUL.md", content: "人格正文" });
        })() as unknown as Response,
    });
    // Use async-capable wrapper directly so the Promises resolve cleanly
    const asyncFetch: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/documents/id%2F1" || url.pathname === "/api/documents/id%2F2") {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight--;
        return Response.json(
          url.pathname.endsWith("1") ? { title: "AGENTS.md", content: "规则正文" } : { title: "SOUL.md", content: "人格正文" },
        );
      }
      return fetchImpl(input, init);
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, asyncFetch));
    const res = await client.readResource({ uri: "memory://identity/claude%20code" });
    const body = (res.contents[0] as { text: string }).text;
    expect(body).toContain("## AGENTS.md");
    expect(body).toContain("## SOUL.md");
    expect(peak).toBe(2);
  });

  it("task_wait_all tolerates transient single-poll network glitches and still finishes cleanly", async () => {
    let poll = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/tasks/t-glitch") {
        poll++;
        if (poll === 1) throw new Error("ECONNRESET transient");
        return Response.json({ id: "t-glitch", status: "succeeded", action: "agent", payload: { binary: "claude" }, stdout: "recovered ok", events: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));
    const res = await client.callTool({ name: "task_wait_all", arguments: { task_ids: ["t-glitch"], wait_seconds: 5 } });
    expect(isErrorOf(res)).toBe(false);
    expect(textOf(res)).toContain("recovered ok");
    expect(poll).toBe(2);
  });

  it("paginates memory_open by offset_chars / max_chars with continuation hints and reconstructs full text", async () => {
    const fullBody = Array.from({ length: 40 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")}: ${"内容片段".repeat(10)}`).join("\n");
    const fetchImpl = makeStubFetch({
      "GET /api/documents/doc-long": () => ({
        body: {
          title: "超长文档",
          tool_id: "claude_code",
          category: "plan",
          relative_path: "plans/long.md",
          synced_at: "2026-12-10T00:00:00Z",
          content: fullBody,
        },
      }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const page1 = textOf(await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-long", max_chars: 500 } }));
    expect(page1).toContain(`共 ${fullBody.length} 字符`);
    expect(page1).toContain("offset_chars=");
    const match = /offset_chars=(\d+)/.exec(page1);
    expect(match?.[1]).toBeTruthy();
    const nextOffset = Number(match![1]);
    expect(nextOffset).toBeGreaterThan(350);
    expect(nextOffset).toBeLessThanOrEqual(500);

    const page2 = textOf(
      await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-long", offset_chars: nextOffset, max_chars: fullBody.length } }),
    );
    expect(page2).toContain(`已读区间：${nextOffset}-${fullBody.length} / 共 ${fullBody.length} 字符（已到文档末尾）`);
    expect(page2).toContain("Line 40:");
  });

  it("truncates memory_conversation on max_chars budget with next offset hint and respects include_thinking", async () => {
    const msgs = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      timestamp: `2026-12-10T10:0${i}:00Z`,
      thinking: `内部思考 ${i + 1}`,
      content: `消息 ${i + 1}: ` + "测试正文".repeat(60),
    }));
    const fetchImpl = makeStubFetch({
      "GET /api/conversations/conv-long/messages": () => ({ body: { total: 10, messages: msgs } }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const out = textOf(
      await client.callTool({ name: "memory_conversation", arguments: { doc_id: "conv-long", max_chars: 900, offset: 0 } }),
    );
    expect(out).toContain("消息 1:");
    expect(out).not.toContain("消息 6:");
    expect(out).not.toContain("内部思考");
    expect(out).toContain("字符预算上限");
    expect(out).toMatch(/offset=\d+/);

    const withThink = textOf(
      await client.callTool({
        name: "memory_conversation",
        arguments: { doc_id: "conv-long", max_chars: 900, include_thinking: true },
      }),
    );
    expect(withThink).toContain("_thinking_: 内部思考 1");
  });

  it("summarizes/truncates curated docs in memory_context when total output exceeds max_chars and guides to memory_open", async () => {
    const bigDocA = Array.from({ length: 200 }, (_, i) => `DocA line ${i}: ${"长架构说明".repeat(8)}`).join("\n");
    const bigDocB = Array.from({ length: 200 }, (_, i) => `DocB line ${i}: ${"详细规范".repeat(8)}`).join("\n");
    const fetchImpl = makeStubFetch({
      "GET /api/projects": () => ({ body: [{ id: "p-big", title: "BigProj", tool_id: "claude_code" }] }),
      "GET /api/projects/p-big": () => ({
        body: {
          id: "p-big",
          title: "BigProj",
          tool_id: "claude_code",
          documents: [
            { id: "doc-a", category: "memory", title: "ARCH.md", relative_path: "ARCH.md", ai_summary: "核心架构摘要", content: bigDocA },
            { id: "doc-b", category: "plan", title: "PLAN.md", relative_path: "PLAN.md", ai_summary: "迭代计划摘要", content: bigDocB },
            { id: "conv-1", category: "conversation", title: "讨论 1", relative_path: "c1.jsonl" },
          ],
        },
      }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const out = textOf(await client.callTool({ name: "memory_context", arguments: { project_name: "BigProj", max_chars: 2200 } }));
    expect(out.length).toBeLessThan(2800);
    expect(out).toContain("核心架构摘要");
    expect(out).toContain("memory_open");
    expect(out).toContain("doc-a");
    expect(out).toContain("Other documents (1)");
  });

  it("memory_recall returns isError=true with guidance when all tool fetches fail instead of claiming empty memories", async () => {
    const fetchImpl = makeStubFetch({
      "GET /api/tools": () => ({ body: [{ id: "claude_code" }, { id: "codex" }] }),
      "GET /api/tools/claude_code/files": () => new Response(JSON.stringify({ detail: "token expired" }), { status: 401 }),
      "GET /api/tools/codex/files": () => new Response(JSON.stringify({ detail: "token expired" }), { status: 401 }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const res = await client.callTool({ name: "memory_recall", arguments: { days: 7 } });
    expect(isErrorOf(res)).toBe(true);
    expect(textOf(res)).toContain("Failed to recall memories across all 2 tool(s)");
    expect(textOf(res)).toContain("重新登录");
    expect(textOf(res)).not.toContain("No conversation memories");
  });

  it("enforces memory_blueprint max_chars & recent_convs=0 on section/business queries, caches projects & skills, bounds search fallback & identity, and skips re-polling terminal tasks in task_wait_all", async () => {
    const calls: string[] = [];
    let task2Polls = 0;
    const bigSection = "## 3. Architecture\n" + "Detailed module description line.\n".repeat(400);
    const bigBp = `# Code Blueprint: demo\n\n## 0. 速览\n- ok\n\n${bigSection}`;
    const bigIdentity = "Identity policy line.\n".repeat(2500);
    const hugeSnippet = "fallback snippet content ".repeat(500);
    const fetchImpl = makeStubFetch(
      {
        "GET /api/projects": () => ({ body: [{ id: "p1", title: "Demo", slug: "demo", tool_id: "claude_code", document_count: 3 }] }),
        "GET /api/projects/p1/blueprint": () => ({
          body: {
            project: { title: "Demo", tool_id: "claude_code" },
            codebase_blueprint: bigBp,
            business_blueprint: "# Business Blueprint: demo\n<!-- memento:business-index:start -->\n- 规则 1\n<!-- memento:business-index:end -->\n## 3. 业务规则\n- R1\n",
          },
        }),
        "GET /api/skills": () => ({
          body: { published: [{ slug: "deploy-flow", title: "Deploy Flow", description: "CI release", skill_md: "# Deploy Steps" }] },
        }),
        "GET /api/memory/semantic": () => ({ body: { results: [] } }),
        "GET /api/search": () => ({
          body: {
            results: [
              { id: "d1", title: "Big Hit 1", tool_id: "codex", relative_path: "a.jsonl", snippet: hugeSnippet },
              { id: "d2", title: "Big Hit 2", tool_id: "codex", relative_path: "b.jsonl", snippet: hugeSnippet },
              { id: "d3", title: "Big Hit 3", tool_id: "codex", relative_path: "c.jsonl", snippet: hugeSnippet },
            ],
          },
        }),
        "GET /api/tools/claude_code/files": () => ({
          body: [
            { id: "id-1", title: "AGENTS.md" },
            { id: "id-2", title: "SOUL.md" },
          ],
        }),
        "GET /api/documents/id-1": () => ({ body: { id: "id-1", title: "AGENTS.md", content: bigIdentity } }),
        "GET /api/documents/id-2": () => ({ body: { id: "id-2", title: "SOUL.md", content: bigIdentity } }),
        "GET /api/tasks/t-done": () => ({
          body: { id: "t-done", status: "succeeded", action: "agent", payload: { binary: "claude" }, stdout: "A".repeat(3800), events: [] },
        }),
        "GET /api/tasks/t-running": () => {
          task2Polls++;
          return {
            body: {
              id: "t-running",
              status: task2Polls >= 2 ? "succeeded" : "running",
              action: "agent",
              payload: { binary: "codex" },
              stdout: "B".repeat(3800),
              events: [],
            },
          };
        },
      },
      { calls },
    );

    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    // 1. memory_blueprint passes recent_convs=0 for section="3" and section="business", and respects max_chars
    const bpSec = textOf(
      await client.callTool({ name: "memory_blueprint", arguments: { project_name: "Demo", section: "3", max_chars: 1200 } }),
    );
    expect(bpSec.length).toBeLessThanOrEqual(1400);
    expect(bpSec).toContain("字符预算截断");
    expect(calls).toContain("GET http://m/api/projects/p1/blueprint?recent_convs=0");

    await client.callTool({ name: "memory_blueprint", arguments: { project_name: "Demo", section: "business" } });
    expect(calls.filter((c) => c === "GET http://m/api/projects/p1/blueprint?recent_convs=0")).toHaveLength(2);

    // 2. memory_project_map reuses cachedProjects (no second /api/projects hit!)
    const projMap = textOf(await client.callTool({ name: "memory_project_map", arguments: {} }));
    expect(projMap).toContain("Demo");
    expect(calls.filter((c) => c.endsWith("/api/projects"))).toHaveLength(1);

    // 3. memory_skill reuses 30s TTL cache
    expect(textOf(await client.callTool({ name: "memory_skill", arguments: {} }))).toContain("deploy-flow");
    expect(textOf(await client.callTool({ name: "memory_skill", arguments: { query: "deploy" } }))).toContain("# Deploy Steps");
    expect(calls.filter((c) => c.endsWith("/api/skills"))).toHaveLength(1);

    // 4. memory_search fallback clamps oversized snippets & honors max_tokens
    const searchOut = textOf(await client.callTool({ name: "memory_search", arguments: { query: "fallback", limit: 3, max_tokens: 400 } }));
    expect(searchOut.length).toBeLessThan(2200);
    expect(searchOut).toContain("max_tokens=400");

    // 5. memory://identity/{tool} bounds oversized response cleanly
    const idRes = await client.readResource({ uri: "memory://identity/claude_code" });
    const idBody = (idRes.contents[0] as { text: string }).text;
    expect(idBody.length).toBeLessThanOrEqual(32_500);
    expect(idBody).toContain("## AGENTS.md");
    expect(idBody).toContain("memory_open");

    // 6. task_wait_all does not re-poll terminal task IDs on subsequent iterations
    const waitOut = textOf(
      await client.callTool({ name: "task_wait_all", arguments: { task_ids: ["t-done", "t-running"], mode: "all", wait_seconds: 10 } }),
    );
    expect(waitOut).toContain("Tasks (2/2 finished)");
    expect(calls.filter((c) => c.endsWith("/api/tasks/t-done"))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith("/api/tasks/t-running"))).toHaveLength(2);
  }, 15_000);

  it("memory_recall forwards days/project/limit query params, caps tool concurrency, and preserves client-side fallback filtering", async () => {
    const nowIso = new Date().toISOString();
    const seenUrls: URL[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const toolList = Array.from({ length: 10 }, (_, i) => ({ id: `tool_${i}` }));

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/tools") return Response.json(toolList);
      if (url.pathname.endsWith("/files")) {
        seenUrls.push(url);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        const idx = Number(url.pathname.split("/")[3]?.replace("tool_", ""));
        return Response.json([
          { id: `doc-${idx}`, title: `Conv ${idx}`, relative_path: `memento/c-${idx}.jsonl`, happened_at: nowIso },
          { id: `other-${idx}`, title: `Other ${idx}`, relative_path: `unrelated/c-${idx}.jsonl`, happened_at: nowIso },
        ]);
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "test-recall-token", undefined, fetchImpl));
    const out = textOf(
      await client.callTool({ name: "memory_recall", arguments: { category: "conversation", project: "memento", days: 30, limit: 75 } }),
    );
    expect(seenUrls).toHaveLength(10);
    // Concurrency capped cleanly at 4
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    // Query parameters forwarded cleanly (limit=min(200, 75*2)=150 eliminates old 50-item truncation)
    for (const u of seenUrls) {
      expect(u.searchParams.get("category")).toBe("conversation");
      expect(u.searchParams.get("days")).toBe("30");
      expect(u.searchParams.get("project")).toBe("memento");
      expect(u.searchParams.get("limit")).toBe("150");
    }
    // Client-side fallback filtering still filters out unrelated projects from older servers
    expect(out).toContain("Conv 0");
    expect(out).toContain("Conv 9");
    expect(out).not.toContain("Other 0");
  });

  it("memory_blueprint(me) uses fresh (<15m) local USER_BLUEPRINT.md without remote RTT, honors refresh=true, and falls back to remote when stale", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "mcp-local-fresh-ubp-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const calls: string[] = [];
    try {
      mkdirSync(join(tempHome, ".memento"), { recursive: true });
      const bpPath = join(tempHome, ".memento", "USER_BLUEPRINT.md");
      writeFileSync(bpPath, "# 个人全域蓝图\n\n## 0. 速览\n- 本地极速命中\n\n## 1. 细节\n- 详细内容", "utf8");
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;

      const fetchImpl = makeStubFetch(
        {
          "GET /api/profile/blueprint": () => ({
            body: { markdown: "# 个人全域蓝图\n\n## 0. 速览\n- 远端最新蓝图\n\n## 1. 细节\n- 远端细节" },
          }),
        },
        { calls },
      );
      const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

      // 1) Fresh local file -> zero remote RTT
      const fast = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "me" } }));
      expect(fast).toContain("本地极速命中");
      expect(calls).toHaveLength(0);

      // 2) Explicit refresh=true -> bypasses local cache and hits remote API
      const refreshed = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "me", refresh: true } }));
      expect(refreshed).toContain("远端最新蓝图");
      expect(calls.filter((c) => c.includes("/api/profile/blueprint"))).toHaveLength(1);

      // 3) Stale local file (>15m old) -> hits remote API
      const old = new Date(Date.now() - 20 * 60_000);
      utimesSync(bpPath, old, old);
      const stale = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "me" } }));
      expect(stale).toContain("远端最新蓝图");
      expect(calls.filter((c) => c.includes("/api/profile/blueprint"))).toHaveLength(2);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent cachedProjects / cachedDevices / cachedSkills fetches and reuses cachedProjects in memory://projects", async () => {
    const counts: Record<string, number> = {};
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      counts[url.pathname] = (counts[url.pathname] ?? 0) + 1;
      await new Promise((r) => setTimeout(r, 35));
      if (url.pathname === "/api/projects") return Response.json([{ id: "p1", title: "Demo", tool_id: "claude_code", document_count: 2 }]);
      if (url.pathname === "/api/devices") return Response.json([{ id: "d1", device_id: "dev-1", name: "mac-mini", online: true }]);
      if (url.pathname === "/api/plans/capabilities") return Response.json({ devices: [] });
      if (url.pathname === "/api/skills") return Response.json({ published: [{ slug: "s1", title: "Skill 1", description: "desc" }] });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("http://m", "test-dedup-token", undefined, fetchImpl));

    // Fire concurrent project tool + resource calls -> only ONE /api/projects HTTP call
    const [pTool1, pTool2, pRes] = await Promise.all([
      client.callTool({ name: "memory_project_map", arguments: {} }),
      client.callTool({ name: "memory_project_map", arguments: {} }),
      client.readResource({ uri: "memory://projects" }),
    ]);
    expect(textOf(pTool1)).toContain("Demo");
    expect(textOf(pTool2)).toContain("Demo");
    expect((pRes.contents[0] as { text: string }).text).toContain("Demo");
    expect(counts["/api/projects"]).toBe(1);

    // Concurrent device_list calls -> only ONE /api/devices HTTP call
    await Promise.all([
      client.callTool({ name: "device_list", arguments: {} }),
      client.callTool({ name: "device_list", arguments: {} }),
    ]);
    expect(counts["/api/devices"]).toBe(1);

    // Concurrent memory_skill calls -> only ONE /api/skills HTTP call
    await Promise.all([
      client.callTool({ name: "memory_skill", arguments: {} }),
      client.callTool({ name: "memory_skill", arguments: { query: "Skill 1" } }),
    ]);
    expect(counts["/api/skills"]).toBe(1);
  });
});
