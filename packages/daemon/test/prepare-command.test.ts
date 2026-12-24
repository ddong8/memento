import { describe, expect, it } from "vitest";

import {
  extractMarkedPath,
  parseShellExports,
  prepareCommand,
  prependPathDirs,
  resolveWindowsNativeCodexBinary,
  withAgySilentEnv,
  withExeDirOnPath,
} from "../src/exec-env.js";
import { resolveCodexBinary } from "../src/task-runner/agent-launch.js";

describe("prepareCommand", () => {
  it("runs the executable directly off Windows", async () => {
    expect(await prepareCommand("/usr/local/bin/codex", ["exec", "-p", "hello"], { isWindows: false })).toEqual({
      executable: "/usr/local/bin/codex",
      args: ["exec", "-p", "hello"],
    });
  });

  it("runs a Windows .exe with spaces in its path directly", async () => {
    const res = await prepareCommand("C:\\Program Files\\OpenAI\\codex.exe", ["exec", "-m", "gpt-4o"], { isWindows: true });
    expect(res).toEqual({ executable: "C:\\Program Files\\OpenAI\\codex.exe", args: ["exec", "-m", "gpt-4o"] });
  });

  it("resolves an npm batch wrapper to node and its script", async () => {
    const npmCmd = `@ECHO off
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;
    const res = await prepareCommand("C:\\Program Files\\nodejs\\codex.cmd", ["exec", "--skip-git-repo-check", "hello"], {
      isWindows: true,
      readText: async () => npmCmd,
      exists: (p) => !p.toLowerCase().endsWith("codex.exe"),
    });
    expect(res.executable).toContain("node.exe");
    expect(res.args[0]).toContain("node_modules\\@openai\\codex\\bin\\codex.js");
    expect(res.args.slice(1)).toEqual(["exec", "--skip-git-repo-check", "hello"]);
  });

  it("resolves Windows @openai/codex wrapper directly to native codex.exe to prevent console-flashing grandchild spawns", async () => {
    const npmCmd = `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
    const nestedExe =
      "C:\\Users\\Admin\\AppData\\Roaming\\nvm\\v22.18.0\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe";
    const res = await prepareCommand("C:\\Users\\Admin\\AppData\\Roaming\\nvm\\v22.18.0\\codex.cmd", ["app-server"], {
      isWindows: true,
      arch: "x64",
      readText: async () => npmCmd,
      exists: (p) =>
        p.endsWith("codex.cmd") ||
        p.endsWith("codex.js") ||
        p.toLowerCase() === nestedExe.toLowerCase(),
    });
    expect(res).toEqual({ executable: nestedExe, args: ["app-server"] });

    // Also resolves hoisted sibling @openai/codex-win32-arm64 directly from codex.js
    const hoistedArm64 = "C:\\npm\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\bin\\codex.exe";
    expect(
      resolveWindowsNativeCodexBinary("C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js", {
        arch: "arm64",
        exists: (p) => p.toLowerCase() === hoistedArm64.toLowerCase(),
      }),
    ).toBe(hoistedArm64);

    // Also resolves %~dp0 without trailing backslash and prepareCodexAgentLaunch's resolveCodexBinary helper
    const noSlashCmd = `@ECHO off\r\n"%_prog%" "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
    expect(
      await resolveCodexBinary("C:\\Users\\Admin\\AppData\\Roaming\\nvm\\v22.18.0\\codex.cmd", {
        isWindows: true,
        arch: "x64",
        readText: async () => noSlashCmd,
        exists: (p) =>
          p.endsWith("codex.cmd") ||
          p.endsWith("codex.js") ||
          p.toLowerCase() === nestedExe.toLowerCase(),
      }),
    ).toBe(nestedExe);

    // Non-Windows keeps the original binary path untouched
    expect(await resolveCodexBinary("/opt/homebrew/bin/codex", { isWindows: false })).toBe("/opt/homebrew/bin/codex");
  });

  it("withAgySilentEnv injects AGY_CLI_DISABLE_AUTO_UPDATE=1 without mutating caller env", () => {
    const base: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
    const next = withAgySilentEnv(base);
    expect(next.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
    expect(next.PATH).toBe("C:\\Windows");
    expect(base.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
  });

  it("resolves a python batch wrapper to python and its script", async () => {
    const res = await prepareCommand("C:\\Users\\admin\\AppData\\Local\\agy\\bin\\agy.cmd", ["-p", "fix bug"], {
      isWindows: true,
      readText: async () => '@echo off\r\npython "C:\\Users\\admin\\AppData\\Local\\agy\\bin\\agy_cli.py" %*\r\n',
      exists: () => true,
      python: "python",
    });
    expect(res).toEqual({ executable: "python", args: ["C:\\Users\\admin\\AppData\\Local\\agy\\bin\\agy_cli.py", "-p", "fix bug"] });
  });

  it("runs any other batch file through COMSPEC /d /c call", async () => {
    const res = await prepareCommand("C:\\Program Files\\Some Vendor\\custom_tool.bat", ["--flag", "value with spaces"], {
      isWindows: true,
      comSpec: "C:\\Windows\\system32\\cmd.exe",
      readText: async () => "@echo custom batch script",
      exists: () => true,
    });
    expect(res).toEqual({
      executable: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/c", "call", "C:\\Program Files\\Some Vendor\\custom_tool.bat", "--flag", "value with spaces"],
    });
  });

  it("wraps a .mjs or .js file directly with node on Windows", async () => {
    const res = await prepareCommand("C:\\Users\\admin\\.workbuddy\\bin\\workbuddy_cli.mjs", ["-p", "hello"], {
      isWindows: true,
    });
    expect(res).toEqual({
      executable: "node",
      args: ["C:\\Users\\admin\\.workbuddy\\bin\\workbuddy_cli.mjs", "-p", "hello"],
    });
  });

  it("wraps a .py file directly with python on Windows", async () => {
    const res = await prepareCommand("C:\\Users\\admin\\.gemini\\antigravity\\bin\\agy_cli.py", ["-p", "task"], {
      isWindows: true,
      python: "C:\\Python312\\python.exe",
    });
    expect(res).toEqual({
      executable: "C:\\Python312\\python.exe",
      args: ["C:\\Users\\admin\\.gemini\\antigravity\\bin\\agy_cli.py", "-p", "task"],
    });
  });

  it("wraps a .ps1 script via powershell.exe with ExecutionPolicy Bypass on Windows", async () => {
    const res = await prepareCommand("C:\\Users\\admin\\AppData\\Roaming\\npm\\claude.ps1", ["-p", "hi"], {
      isWindows: true,
    });
    expect(res).toEqual({
      executable: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", "C:\\Users\\admin\\AppData\\Roaming\\npm\\claude.ps1", "-p", "hi"],
    });
  });

  it("unwraps npm .cmd shims targeting .mjs and .cjs scripts", async () => {
    const mjsCmd = `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\tool\\cli.mjs" %*\r\n`;
    const cjsCmd = `@ECHO off\r\n"%_prog%" "%~dp0\\node_modules\\tool\\cli.cjs" %*\r\n`;
    const r1 = await prepareCommand("C:\\npm\\tool.cmd", ["--version"], {
      isWindows: true,
      readText: async () => mjsCmd,
      exists: (p) => p.endsWith("tool.cmd") || p.endsWith("cli.mjs"),
    });
    expect(r1).toEqual({ executable: "node", args: ["C:\\npm\\node_modules\\tool\\cli.mjs", "--version"] });

    const r2 = await prepareCommand("C:\\npm\\tool2.cmd", ["run"], {
      isWindows: true,
      readText: async () => cjsCmd,
      exists: (p) => p.endsWith("tool2.cmd") || p.endsWith("cli.cjs"),
    });
    expect(r2).toEqual({ executable: "node", args: ["C:\\npm\\node_modules\\tool\\cli.cjs", "run"] });
  });
});

describe("PATH priority and boundary extraction", () => {
  it("preserves priority order when prepending directories instead of reversing them", () => {
    const result = prependPathDirs(["/usr/bin", "/bin"], ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]);
    expect(result).toEqual(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]);

    const winResult = prependPathDirs(
      ["C:\\Windows\\System32", "c:\\users\\alice\\appdata\\roaming\\npm"],
      ["D:\\npm-global", "C:\\Users\\Alice\\AppData\\Roaming\\npm", "C:\\Users\\Alice\\AppData\\Local\\pnpm"],
      { caseInsensitive: true },
    );
    expect(winResult).toEqual([
      "D:\\npm-global",
      "C:\\Users\\Alice\\AppData\\Local\\pnpm",
      "C:\\Windows\\System32",
      "c:\\users\\alice\\appdata\\roaming\\npm",
    ]);
  });

  it("extracts PATH between boundary markers despite noisy shell startup banners", () => {
    const noisy = "Welcome to zsh!\nconda initialized\n__MEMENTO_PATH_START__/opt/homebrew/bin:/usr/local/bin:/usr/bin__MEMENTO_PATH_END__\nbye\n";
    expect(extractMarkedPath(noisy)).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin");
    expect(extractMarkedPath("no markers here")).toBeUndefined();
  });

  it("deduplicates PATH case-insensitively in withExeDirOnPath on Windows", () => {
    const env: NodeJS.ProcessEnv = { Path: "c:\\program files\\nodejs;C:\\Windows\\System32" };
    withExeDirOnPath(env, "C:\\Program Files\\nodejs\\codex.cmd", { platform: "win32", isDir: () => true });
    expect(env.Path).toBe("c:\\program files\\nodejs;C:\\Windows\\System32");

    const env2: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    withExeDirOnPath(env2, "D:\\npm-global\\claude.cmd", { platform: "win32", isDir: () => true });
    expect(env2.Path).toBe("D:\\npm-global;C:\\Windows\\System32");
  });
});

it("reads the API keys agents need from shell rc files", () => {
  const rc = `# comment
export OPENAI_API_KEY="sk-one"
ANTHROPIC_API_KEY='sk-two'; echo hi
export PATH=/usr/bin
export OPENAI_API_KEY=sk-later
`;
  expect(parseShellExports(rc)).toEqual({ OPENAI_API_KEY: "sk-one", ANTHROPIC_API_KEY: "sk-two" });
});
