import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadConfig, saveConfig, serverOrigin, withRemoteExecKey } from "../src/config.js";

// 单机模式 and the cloud are two servers with a remote-exec key each. One shared key meant every switch began
// with the other server's key (4003 until a heartbeat); and the desktop app's stale in-memory copy could
// overwrite the key the daemon had just got ("从单机版切回服务器版，本机显示设备离线", 2026-12-03).
const CLOUD = "https://mem.ihasy.com";
const LOCAL = "http://127.0.0.1:8770";

function home(json: Record<string, unknown>) {
  const h = mkdtempSync(join(tmpdir(), "exec-keys-"));
  mkdirSync(join(h, ".memento"), { recursive: true });
  writeFileSync(join(h, ".memento", "collector.json"), JSON.stringify(json));
  return h;
}
const env = (h: string) => ({ HOME: h, USERPROFILE: h });
const onDisk = (h: string) => JSON.parse(readFileSync(join(h, ".memento", "collector.json"), "utf8")) as Record<string, unknown>;

describe("remote-exec keys per server", () => {
  it("keeps one key per server and picks the current server's on load", async () => {
    const h = home({ server_url: CLOUD, token: "t", remote_exec_keys: { [CLOUD]: "cloud-key", [LOCAL]: "local-key" } });
    expect((await loadConfig({ home: h, env: env(h) })).remoteExecKey).toBe("cloud-key");
    writeFileSync(join(h, ".memento", "collector.json"), JSON.stringify({ ...onDisk(h), server_url: "http://localhost:8770" }));
    expect((await loadConfig({ home: h, env: env(h) })).remoteExecKey).toBe("local-key");
  });

  it("an old single key is taken as the current server's", async () => {
    const h = home({ server_url: CLOUD, token: "t", remote_exec_key: "old-key" });
    const cfg = await loadConfig({ home: h, env: env(h) });
    expect(cfg.remoteExecKey).toBe("old-key");
    expect(cfg.remoteExecKeys).toEqual({ [CLOUD]: "old-key" });
  });

  it("a server with no key of its own yet starts without one, not with the other server's", async () => {
    const h = home({ server_url: LOCAL, token: "t", remote_exec_key: "cloud-key", remote_exec_keys: { [CLOUD]: "cloud-key" } });
    expect((await loadConfig({ home: h, env: env(h) })).remoteExecKey).toBeUndefined();
  });

  it("the daemon's fresh key is saved; the desktop's stale copy doesn't overwrite it", async () => {
    const h = home({ server_url: CLOUD, token: "t", remote_exec_keys: { [CLOUD]: "cloud-key" } });
    const desktopCopy = await loadConfig({ home: h, env: env(h) }); // the app loads once and keeps it

    // The device switches to 单机模式; the daemon gets the local server's key from a heartbeat
    const daemonCfg = withRemoteExecKey({ ...desktopCopy, serverUrl: LOCAL, remoteExecKey: undefined }, "local-key")!;
    await saveConfig(daemonCfg, h, { freshExecKey: true });
    expect(onDisk(h).remote_exec_keys).toEqual({ [CLOUD]: "cloud-key", [LOCAL]: "local-key" });

    // The app saves its stale copy (route change etc.) still naming the local server
    await saveConfig({ ...desktopCopy, serverUrl: LOCAL, remoteExecKey: "cloud-key" }, h);
    expect(onDisk(h).remote_exec_keys).toEqual({ [CLOUD]: "cloud-key", [LOCAL]: "local-key" });
    expect(onDisk(h).remote_exec_key).toBe("local-key");
    expect(readFileSync(join(h, ".memento", "remote_exec_key"), "utf8")).toBe("local-key");
  });

  it("localhost and 127.0.0.1 are the same server", () => {
    expect(serverOrigin("http://localhost:8770/")).toBe(serverOrigin("http://127.0.0.1:8770"));
  });
});
