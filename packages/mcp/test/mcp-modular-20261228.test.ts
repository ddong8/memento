import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import * as mcpIndex from "../src/index.js";
import { RemoteClient } from "../src/remote.js";
import * as serverFacade from "../src/server.js";
import type { CreateServerOptions, ToolsetName } from "../src/server.js";
import {
  bestSkill,
  blueprintSection,
  businessSection,
  isCodeBlueprintPath,
  todoLine,
} from "../src/server/formatters.js";
import { isNoise, opening, resolveDevice, safeDecode } from "../src/server/shared.js";
import { extractWorktree, taskReport } from "../src/server/tasks-tools.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const mcpRoot = resolve(testDir, "..");
const serverFilePath = join(mcpRoot, "src", "server.ts");
const serverModulesDir = join(mcpRoot, "src", "server");

const EXPECTED_SUBMODULES = [
  "shared.ts",
  "formatters.ts",
  "memory-tools.ts",
  "projects-tools.ts",
  "tasks-tools.ts",
  "resources.ts",
] as const;

describe("Round 13 MCP server modularization guard", () => {
  it("keeps packages/mcp/src/server.ts slim (< 950 lines) with cohesive, cycle-free submodules", () => {
    const serverSource = readFileSync(serverFilePath, "utf8");
    const serverLines = serverSource.split("\n").length;

    expect(serverLines).toBeLessThan(950);
    expect(serverLines).toBeGreaterThan(100);

    // Every expected submodule exists, is substantive, and stays compact
    for (const file of EXPECTED_SUBMODULES) {
      const abs = join(serverModulesDir, file);
      expect(existsSync(abs), `missing submodule src/server/${file}`).toBe(true);
      const lines = readFileSync(abs, "utf8").split("\n").length;
      expect(lines, `submodule src/server/${file} should be substantive`).toBeGreaterThan(50);
      expect(lines, `submodule src/server/${file} should stay < 950 lines`).toBeLessThan(950);
    }

    // Build internal import graph for src/server/*.ts and assert zero back-imports and zero cycles
    const tsFiles = readdirSync(serverModulesDir).filter((f) => f.endsWith(".ts"));
    const graph = new Map<string, string[]>();
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

    for (const file of tsFiles) {
      const content = readFileSync(join(serverModulesDir, file), "utf8");
      const deps: string[] = [];
      for (const match of content.matchAll(importRe)) {
        const spec = match[1]!;
        expect(spec, `src/server/${file} must not import ../server.js`).not.toMatch(/^\.\.\/server(?:\.js)?$/);
        if (spec.startsWith("./")) {
          const target = spec.slice(2).replace(/\.js$/, ".ts");
          deps.push(target);
        }
      }
      graph.set(file, deps);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const assertAcyclic = (node: string, chain: string[]) => {
      if (visiting.has(node)) {
        throw new Error(`Circular dependency detected: ${[...chain, node].join(" -> ")}`);
      }
      if (visited.has(node)) return;
      visiting.add(node);
      for (const next of graph.get(node) ?? []) {
        assertAcyclic(next, [...chain, node]);
      }
      visiting.delete(node);
      visited.add(node);
    };
    for (const file of tsFiles) assertAcyclic(file, []);

    // Preserve BUSINESS_BLUEPRINT.md non-comment anchors on packages/mcp/src/server.ts
    const codeLines = serverSource
      .split("\n")
      .filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l))
      .join("\n");
    expect(codeLines).toContain('"device_logs"');
    expect(codeLines).toContain("isError: true");
    expect(codeLines).toContain("isCodeBlueprintPath");
    expect(codeLines).toContain("businessSection");
    expect(codeLines).toContain("export function createServer(");
  });

  it("preserves every original runtime and type export on server.ts and index.ts", () => {
    const expectedRuntimeExports: Array<keyof typeof serverFacade> = [
      "ALL_TOOLSETS",
      "bestSkill",
      "blueprintSection",
      "buildInstructions",
      "businessSection",
      "createServer",
      "dailySummary",
      "INSTRUCTIONS",
      "isCodeBlueprintPath",
      "isValidIsoDate",
      "projectContext",
      "resolveEnabledToolsets",
      "todoLine",
      "TOOL_GROUPS",
    ];

    for (const exportName of expectedRuntimeExports) {
      expect(serverFacade[exportName], `server.ts missing export ${exportName}`).toBeDefined();
      expect(mcpIndex[exportName], `index.ts missing export ${exportName}`).toBe(serverFacade[exportName]);
    }

    expect(typeof serverFacade.createServer).toBe("function");
    expect(typeof serverFacade.INSTRUCTIONS).toBe("string");
    expect(serverFacade.isCodeBlueprintPath).toBe(isCodeBlueprintPath);
    expect(serverFacade.blueprintSection).toBe(blueprintSection);
    expect(serverFacade.businessSection).toBe(businessSection);
    expect(serverFacade.todoLine).toBe(todoLine);
    expect(serverFacade.bestSkill).toBe(bestSkill);

    // Compile-time verification for re-exported TypeScript types
    const typeCheck: { opts?: CreateServerOptions; group?: ToolsetName } = {
      opts: { toolsets: ["memory"] },
      group: "memory",
    };
    expect(typeCheck.group).toBe("memory");
  });

  it("keeps extracted pure helpers and device/task formatters behaviorally intact", async () => {
    expect(opening("line1\nline2\nline3", 12)).toBe("line1\nline2");
    expect(opening("abcdefghij", 4)).toBe("abcd");
    expect(safeDecode("a%20b")).toBe("a b");
    expect(safeDecode("%E0%A4%A")).toBe("%E0%A4%A");
    expect(isNoise("conv/foo.meta.json")).toBe(true);
    expect(isNoise("conv/foo.resolved")).toBe(true);
    expect(isNoise("conv/foo.jsonl")).toBe(false);

    expect(isCodeBlueprintPath("CODE_BLUEPRINT.md")).toBe(true);
    expect(isCodeBlueprintPath("repo/PROJECT_BLUEPRINT.md")).toBe(true);
    expect(isCodeBlueprintPath("repo/README.md")).toBe(false);
    expect(todoLine({ id: "12345678-abcd", title: "Verify modular split", due: "2026-12-28", project: "memento" })).toBe(
      "- [12345678] Verify modular split (due 2026-12-28, memento)",
    );

    // extractWorktree supports both top-level worktree and event-sourced worktree
    expect(extractWorktree({ worktree: { branch: "feat/a", path: "/tmp/a" } })).toEqual({ branch: "feat/a", path: "/tmp/a" });
    expect(
      extractWorktree({
        events: [{ kind: "worktree", branch: "feat/b", path: "/tmp/b" }],
      }),
    ).toEqual({ branch: "feat/b", path: "/tmp/b" });
    expect(extractWorktree({ events: [] })).toBeNull();

    const report = taskReport({
      id: "t-42",
      status: "failed",
      exit_code: 1,
      action: "agent",
      payload: { binary: "codex", model: "gpt-5" },
      failure_category: "runtime_error",
      error: "boom",
      stderr: "stack trace",
      stdout: "partial out",
      events: [],
    });
    expect(report).toContain("Task t-42 on codex (gpt-5): failed (exit 1)");
    expect(report).toContain("Failure category: runtime_error");
    expect(report).toContain("Stderr (last part):\nstack trace");

    // resolveDevice ignores archived devices, resolves unique prefix, prefers exact match, rejects ambiguity
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/token-exchange") return Response.json({ access_token: "a.b.c" });
      if (url.pathname === "/api/devices") {
        return Response.json([
          { id: "1", device_id: "d-1", name: "mac", online: true },
          { id: "2", device_id: "d-2", name: "mac-studio", online: true },
          { id: "3", device_id: "d-3", name: "win-old", online: false, is_archived: true },
          { id: "4", device_id: "d-4", name: "vps-a", online: true },
          { id: "5", device_id: "d-5", name: "vps-b", online: true },
        ]);
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const remote = new RemoteClient("http://m", "ct-1", undefined, fakeFetch);

    expect((await resolveDevice(remote, "mac")).device_id).toBe("d-1");
    expect((await resolveDevice(remote, "mac-s")).device_id).toBe("d-2");
    await expect(resolveDevice(remote, "vps")).rejects.toThrow(/be more specific/);
    await expect(resolveDevice(remote, "win-old")).rejects.toThrow(/No device matches/);
  });

  it("registers all 28 tools and all 6 resources (3 static + 3 templates) cleanly after modular split", async () => {
    const fakeFetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    const server = serverFacade.createServer(new RemoteClient("http://m", "ct-1", undefined, fakeFetch));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "modular-test", version: "1.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);

    const toolNames = (await client.listTools()).tools.map((t) => t.name).sort();
    const expectedTools = serverFacade.ALL_TOOLSETS.flatMap((g) => [...serverFacade.TOOL_GROUPS[g]]).sort();
    expect(toolNames).toEqual(expectedTools);
    expect(toolNames).toHaveLength(28);

    const staticResources = (await client.listResources()).resources.map((r) => r.uri).sort();
    expect(staticResources).toEqual(["memory://core", "memory://projects", "memory://resonance"]);

    const templates = (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate).sort();
    expect(templates).toEqual(["memory://daily/{date}", "memory://identity/{tool}", "memory://projects/{name}"]);
  });
});
