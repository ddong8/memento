import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectorConfigPath } from "../src/cli.js";
import { RemoteClient } from "../src/remote.js";
import { bestSkill, blueprintSection, businessSection, createServer } from "../src/server.js";

type Handler = (url: URL, init: RequestInit) => { status?: number; body: unknown } | undefined;

/** A fake Memento API: collector token "ct-1" exchanges for JWT "jwt-1". */
function fakeFetch(routes: Record<string, Handler>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    const headers = new Headers(init.headers);
    if (url.pathname === "/api/auth/me") return new Response("{}", { status: headers.get("authorization") === "Bearer jwt-1" ? 200 : 401 });
    if (url.pathname === "/api/auth/token-exchange") {
      return headers.get("x-collector-token") === "ct-1"
        ? Response.json({ access_token: "jwt-1" })
        : new Response("{}", { status: 401 });
    }
    if (headers.get("authorization") !== "Bearer jwt-1") return new Response("{}", { status: 401 });
    const handler = routes[`${method} ${url.pathname}`];
    const out = handler?.(url, init);
    if (!out) return new Response("not found", { status: 404 });
    return Response.json(out.body, { status: out.status ?? 200 });
  }) as typeof fetch;
}

async function connect(remote: RemoteClient) {
  const server = createServer(remote);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (res: unknown) => ((res as { content: { text: string }[] }).content[0]?.text ?? "");

describe("memento MCP", () => {
  it("lists its tools (the memory ones, and running tasks on the user's devices)", async () => {
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fakeFetch({})));
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "daily_summary",
        "device_list",
        "device_logs",
        "memory_archive_chat",
        "memory_blueprint",
        "memory_check_rule",
        "memory_context",
        "memory_conversation",
        "memory_core",
        "memory_graph",
        "memory_open",
        "memory_pitfall",
        "memory_project_map",
        "memory_recall",
        "memory_search",
        "memory_skill",
        "memory_store",
        "mind_resonance",
        "plan_create",
        "plan_status",
        "task_list",
        "task_reply",
        "task_start",
        "task_status",
        "task_stop",
        "task_wait_all",
        "todo_add",
        "todo_list",
        "todo_update",
      ].sort(),
    );
    const resources = (await client.listResources()).resources.map((r) => r.uri).sort();
    expect(resources).toEqual(["memory://core", "memory://projects", "memory://resonance"]);
  });

  it("returns a blueprint's quick summary by default and single sections on request", async () => {
    const bp = [
      "# Project Blueprint: demo",
      "",
      "## 0. 速览与章节索引 (Quick Summary & Section Index)",
      "- 定位：demo service",
      "| 1 | Overview | L9 |",
      "",
      "## 1. Project Overview & Tech Stack",
      "- Python 3.12",
      "## 6.5. AST Call Graph",
      "- api ➔ services",
      "## 7. CI/CD",
      "- deploy.yml",
    ].join("\n");
    const summary = blueprintSection(bp);
    expect(summary).toContain("- 定位：demo service");
    expect(summary).not.toContain("Python 3.12");
    expect(blueprintSection(bp, "6.5")).toBe("## 6.5. AST Call Graph\n- api ➔ services");
    expect(blueprintSection(bp, "1, 7")).toContain("deploy.yml");
    expect(blueprintSection(bp, "1, 7")).not.toContain("AST Call Graph");
    expect(blueprintSection(bp, "all")).toBe(bp);
    expect(blueprintSection(bp, "42")).toContain("- 7. CI/CD (line 11)");
    // From before the summary section: the opening and the list of later sections
    const legacy = ["# Project Blueprint: old", ...Array.from({ length: 90 }, (_, i) => `line ${i}`), "## 9. Recent", "- x"].join("\n");
    const out = blueprintSection(legacy);
    expect(out).toContain("line 10");
    expect(out).not.toContain("line 85");
    expect(out).toContain("- 9. Recent (line 92)");

    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch({
          "GET /api/profile/blueprint": () => ({ body: { markdown: "# 个人全域蓝图\n\n## 0. 速览 (Quick Summary)\n- 主攻：AI\n\n## 1. 全域认知\n- 很长的内容" } }),
          "GET /api/projects": () => ({ body: [{ id: "p1", title: "demo" }] }),
          "GET /api/projects/p1/blueprint": () => ({
            body: {
              project: { title: "demo", tool_id: "claude_code" },
              codebase_blueprint: bp,
              curated_docs: [
                { title: "CLAUDE.md", content: "rules" },
                { id: "d2", title: "notes.md", content: `${"opening line\n".repeat(40)}${"later detail\n".repeat(200)}` },
                // Another device's copy of the blueprint: older servers send every copy
                { title: "PROJECT_BLUEPRINT.md", relative_path: "demo/PROJECT_BLUEPRINT.md", content: "# Project Blueprint: demo (old checkout)" },
              ],
              knowledge_graph: {
                entities: [{ name: "demo", entity_type: "project", observations: Array.from({ length: 9 }, (_, i) => ({ content: `obs ${i}` })) }],
              },
            },
          }),
        }),
      ),
    );
    const emptyHome = mkdtempSync(join(tmpdir(), "mcp-server-test-home-"));
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    let me = "";
    try {
      me = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "me" } }));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      rmSync(emptyHome, { recursive: true, force: true });
    }
    expect(me).toContain("- 主攻：AI");
    expect(me).not.toContain("很长的内容");
    const full = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "demo" } }));
    expect(full).toContain("- 定位：demo service");
    expect(full).not.toContain("Python 3.12");
    expect(full).toContain("rules");
    expect(full).not.toContain("old checkout");
    // Long documents and observations show their opening; section="all" has them whole
    expect(full).toContain("opening line");
    expect(full).not.toContain("later detail");
    expect(full).toContain("doc id `d2`");
    expect(full).toContain("1 documents show their opening only");
    expect(full).toContain("obs 4");
    expect(full).not.toContain("obs 5");
    expect(full.length).toBeLessThan(2000);
    const all = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "demo", section: "all" } }));
    expect(all).toContain("Python 3.12");
    expect(all.split("later detail").length - 1).toBe(200);
    expect(all).toContain("obs 8");
    expect(all).not.toContain("old checkout");
    const one = textOf(await client.callTool({ name: "memory_blueprint", arguments: { project_name: "demo", section: "7" } }));
    expect(one).toContain("deploy.yml");
    expect(one).not.toContain("rules");
  });

  it("activates mind resonance with markdown output", async () => {
    const calls: string[] = [];
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch(
          {
            "GET /api/memory/resonance": (url) => ({
              body: { markdown: `【心领神会】query=${url.searchParams.get("query")}` },
            }),
          },
          calls,
        ),
      ),
    );
    const out = textOf(await client.callTool({ name: "mind_resonance", arguments: { query: "继续，发布", project: "memento" } }));
    expect(out).toContain("【心领神会】query=继续，发布");
    expect(calls).toContain("GET /api/memory/resonance?format=markdown&project=memento&query=%E7%BB%A7%E7%BB%AD%EF%BC%8C%E5%8F%91%E5%B8%83");
  });

  it("reads memory://resonance resource cleanly", async () => {
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch({
          "GET /api/memory/resonance": () => ({
            body: { markdown: "# Mind Resonance Snapshot\n- Rule: no bold" },
          }),
        }),
      ),
    );
    const res = await client.readResource({ uri: "memory://resonance" });
    expect((res.contents[0] as { text: string })?.text).toContain("# Mind Resonance Snapshot");
  });

  it("searches semantically and falls back to keyword search", async () => {
    const calls: string[] = [];
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch(
          {
            "GET /api/memory/semantic": () => ({ body: { results: [] } }),
            "GET /api/search": (url) => ({
              body: { results: [{ id: "d1", title: `hit for ${url.searchParams.get("q")}`, tool_id: "codex", relative_path: "a.jsonl", synced_at: "2026-09-20T01:02:03Z", snippet: "…" }] },
            }),
          },
          calls,
        ),
      ),
    );
    const out = textOf(await client.callTool({ name: "memory_search", arguments: { query: "gitops", limit: 3 } }));
    expect(out).toContain("## Result 1: hit for gitops (codex)");
    expect(out).toContain("**Date**: 2026-09-20");
    expect(calls).toContain("GET /api/memory/semantic?q=gitops&limit=3");
    expect(calls).toContain("GET /api/search?q=gitops&limit=3");
  });

  it("displays happened_at instead of synced_at and passes max_tokens in memory_search", async () => {
    const calls: string[] = [];
    const longPassage = `${"整段原文内容 ".repeat(90)}核心结论保留完整`;
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch(
          {
            "GET /api/memory/semantic": () => ({
              body: {
                results: [
                  {
                    id: "d2",
                    title: "长对话记录",
                    tool_id: "claude_code",
                    relative_path: "p/conv.jsonl",
                    synced_at: "2026-12-14T08:00:00Z",
                    happened_at: "2026-08-10T09:15:00Z",
                    snippet: longPassage,
                  },
                ],
              },
            }),
          },
          calls,
        ),
      ),
    );
    const out = textOf(await client.callTool({ name: "memory_search", arguments: { query: "核心结论", limit: 4, max_tokens: 3000 } }));
    expect(out).toContain("**Date**: 2026-08-10");
    expect(out).not.toContain("2026-12-14");
    expect(out).toContain("核心结论保留完整");
    expect(calls).toContain("GET /api/memory/semantic?q=%E6%A0%B8%E5%BF%83%E7%BB%93%E8%AE%BA&limit=4&max_tokens=3000");
  });

  it("closes a todo by its id prefix", async () => {
    let put: unknown;
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch({
          "GET /api/todos": () => ({ body: { open: [{ id: "abcd1234-0000-0000-0000-000000000000", title: "ship it" }], closed: [] } }),
          "PUT /api/todos/abcd1234-0000-0000-0000-000000000000": (_u, init) => {
            put = JSON.parse(String(init.body));
            return { body: { todo: { id: "abcd1234-0000-0000-0000-000000000000", title: "ship it", status: "done" } } };
          },
        }),
      ),
    );
    const out = textOf(await client.callTool({ name: "todo_update", arguments: { todo_id: "abcd1234", status: "done" } }));
    expect(put).toEqual({ status: "done" });
    expect(out).toBe("Updated: - [abcd1234] ship it [done]");
  });

  it("re-reads a rotated collector token when the old one is rejected", async () => {
    let loads = 0;
    const remote = new RemoteClient("http://m", "ct-old", async () => (loads++, "ct-1"), fakeFetch({ "GET /api/skills": () => ({ body: { published: [] } }) }));
    const client = await connect(remote);
    expect(textOf(await client.callTool({ name: "memory_skill", arguments: {} }))).toBe("No published skills yet.");
    expect(loads).toBe(1);
  });

  it("says how to fix a rejected sign-in, and tells an unreachable server apart", async () => {
    const rejected = new RemoteClient("http://m", "ct-stale", async () => "ct-stale", fakeFetch({}));
    await expect(rejected.get("/api/skills")).rejects.toThrow(/Invalid token.*Sign in to the Memento app on this device again.*no --token/);
    const down = new RemoteClient("http://m", "ct-1", undefined, (async () => new Response("bad gateway", { status: 502 })) as typeof fetch);
    await expect(down.get("/api/skills")).rejects.toThrow(/returned 502 on sign-in/);
  });

  it("finds the sign-in where the Memento app writes it", () => {
    expect(collectorConfigPath({ USERPROFILE: "C:\\Users\\Admin", HOME: "/c/Users/Admin" }, "win32")).toBe(join("C:\\Users\\Admin", ".memento", "collector.json"));
    expect(collectorConfigPath({ HOME: "/Users/me/Library/Containers/com.x/Data" }, "darwin")).toBe(join("/Users/me", ".memento", "collector.json"));
    expect(collectorConfigPath({ HOME: "/home/me", MEMENTO_COLLECTOR_CONFIG: "/etc/m.json" }, "linux")).toBe("/etc/m.json");
  });

  it("leaves pitfalls out of the core memory unless asked for", async () => {
    const calls: string[] = [];
    const client = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        fakeFetch(
          {
            "GET /api/memory/core/markdown": () => ({ body: { markdown: "# MEMORY.md" } }),
            "GET /api/memory/core": () => ({ body: [{ key: "fleet_stalled", content: "Fleet 卡住", confidence: 1 }] }),
          },
          calls,
        ),
      ),
    );
    expect(textOf(await client.callTool({ name: "memory_core", arguments: {} }))).toBe("# MEMORY.md");
    expect(calls).toContain("GET /api/memory/core/markdown?exclude=pitfall");
    expect(textOf(await client.callTool({ name: "memory_core", arguments: { category: "pitfall" } }))).toContain("fleet_stalled");
  });

  it("reports API errors as tool text instead of failing the call", async () => {
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fakeFetch({})));
    const out = textOf(await client.callTool({ name: "memory_open", arguments: { doc_id: "missing" } }));
    expect(out).toMatch(/^Failed to fetch document: HTTP 404/);
  });
});

it("picks the skill that matches the most words", () => {
  const skills = [
    { slug: "memento-deploy", title: "Deploy memento", description: "push main, watch fleet" },
    { slug: "switch-model", title: "Switch the AI model", description: "change provider" },
  ];
  expect(bestSkill(skills, "deploy memento")?.slug).toBe("memento-deploy");
  expect(bestSkill(skills, "switch-model")?.slug).toBe("switch-model");
  expect(bestSkill(skills, "unrelated")).toBeUndefined();
});

describe("businessSection", () => {
  const md = [
    "# Business Blueprint: demo",
    "",
    "<!-- memento:business-index:start (自动生成，勿手改) -->",
    "- 汇总：规则 2（✅ 2 · ⚠️ 0 · ❌ 0）· 流程 1 · 术语 1 · 状态 0",
    "| 3. 业务规则 | L9-L12 |",
    "<!-- memento:business-index:end -->",
    "## 1. 业务对象与术语",
    "### T-X x",
    "## 3. 业务规则",
    "### R-A 规则 A",
    "- 来源: 用户",
  ].join("\n");

  it("gives the index and the rules the blueprint doesn't carry yet, or a section, or all", () => {
    const out = businessSection(md, "business", ["名称不带 desktop 后缀"]);
    expect(out).toContain("规则 2（✅ 2");
    expect(out).not.toContain("memento:business-index");
    expect(out).not.toContain("### R-A");
    expect(out).toContain("- 名称不带 desktop 后缀");
    expect(businessSection(md, "business:3")).toContain("### R-A 规则 A");
    expect(businessSection(md, "business:all")).toBe(md);
  });
});

