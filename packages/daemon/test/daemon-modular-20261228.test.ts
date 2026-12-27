import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as antigravity from "../src/antigravity.js";
import * as wsClient from "../src/ws-client.js";
import { capabilitiesPayloadSignature, estimateOutboxBytes, parseTaskInputMedia, taskSocketUrl } from "../src/ws-client/protocol.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(__dirname, "..", "src");
const testRoot = __dirname;

const MAX_LINES = 950;

function countLines(filePath: string): number {
  return readFileSync(filePath, "utf8").split(/\r?\n/).length;
}

describe("Round 13 daemon modular decomposition & blueprint guard (2026-12-28)", () => {
  it("keeps ws-client.ts and antigravity.ts strictly below 950 lines", () => {
    const wsLines = countLines(join(srcRoot, "ws-client.ts"));
    const agyLines = countLines(join(srcRoot, "antigravity.ts"));
    expect(wsLines, `ws-client.ts has ${wsLines} lines (limit ${MAX_LINES})`).toBeLessThan(MAX_LINES);
    expect(agyLines, `antigravity.ts has ${agyLines} lines (limit ${MAX_LINES})`).toBeLessThan(MAX_LINES);
  });

  it("has cohesive, cycle-free submodules under src/ws-client/ and src/antigravity/", () => {
    const wsSubmodules = [
      "protocol.ts",
      "transfer.ts",
      "workspace-handlers.ts",
      "git-handlers.ts",
      "session-handlers.ts",
      "telemetry.ts",
    ];
    for (const file of wsSubmodules) {
      const full = join(srcRoot, "ws-client", file);
      expect(existsSync(full), `missing ws-client submodule ${file}`).toBe(true);
      const src = readFileSync(full, "utf8");
      expect(src).not.toMatch(/from\s+["']\.\.\/ws-client(?:\.js)?["']/);
    }

    const agySubmodules = [
      "types.ts",
      "titles.ts",
      "store.ts",
      "background.ts",
      "cli.ts",
      "language-server.ts",
    ];
    for (const file of agySubmodules) {
      const full = join(srcRoot, "antigravity", file);
      expect(existsSync(full), `missing antigravity submodule ${file}`).toBe(true);
      const src = readFileSync(full, "utf8");
      expect(src).not.toMatch(/from\s+["']\.\.\/antigravity(?:\.js)?["']/);
    }
  });

  it("preserves all public exports on ws-client.ts and antigravity.ts", () => {
    const expectedWsExports = ["capabilitiesPayloadSignature", "taskSocketUrl", "WsTaskClient"] as const;
    for (const name of expectedWsExports) {
      expect(wsClient, `ws-client.ts missing export ${name}`).toHaveProperty(name);
    }

    const expectedAgyExports = [
      "getAntigravitySessionInfo",
      "getAntigravityWorkspaces",
      "isJunkAntigravityTitle",
      "extractUserTitleFromText",
      "extractTitleFromTranscript",
      "updateAntigravitySessionTitle",
      "healAntigravitySession",
      "resetHealFailureCache",
      "healAllAntigravitySessions",
      "antigravityCliHasConversation",
      "antigravityDesktopHasConversation",
      "antigravityDesktopStorePresent",
      "selectAntigravityAppDataDir",
      "resolveAntigravityDesktopProjectId",
      "patchTrajectoryMetadataProjectId",
      "bindAntigravitySessionProject",
      "antigravityDesktopTranscriptContext",
      "openBackgroundTasks",
      "openBackgroundTasksFromFile",
      "agyCliOpenBackgroundTasks",
      "AgyCliTranscriptTailer",
      "agyAcpRunner",
      "resetAgyAcpSupportCache",
      "officialAgySupportsAcp",
      "ensureAgyCliInstalled",
      "antigravityExecutable",
      "officialAgyCli",
      "ensureOfficialAgyCli",
      "isAppAuthRejection",
      "WINDOWS_LS_REPORT",
      "parseWindowsLanguageServer",
      "parseNetstatListeningPorts",
      "findAntigravityLanguageServer",
      "refreshAntigravityMcpServers",
      "discoverAntigravityEnv",
    ] as const;
    for (const name of expectedAgyExports) {
      expect(antigravity, `antigravity.ts missing export ${name}`).toHaveProperty(name);
    }
  });

  it("preserves all BUSINESS_BLUEPRINT.md required anchors and forbids banned literals", () => {
    const wsSrc = readFileSync(join(srcRoot, "ws-client.ts"), "utf8");
    const wsRequired = [
      "assertPathAllowed(deviceFilePath(path))",
      '"workspace_exec_cancel"',
      '"workspace_exec_status"',
      "void this.reportQuotas({ force: true, nonBlocking: false });",
      "streamHostDownload(",
      'case "session_rename":',
    ];
    for (const anchor of wsRequired) {
      expect(wsSrc, `ws-client.ts missing blueprint anchor: ${anchor}`).toContain(anchor);
    }

    const agySrc = readFileSync(join(srcRoot, "antigravity.ts"), "utf8");
    expect(agySrc).toContain("if (!ls.csrf) return null;");

    const banned = "lastCreated" + "ProjectId";
    expect(agySrc).not.toContain(banned);
    for (const entry of readdirSync(join(srcRoot, "antigravity"))) {
      if (!entry.endsWith(".ts")) continue;
      const subSrc = readFileSync(join(srcRoot, "antigravity", entry), "utf8");
      expect(subSrc, `antigravity/${entry} must not contain banned token`).not.toContain(banned);
    }
  });

  it("verifies extracted protocol helpers and Windows teardown hardening in antigravity-acp.test.ts", () => {
    expect(taskSocketUrl("https://mem.example.com/", "dev 1")).toBe("wss://mem.example.com/api/tasks/ws/dev%201");
    expect(capabilitiesPayloadSignature({ b: 1, a: 2 })).toBe(capabilitiesPayloadSignature({ a: 2, b: 1 }));
    expect(estimateOutboxBytes({ type: "task_chunk", text: "abc" })).toBeGreaterThan(64);
    expect(parseTaskInputMedia({ task_id: "1", input: "hi" })).toBeUndefined();
    expect(parseTaskInputMedia({ display_text: "shown", images: ["/a.png"] })).toEqual({
      displayText: "shown",
      images: ["/a.png"],
    });

    const acpTestSrc = readFileSync(join(testRoot, "antigravity-acp.test.ts"), "utf8");
    expect(acpTestSrc).toContain("safeCleanupTempDir");
    expect(acpTestSrc).toContain("maxRetries: 15");
    expect(acpTestSrc).toContain("retryDelay: 150");
    expect(acpTestSrc).toContain("ENOTEMPTY");
    expect(acpTestSrc).toContain("EBUSY");
    expect(acpTestSrc).toContain("EPERM");
  });
});
