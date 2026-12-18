import { spawn, type execFile } from "node:child_process";
import { describe, expect, it } from "vitest";

import { getWindowsDescendantPids, killProcessTree, resetWmicCache } from "../src/exec-env.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

describe("process tree management", () => {
  it("safely handles invalid PIDs without throwing", async () => {
    await expect(killProcessTree(undefined)).resolves.toBeUndefined();
    await expect(killProcessTree(-1)).resolves.toBeUndefined();
    await expect(killProcessTree(0)).resolves.toBeUndefined();
    const descendants = await getWindowsDescendantPids(0);
    expect(descendants).toEqual([]);
    const negativeDescendants = await getWindowsDescendantPids(-999);
    expect(negativeDescendants).toEqual([]);
  });

  it("Windows killProcessTree fires root taskkill immediately without waiting for slow PowerShell, then still kills detached grandchildren", async () => {
    resetWmicCache();
    const events: Array<{ at: number; cmd: string; args: string[] }> = [];
    const t0 = Date.now();

    const fakeExec = ((file: string, args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      const argList = [...args];
      events.push({ at: Date.now() - t0, cmd: file, args: argList });
      if (file === "wmic") {
        const err = Object.assign(new Error("spawn wmic ENOENT"), { code: "ENOENT" });
        setTimeout(() => cb(err, "", ""), 10);
      } else if (file === "powershell.exe") {
        // Simulate realistic >300ms PowerShell cold-start delay (previously discarded by the 300ms cutoff)
        setTimeout(() => cb(null, "1000 2000\r\n2000 3000\r\n9999 8888\r\n", ""), 380);
      } else if (file === "taskkill") {
        setTimeout(() => cb(null, "", ""), 10);
      } else {
        cb(null, "", "");
      }
      return {} as ReturnType<typeof execFile>;
    }) as unknown as typeof execFile;

    await killProcessTree(1000, { platform: "win32", execFileImpl: fakeExec });

    const rootKill = events.find((e) => e.cmd === "taskkill" && e.args.includes("1000"));
    const childKill = events.find((e) => e.cmd === "taskkill" && e.args.includes("2000"));
    const grandchildKill = events.find((e) => e.cmd === "taskkill" && e.args.includes("3000"));
    const unrelatedKill = events.find((e) => e.cmd === "taskkill" && e.args.includes("8888"));

    expect(rootKill).toBeDefined();
    // Root taskkill must fire immediately without waiting for PowerShell's 380ms response
    expect(rootKill!.at).toBeLessThan(150);
    // Descendant PIDs returned after 380ms must still be killed (no 300ms discard cutoff)
    expect(childKill).toBeDefined();
    expect(grandchildKill).toBeDefined();
    expect(unrelatedKill).toBeUndefined();
    resetWmicCache();
  });

  it.skipIf(process.platform === "win32")(
    "Unix killProcessTree awaits SIGKILL cleanup and terminates SIGTERM-ignoring children and grandchildren",
    async () => {
      // Spawn a detached parent that ignores SIGTERM and spawns a grandchild that also ignores SIGTERM
      const script = [
        'process.on("SIGTERM", () => {});',
        'const { spawn } = require("node:child_process");',
        'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'console.log(String(gc.pid));',
        'setInterval(() => {}, 1000);',
      ].join(" ");

      const child = spawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for grandchild PID")), 5_000);
        let buf = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const line = buf.split("\n")[0]?.trim();
          if (line && /^\d+$/.test(line)) {
            clearTimeout(timer);
            resolve(Number(line));
          }
        });
      });

      expect(isAlive(child.pid!)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await killProcessTree(child, { graceMs: 120 });

      // Give the kernel a brief tick to reap killed processes
      await new Promise((r) => setTimeout(r, 80));
      expect(isAlive(child.pid!)).toBe(false);
      expect(isAlive(grandchildPid)).toBe(false);
    },
    10_000,
  );
});
