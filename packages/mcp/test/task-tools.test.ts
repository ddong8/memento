import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { RemoteClient } from "../src/remote.js";
import { createServer } from "../src/server.js";

async function connect(remote: RemoteClient) {
  const server = createServer(remote);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

describe("outside agents running tasks on the user's devices", () => {
  it("starts an agent on a device, sees it ask for approval, answers it and stops it", async () => {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    let polls = 0;
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u1" });
      if (url.pathname === "/api/devices") {
        return Response.json([
          { id: "1", name: "haixingdeMac-mini.local (Darwin)", device_id: "hash-mini", online: true, collector_version: "1.0.162", acp_agents: ["gemini"] },
          { id: "2", name: "vps3 (Linux)", device_id: "hash-vps3", online: true, collector_version: "1.0.162", acp_agents: [] },
        ]);
      }
      if (method === "POST" && url.pathname === "/api/tasks/dispatch/hash-vps3") {
        return Response.json({ id: "task-1", status: "running", action: "agent", payload: body?.payload, events: [] });
      }
      if (method === "GET" && url.pathname === "/api/tasks/task-1") {
        polls += 1;
        const events = polls >= 2 ? [{ kind: "question", id: "r1:approval", question: "运行命令：npm publish", options: [{ label: "允许" }, { label: "拒绝" }], status: "waiting" }] : [];
        return Response.json({ id: "task-1", status: "running", action: "agent", payload: { binary: "claude" }, events, stdout: "正在发布" });
      }
      if (method === "POST" && (url.pathname === "/api/tasks/task-1/input" || url.pathname === "/api/tasks/task-1/cancel")) return Response.json({ ok: true });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const client = await connect(new RemoteClient("https://mem.example", "jwt-ok", undefined, fakeFetch));

    expect(textOf(await client.callTool({ name: "device_list", arguments: {} }))).toContain("ACP: gemini");

    const started = textOf(await client.callTool({ name: "task_start", arguments: { device: "vps3", agent: "claude", prompt: "发布新版本", cwd: "/srv/app", permission_mode: "supervised" } }));
    expect(started).toContain("Started on vps3 (Linux)");
    const dispatch = calls.find((c) => c.path === "/api/tasks/dispatch/hash-vps3")!;
    expect(dispatch.body).toMatchObject({ action: "agent", payload: { binary: "claude", prompt: "发布新版本", cwd: "/srv/app", permission_mode: "supervised" } });

    const status = textOf(await client.callTool({ name: "task_status", arguments: { task_id: "task-1", wait_seconds: 10 } }));
    expect(status).toContain("WAITING FOR AN ANSWER (question_id r1:approval): 运行命令：npm publish");

    await client.callTool({ name: "task_reply", arguments: { task_id: "task-1", text: "允许", question_id: "r1:approval" } });
    expect(calls.find((c) => c.path === "/api/tasks/task-1/input")!.body).toEqual({ input: "允许", question_id: "r1:approval" });
    await client.callTool({ name: "task_stop", arguments: { task_id: "task-1" } });
    expect(calls.some((c) => c.path === "/api/tasks/task-1/cancel")).toBe(true);
  }, 20_000);

  it("maps Antigravity to its binary and refuses an ambiguous device", async () => {
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u1" });
      if (url.pathname === "/api/devices") return Response.json([{ name: "mac-a", device_id: "a" }, { name: "mac-b", device_id: "b" }]);
      if (url.pathname === "/api/tasks/dispatch/a") return Response.json({ id: "t", status: "running", payload: JSON.parse(String(init.body)).payload, events: [] });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const client = await connect(new RemoteClient("https://mem.example", "jwt-ok", undefined, fakeFetch));
    expect(textOf(await client.callTool({ name: "task_start", arguments: { device: "mac", agent: "claude", prompt: "x" } }))).toContain("be more specific");
    expect(textOf(await client.callTool({ name: "task_start", arguments: { device: "mac-a", agent: "antigravity", prompt: "x" } }))).toContain("on agy");
  });

  it("supports custom ACP, model, worktree isolation, failure recovery handoff, delegation guard, wait_all, list & plans", async () => {
    const dispatched: Record<string, unknown>[] = [];
    const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (url.pathname === "/api/auth/me") return Response.json({ id: "u1" });
      if (url.pathname === "/api/devices") {
        return Response.json([
          { id: "1", name: "mac-studio", device_id: "dev-1", online: true, collector_version: "1.0.174", acp_agents: ["opencode", "my-custom-acp"] },
        ]);
      }
      if (url.pathname === "/api/plans/capabilities") {
        return Response.json({
          devices: [
            {
              device_id: "dev-1",
              name: "mac-studio",
              agents: {
                claude: { usable: true, remaining_percent: 42, model: "claude-sonnet-4-6", limited: ["claude-opus-4-6"] },
                "my-custom-acp": { usable: true, remaining_percent: null, model: "custom-v1", limited: [] },
              },
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/api/tasks/failed-1") {
        return Response.json({
          id: "failed-1",
          status: "failed",
          action: "agent",
          failure_category: "usage_limit",
          error_type: "usage_limit",
          error: "You've hit your Opus limit",
          stderr: "quota exceeded on opus",
          stdout: "edited src/a.ts",
          worktree: { branch: "memento/task-failed1", path: "/tmp/wt-failed1" },
          payload: { binary: "claude", model: "claude-opus-4-6", cwd: "/repo" },
          events: [],
        });
      }
      if (method === "POST" && url.pathname === "/api/tasks/dispatch/dev-1") {
        dispatched.push(body ?? {});
        return Response.json({ id: `t-${dispatched.length}`, status: "running", action: body?.action, payload: body?.payload, events: [] });
      }
      if (method === "GET" && url.pathname === "/api/tasks/t-1") {
        return Response.json({
          id: "t-1",
          status: "succeeded",
          action: "agent",
          payload: { binary: "my-custom-acp", model: "custom-v1" },
          worktree: { branch: "memento/task-t1", path: "/tmp/wt-t1" },
          stdout: "custom acp done",
          events: [],
        });
      }
      if (method === "GET" && url.pathname === "/api/tasks/t-2") {
        return Response.json({
          id: "t-2",
          status: "failed",
          action: "agent",
          failure_category: "usage_limit",
          error_type: "usage_limit",
          error: "usage limit reached",
          stderr: "429 rate limit",
          payload: { binary: "claude" },
          events: [],
        });
      }
      if (method === "GET" && url.pathname === "/api/tasks") {
        return Response.json([
          { id: "t-1", status: "running", action: "agent", payload: { binary: "codex", title: "并行任务 A" } },
        ]);
      }
      if (method === "POST" && url.pathname === "/api/tasks/t-1/cancel") {
        return Response.json({ ok: true, cancelled_children: ["child-1", "child-2"] });
      }
      if (method === "POST" && url.pathname === "/api/plans") {
        return Response.json({ id: "plan-1", status: "planning", title: body?.title || "重构计划", goal: body?.goal });
      }
      if (method === "GET" && url.pathname === "/api/plans/plan-1") {
        return Response.json({
          id: "plan-1",
          status: "running",
          title: "重构计划",
          steps: [{ id: "s1", title: "后端改造", status: "running", agent: "codex", model: "gpt-5", device_name: "mac-studio", history: [{ attempt: 1 }] }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = await connect(new RemoteClient("https://mem.example", "jwt-ok", undefined, fakeFetch));

    // 1. device_list includes quotas & models
    const devList = textOf(await client.callTool({ name: "device_list", arguments: {} }));
    expect(devList).toContain("my-custom-acp");
    expect(devList).toContain("42%");
    expect(devList).toContain("limited: claude-opus-4-6");

    // 2. task_start with custom ACP, model, worktree & recovery handoff
    const prevTaskEnv = process.env.MEMENTO_TASK_ID;
    const prevDepthEnv = process.env.MEMENTO_DELEGATION_DEPTH;
    try {
      process.env.MEMENTO_TASK_ID = "parent-uuid-1";
      process.env.MEMENTO_DELEGATION_DEPTH = "0";
      const res1 = textOf(
        await client.callTool({
          name: "task_start",
          arguments: {
            device: "mac-studio",
            agent: "my-custom-acp",
            prompt: "继续完成接口改造",
            model: "custom-v1",
            use_worktree: true,
            recover_from_task_id: "failed-1",
          },
        }),
      );
      expect(res1).toContain("Started on mac-studio");
      expect(dispatched[0]).toMatchObject({
        action: "agent",
        payload: {
          binary: "my-custom-acp",
          model: "custom-v1",
          cwd: "/tmp/wt-failed1",
          worktree: true,
          isolated_worktree: true,
          parent_task_id: "parent-uuid-1",
          delegation_depth: 1,
          recovered_from_task_id: "failed-1",
        },
      });
      expect(String((dispatched[0]!.payload as Record<string, unknown>).prompt)).toContain("前任 Agent 异常接力上下文");

      // 3. Delegation depth guard blocks nesting beyond limit (default 2)
      process.env.MEMENTO_DELEGATION_DEPTH = "2";
      const blocked = textOf(
        await client.callTool({
          name: "task_start",
          arguments: { device: "mac-studio", agent: "codex", prompt: "套娃任务" },
        }),
      );
      expect(blocked).toContain("Blocked: cross-agent delegation depth");
    } finally {
      if (prevTaskEnv === undefined) delete process.env.MEMENTO_TASK_ID;
      else process.env.MEMENTO_TASK_ID = prevTaskEnv;
      if (prevDepthEnv === undefined) delete process.env.MEMENTO_DELEGATION_DEPTH;
      else process.env.MEMENTO_DELEGATION_DEPTH = prevDepthEnv;
    }

    // 4. task_wait_all reports worktree, failure category & stderr
    const waited = textOf(
      await client.callTool({ name: "task_wait_all", arguments: { task_ids: ["t-1", "t-2"], mode: "all", wait_seconds: 5 } }),
    );
    expect(waited).toContain("Tasks (2/2 finished)");
    expect(waited).toContain("Worktree: memento/task-t1 (/tmp/wt-t1)");
    expect(waited).toContain("Failure category: usage_limit / usage_limit");
    expect(waited).toContain("429 rate limit");

    // 5. task_list & cascade task_stop
    expect(textOf(await client.callTool({ name: "task_list", arguments: { running_only: true } }))).toContain("并行任务 A");
    expect(textOf(await client.callTool({ name: "task_stop", arguments: { task_id: "t-1" } }))).toContain("cancelled 2 child task(s)");

    // 6. plan_create & plan_status
    expect(
      textOf(await client.callTool({ name: "plan_create", arguments: { goal: "并行重构前后端", source_device: "mac-studio", cwd: "/repo" } })),
    ).toContain("Created plan plan-1");
    const planSt = textOf(await client.callTool({ name: "plan_status", arguments: { plan_id: "plan-1" } }));
    expect(planSt).toContain("Plan plan-1");
    expect(planSt).toContain("retries: 1");
  });
});
