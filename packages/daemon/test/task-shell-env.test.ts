import { describe, expect, it } from "vitest";

import { shellInvocation, utf8Locale } from "../src/exec-env.js";
import { failureText } from "../src/task-adapters.js";

describe("shellInvocation", () => {
  it("runs Unix commands with zsh or sh -c", () => {
    const s = shellInvocation("echo hi", "darwin");
    expect(s.exe).toMatch(/\/(zsh|sh)$/);
    expect(s.args).toEqual(["-c", "echo hi"]);
    expect(s.verbatim).toBeUndefined();
  });

  it("runs ordinary Windows commands in PowerShell", () => {
    const cmd = "Get-ChildItem $env:USERPROFILE | Select-Object Name";
    expect(shellInvocation(cmd, "win32")).toEqual({ exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", cmd] });
    // `%` alone (ForEach-Object alias, modulo) is PowerShell
    expect(shellInvocation("1..3 | % { $_ * 2 }", "win32").exe).toBe("powershell.exe");
  });

  it("hands a line naming its own interpreter to cmd.exe untouched (PowerShell would expand its $vars first)", () => {
    // 2026-12-03 on Windows: `$d` was emptied by the outer PowerShell → "'server_url=' + .server_url" parse error
    const cmd = `powershell -NoProfile -Command "$d=Get-Content $env:USERPROFILE\\.memento\\collector.json -Raw | ConvertFrom-Json; $d.server_url"`;
    const s = shellInvocation(cmd, "win32");
    expect(s.exe.toLowerCase()).toMatch(/cmd(\.exe)?$/);
    expect(s.args).toEqual(["/d", "/s", "/c", `"${cmd}"`]);
    expect(s.verbatim).toBe(true);
    expect(shellInvocation("pwsh.exe -c Get-Date", "win32").verbatim).toBe(true);
    expect(shellInvocation('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c Get-Date', "win32").verbatim).toBe(true);
    expect(shellInvocation("cmd /c dir", "win32").verbatim).toBe(true);
  });

  it("runs cmd syntax (%VAR%, & chains) in cmd.exe", () => {
    // 2026-12-03: "不允许使用与号(&)" from PowerShell
    const cmd = 'findstr /i "server_url" %USERPROFILE%\\.memento\\collector.json & dir %USERPROFILE%\\.memento\\server-data';
    expect(shellInvocation(cmd, "win32").verbatim).toBe(true);
    // A `$` makes it PowerShell even with %…% in it
    expect(shellInvocation('$p = "%TEMP%"; Write-Output $p', "win32").exe).toBe("powershell.exe");
  });
});

describe("utf8Locale", () => {
  it("gives tasks a UTF-8 locale when the app was started without one", () => {
    // Finder/launchd start the app with no LANG: Ruby's JSON.parse then failed on "\xF0" on US-ASCII
    expect(utf8Locale({}, "darwin")).toEqual({ LANG: "en_US.UTF-8" });
    expect(utf8Locale({}, "linux")).toEqual({ LANG: "C.UTF-8" });
  });

  it("keeps a locale the user set, and leaves Windows alone", () => {
    expect(utf8Locale({ LANG: "zh_CN.UTF-8" }, "darwin")).toEqual({});
    expect(utf8Locale({ LC_ALL: "C" }, "linux")).toEqual({});
    expect(utf8Locale({ LC_CTYPE: "UTF-8" }, "darwin")).toEqual({});
    expect(utf8Locale({}, "win32")).toEqual({});
  });
});

describe("failureText", () => {
  const notice =
    'Ignoring 108 permissions.allow entries from .claude/settings.json: this workspace has not been trusted. Run Claude Code interactively here once and accept the trust dialog, or set projects["d:/x"].hasTrustDialogAccepted: true in C:\\Users\\Admin\\.claude.json.\n' +
    'Ignoring 2 permissions.additionalDirectories entries from .claude/settings.json: this workspace has not been trusted. Run Claude Code interactively here once and accept the trust dialog, or set projects["d:/x"].hasTrustDialogAccepted: true in C:\\Users\\Admin\\.claude.json.\n';

  it("doesn't give Claude Code's untrusted-workspace notice as the reason", () => {
    expect(failureText(notice, "API Error: 500 internal\n")).toBe("API Error: 500 internal");
    expect(failureText(`${notice}spawn failed: EACCES\n`, "")).toBe("spawn failed: EACCES");
  });

  it("says each stream error once", () => {
    const limit = "You've hit your 5-hour limit · resets 1am (Asia/Shanghai)";
    expect(failureText("", `${limit}\n${limit}\n`)).toBe(limit);
    expect(failureText("", "a\nb\na\n")).toBe("a\nb");
    expect(failureText("", "")).toBe("");
  });

  it("keeps real stderr as it was", () => {
    expect(failureText("Traceback: boom\n", "x")).toBe("Traceback: boom");
  });
});
