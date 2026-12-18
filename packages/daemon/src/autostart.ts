import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { homeDir, mementoDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

/**
 * One collector per device. Whoever runs the collector (the desktop app's embedded
 * daemon or the standalone `memento-daemon run`) records its pid in
 * ~/.memento/collector.pid and the other one stays out, so nothing is uploaded twice.
 */
export const pidFile = (home = homeDir()) => join(mementoDir(home), "collector.pid");

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isZombieProcess(pid: number): Promise<boolean> {
  if (process.platform === "win32") return false;
  return new Promise((resolve) => {
    execFile("ps", ["-o", "state=", "-p", String(pid)], { timeout: 1500 }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      resolve(stdout.trim().toUpperCase().startsWith("Z"));
    });
  });
}

/** The pid of a collector already running on this device, if any. */
export async function runningCollectorPid(home = homeDir()): Promise<number | undefined> {
  try {
    const pid = Number.parseInt((await readFile(pidFile(home), "utf8")).trim(), 10);
    if (pid === process.pid || !isProcessAlive(pid)) return undefined;
    if (await isZombieProcess(pid)) return undefined;
    return pid;
  } catch {
    return undefined;
  }
}

/** Claims the pid file; false when another live collector holds it. Released on exit. */
export async function acquirePidFile(home = homeDir()): Promise<boolean> {
  if (await runningCollectorPid(home)) return false;
  const file = pidFile(home);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, String(process.pid));
  // Synchronous: async work never finishes in an exit hook.
  const release = () => {
    try {
      // Only remove it if it's still ours.
      if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file);
    } catch (err) {
      logDaemonDiagIfUnexpected("autostart.releasePidLock", err, { file });
    }
  };
  process.once("exit", release);
  return true;
}

/**
 * Starting the headless daemon at login (the desktop app uses the OS login-item
 * setting instead): a launchd agent on macOS, a systemd user unit on Linux, a
 * Run key on Windows. `command` is the full command line, e.g. [node, cli.js, "run"].
 */
export const SERVICE_LABEL = "com.memento.daemon";

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(command: string[], logFile: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${command.map((c) => `        <string>${xmlEscape(c)}</string>`).join("\n")}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${xmlEscape(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

const quoteArg = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

/**
 * `lowPriority`: for a machine shared with other services (a VPS running agent tasks for other
 * devices): the daemon and the agents it starts yield CPU and disk to everything else.
 */
export function systemdUnit(command: string[], options: { lowPriority?: boolean } = {}): string {
  const yieldTo = options.lowPriority ? "Nice=10\nCPUWeight=50\nIOSchedulingClass=best-effort\nIOSchedulingPriority=7\n" : "";
  return `[Unit]
Description=Memento daemon (collector and agent task runner)
After=network-online.target

[Service]
ExecStart=${command.map(quoteArg).join(" ")}
Restart=on-failure
RestartSec=10
${yieldTo}
[Install]
WantedBy=default.target
`;
}

function run(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err) => resolve(!err)));
}

const paths = (home: string) => ({
  plist: join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
  unit: join(home, ".config", "systemd", "user", "memento-daemon.service"),
  log: join(mementoDir(home), "daemon.log"),
});

const WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WIN_VALUE = "MementoDaemon";

export async function installService(command: string[], home = homeDir(), options: { lowPriority?: boolean } = {}): Promise<string> {
  const p = paths(home);
  if (process.platform === "darwin") {
    await mkdir(dirname(p.plist), { recursive: true });
    await mkdir(dirname(p.log), { recursive: true });
    await run("launchctl", ["unload", p.plist]);
    await writeFile(p.plist, launchdPlist(command, p.log));
    await run("launchctl", ["load", "-w", p.plist]);
    return p.plist;
  }
  if (process.platform === "linux") {
    await mkdir(dirname(p.unit), { recursive: true });
    await writeFile(p.unit, systemdUnit(command, options));
    await run("systemctl", ["--user", "daemon-reload"]);
    if (!(await run("systemctl", ["--user", "enable", "--now", "memento-daemon.service"]))) {
      throw new Error(
        `已写入 ${p.unit}，但 systemctl --user 启用失败：当前会话没有用户级 systemd。` +
          "请用这个用户直接 ssh 登录后再运行（su / sudo -u 切换过来的会话没有），或运行 sudo loginctl enable-linger $USER 后重新登录再试。",
      );
    }
    return p.unit;
  }
  if (process.platform === "win32") {
    const ok = await run("reg", ["add", WIN_RUN_KEY, "/v", WIN_VALUE, "/t", "REG_SZ", "/d", command.map(quoteArg).join(" "), "/f"]);
    if (!ok) throw new Error("写入注册表启动项失败");
    return `${WIN_RUN_KEY}\\${WIN_VALUE}`;
  }
  throw new Error(`不支持的平台: ${process.platform}`);
}

/**
 * A systemd user service stops when its user's last session ends, so on a server reached over ssh the
 * daemon would go with the ssh session. Lingering keeps it running and starts it at boot: turned on
 * here when it's off (allowed for oneself on most distributions); a hint when that didn't work, else
 * undefined. Linux only.
 */
export async function ensureLinger(
  user = process.env.USER || process.env.LOGNAME || "",
  deps: { lingering?: (user: string) => boolean; enable?: () => Promise<boolean> } = {},
): Promise<string | undefined> {
  if (process.platform !== "linux" || !user) return undefined;
  const lingering = deps.lingering ?? ((u: string) => existsSync(join("/var/lib/systemd/linger", u)));
  if (lingering(user)) return undefined;
  await (deps.enable ?? (() => run("loginctl", ["enable-linger"])))();
  if (lingering(user)) return undefined;
  return `退出登录后守护进程会停止、开机也不会自动启动：请运行 sudo loginctl enable-linger ${user}`;
}

export async function uninstallService(home = homeDir()): Promise<void> {
  const p = paths(home);
  if (process.platform === "darwin") {
    if (existsSync(p.plist)) {
      await run("launchctl", ["unload", "-w", p.plist]);
      await rm(p.plist, { force: true });
    }
  } else if (process.platform === "linux") {
    await run("systemctl", ["--user", "disable", "--now", "memento-daemon.service"]);
    await rm(p.unit, { force: true });
    await run("systemctl", ["--user", "daemon-reload"]);
  } else if (process.platform === "win32") {
    await run("reg", ["delete", WIN_RUN_KEY, "/v", WIN_VALUE, "/f"]);
  }
}

export async function isServiceInstalled(home = homeDir()): Promise<boolean> {
  const p = paths(home);
  if (process.platform === "darwin") return existsSync(p.plist);
  if (process.platform === "linux") return existsSync(p.unit);
  if (process.platform === "win32") return run("reg", ["query", WIN_RUN_KEY, "/v", WIN_VALUE]);
  return false;
}
