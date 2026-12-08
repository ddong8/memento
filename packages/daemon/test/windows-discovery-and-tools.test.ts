import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  decodeClaudeDir,
  discoverCodex,
  discoverLocalWorkspace,
  extractVscWorkspaces,
} from "../src/discovery.js";
import {
  executionEnvironment,
  findExecutable,
  parseWindowsRegistryPath,
  resetExecutionEnvironmentCache,
  windowsExtraPathDirs,
} from "../src/exec-env.js";
import { probeWorkbuddyQuota } from "../src/quotas.js";
import { workbuddyAuthDir } from "../src/workbuddy.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetExecutionEnvironmentCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Windows PATH & tool detection hardening", () => {
  it("parses Windows registry Path entries and expands %VAR% placeholders", () => {
    const stdout = [
      "",
      "HKEY_CURRENT_USER\\Environment",
      "    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;%LOCALAPPDATA%\\pnpm;D:\\Tools\\bin",
      "",
    ].join("\r\n");
    const dirs = parseWindowsRegistryPath(stdout, {
      USERPROFILE: "C:\\Users\\Alice",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    });
    expect(dirs).toEqual([
      "C:\\Users\\Alice\\.local\\bin",
      "C:\\Users\\Alice\\AppData\\Local\\pnpm",
      "D:\\Tools\\bin",
    ]);
  });

  it("discovers npmrc custom prefix, pnpm, bun, scoop, nvm, fnm, Cursor, OpenCode and Claude VS Code native dirs on Windows", () => {
    const home = "C:\\Users\\Alice";
    const existingDirs = new Set(
      [
        "D:\\npm-global",
        "C:\\Users\\Alice\\AppData\\Roaming\\npm",
        "C:\\Users\\Alice\\AppData\\Local\\pnpm",
        "C:\\Users\\Alice\\.bun\\bin",
        "C:\\Users\\Alice\\scoop\\shims",
        "C:\\Users\\Alice\\AppData\\Roaming\\nvm\\v22.12.0",
        "C:\\Users\\Alice\\AppData\\Roaming\\fnm\\node-versions\\v22.11.0\\installation",
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin",
        "C:\\Users\\Alice\\.opencode\\bin",
        "C:\\Users\\Alice\\.vscode\\extensions\\anthropic.claude-code-2.1.5\\resources\\native-binary",
      ].map((d) => d.toLowerCase()),
    );

    const dirs = windowsExtraPathDirs(
      home,
      {
        LOCALAPPDATA: `${home}\\AppData\\Local`,
        APPDATA: `${home}\\AppData\\Roaming`,
      },
      {
        isDir: (p) => existingDirs.has(p.toLowerCase()),
        readdir: (p) => {
          const low = p.toLowerCase();
          if (low === `${home}\\appdata\\roaming\\nvm`.toLowerCase()) return ["v22.12.0"];
          if (low === `${home}\\appdata\\roaming\\fnm\\node-versions`.toLowerCase()) return ["v22.11.0"];
          if (low === `${home}\\.vscode\\extensions`.toLowerCase()) return ["anthropic.claude-code-2.1.5", "ms-python.python"];
          return [];
        },
        readFileText: (p) => (p.toLowerCase() === `${home}\\.npmrc`.toLowerCase() ? 'prefix="D:/npm-global"\n' : undefined),
      },
    );

    expect(dirs).toEqual(
      expect.arrayContaining([
        "D:\\npm-global",
        "C:\\Users\\Alice\\AppData\\Local\\pnpm",
        "C:\\Users\\Alice\\.bun\\bin",
        "C:\\Users\\Alice\\scoop\\shims",
        "C:\\Users\\Alice\\AppData\\Roaming\\nvm\\v22.12.0",
        "C:\\Users\\Alice\\AppData\\Roaming\\fnm\\node-versions\\v22.11.0\\installation",
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin",
        "C:\\Users\\Alice\\.opencode\\bin",
        "C:\\Users\\Alice\\.vscode\\extensions\\anthropic.claude-code-2.1.5\\resources\\native-binary",
      ]),
    );
  });

  it("finds a newly created binary via extraDirs even after executionEnvironment cache was warmed", async () => {
    await executionEnvironment();
    const lateDir = makeTemp("memento-late-bin-");
    const toolFile = join(lateDir, "workbuddy_cli.mjs");
    writeFileSync(toolFile, "#!/usr/bin/env node\n", "utf8");
    const found = await findExecutable(["workbuddy_cli.mjs"], undefined, undefined, [lateDir]);
    expect(found).toBe(toolFile);
  });
});

describe("Windows & standalone project directory discovery", () => {
  it("decodes Windows Claude project folder names to the leaf project name instead of the whole hyphenated path", () => {
    const [name, decoded] = decodeClaudeDir("C--Users-alice-dev-myapp");
    expect(name).toBe("myapp");
    expect(decoded).toBe("C:/Users/alice/dev/myapp");
  });

  it("discovers Codex CLI projects from ~/.codex/sessions rollout jsonl even without .codex-global-state.json", async () => {
    const home = makeTemp("memento-codex-cli-");
    const sessionDir = join(home, ".codex", "sessions", "2026", "12", "08");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "rollout-2026-12-08T10-00-00.jsonl"),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: "s1", cwd: "C:\\Users\\张三\\Desktop\\我的项目" },
      })}\n`,
      "utf8",
    );

    const discovered = await discoverCodex({ home, platform: "win32" });
    expect(discovered).not.toBeNull();
    expect(discovered!.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "我的项目", path: "C:/Users/张三/Desktop/我的项目" }),
      ]),
    );
  });

  it("discovers local Git repositories under standard workspace folders including Chinese and spaced names", async () => {
    const home = makeTemp("memento-local-ws-");
    const repo1 = join(home, "dev", "my app");
    const repo2 = join(home, "Desktop", "前端项目");
    const ignored = join(home, "dev", "node_modules", "ignored-pkg");
    mkdirSync(join(repo1, ".git"), { recursive: true });
    mkdirSync(join(repo2, ".git"), { recursive: true });
    mkdirSync(join(ignored, ".git"), { recursive: true });

    const discovered = await discoverLocalWorkspace({ home, platform: process.platform, scanSystemDrives: false });
    expect(discovered).not.toBeNull();
    expect(discovered!.id).toBe("workspace");
    expect(discovered!.projects.map((p) => p.name)).toEqual(expect.arrayContaining(["my app", "前端项目"]));
    expect(discovered!.projects.map((p) => p.name)).not.toContain("ignored-pkg");
  });

  it("extracts unencoded Unicode and space file:/// workspace paths from VS Code state.vscdb", async () => {
    const root = makeTemp("memento-vsc-");
    const projDir = join(root, "我的 项目");
    const storageDir = join(root, "globalStorage");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(storageDir, { recursive: true });
    const uri = `file://${projDir.startsWith("/") ? "" : "/"}${projDir.replace(/\\/g, "/")}`;
    writeFileSync(join(storageDir, "state.vscdb"), `{"entries":[{"uri":"${uri}"}]}`, "utf8");

    const found = await extractVscWorkspaces(storageDir, process.platform);
    expect(found).toContain(projDir);
  });

  it("detects WorkBuddy 5.8+ desktop login credentials even without a legacy local gateway", async () => {
    const home = makeTemp("memento-wb-58-");
    mkdirSync(join(home, ".workbuddy"), { recursive: true });
    const authDir = workbuddyAuthDir(home);
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "workbuddy-desktop.info"), '{"authenticated":true}', "utf8");

    const quota = await probeWorkbuddyQuota(home);
    expect(quota.available).toBe(true);
    expect(quota.logged_in).toBe(true);
  });
});
