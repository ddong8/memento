import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { RemoteClient } from "../src/remote.js";
import { createServer } from "../src/server.js";

type RouteHandler = (url: URL, init: RequestInit) => { status?: number; body: unknown } | Response | undefined;

function makeStubFetch(routes: Record<string, RouteHandler>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    const headers = new Headers(init.headers);

    if (url.pathname === "/api/auth/token-exchange") {
      return headers.get("x-collector-token") === "ct-1"
        ? Response.json({ access_token: "jwt.payload.sig" })
        : new Response("{}", { status: 401 });
    }
    if (headers.get("authorization") !== "Bearer jwt.payload.sig") {
      return new Response("{}", { status: 401 });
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

describe("memory_open server-side slicing and backwards-compatible fallback", () => {
  it("passes offset_chars & max_chars query params and uses server-sliced content without double-slicing", async () => {
    const full = Array.from({ length: 30 }, (_, i) => `Row ${String(i + 1).padStart(2, "0")}: ${"数据段落".repeat(6)}`).join("\n");
    const calls: string[] = [];
    const fetchImpl = makeStubFetch(
      {
        "GET /api/documents/doc-srv": (url) => {
          const offset = Number(url.searchParams.get("offset_chars") ?? "0");
          const max = Number(url.searchParams.get("max_chars") ?? "24000");
          const sliced = full.slice(offset, offset + max);
          return {
            body: {
              id: "doc-srv",
              title: "服务端切片文档",
              tool_id: "claude_code",
              category: "plan",
              relative_path: "plans/sliced.md",
              synced_at: "2026-12-23T00:00:00Z",
              content: sliced,
              total_chars: full.length,
              offset_chars: offset,
              truncated: offset + sliced.length < full.length,
            },
          };
        },
      },
      calls,
    );
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const p1 = textOf(await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-srv", offset_chars: 0, max_chars: 300 } }));
    expect(calls).toContain("GET /api/documents/doc-srv?offset_chars=0&max_chars=300");
    expect(p1).toContain(`共 ${full.length} 字符`);
    expect(p1).toContain("Row 01:");
    const nextMatch = /offset_chars=(\d+)/.exec(p1);
    expect(nextMatch?.[1]).toBeTruthy();
    const nextOffset = Number(nextMatch![1]);

    const p2 = textOf(
      await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-srv", offset_chars: nextOffset, max_chars: full.length } }),
    );
    expect(calls).toContain(`GET /api/documents/doc-srv?offset_chars=${nextOffset}&max_chars=${full.length}`);
    expect(p2).toContain(`已读区间：${nextOffset}-${full.length} / 共 ${full.length} 字符（已到文档末尾）`);
    expect(p2).toContain("Row 30:");
  });

  it("falls back cleanly to client-side slicing when total_chars is absent or server ignores max_chars", async () => {
    const full = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}: ${"旧服务端返回全文".repeat(5)}`).join("\n");
    const fetchImpl = makeStubFetch({
      "GET /api/documents/doc-legacy": () => ({
        body: {
          title: "旧服务端文档",
          tool_id: "codex",
          category: "conversation",
          relative_path: "legacy.jsonl",
          synced_at: "2026-12-23T00:00:00Z",
          content: full,
        },
      }),
      "GET /api/documents/doc-oversized": () => ({
        body: {
          title: "超长返回文档",
          tool_id: "codex",
          category: "conversation",
          relative_path: "oversized.jsonl",
          synced_at: "2026-12-23T00:00:00Z",
          content: full,
          total_chars: full.length,
          truncated: false,
        },
      }),
    });
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    // 1. Legacy server (no total_chars): slices client-side at requested offset & max_chars
    const legacyOut = textOf(
      await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-legacy", offset_chars: 120, max_chars: 220 } }),
    );
    expect(legacyOut).toContain(`已读区间：120-`);
    expect(legacyOut).toContain(`共 ${full.length} 字符`);
    expect(legacyOut).not.toContain("Line 1:");

    // 2. Server sent total_chars but content.length > max_chars: still falls back to client-side slice
    const oversizedOut = textOf(
      await client.callTool({ name: "memory_open", arguments: { doc_id: "doc-oversized", offset_chars: 0, max_chars: 200 } }),
    );
    expect(oversizedOut).toContain(`共 ${full.length} 字符`);
    expect(oversizedOut).toContain("剩余");
    expect(oversizedOut).not.toContain("Line 20:");
  });
});

describe("task_wait_all batch endpoint, fallback, and non-retryable 4xx isolation", () => {
  it("polls multiple tasks via GET /api/tasks/batch, marks missing IDs terminal, and switches to single GET when 1 remains", async () => {
    const calls: string[] = [];
    let runningPolls = 0;
    const fetchImpl = makeStubFetch(
      {
        "GET /api/tasks/batch": (url) => {
          const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
          const tasks: Record<string, unknown> = {};
          const missing: string[] = [];
          for (const id of ids) {
            if (id === "t-ok") {
              tasks[id] = { id, status: "succeeded", action: "agent", payload: { binary: "claude" }, stdout: "done ok", events: [] };
            } else if (id === "t-run") {
              tasks[id] = { id, status: "running", action: "agent", payload: { binary: "codex" }, stdout: "working", events: [] };
            } else {
              missing.push(id);
            }
          }
          return { body: { tasks, missing } };
        },
        "GET /api/tasks/t-run": () => {
          runningPolls++;
          return {
            body: { id: "t-run", status: "succeeded", action: "agent", payload: { binary: "codex" }, stdout: "finished later", events: [] },
          };
        },
      },
      calls,
    );
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const res = await client.callTool({
      name: "task_wait_all",
      arguments: { task_ids: ["t-ok", "t-run", "t-missing"], mode: "all", wait_seconds: 10 },
    });
    expect(isErrorOf(res)).toBe(false);
    const body = textOf(res);
    expect(body).toContain("Tasks (3/3 finished)");
    expect(body).toContain("done ok");
    expect(body).toContain("finished later");
    expect(body).toContain("Task t-missing");
    expect(body).toContain("HTTP 404");

    // Poll 1 used /api/tasks/batch once; poll 2 only polled single pending t-run (never re-polled t-ok or t-missing).
    expect(calls.filter((c) => c.startsWith("GET /api/tasks/batch"))).toHaveLength(1);
    expect(runningPolls).toBe(1);
    expect(calls.some((c) => c.includes("/api/tasks/t-missing"))).toBe(false);
  }, 15_000);

  it("caches fallback on 404/405/422 batch unsupported, and lets 404 task IDs never block asking or mode=any returns", async () => {
    const calls: string[] = [];
    const fetchImpl = makeStubFetch(
      {
        "GET /api/tasks/batch": () =>
          new Response(JSON.stringify({ detail: [{ type: "uuid_parsing", loc: ["path", "task_id"], input: "batch" }] }), {
            status: 422,
          }),
        "GET /api/tasks/t-ask": () => ({
          body: {
            id: "t-ask",
            status: "running",
            action: "agent",
            payload: { binary: "claude" },
            events: [{ kind: "question", id: "q-1", question: "是否继续部署？", status: "waiting" }],
          },
        }),
        "GET /api/tasks/t-done": () => ({
          body: { id: "t-done", status: "succeeded", action: "agent", payload: { binary: "codex" }, stdout: "all good", events: [] },
        }),
        "GET /api/tasks/t-forbidden": () => new Response(JSON.stringify({ detail: "forbidden task" }), { status: 403 }),
      },
      calls,
    );
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    // 1. Asking task + 404 task returns immediately (no waiting until deadline!)
    const t0 = Date.now();
    const askRes = await client.callTool({
      name: "task_wait_all",
      arguments: { task_ids: ["t-ask", "t-404"], mode: "all", wait_seconds: 15 },
    });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(isErrorOf(askRes)).toBe(false);
    expect(textOf(askRes)).toContain("WAITING FOR AN ANSWER (question_id q-1): 是否继续部署？");
    expect(textOf(askRes)).toContain("Task t-404");

    // 2. Second call skips /api/tasks/batch (cached unsupported) and mode="any" with completed + 403 returns immediately
    const t1 = Date.now();
    const anyRes = await client.callTool({
      name: "task_wait_all",
      arguments: { task_ids: ["t-done", "t-forbidden"], mode: "any", wait_seconds: 15 },
    });
    expect(Date.now() - t1).toBeLessThan(2_000);
    expect(isErrorOf(anyRes)).toBe(false);
    expect(textOf(anyRes)).toContain("all good");
    expect(textOf(anyRes)).toContain("Task t-forbidden");
    expect(calls.filter((c) => c.startsWith("GET /api/tasks/batch"))).toHaveLength(1);
  });
});

describe("memory_recall skips empty tools", () => {
  it("skips tools with total_files === 0 or matching category count === 0", async () => {
    const calls: string[] = [];
    const nowIso = new Date().toISOString();
    const fetchImpl = makeStubFetch(
      {
        "GET /api/tools": () => ({
          body: [
            { id: "claude_code", total_files: 12, categories: { conversation: 10, plan: 2 } },
            { id: "cursor", total_files: 0, categories: {} },
            { id: "obsidian", total_files: 40, categories: { notes: 40 } },
            { id: "codex", total_files: 5, categories: { conversation: 0, plan: 5 } },
            { id: "windsurf", total_files: 3, categories: {} }, // stale total_files > 0 but empty categories -> skipped
            { id: "legacy_tool" }, // older server omitting counts -> still queried
          ],
        }),
        "GET /api/tools/claude_code/files": () => ({
          body: [{ id: "c1", title: "活跃对话", relative_path: "a.jsonl", happened_at: nowIso }],
        }),
        "GET /api/tools/legacy_tool/files": () => ({ body: [] }),
      },
      calls,
    );
    const client = await connect(new RemoteClient("http://m", "ct-1", undefined, fetchImpl));

    const out = textOf(await client.callTool({ name: "memory_recall", arguments: { category: "conversation", days: 7 } }));
    expect(out).toContain("活跃对话");

    const fileCalls = calls.filter((c) => c.includes("/files"));
    expect(fileCalls).toHaveLength(2);
    expect(fileCalls.some((c) => c.includes("/api/tools/claude_code/files"))).toBe(true);
    expect(fileCalls.some((c) => c.includes("/api/tools/legacy_tool/files"))).toBe(true);
    expect(fileCalls.some((c) => c.includes("/api/tools/cursor/files"))).toBe(false);
    expect(fileCalls.some((c) => c.includes("/api/tools/obsidian/files"))).toBe(false);
    expect(fileCalls.some((c) => c.includes("/api/tools/codex/files"))).toBe(false);
    expect(fileCalls.some((c) => c.includes("/api/tools/windsurf/files"))).toBe(false);
  });

  it("makes zero /files requests when all tools have total_files === 0, and errors properly when all non-empty tools fail", async () => {
    const callsEmpty: string[] = [];
    const emptyClient = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        makeStubFetch(
          {
            "GET /api/tools": () => ({ body: [{ id: "cursor", total_files: 0 }, { id: "kiro", total_files: 0 }] }),
          },
          callsEmpty,
        ),
      ),
    );
    const emptyRes = await emptyClient.callTool({ name: "memory_recall", arguments: { category: "conversation", days: 7 } });
    expect(isErrorOf(emptyRes)).toBe(false);
    expect(textOf(emptyRes)).toContain("No conversation memories");
    expect(callsEmpty.some((c) => c.includes("/files"))).toBe(false);

    // If 1 active tool fails while 2 empty tools were skipped, still report isError=true
    const failClient = await connect(
      new RemoteClient(
        "http://m",
        "ct-1",
        undefined,
        makeStubFetch({
          "GET /api/tools": () => ({
            body: [
              { id: "cursor", total_files: 0 },
              { id: "claude_code", total_files: 8 },
            ],
          }),
          "GET /api/tools/claude_code/files": () => new Response(JSON.stringify({ detail: "boom" }), { status: 500 }),
        }),
      ),
    );
    const failRes = await failClient.callTool({ name: "memory_recall", arguments: { category: "conversation", days: 7 } });
    expect(isErrorOf(failRes)).toBe(true);
    expect(textOf(failRes)).toContain("Failed to recall memories across all 1 tool(s)");
  });
});
