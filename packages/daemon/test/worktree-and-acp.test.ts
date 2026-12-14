import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { acpAgent, allAcpAgents, normalizeCustomAcpAgents } from "../src/acp-runner/protocol.js";
import { readWorktreeRepoConfig, TaskWorktree } from "../src/worktree.js";

const dirs: string[] = [];

async function makeTempGitRepo(): Promise<{ repo: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), "memento-wt-test-"));
  dirs.push(base);
  const repo = join(base, "demo-repo");
  const home = join(base, "home");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@memento.local"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Memento Test"], { cwd: repo });
  await writeFile(join(repo, "README.md"), "# Demo\n", "utf8");
  await writeFile(join(repo, ".gitignore"), ".env.local\nsetup.marker\n", "utf8");
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\n../escape.txt\n", "utf8");
  await writeFile(
    join(repo, ".memento.json"),
    JSON.stringify({
      scripts: [{ name: "Setup", command: "echo ready > setup.marker", runOnWorktreeCreate: true }],
    }),
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  // Untracked gitignored secret file that should be copied into new worktrees
  await writeFile(join(repo, ".env.local"), "API_SECRET=local-ok\n", "utf8");
  return { repo, home };
}

afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Conversation-persistent Worktree & Custom ACP Registry", () => {
  it("reads .worktreeinclude and .memento.json setup scripts safely", async () => {
    const { repo } = await makeTempGitRepo();
    const cfg = await readWorktreeRepoConfig(repo);
    expect(cfg.includes).toEqual([".env.local"]);
    expect(cfg.setupCommand).toBe("echo ready > setup.marker");
  });

  it("creates, copies includes, runs setup, reuses across turns, and merges back with cleanup", async () => {
    const { repo, home } = await makeTempGitRepo();
    const convId = "11112222-3333-4444-5555-666677778888";

    // Turn 1: creates conversation worktree, copies .env.local, runs setup script
    const first = await TaskWorktree.ensureForConversation(repo, {
      taskId: "task-1",
      conversationId: convId,
      home,
    });
    expect(first.tree).not.toBeNull();
    expect(first.reused).toBe(false);
    expect(first.tree!.persistent).toBe(true);
    expect(first.tree!.branch).toBe("memento/conv-11112222");
    expect(first.copiedFiles).toEqual([".env.local"]);
    expect(first.setup?.ran).toBe(true);
    expect(first.setup?.ok).toBe(true);
    expect(await readFile(join(first.tree!.path, ".env.local"), "utf8")).toBe("API_SECRET=local-ok\n");
    expect((await readFile(join(first.tree!.path, "setup.marker"), "utf8")).trim()).toBe("ready");

    // Finishing with 0 edits keeps persistent worktree alive for next turn
    const fin1 = await first.tree!.finish();
    expect(fin1.status).toBe("kept");
    expect(existsSync(first.tree!.path)).toBe(true);

    // Turn 2: reuses exact same worktree without re-running setup
    const second = await TaskWorktree.ensureForConversation(repo, {
      taskId: "task-2",
      conversationId: convId,
      worktreePath: first.tree!.path,
      worktreeBranch: first.tree!.branch,
      home,
    });
    expect(second.reused).toBe(true);
    expect(second.tree!.path).toBe(first.tree!.path);
    expect(second.setup).toBeUndefined();

    // Commit a change inside the worktree and inspect status
    await writeFile(join(second.tree!.path, "feature.txt"), "hello from worktree\n", "utf8");
    execFileSync("git", ["add", "feature.txt"], { cwd: second.tree!.path });
    execFileSync("git", ["commit", "-m", "feat: add feature"], { cwd: second.tree!.path });

    const st = await TaskWorktree.status(second.tree!.path);
    expect(st.ok).toBe(true);
    expect(st.exists).toBe(true);
    expect(st.ahead).toBe(1);
    expect(st.dirty_count).toBe(0);

    // Merge back into main via squash & cleanup
    const merged = await TaskWorktree.mergeBack({
      repoRoot: repo,
      worktreePath: second.tree!.path,
      branch: second.tree!.branch,
      strategy: "squash",
      message: "feat: merge worktree change",
      cleanup: true,
    });
    expect(merged.ok).toBe(true);
    expect(merged.cleaned).toBe(true);
    expect(existsSync(second.tree!.path)).toBe(false);
    expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("hello from worktree\n");

    // Isolated per-task worktrees (omitting conversationId) let parallel sub-agents run on the same repo simultaneously
    const isoA = await TaskWorktree.ensureForConversation(repo, { taskId: "subtask-aaaa1111", home });
    const isoB = await TaskWorktree.ensureForConversation(repo, { taskId: "subtask-bbbb2222", home });
    expect(isoA.tree).not.toBeNull();
    expect(isoB.tree).not.toBeNull();
    expect(isoA.tree!.path).not.toBe(isoB.tree!.path);
    expect(isoA.tree!.branch).not.toBe(isoB.tree!.branch);
    await TaskWorktree.cleanup({ repoRoot: isoA.tree!.repoRoot, worktreePath: isoA.tree!.path, branch: isoA.tree!.branch, deleteBranch: true });
    await TaskWorktree.cleanup({ repoRoot: isoB.tree!.repoRoot, worktreePath: isoB.tree!.path, branch: isoB.tree!.branch, deleteBranch: true });
  });

  it("normalizes and merges custom ACP agents while rejecting reserved/invalid ids", () => {
    const custom = normalizeCustomAcpAgents([
      { id: "grok-build", label: "Grok Build", bins: ["grok-build"], args: ["acp"] },
      { id: "claude", label: "Shadow Reserved", bins: ["evil"] },
      { id: "../bad", label: "Bad", bins: ["bad"] },
      { id: "empty-bins", label: "Empty", bins: [] },
    ]);
    expect(custom).toEqual([{ id: "grok-build", label: "Grok Build", bins: ["grok-build"], args: ["acp"] }]);
    const merged = allAcpAgents(custom);
    expect(merged.some((a) => a.id === "opencode")).toBe(true);
    expect(acpAgent("grok-build", custom)?.label).toBe("Grok Build");
  });
});
