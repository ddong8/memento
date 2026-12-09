import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, machines } from "../src/db/pulled/schema";
import {
  commitRulesFromGuidance,
  diffForPrompt,
  parseRepoRoots,
  parseSuggestion,
  reposCommand,
  stripAgentTrailers,
  summarizeChecks,
} from "../src/routes/git-review";
import { rewriteLocation, rewritePaths } from "../src/routes/preview";
import { clearDeviceReportsForTests, recordOwner, setDeviceCapabilities } from "../src/services/device-reports";
import { wsManager } from "../src/services/ws-manager";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_proxy_fetch.py, test_preview.py, test_terminal.py,
// test_git_pull_requests.py, test_git_review_and_handoff.py, and test_git_suggest_message.py.

describe("preview rewriting & git PR/suggest helpers (pure)", () => {
  it("rewritePaths rewrites root-relative HTML/CSS/JS paths under prefix and leaves full URLs untouched", () => {
    const pfx = "/api/preview/t/tok123/";
    const html = '<link href="/app.css"><script src="/main.js"></script><a href="https://example.com/a">x</a>';
    const out = rewritePaths(html, "text/html", pfx);
    expect(out).toContain('href="/api/preview/t/tok123/app.css"');
    expect(out).toContain('src="/api/preview/t/tok123/main.js"');
    expect(out).toContain('href="https://example.com/a"');
  });

  it("rewriteLocation keeps local redirects inside the preview prefix", () => {
    const pfx = "/api/preview/t/tok123/";
    expect(rewriteLocation("/login", 3000, pfx)).toBe("/api/preview/t/tok123/login");
    expect(rewriteLocation("http://localhost:3000/dash?x=1", 3000, pfx)).toBe("/api/preview/t/tok123/dash?x=1");
    expect(rewriteLocation("https://external.example/ok", 3000, pfx)).toBe("https://external.example/ok");
  });

  it("summarizeChecks reduces mixed GitHub CheckRun & StatusContext rollups accurately", () => {
    expect(
      summarizeChecks([
        { __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "StatusContext", context: "deploy", state: "PENDING" },
      ]).state,
    ).toBe("pending");
    expect(
      summarizeChecks([
        { __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "FAILURE" },
      ]).state,
    ).toBe("failure");
    expect(
      summarizeChecks([
        { __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
      ]).state,
    ).toBe("success");
  });

  it("reposCommand & parseRepoRoots put cwd first and skip node_modules", () => {
    expect(reposCommand("/work/app", false)).toContain("node_modules");
    const roots = parseRepoRoots("./sub/.git\n./.git\n", "/work/app", false);
    expect(roots).toEqual(["/work/app", "/work/app/sub"]);
  });

  it("diffForPrompt, commitRulesFromGuidance, parseSuggestion, and stripAgentTrailers work cleanly", () => {
    const diff = {
      files: [
        { path: "a.ts", hunks: [{ header: "@@ -1 +1 @@", lines: [{ type: "add", content: "+hello" }] }] },
        { path: "b.ts", hunks: [{ header: "@@ -1 +1 @@", lines: [{ type: "add", content: "+world" }] }] },
      ],
    };
    const onlyA = diffForPrompt(diff, ["a.ts"]);
    expect(onlyA).toContain("a.ts");
    expect(onlyA).not.toContain("b.ts");

    const rules = commitRulesFromGuidance("## 沟通\n- 用中文\n- 提交用中文 Conventional Commits，不加 Claude 共同作者尾注\n- 界面不要渐变");
    expect(rules).toContain("Conventional Commits");

    const parsed = parseSuggestion(
      JSON.stringify({
        message: "fix: 修复状态刷新\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
        pr_title: "fix: 修复状态刷新",
        pr_body: "说明",
      }),
    );
    expect(stripAgentTrailers(parsed.message)).toBe("fix: 修复状态刷新");
    expect(stripAgentTrailers("feat: x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>")).toBe("feat: x");
  });
});

describe.skipIf(!TEST_DB)("proxy-fetch, preview, terminal, git review, PR, and handoff routes (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let other: Awaited<ReturnType<typeof addUser>>;
  let ownerAuth: Record<string, string>;
  let otherAuth: Record<string, string>;

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    owner = await addUser(ctx.db, { role: "viewer" });
    other = await addUser(ctx.db, { role: "viewer" });
    ownerAuth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
    otherAuth = { authorization: `Bearer ${await createAccessToken(other.id, other.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(machines).values({
      id: crypto.randomUUID(),
      name: "dev-mac (Darwin)",
      collectorTokenHash: "tok-git-mac",
      userId: owner.id,
      lastHeartbeat: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearDeviceReportsForTests();
  });

  it("GET /api/documents/proxy-fetch blocks private/loopback/credentials/non-http URLs", async () => {
    for (const bad of [
      "file:///etc/passwd",
      "http://user:pass@example.com/",
      "http://127.0.0.1:8000/secret",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:127.0.0.1]/admin",
    ]) {
      const r = await ctx.app.request(`/api/documents/proxy-fetch?url=${encodeURIComponent(bad)}`, { headers: ownerAuth });
      expect([400, 403]).toContain(r.status);
    }
  });

  it("preview session fetches from device localhost with sandbox CSP and rejects unknown tokens", async () => {
    recordOwner(["tok-git-mac", "dev-mac (Darwin)"], owner.id);
    setDeviceCapabilities(["tok-git-mac", "dev-mac (Darwin)"], { environment: { features: ["preview"] } });
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({
      ok: true,
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body_b64: Buffer.from('<html><a href="/about">About</a></html>').toString("base64"),
    });

    const create = await ctx.app.request("/api/preview/session", json({ device_id: "tok-git-mac", port: 3000 }, ownerAuth));
    expect(create.status).toBe(200);
    const { token, url } = (await create.json()) as { token: string; url: string };
    expect(url).toBe(`/api/preview/t/${token}/`);

    const page = await ctx.app.request(url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    expect(await page.text()).toContain(`/api/preview/t/${token}/about`);

    // Unknown token -> 410 expired; malformed token -> 404
    expect((await ctx.app.request("/api/preview/t/unknown_valid_token_123456/")).status).toBe(410);
    expect((await ctx.app.request("/api/preview/t/bad!tok/")).status).toBe(404);
  });

  it("terminal enforces feature version, owner-only input, close cleanup, and rejects odd IDs", async () => {
    // Old daemon without terminal feature -> 400
    const oldRes = await ctx.app.request("/api/terminal/open", json({ device_id: "tok-git-mac", cwd: "/work" }, ownerAuth));
    expect(oldRes.status).toBe(400);

    recordOwner(["tok-git-mac", "dev-mac (Darwin)"], owner.id);
    setDeviceCapabilities(["tok-git-mac", "dev-mac (Darwin)"], { environment: { features: ["terminal"] } });
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ ok: true });
    vi.spyOn(wsManager, "sendJson").mockResolvedValue(true);

    const openRes = await ctx.app.request("/api/terminal/open", json({ device_id: "tok-git-mac", cwd: "/work" }, ownerAuth));
    expect(openRes.status).toBe(200);
    const { term_id } = (await openRes.json()) as { term_id: string };

    // Other user cannot type into owner's terminal
    const hijack = await ctx.app.request(`/api/terminal/${term_id}/input`, json({ data: "whoami\n" }, otherAuth));
    expect([403, 404]).toContain(hijack.status);

    // Owner can type and close
    expect((await ctx.app.request(`/api/terminal/${term_id}/input`, json({ data: "ls\n" }, ownerAuth))).status).toBe(200);
    expect((await ctx.app.request(`/api/terminal/${term_id}/close`, { method: "POST", headers: ownerAuth })).status).toBe(200);

    // Closed terminal is gone; odd IDs rejected
    expect((await ctx.app.request(`/api/terminal/${term_id}/input`, json({ data: "x" }, ownerAuth))).status).toBe(404);
    expect((await ctx.app.request("/api/terminal/bad!id/input", json({ data: "x" }, ownerAuth))).status).toBe(400);
  });

  it("git review enforces device ownership, checkpoint ref validation, PR merge method, and handoff", async () => {
    recordOwner(["tok-git-mac", "dev-mac (Darwin)"], owner.id);
    setDeviceCapabilities(["tok-git-mac", "dev-mac (Darwin)"], { environment: { features: ["git_review"] } });
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({
      ok: true,
      branch: "main",
      files: [{ path: "a.ts", additions: 1, deletions: 0, hunks: [] }],
    });

    // Owned device succeeds; other user rejected
    const okDiff = await ctx.app.request("/api/git/diff", json({ device_id: "tok-git-mac", cwd: "/work" }, ownerAuth));
    expect(okDiff.status).toBe(200);

    const unowned = await ctx.app.request("/api/git/diff", json({ device_id: "tok-git-mac", cwd: "/work" }, otherAuth));
    expect([403, 404]).toContain(unowned.status);

    // Non-checkpoint ref rejected
    const badCkpt = await ctx.app.request(
      "/api/git/checkpoint/restore",
      json({ device_id: "tok-git-mac", cwd: "/work", target_ref: "refs/heads/main" }, ownerAuth),
    );
    expect(badCkpt.status).toBe(400);

    // PR merge coerces odd/injection methods safely to --rebase
    let seenCmd = "";
    vi.spyOn(wsManager, "sendTask").mockImplementation(async (_dev, task) => {
      const p = ((task as Record<string, unknown>).payload ?? {}) as Record<string, unknown>;
      seenCmd = String(p.command ?? "");
      return true;
    });
    vi.spyOn(wsManager, "subscribeTask").mockResolvedValue({
      get: async () => ({ type: "task_finished", result: { status: "succeeded", stdout: "merged", exit_code: 0 } }),
      push: () => {},
      close: () => {},
    } as unknown as Awaited<ReturnType<typeof wsManager.subscribeTask>>);
    vi.spyOn(wsManager, "unsubscribeTask").mockResolvedValue();

    const safeMerge = await ctx.app.request(
      "/api/git/pr/merge",
      json({ device_id: "tok-git-mac", cwd: "/work", number: 12, method: "squash; rm -rf /", delete_branch: false }, ownerAuth),
    );
    expect(safeMerge.status).toBe(200);
    expect(await safeMerge.json()).toMatchObject({ ok: true, method: "rebase" });
    expect(seenCmd).toContain("pr merge 12 --rebase");
    expect(seenCmd).not.toContain("rm -rf");

    // Cross-agent handoff creates linked conversation and rejects invalid target mode
    const convId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: owner.id,
      title: "原对话",
      deviceId: "tok-git-mac",
      cwd: "/work",
      config: { execution_mode: "claude" },
      turns: [
        { role: "user", content: "分析性能问题" },
        { role: "assistant", content: "已定位慢查询" },
      ],
    });
    const badHandoff = await ctx.app.request(
      `/api/ask/conversations/${convId}/handoff`,
      json({ target_execution_mode: "invalid_agent" }, ownerAuth),
    );
    expect([400, 422]).toContain(badHandoff.status);

    const okHandoff = await ctx.app.request(
      `/api/ask/conversations/${convId}/handoff`,
      json({ target_execution_mode: "codex" }, ownerAuth),
    );
    expect(okHandoff.status).toBe(200);
    const hBody = (await okHandoff.json()) as { conversation?: { id: string }; id?: string; handoff_prompt: string };
    expect(hBody.conversation?.id || hBody.id).toBeTruthy();
    expect(hBody.handoff_prompt).toContain("分析性能问题");
  });
});
