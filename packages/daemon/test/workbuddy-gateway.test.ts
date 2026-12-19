import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  adoptWorkbuddySession,
  cancelWorkbuddySession,
  ensureWorkbuddyGateway,
  expandWorkbuddyResourceDirs,
  findWorkbuddyDesktopSessionDir,
  findWorkbuddyLiteCli,
  hasWorkbuddyDesktopSession,
  isWorkbuddyDirGateway,
  parseActivationRecordVersion,
  parseGatewayBanner,
  parseWindowsWorkbuddyHints,
  parseWindowsWorkbuddyRegCommand,
  reapWorkbuddyGateways,
  resolveWorkbuddyLiteCli,
  stopWorkbuddyGateway,
  syncWorkbuddySessionToDesktop,
  touchWorkbuddyGateway,
  WORKBUDDY_GATEWAY_AUTH_ID,
  workbuddyAuthDir,
  workbuddyBundledNode,
  workbuddyCliDir,
  workbuddyCliKeepsOwnLogin,
  workbuddyGatewayEnv,
  workbuddyGatewayFile,
  workbuddyGatewayFileFor,
  workbuddyGatewayLoginSaved,
  workbuddyProjectDirName,
  type WorkbuddyGatewayHandle,
} from "../src/workbuddy.js";
import { isWatchedFile } from "../src/watcher.js";

const RUNNER = fileURLToPath(new URL("../assets/workbuddy_cli.mjs", import.meta.url));
const isWin = process.platform === "win32";

const temps: string[] = [];
const pids: number[] = [];
const servers: Server[] = [];
async function tempHome(): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memento-wb-")));
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // gone
    }
  }
  for (const s of servers.splice(0)) s.close();
  for (const d of temps.splice(0)) {
    // Windows holds the child process cwd handle briefly after SIGTERM; retry before giving up on temp cleanup.
    await rm(d, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {});
  }
});

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

describe("WorkBuddy ≥ 5.8 discovery", () => {
  it("reads the CLI's coloured --serve banner", () => {
    const banner =
      "  \x1b[38;2;40;184;148mCodeBuddy Code\x1b[39m \x1b[38;2;102;102;102mHTTP Server\x1b[39m\n\n" +
      "  \x1b[38;2;102;102;102mEndpoint\x1b[39m    http://127.0.0.1:54321\n" +
      "  \x1b[38;2;102;102;102mWeb UI\x1b[39m      http://127.0.0.1:54321/?password=abc\n\n" +
      "  \x1b[38;2;102;102;102mPassword\x1b[39m    s3cr3t-Pass_word\n";
    expect(parseGatewayBanner(banner)).toEqual({ endpoint: "http://127.0.0.1:54321", password: "s3cr3t-Pass_word" });
    expect(parseGatewayBanner("starting...")).toBeNull();
  });

  it("finds WorkBuddy's own Node runtime and its bundled CLI", async () => {
    const home = await tempHome();
    const versions = join(home, ".workbuddy", "binaries", "node", "versions");
    const nodeDir = isWin ? join(versions, "22.22.2-6") : join(versions, "22.22.2-6", "bin");
    await mkdir(nodeDir, { recursive: true });
    await writeFile(join(nodeDir, isWin ? "node.exe" : "node"), "");
    await writeFile(join(versions, "current"), "22.22.2-6\n");
    expect(workbuddyBundledNode(home)).toBe(join(nodeDir, isWin ? "node.exe" : "node"));

    const entry = join(home, "codebuddy-lite-wb.mjs");
    await writeFile(entry, "");
    expect(findWorkbuddyLiteCli(home, { MEMENTO_WORKBUDDY_CLI_ENTRY: entry }, process.platform)).toEqual({
      node: join(nodeDir, isWin ? "node.exe" : "node"),
      entry,
    });
    expect(findWorkbuddyLiteCli(home, {}, "linux")).toBeNull();
  });

  it("discovers WorkBuddy >= 5.12 Windows versioned layout (versions/<ver>/resources) and respects activation.record & semver", async () => {
    const home = await tempHome();
    const localAppData = join(home, "AppData", "Local");
    const installRoot = join(localAppData, "Programs", "WorkBuddy");
    const makeVer = async (ver: string, complete = true) => {
      const cli = join(installRoot, "versions", ver, "resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs");
      await mkdir(join(installRoot, "versions", ver, "resources", "app.asar.unpacked", "cli", "dist"), { recursive: true });
      await writeFile(cli, "// wb cli\n");
      if (complete) await writeFile(join(installRoot, "versions", ver, ".versioned-layout-complete.json"), "{}");
      return cli;
    };

    const cli59 = await makeVer("5.9.0", true);
    const cli5123 = await makeVer("5.12.3", true);
    const cli51210 = await makeVer("5.12.10", true);
    const cli5130Incomplete = await makeVer("5.13.0", false);

    // Without activation.record: prefers complete layout with highest semver (5.12.10 > 5.12.3 > 5.9.0; incomplete 5.13.0 after).
    expect(findWorkbuddyLiteCli(home, { LOCALAPPDATA: localAppData }, "win32")?.entry).toBe(cli51210);
    const expanded = expandWorkbuddyResourceDirs(installRoot, "win32");
    expect(expanded.indexOf(join(installRoot, "versions", "5.12.10", "resources"))).toBeLessThan(
      expanded.indexOf(join(installRoot, "versions", "5.12.3", "resources")),
    );
    expect(expanded.indexOf(join(installRoot, "versions", "5.12.3", "resources"))).toBeLessThan(
      expanded.indexOf(join(installRoot, "versions", "5.9.0", "resources")),
    );
    expect(expanded.indexOf(join(installRoot, "versions", "5.9.0", "resources"))).toBeLessThan(
      expanded.indexOf(join(installRoot, "versions", "5.13.0", "resources")),
    );
    expect(cli59).toBeTruthy();
    expect(cli5130Incomplete).toBeTruthy();

    // With activation.record naming 5.12.3: picks active version 5.12.3 first.
    await writeFile(join(installRoot, "activation.record"), "WB-ACTIVATION-1\n1\nhealthy\n5.12.3\n-\n0\n");
    expect(parseActivationRecordVersion("WB-ACTIVATION-1\r\n1\r\nhealthy\r\n5.12.3\r\n-\r\n0\r\n")).toBe("5.12.3");
    expect(findWorkbuddyLiteCli(home, { LOCALAPPDATA: localAppData }, "win32")?.entry).toBe(cli5123);

    // Async resolveWorkbuddyLiteCli resolves a concrete Node runtime even when WorkBuddy hasn't unpacked binaries/node yet.
    const resolved = await resolveWorkbuddyLiteCli(home, { LOCALAPPDATA: localAppData }, "win32");
    expect(resolved?.entry).toBe(cli5123);
    expect(resolved?.node).not.toBe("node");
    expect(existsSync(resolved!.node)).toBe(true);
  });

  it("parses Windows WorkBuddy registry commands (Chinese & English) and process/uninstall install hints", () => {
    const regOut = [
      "",
      "HKEY_CURRENT_USER\\Software\\Classes\\workbuddy\\shell\\open\\command",
      '    (默认)    REG_SZ    "D:\\Soft\\WorkBuddy\\WorkBuddy.exe" "%1"',
      "HKEY_CLASSES_ROOT\\workbuddy\\shell\\open\\command",
      '    (Default)    REG_SZ    "C:\\Users\\Admin\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe" "%1"',
    ].join("\r\n");
    expect(parseWindowsWorkbuddyRegCommand(regOut)).toEqual([
      "D:\\Soft\\WorkBuddy",
      "C:\\Users\\Admin\\AppData\\Local\\Programs\\WorkBuddy",
    ]);

    const hints = parseWindowsWorkbuddyHints([
      "E:\\MyApps\\WorkBuddy\\versions\\5.12.3\\WorkBuddy-app.exe",
      "D:\\Soft\\WorkBuddy\\WorkBuddy.exe,0",
      '"F:\\Tools\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser',
    ]);
    expect(hints).toEqual([
      "E:\\MyApps\\WorkBuddy\\versions\\5.12.3",
      "E:\\MyApps\\WorkBuddy",
      "D:\\Soft\\WorkBuddy",
      "F:\\Tools\\WorkBuddy",
    ]);
  });

  it("surfaces real gateway startup errors immediately in workbuddy_cli.mjs instead of hanging on dead pre-5.8 ports", async () => {
    const home = await tempHome();
    // Stale pre-5.8 session file with a guaranteed dead PID + unreachable port
    await mkdir(join(home, ".workbuddy", "sessions"), { recursive: true });
    await writeFile(
      join(home, ".workbuddy", "sessions", "999999.json"),
      JSON.stringify({ pid: 999999, endpoint: "http://127.0.0.1:1", startedAt: Date.now() }),
    );

    const t0 = Date.now();
    const res = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [RUNNER, "-p", "hello"], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          MEMENTO_WORKBUDDY_GATEWAY_ERROR: "WorkBuddy gateway did not come up: EACCES",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += String(c)));
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Memento 启动 WorkBuddy 本地网关失败");
    expect(res.stderr).toContain("EACCES");
    // Short-circuits immediately instead of spending 8–42s polling dead pre-5.8 gateways
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it("includes sanitized log tail when startGateway exits early", async () => {
    const home = await tempHome();
    const badCli = join(home, "bad-cli.mjs");
    await writeFile(badCli, 'console.error("Password super-secret-pw\\nFatal: missing module"); process.exit(2);\n');
    await expect(
      ensureWorkbuddyGateway(home, { cli: { node: process.execPath, entry: badCli }, timeoutMs: 5_000 }),
    ).rejects.toThrow(/Fatal: missing module/);
    await expect(
      ensureWorkbuddyGateway(home, { cli: { node: process.execPath, entry: badCli }, timeoutMs: 5_000 }),
    ).rejects.not.toThrow(/super-secret-pw/);
  });
});

/** What the real 5.8.3 bundle contains that lets the gateway keep its login in a file of its own. */
const OWN_LOGIN_CODE = [
  'credentialsInMemory(){return"1"===process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY}',
  "async getAuthSavePath(){let t=this.productManager.configuration.getValue()?.authentication?.id;}",
  "function readEnvProductAuthId(){for(let t of Oc){}}",
  'let Oc=["ACC_PRODUCT_CONFIG_V3","ACC_PRODUCT_CONFIG_V2"];',
  'return"ACC_PRODUCT_CONFIG"===i&&delete n.authentication;',
].join("\n");

/**
 * Stands in for `codebuddy-lite-wb.mjs --serve`: same banner, same password check, the account status route.
 * It writes the environment it got to `env-<pid>.json`; `signed-in` next to it makes it report a login.
 */
async function fakeCli(home: string, options: { ownLogin?: boolean } = {}): Promise<string> {
  const fake = join(home, "fake-cli.mjs");
  await writeFile(
    fake,
    `import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const pw = "pw-" + process.pid;
if (process.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE !== "1") process.exit(3);
writeFileSync(join(here, "env-" + process.pid + ".json"), JSON.stringify({
  inMemory: process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY ?? null,
  productConfig: process.env.ACC_PRODUCT_CONFIG_V3 ?? null,
}));
writeFileSync(join(here, "run-" + process.pid + ".json"), JSON.stringify({ cwd: process.cwd(), configDir: process.env.CODEBUDDY_CONFIG_DIR ?? null }));
const server = createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + pw) { res.statusCode = 401; return res.end(); }
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/api/v1/auth/account/status") {
    return res.end(JSON.stringify({ data: { authenticated: existsSync(join(here, "signed-in")) } }));
  }
  res.end(JSON.stringify({ data: { status: "ok" } }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  console.log("  \\x1b[2mEndpoint\\x1b[0m    http://127.0.0.1:" + port);
  console.log("  \\x1b[2mPassword\\x1b[0m    " + pw);
});
${options.ownLogin === false ? "" : `/*\n${OWN_LOGIN_CODE}\n*/`}
`,
  );
  return fake;
}

const envOf = async (home: string, pid: number) =>
  JSON.parse(await readFile(join(home, `env-${pid}.json`), "utf8")) as { inMemory: string | null; productConfig: string | null };

const runOf = async (home: string, pid: number) =>
  JSON.parse(await readFile(join(home, `run-${pid}.json`), "utf8")) as { cwd: string; configDir: string | null };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Rewrites when a recorded gateway was last used. */
async function usedAt(file: string, at: number): Promise<void> {
  const gw = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...gw, lastUsedAt: at }));
}

/** A gateway started the way 1.0.72 to 1.0.79 did: login in memory, recorded as such. */
async function memoryGateway(home: string, fake: string): Promise<{ pid: number; exited: Promise<unknown> }> {
  const child = spawn(process.execPath, [fake, "--serve", "--host", "127.0.0.1"], {
    env: { ...process.env, CODEBUDDY_CREDENTIALS_IN_MEMORY: "1", CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  pids.push(child.pid!);
  let banner = "";
  await new Promise<void>((resolve) =>
    child.stdout!.on("data", (c) => {
      banner += String(c);
      if (parseGatewayBanner(banner)) resolve();
    }),
  );
  await mkdir(join(home, ".memento"), { recursive: true });
  await writeFile(
    workbuddyGatewayFile(home),
    JSON.stringify({ ...parseGatewayBanner(banner)!, pid: child.pid!, startedAt: Date.now(), entry: fake, credentials: "memory" }),
  );
  return { pid: child.pid!, exited: new Promise((r) => child.once("exit", r)) };
}

describe("memento's WorkBuddy gateway", () => {
  it("starts the bundled CLI once, records how to reach it, and reuses it", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const gw = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000 });
    expect(gw).not.toBeNull();
    pids.push(gw!.pid);
    expect(gw!.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(gw!.password).toBe(`pw-${gw!.pid}`);

    const saved = JSON.parse(await readFile(workbuddyGatewayFile(home), "utf8"));
    expect(saved).toMatchObject({ endpoint: gw!.endpoint, password: gw!.password, pid: gw!.pid, credentials: "own-file" });
    if (!isWin) expect((await stat(workbuddyGatewayFile(home))).mode & 0o777).toBe(0o600);
    // The login goes to auth/memento-gateway.info, not the desktop's file, and not just into memory.
    expect(await envOf(home, gw!.pid)).toEqual({
      inMemory: null,
      productConfig: JSON.stringify({ authentication: { id: WORKBUDDY_GATEWAY_AUTH_ID } }),
    });

    const again = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000 });
    expect(again?.pid).toBe(gw!.pid);
  });

  it("keeps the login in memory on a CLI that can't name its own credential file", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home, { ownLogin: false });
    const gw = await ensureWorkbuddyGateway(home, { cli: { node: process.execPath, entry: fake }, timeoutMs: 15_000 });
    pids.push(gw!.pid);
    expect(gw).toMatchObject({ credentials: "memory" });
    expect(await envOf(home, gw!.pid)).toEqual({ inMemory: "1", productConfig: null });
  });

  it("moves a memory gateway to its own file only when nobody is signed in and no task is on it", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const old = await memoryGateway(home, fake);

    // Signed in: replacing it would cost the user a login, so it stays until it exits.
    await writeFile(join(home, "signed-in"), "");
    expect((await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000 }))?.pid).toBe(old.pid);
    await rm(join(home, "signed-in"));
    // Another task is on it (maybe waiting for that very login).
    expect((await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, busy: true }))?.pid).toBe(old.pid);

    const gw = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000 });
    pids.push(gw!.pid);
    expect(gw!.pid).not.toBe(old.pid);
    expect(gw).toMatchObject({ credentials: "own-file" });
    await old.exited;
  }, 30_000);

  it("replaces a gateway from 1.0.71, which saved the login into the desktop's credential file", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const legacy = await memoryGateway(home, fake);
    const { credentials: _, entry: __, ...old } = JSON.parse(await readFile(workbuddyGatewayFile(home), "utf8"));
    await writeFile(workbuddyGatewayFile(home), JSON.stringify(old));
    // Even while signed in and with other tasks on it: every login it saves signs the desktop app out.
    await writeFile(join(home, "signed-in"), "");

    const gw = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, busy: true });
    pids.push(gw!.pid);
    expect(gw!.pid).not.toBe(legacy.pid);
    expect(gw).toMatchObject({ credentials: "own-file", entry: fake });
    await legacy.exited;
  }, 20_000);

  it.skipIf(isWin)("leaves alone a process that reused a dead gateway's pid", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    pids.push(other.pid!);
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(
      workbuddyGatewayFile(home),
      JSON.stringify({ endpoint: "http://127.0.0.1:9", password: "x", pid: other.pid, startedAt: 0, entry: fake, credentials: "memory" }),
    );

    const gw = await ensureWorkbuddyGateway(home, { cli: { node: process.execPath, entry: fake }, timeoutMs: 15_000 });
    pids.push(gw!.pid);
    expect(gw!.pid).not.toBe(other.pid);
    expect(() => process.kill(other.pid!, 0)).not.toThrow();
  });

  it("returns null when WorkBuddy predates 5.8", async () => {
    expect(await ensureWorkbuddyGateway(await tempHome(), { cli: null })).toBeNull();
  });

  it("keeps the login in memory when memento inherited WorkBuddy's product config", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    expect(await workbuddyCliKeepsOwnLogin(fake, {})).toBe(true);
    // The CLI would take the id from these before the one memento sets.
    expect(await workbuddyCliKeepsOwnLogin(fake, { ACC_PRODUCT_CONFIG_PATH: join(home, "spill.json") })).toBe(false);
    expect(await workbuddyCliKeepsOwnLogin(fake, { ACC_PRODUCT_CONFIG_V3: "{}" })).toBe(false);
    expect(await workbuddyCliKeepsOwnLogin(join(home, "missing.mjs"), {})).toBe(false);
  });

  it("never passes the in-memory switch on when the login has its own file", () => {
    const env = workbuddyGatewayEnv("/cfg", "own-file", { PATH: "/bin", CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" });
    expect(env).toEqual({
      PATH: "/bin",
      CODEBUDDY_CONFIG_DIR: "/cfg",
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
      SERVER__HOST: "127.0.0.1",
      ACC_PRODUCT_CONFIG_V3: '{"authentication":{"id":"memento-gateway"}}',
    });
    expect(workbuddyGatewayEnv("/cfg", "memory", { PATH: "/bin" })).toMatchObject({ CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" });
    expect(workbuddyGatewayEnv("/cfg", "memory", { PATH: "/bin" }).ACC_PRODUCT_CONFIG_V3).toBeUndefined();
  });

  // Catches a WorkBuddy update that changes how the CLI names its credential file (machines with WorkBuddy only).
  const installed = findWorkbuddyLiteCli();
  it.skipIf(!installed)("recognises the installed WorkBuddy CLI", async () => {
    expect(await workbuddyCliKeepsOwnLogin(installed!.entry, {})).toBe(true);
  });
});

describe("workbuddy_cli.mjs on memento's gateway", () => {
  it("prints the sign-in link, waits for the login, then runs the prompt", async () => {
    const home = await tempHome();
    const password = "gateway-password";
    let signedIn = false;
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${password}` || req.headers["x-codebuddy-request"] !== "1") {
        res.statusCode = 401;
        return res.end();
      }
      const url = req.url ?? "";
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      if (url === "/api/v1/auth/account/login") {
        setTimeout(() => (signedIn = true), 500); // the user scans the code on their phone
        return res.end(JSON.stringify({ data: { success: true, authUrl: "https://www.workbuddy.cn/login?platform=workbuddy&state=s" } }));
      }
      if (url === "/api/v1/auth/account/status") return res.end(JSON.stringify({ data: { authenticated: signedIn } }));
      if (url === "/api/v1/acp") {
        const msg = JSON.parse(await body(req));
        seen.push(msg.method);
        res.setHeader("Content-Type", "text/event-stream");
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (msg.method === "session/new") {
          send(
            signedIn
              ? { jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }
              : { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required", data: { category: "auth" } } },
          );
        } else if (msg.method === "session/prompt") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好，我在" } } },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        } else {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
        return res.end();
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(
      join(home, ".memento", "workbuddy-gateway.json"),
      JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password, pid: process.pid, startedAt: Date.now(), credentials: "own-file" }),
    );

    const child = spawn(process.execPath, [RUNNER, "-p", "在吗"], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise<number | null>((r) => child.on("close", r));

    expect(stderr).toContain("session id: sess-1");
    expect(code).toBe(0);
    expect(stdout).toContain("https://www.workbuddy.cn/login?platform=workbuddy&state=s");
    expect(stdout).toContain("之后 Memento 或电脑重启都不用再登录");
    expect(stdout).toContain("WorkBuddy 已登录");
    expect(stdout).toContain("你好，我在");
    expect(seen.filter((m) => m === "session/new")).toHaveLength(2);
  }, 30_000);

  // The gateway outlives the runner, so stopping a task must stop its session there too.
  it.skipIf(isWin)("cancels the session on the gateway when the task is stopped", async () => {
    const home = await tempHome();
    const password = "pw";
    let cancelled: unknown = null;
    let release: (() => void) | null = null;
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      const msg = JSON.parse(await body(req));
      if (msg.method === "session/cancel") {
        cancelled = msg.params;
        release?.();
        return res.end();
      }
      res.setHeader("Content-Type", "text/event-stream");
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (msg.method === "session/new") return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-9" } })}\n\n`);
      if (msg.method === "session/prompt") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "sess-9", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } },
        });
        release = () => res.end(); // a long task, until it is cancelled
        return;
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(join(home, ".memento", "workbuddy-gateway.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password, pid: process.pid }));

    const child = spawn(process.execPath, [RUNNER, "-p", "long job"], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    const closed = new Promise<number | null>((r) => child.on("close", r));
    while (!stdout.includes("working")) await new Promise((r) => setTimeout(r, 50));
    child.kill("SIGTERM");

    expect(await closed).toBe(130);
    expect(cancelled).toEqual({ sessionId: "sess-9" });
  }, 30_000);

  it.skipIf(isWin)("shows WorkBuddy's AskUserQuestion and returns the answers through resolveInterruption", async () => {
    const home = await tempHome();
    let resolved: Record<string, unknown> | null = null;
    let finish: (() => void) | null = null;
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      const msg = JSON.parse(await body(req));
      res.setHeader("Content-Type", "text/event-stream");
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (msg.method === "session/new") return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } })}\n\n`);
      if (msg.method === "_codebuddy.ai/resolveInterruption") {
        resolved = msg.params;
        res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resolved: true, queued: false } })}\n\n`);
        finish?.();
        return;
      }
      if (msg.method === "session/prompt") {
        // As WorkBuddy does: the question is a permission request inside the prompt's stream
        send({
          jsonrpc: "2.0",
          id: 77,
          method: "session/request_permission",
          params: {
            sessionId: "s1",
            options: [{ kind: "allow", name: "Yes", optionId: "allow_once" }],
            toolCall: {
              toolCallId: "tc1",
              _meta: { "codebuddy.ai/toolName": "AskUserQuestion" },
              rawInput: { questions: [{ question: "选哪个颜色？", header: "颜色", options: [{ label: "红" }, { label: "蓝" }], multiSelect: false }] },
            },
          },
        });
        finish = () => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你选了蓝" } } } });
          res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n\n`);
        };
        return;
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(join(home, ".memento", "workbuddy-gateway.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password: "pw", pid: process.pid }));

    const child = spawn(process.execPath, [RUNNER, "-p", "ask me"], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    const closed = new Promise<number | null>((r) => child.on("close", r));
    while (!stdout.includes('"kind":"question"')) await new Promise((r) => setTimeout(r, 50));
    const question = JSON.parse(stdout.split("\n").find((l) => l.includes('"kind":"question"'))!).event;
    expect(question).toMatchObject({ id: "wb_tc1:0", tool: "AskUserQuestion", header: "颜色", question: "选哪个颜色？", options: [{ label: "红" }, { label: "蓝" }], status: "waiting" });

    child.stdin.write(`${JSON.stringify({ type: "memento_answer", question_id: question.id, answer: "蓝" })}\n`);
    expect(await closed).toBe(0);
    expect(resolved).toEqual({ sessionId: "s1", toolCallId: "tc1", decision: "allow", answers: { "选哪个颜色？": "蓝" } });
    expect(stdout).toContain("你选了蓝");
  }, 30_000);

  // WorkBuddy hands Read/Write/Edit/Bash to a client that claims fs/terminal and waits for it; one left
  // unanswered hung the task for good (2026-10-25, a Write on memento's gateway).
  it.skipIf(isWin)("claims no fs/terminal, refuses client requests it doesn't serve and names the task's directory", async () => {
    const home = await tempHome();
    let capabilities: unknown = null;
    let promptText = "";
    let refused: Record<string, unknown> | null = null;
    let finish: (() => void) | null = null;
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      const msg = JSON.parse(await body(req));
      if (msg.id === 91 && !msg.method) {
        refused = msg;
        res.end();
        finish?.();
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (msg.method === "initialize") capabilities = msg.params.clientCapabilities;
      if (msg.method === "session/new") return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } })}\n\n`);
      if (msg.method === "session/prompt") {
        promptText = msg.params.prompt.map((b: { text?: string }) => b.text ?? "").join("");
        send({ jsonrpc: "2.0", id: 91, method: "fs/write_text_file", params: { sessionId: "s1", path: "/x/a.md", content: "hi" } });
        finish = () => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "写不了，改用别的办法" } } } });
          res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n\n`);
        };
        return;
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(join(home, ".memento", "workbuddy-gateway.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password: "pw", pid: process.pid }));

    const child = spawn(process.execPath, [RUNNER, "-p", "写个文件"], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    const code = await new Promise<number | null>((r) => child.on("close", r));

    expect(code).toBe(0);
    expect(capabilities).toEqual({});
    expect(refused).toMatchObject({ jsonrpc: "2.0", id: 91, error: { code: -32601 } });
    expect(promptText).toContain(`本任务的工作目录是 ${await realpath(home)}`);
    expect(promptText).toContain("写个文件");
    expect(stdout).toContain("写不了，改用别的办法");
  }, 30_000);

  it.skipIf(isWin)("shows each tool call with the file it works on, its status and output", async () => {
    const home = await tempHome();
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      const msg = JSON.parse(await body(req));
      res.setHeader("Content-Type", "text/event-stream");
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const update = (u: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      if (msg.method === "session/new") return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } })}\n\n`);
      if (msg.method === "session/prompt") {
        // As the 5.8 CLI sends them: announced with the name only, arguments streamed, then the complete ones and the result
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先看看文件" } });
        update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "other", status: "in_progress", rawInput: {}, _meta: { "codebuddy.ai/toolName": "Read" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", rawInput: { file_path: "/repo/REA" }, content: [{ type: "content", content: { type: "text", text: "" } }] });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", rawInput: { file_path: "/repo/README.md" }, _meta: { "codebuddy.ai/toolName": "Read", "codebuddy.ai/toolArgumentsComplete": true } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "# memento" } }] });
        update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit", status: "in_progress", rawInput: {}, _meta: { "codebuddy.ai/toolName": "Edit" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", rawInput: { file_path: "/repo/a.ts" }, content: [{ type: "content", content: { type: "text", text: "old_string not found" } }] });
        update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "TodoWrite", status: "in_progress", rawInput: {}, _meta: { "codebuddy.ai/toolName": "TodoWrite" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "看完了" } });
        return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n\n`);
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(join(home, ".memento", "workbuddy-gateway.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password: "pw", pid: process.pid }));

    const child = spawn(process.execPath, [RUNNER, "-p", "看看 README"], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    expect(await new Promise<number | null>((r) => child.on("close", r))).toBe(0);

    const events = stdout.split("\n").filter((l) => l.includes('"memento_event"')).map((l) => JSON.parse(l).event);
    expect(events).toEqual([
      { kind: "tool", id: "wb_thought", name: "深度思考", detail: "先看看文件…", status: "running" },
      { kind: "tool", id: "wb_thought", status: "done" },
      { kind: "tool", id: "wb_t1", name: "Read", detail: "", status: "running" },
      { kind: "tool", id: "wb_t1", detail: "/repo/README.md" },
      { kind: "tool", id: "wb_t1", status: "done", output: "# memento" },
      { kind: "tool", id: "wb_t2", name: "Edit", detail: "", status: "running" },
      { kind: "tool", id: "wb_t2", detail: "/repo/a.ts", status: "failed", output: "old_string not found" },
      { kind: "tool", id: "wb_t3", name: "TodoWrite", detail: "", status: "running" },
      { kind: "tool", id: "wb_t3", status: "done" },
    ]);
    expect(stdout).toContain("看完了");
    expect(stdout).not.toContain("⚡");
  }, 30_000);

  it("cancels session directly via cancelWorkbuddySession", async () => {
    const home = await tempHome();
    const password = "pw";
    let cancelled: unknown = null;
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/api/v1/health") return res.end("ok");
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "conn-cancel" }));
      const b = await body(req);
      if (!b) return res.end();
      const msg = JSON.parse(b);
      if (msg.method === "session/cancel") {
        cancelled = msg.params;
        return res.end(JSON.stringify({ ok: true }));
      }
      res.end("{}");
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await mkdir(join(home, ".memento"), { recursive: true });
    await writeFile(join(home, ".memento", "workbuddy-gateway.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password, pid: process.pid }));

    // No session to name: nothing is cancelled, so the device's other WorkBuddy tasks keep running.
    expect(await cancelWorkbuddySession("", home)).toBe(false);
    expect(cancelled).toBeNull();

    const ok = await cancelWorkbuddySession("sess-direct-cancel", home);
    expect(ok).toBe(true);
    expect(cancelled).toEqual({ sessionId: "sess-direct-cancel" });
  });
});

// 5.8.3 runs every session in the gateway's own process directory, so each task directory gets a gateway.
describe("WorkBuddy gateways per task directory", () => {
  it("starts one per directory, in that directory, all sharing the config dir and login file", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const dirA = join(home, "proj-a");
    const dirB = join(home, "proj-b");
    await mkdir(dirA);
    await mkdir(dirB);

    // Two tasks starting at once in one directory share the start.
    const [a, a2] = await Promise.all([
      ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirA }),
      ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirA }),
    ]);
    pids.push(a!.pid);
    expect(a2!.pid).toBe(a!.pid);
    const b = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirB });
    pids.push(b!.pid);
    expect(b!.pid).not.toBe(a!.pid);
    expect((await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirA }))?.pid).toBe(a!.pid);

    expect(a!.file).toBe(workbuddyGatewayFileFor(dirA, home));
    expect(isWorkbuddyDirGateway(a!.file, home)).toBe(true);
    expect(isWorkbuddyDirGateway(workbuddyGatewayFile(home), home)).toBe(false);
    expect(a!.cwd).toBe(await realpath(dirA));
    expect(JSON.parse(await readFile(a!.file, "utf8"))).toMatchObject({ pid: a!.pid, cwd: await realpath(dirA), credentials: "own-file" });
    if (!isWin) expect((await stat(a!.file)).mode & 0o777).toBe(0o600);
    expect(existsSync(workbuddyGatewayFile(home))).toBe(false);

    for (const [gw, dir] of [
      [a!, dirA],
      [b!, dirB],
    ] as const) {
      expect(await realpath((await runOf(home, gw.pid)).cwd)).toBe(await realpath(dir));
      expect((await runOf(home, gw.pid)).configDir).toBe(workbuddyCliDir(home));
      expect((await envOf(home, gw.pid)).productConfig).toBe(JSON.stringify({ authentication: { id: WORKBUDDY_GATEWAY_AUTH_ID } }));
    }
  }, 30_000);

  it("sends every directory to the shared gateway while the login can only live in memory", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home, { ownLogin: false });
    const dir = join(home, "proj");
    await mkdir(dir);
    const gw = await ensureWorkbuddyGateway(home, { cli: { node: process.execPath, entry: fake }, timeoutMs: 15_000, cwd: dir });
    pids.push(gw!.pid);
    expect(gw!.file).toBe(workbuddyGatewayFile(home));
    expect(gw!.cwd).toBeUndefined();
    expect(await realpath((await runOf(home, gw!.pid)).cwd)).toBe(await realpath(workbuddyCliDir(home)));
  });

  it("keeps directories on a shared gateway holding the only login in memory, until a login is saved", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const dir = join(home, "proj");
    await mkdir(dir);
    const old = await memoryGateway(home, fake);
    await writeFile(join(home, "signed-in"), "");

    // A directory gateway would need a new sign-in (nobody may be at the computer): the task goes to the shared one.
    const gw = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dir });
    expect(gw).toMatchObject({ pid: old.pid, file: workbuddyGatewayFile(home) });
    expect(gw!.cwd).toBeUndefined();
    expect(existsSync(workbuddyGatewayFileFor(dir, home))).toBe(false);

    // The desktop's own login doesn't count.
    await mkdir(workbuddyAuthDir(home), { recursive: true });
    await writeFile(join(workbuddyAuthDir(home), "workbuddy-desktop.info"), "{}");
    expect((await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dir }))?.pid).toBe(old.pid);

    // Once the gateways' login is in its file, the directory gets its own, and the shared one is left alone.
    await writeFile(join(workbuddyAuthDir(home), `${WORKBUDDY_GATEWAY_AUTH_ID}.info`), "{}");
    const own = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dir });
    pids.push(own!.pid);
    expect(own!.pid).not.toBe(old.pid);
    expect(own!.file).toBe(workbuddyGatewayFileFor(dir, home));
    expect(alive(old.pid)).toBe(true);
  }, 30_000);

  it("gives a directory its own gateway when the in-memory shared one has nobody signed in or is gone", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const dirA = join(home, "proj-a");
    const dirB = join(home, "proj-b");
    await mkdir(dirA);
    await mkdir(dirB);
    const old = await memoryGateway(home, fake);

    const a = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirA });
    pids.push(a!.pid);
    expect(a!.file).toBe(workbuddyGatewayFileFor(dirA, home));

    process.kill(old.pid);
    await old.exited;
    await writeFile(join(home, "signed-in"), "");
    const b = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: dirB });
    pids.push(b!.pid);
    expect(b!.file).toBe(workbuddyGatewayFileFor(dirB, home));
  }, 30_000);

  it("looks for the gateways' login where the CLI saves it on each platform", async () => {
    const auth = (...base: string[]) => join("/h", ...base, "CodeBuddyExtension", "Data", "Public", "auth");
    expect(workbuddyAuthDir("/h", "darwin")).toBe(auth("Library", "Application Support"));
    expect(workbuddyAuthDir("/h", "win32")).toBe(auth("AppData", "Local"));
    expect(workbuddyAuthDir("/h", "linux")).toBe(auth(".local", "share"));

    const home = await tempHome();
    expect(await workbuddyGatewayLoginSaved(home)).toBe(false);
    await mkdir(workbuddyAuthDir(home), { recursive: true });
    await writeFile(join(workbuddyAuthDir(home), "workbuddy-desktop.info"), "{}");
    expect(await workbuddyGatewayLoginSaved(home)).toBe(false);
    // A custom endpoint adds a suffix (the CLI's resolveCustomAuthId).
    await writeFile(join(workbuddyAuthDir(home), `${WORKBUDDY_GATEWAY_AUTH_ID}-wb-example_com.info`), "{}");
    expect(await workbuddyGatewayLoginSaved(home)).toBe(true);
  });

  it("stops idle gateways and the least recently used beyond the limit, never one a task is on", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const gws: WorkbuddyGatewayHandle[] = [];
    for (const name of ["a", "b", "c"]) {
      await mkdir(join(home, name));
      const gw = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000, cwd: join(home, name) });
      pids.push(gw!.pid);
      gws.push(gw!);
    }
    const [a, b, c] = gws as [WorkbuddyGatewayHandle, WorkbuddyGatewayHandle, WorkbuddyGatewayHandle];
    const now = Date.now();
    await usedAt(a.file, now - 2 * 3600_000); // idle
    await usedAt(b.file, now - 2 * 3600_000); // idle, but a task is on it
    await usedAt(c.file, now - 60_000);

    expect(await reapWorkbuddyGateways(home, { cli, inUse: new Set([b.file]), idleMs: 30 * 60_000, max: 4 })).toEqual([a.file]);
    expect(alive(a.pid)).toBe(false);
    expect(existsSync(a.file)).toBe(false);
    expect(alive(b.pid) && alive(c.pid)).toBe(true);

    // Over the limit: the busy one stays even though it is the oldest.
    expect(await reapWorkbuddyGateways(home, { cli, inUse: new Set([b.file]), idleMs: 30 * 60_000, max: 1 })).toEqual([c.file]);
    expect(alive(b.pid)).toBe(true);
    expect(alive(c.pid)).toBe(false);

    // A task just finished on it: the idle clock starts again.
    await touchWorkbuddyGateway(b.file);
    expect(await reapWorkbuddyGateways(home, { cli, idleMs: 30 * 60_000 })).toEqual([]);
    expect(await stopWorkbuddyGateway(b.file, home)).toBe(true);
    expect(alive(b.pid)).toBe(false);
    expect(existsSync(b.file)).toBe(false);
  }, 60_000);

  it("stops an idle shared gateway only when its login is in its own file", async () => {
    const home = await tempHome();
    const fake = await fakeCli(home);
    const cli = { node: process.execPath, entry: fake };
    const later = Date.now() + 2 * 3600_000;

    const memory = await memoryGateway(home, fake);
    expect(await reapWorkbuddyGateways(home, { cli, idleMs: 30 * 60_000, now: later })).toEqual([]);
    expect(alive(memory.pid)).toBe(true);
    process.kill(memory.pid);
    await memory.exited;

    const shared = await ensureWorkbuddyGateway(home, { cli, timeoutMs: 15_000 });
    pids.push(shared!.pid);
    expect(await reapWorkbuddyGateways(home, { cli, inUse: new Set([shared!.file]), idleMs: 30 * 60_000, now: later })).toEqual([]);
    expect(await reapWorkbuddyGateways(home, { cli, idleMs: 30 * 60_000, now: later })).toEqual([workbuddyGatewayFile(home)]);
    expect(alive(shared!.pid)).toBe(false);
  }, 30_000);

  it("names a directory's session folder exactly as the 5.8.3 CLI does", () => {
    // Expected values come from the CLI's own compressWorkspacePathName.
    expect(workbuddyProjectDirName("/Users/haixingdong/.memento/workbuddy-cli")).toBe("Users-haixingdong-.memento-workbuddy-cli");
    expect(workbuddyProjectDirName("C:\\Users\\Admin\\WorkBuddy\\proj")).toBe("C-Users-Admin-WorkBuddy-proj");
    expect(workbuddyProjectDirName("/a//b/")).toBe("a-b");
    expect(workbuddyProjectDirName(`/Users/测试/${"项目目录".repeat(30)}`)).toBe(`Users-测试-${"项目目录".repeat(14).slice(0, 55)}-rne14d`);
    expect(workbuddyProjectDirName(`/x/${"y".repeat(300)}`)).toBe(`x-${"y".repeat(178)}-1wla1zk`);
  });

  it("copies a session from another directory's folder so the new gateway can resume it", async () => {
    const home = await tempHome();
    const cliDir = workbuddyCliDir(home);
    const dir = join(home, "proj");
    await mkdir(dir);
    await mkdir(cliDir, { recursive: true });
    const projects = join(cliDir, "projects");
    const id = "0f8b3c1e-2d4a-4b6c-8e9f-a1b2c3d4e5f6";
    // Where 1.0.85 ran it (the shared gateway's folder), and an older copy elsewhere.
    const shared = join(projects, workbuddyProjectDirName(cliDir));
    const stale = join(projects, "Users-someone-old");
    for (const [d, text] of [
      [shared, "newest"],
      [stale, "older"],
    ] as const) {
      await mkdir(join(d, id, "tool-results"), { recursive: true });
      await writeFile(join(d, `${id}.jsonl`), text);
      await writeFile(join(d, `${id}.meta.json`), `{"title":"${text}"}`);
      await writeFile(join(d, id, "tool-results", "r1.txt"), text);
    }
    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(stale, `${id}.jsonl`), past, past);

    expect(await adoptWorkbuddySession(id, dir, home)).toBe(true);
    const target = join(projects, workbuddyProjectDirName(dir));
    expect(await readFile(join(target, `${id}.jsonl`), "utf8")).toBe("newest");
    expect(await readFile(join(target, `${id}.meta.json`), "utf8")).toBe('{"title":"newest"}');
    expect(await readFile(join(target, id, "tool-results", "r1.txt"), "utf8")).toBe("newest");
    // Copied, not moved.
    expect(existsSync(join(shared, `${id}.jsonl`))).toBe(true);

    // Already there (it may have grown since), unknown, or not a session id: nothing to do.
    await writeFile(join(target, `${id}.jsonl`), "newest + more turns");
    expect(await adoptWorkbuddySession(id, dir, home)).toBe(false);
    expect(await readFile(join(target, `${id}.jsonl`), "utf8")).toBe("newest + more turns");
    expect(await adoptWorkbuddySession("11111111-2222-3333-4444-555555555555", dir, home)).toBe(false);
    expect(await adoptWorkbuddySession("../../etc", dir, home)).toBe(false);
  });

  it.skipIf(isWin)("runner uses the gateway named for its task and leaves out the directory note there", async () => {
    const home = await tempHome();
    let promptText = "";
    const server = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (req.headers.authorization !== "Bearer own") {
        res.statusCode = 401;
        return res.end();
      }
      if (url === "/api/v1/acp/connect") return res.end(JSON.stringify({ connectionId: "c1" }));
      const msg = JSON.parse(await body(req));
      res.setHeader("Content-Type", "text/event-stream");
      if (msg.method === "session/new") return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } })}\n\n`);
      if (msg.method === "session/prompt") {
        promptText = msg.params.prompt.map((b: { text?: string }) => b.text ?? "").join("");
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好了" } } } })}\n\n`);
        return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n\n`);
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const dir = join(home, "proj");
    await mkdir(dir);
    const own = workbuddyGatewayFileFor(dir, home);
    await mkdir(join(home, ".memento", "workbuddy-gateways"), { recursive: true });
    await writeFile(own, JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, password: "own", pid: process.pid, cwd: await realpath(dir), credentials: "own-file" }));
    // The shared one is down; the runner must not need it.
    await writeFile(workbuddyGatewayFile(home), JSON.stringify({ endpoint: "http://127.0.0.1:9", password: "x", pid: process.pid }));

    const child = spawn(process.execPath, [RUNNER, "-p", "改个文件"], {
      cwd: dir,
      env: { ...process.env, HOME: home, USERPROFILE: home, MEMENTO_WORKBUDDY_GATEWAY_FILE: own },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    expect(await new Promise<number | null>((r) => child.on("close", r))).toBe(0);
    expect(stdout).toContain("好了");
    expect(promptText).toContain("改个文件");
    expect(promptText).not.toContain("本任务的工作目录");
  }, 30_000);

  it("syncs sessions bidirectionally between WorkBuddy Desktop (~/.workbuddy) and Memento's managed gateway", async () => {
    const home = await tempHome();
    const projDir = join(home, "my-app");
    await mkdir(projDir, { recursive: true });
    const desktopRoot = join(home, ".workbuddy");
    const desktopProjDir = join(desktopRoot, "projects", workbuddyProjectDirName(projDir));
    const cliDir = workbuddyCliDir(home);
    const cliProjDir = join(cliDir, "projects", workbuddyProjectDirName(projDir));
    await mkdir(desktopProjDir, { recursive: true });

    // Seed a real workbuddy.db with Desktop's sessions + workspaces schema.
    const sqliteMod = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              get: (...args: unknown[]) => Record<string, unknown> | undefined;
              run: (...args: unknown[]) => void;
            };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    const dbPath = join(desktopRoot, "workbuddy.db");
    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          user_id TEXT NOT NULL,
          title TEXT,
          status TEXT NOT NULL DEFAULT 'Pending',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_activity_at INTEGER,
          is_playground INTEGER NOT NULL DEFAULT 0,
          source_mode TEXT,
          mode TEXT,
          permission_mode TEXT,
          transport TEXT NOT NULL DEFAULT 'local',
          unread INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER NOT NULL);
      `);
      db.prepare(
        "INSERT INTO sessions (id, cwd, user_id, title, status, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, 'completed', 1000, 1000, 1000)",
      ).run("desktop-orig-1111", projDir, "user-wb-1", "桌面端原会话");
      db.close();
    }

    // 1) Desktop -> Memento: adopt a session created in WorkBuddy Desktop.
    const desktopSid = "desktop-orig-1111";
    await writeFile(join(desktopProjDir, `${desktopSid}.jsonl`), '{"type":"message","role":"user","content":"desktop turn 1"}\n');
    await writeFile(join(desktopProjDir, `${desktopSid}.meta.json`), '{"title":"桌面端原会话"}');
    expect(await adoptWorkbuddySession(desktopSid, projDir, home)).toBe(true);
    expect(await readFile(join(cliProjDir, `${desktopSid}.jsonl`), "utf8")).toContain("desktop turn 1");

    // Desktop gets a newer turn -> re-adopting refreshes the gateway copy.
    const future = new Date(Date.now() + 5_000);
    await writeFile(
      join(desktopProjDir, `${desktopSid}.jsonl`),
      '{"type":"message","role":"user","content":"desktop turn 1"}\n{"type":"message","role":"user","content":"desktop turn 2"}\n',
    );
    await utimes(join(desktopProjDir, `${desktopSid}.jsonl`), future, future);
    expect(await adoptWorkbuddySession(desktopSid, projDir, home)).toBe(true);
    expect(await readFile(join(cliProjDir, `${desktopSid}.jsonl`), "utf8")).toContain("desktop turn 2");

    // 2) Memento -> Desktop: gateway appends turn 3 -> sync back to Desktop & update workbuddy.db in place.
    const evenLater = new Date(Date.now() + 10_000);
    await writeFile(
      join(cliProjDir, `${desktopSid}.jsonl`),
      '{"type":"message","role":"user","content":"desktop turn 1"}\n{"type":"message","role":"user","content":"desktop turn 2"}\n{"type":"message","role":"assistant","content":"memento turn 3"}\n',
    );
    await utimes(join(cliProjDir, `${desktopSid}.jsonl`), evenLater, evenLater);
    const res1 = await syncWorkbuddySessionToDesktop(desktopSid, { cwd: projDir, gatewayCwd: projDir, title: "新标题", home });
    expect(res1.synced).toBe(true);
    expect(await readFile(join(desktopProjDir, `${desktopSid}.jsonl`), "utf8")).toContain("memento turn 3");
    expect(await findWorkbuddyDesktopSessionDir(desktopSid, home)).toBe(desktopProjDir);

    // 3) Brand-new session created in Memento -> mirrored into Desktop projects + inserted in workbuddy.db.
    const newSid = "memento-new-2222";
    await writeFile(join(cliProjDir, `${newSid}.jsonl`), '{"type":"message","role":"user","content":"from memento"}\n');
    // Before sync, watcher watches the managed-gateway copy (not shadowed yet).
    expect(hasWorkbuddyDesktopSession(newSid, home)).toBe(false);
    expect(isWatchedFile(join(cliProjDir, `${newSid}.jsonl`), "workbuddy", home)).toBe(true);

    const res2 = await syncWorkbuddySessionToDesktop(newSid, { cwd: projDir, gatewayCwd: projDir, title: "新建的 Memento 对话", home, status: "running" });
    expect(res2.synced).toBe(true);
    expect(existsSync(join(desktopProjDir, `${newSid}.jsonl`))).toBe(true);
    // After sync, watcher skips the shadowed managed-gateway copy and watches only Desktop's canonical copy.
    expect(hasWorkbuddyDesktopSession(newSid, home)).toBe(true);
    expect(isWatchedFile(join(cliProjDir, `${newSid}.jsonl`), "workbuddy", home)).toBe(false);
    expect(isWatchedFile(join(desktopProjDir, `${newSid}.jsonl`), "workbuddy", home)).toBe(true);

    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(dbPath);
      const runningRow = db.prepare("SELECT status FROM sessions WHERE id = ?").get(newSid);
      expect(runningRow?.status).toBe("running");
      db.close();
    }
    // Unchanged in-progress tick skips redundant work
    const resNoop = await syncWorkbuddySessionToDesktop(newSid, { cwd: projDir, gatewayCwd: projDir, title: "新建的 Memento 对话", home, status: "running" });
    expect(resNoop.synced).toBe(false);
    // Completing flips status back to 'completed'
    const resDone = await syncWorkbuddySessionToDesktop(newSid, { cwd: projDir, gatewayCwd: projDir, title: "新建的 Memento 对话", home, status: "completed" });
    expect(resDone.synced).toBe(true);

    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(dbPath);
      const updated = db.prepare("SELECT title, updated_at FROM sessions WHERE id = ?").get(desktopSid);
      expect(updated?.title).toBe("桌面端原会话"); // preserves existing Desktop title
      expect(Number(updated?.updated_at)).toBeGreaterThan(1000);
      const inserted = db.prepare("SELECT cwd, user_id, title, status, transport FROM sessions WHERE id = ?").get(newSid);
      expect(inserted).toMatchObject({ cwd: projDir, user_id: "user-wb-1", title: "新建的 Memento 对话", status: "completed", transport: "local" });
      const ws = db.prepare("SELECT path FROM workspaces WHERE path = ?").get(projDir);
      expect(ws?.path).toBe(projDir);
      db.close();
    }
  });
});
