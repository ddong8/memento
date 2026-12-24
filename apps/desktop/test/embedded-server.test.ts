import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  buildEmbeddedEnv,
  buildPgExecEnv,
  cleanupStalePostmasterPid,
  EMBEDDED_CHILD_MAX_OLD_SPACE_MB,
  EmbeddedServer,
  hasPgvectorInstalled,
  installBundledPgvector,
  isAddressInUseError,
  locateEmbeddedPgNative,
  locateEmbeddedWebDir,
  migrateServerData,
  pruneOldBackups,
  rotateLogIfNeeded,
  withMaxOldSpaceSize,
  type EmbeddedHealthSnapshot,
  type EmbeddedProcessHandle,
} from "../src/embedded-server";
import { parseEnv } from "../src/local-server";

describe("embedded single-installer server helpers", () => {
  const tmpRoots: string[] = [];
  const mkTmp = () => {
    const d = mkdtempSync(join(tmpdir(), "memento-emb-"));
    tmpRoots.push(d);
    return d;
  };
  afterAll(() => {
    for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
  });

  it("builds persistent single-process standalone env without Docker or Redis", () => {
    const dir = mkTmp();
    const text = buildEmbeddedEnv({ port: 8770, pgPort: 54329, webPort: 38770, dataDir: dir, rand: (n) => "a".repeat(n * 2) });
    const env = parseEnv(text);
    expect(env.get("MEMENTO_REDIS_URL")).toBe("none");
    expect(env.get("MEMENTO_EMBEDDING_SERVER_URL")).toBe("none");
    expect(env.get("MEMENTO_ENABLE_SCHEDULER")).toBe("true");
    expect(env.get("MEMENTO_HOST")).toBe("127.0.0.1");
    expect(env.get("MEMENTO_PORT")).toBe("8770");
    expect(env.get("MEMENTO_WEB_UPSTREAM")).toBe("http://127.0.0.1:38770");
    expect(env.get("MEMENTO_STORAGE_DIR")).toBe(join(dir, "storage"));
    expect(env.get("MEMENTO_DATABASE_URL")).toContain("127.0.0.1:54329");
    expect(env.get("MEMENTO_SECRET_KEY")?.length).toBe(64);
    expect(env.get("MEMENTO_DATA_KEY")?.length).toBe(64);

    // Preserves existing secrets and custom embedding URL on restart
    const withCustomEmbed = new Map(env);
    withCustomEmbed.set("MEMENTO_EMBEDDING_SERVER_URL", "http://127.0.0.1:18002");
    const text2 = buildEmbeddedEnv({ port: 8770, pgPort: 54329, webPort: 38770, dataDir: dir, existing: withCustomEmbed, rand: (n) => "b".repeat(n * 2) });
    const env2 = parseEnv(text2);
    expect(env2.get("MEMENTO_SECRET_KEY")).toBe(env.get("MEMENTO_SECRET_KEY"));
    expect(env2.get("POSTGRES_PASSWORD")).toBe(env.get("POSTGRES_PASSWORD"));
    expect(env2.get("MEMENTO_EMBEDDING_SERVER_URL")).toBe("http://127.0.0.1:18002");
  });

  it("locates embedded postgres native tree, web standalone dir, and prebuilt pgvector files", () => {
    const bundle = mkTmp();
    const pgBin = join(bundle, "embedded-pg", "native", "bin");
    const pgLib = join(bundle, "embedded-pg", "native", "lib", "postgresql");
    const pgExt = join(bundle, "embedded-pg", "native", "share", "postgresql", "extension");
    const webEntryDir = join(bundle, "web", "apps", "web");
    mkdirSync(pgBin, { recursive: true });
    mkdirSync(pgLib, { recursive: true });
    mkdirSync(pgExt, { recursive: true });
    mkdirSync(webEntryDir, { recursive: true });
    writeFileSync(join(pgBin, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(webEntryDir, "server.js"), "");

    const found = locateEmbeddedPgNative(bundle);
    expect(found).toBe(join(bundle, "embedded-pg", "native"));
    expect(locateEmbeddedWebDir(bundle)).toBe(join(bundle, "web"));
    expect(hasPgvectorInstalled(found!)).toBe(false);

    mkdirSync(join(bundle, "pgvector", "lib"), { recursive: true });
    mkdirSync(join(bundle, "pgvector", "extension"), { recursive: true });
    writeFileSync(join(bundle, "pgvector", "lib", "vector.so"), "bin");
    writeFileSync(join(bundle, "pgvector", "extension", "vector.control"), "ctrl");

    expect(installBundledPgvector(bundle, found!)).toBe(true);
    expect(hasPgvectorInstalled(found!)).toBe(true);
    expect(existsSync(join(pgLib, "vector.so"))).toBe(true);
    expect(existsSync(join(pgExt, "vector.control"))).toBe(true);
  });

  it("all embedded packaging scripts pass verbatimSymlinks: true whenever dereference: false is used", () => {
    const scripts = [
      join(__dirname, "..", "scripts", "build.mjs"),
      join(__dirname, "..", "..", "..", "packages", "server", "embedded", "stage-embedded.mjs"),
      join(__dirname, "..", "..", "..", "packages", "server", "scripts", "pack-standalone.mjs"),
    ];
    for (const file of scripts) {
      const src = readFileSync(file, "utf8");
      const lines = src.split(/\r?\n/).filter((l) => l.includes("dereference: false"));
      expect(lines.length, `${file} should preserve symlinks`).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line, `${file} must set verbatimSymlinks: true to avoid absolute build-runner symlinks`).toContain("verbatimSymlinks: true");
      }
    }
    // Linux @embedded-postgres packages rely on postinstall + pg-symlinks.json to create libicuuc.so.60 etc.
    const stageSrc = readFileSync(join(__dirname, "..", "..", "..", "packages", "server", "embedded", "stage-embedded.mjs"), "utf8");
    expect(stageSrc).not.toContain('"--ignore-scripts"');
    expect(stageSrc).toContain("pg-symlinks.json");
  });

  it("builds Windows PG exec env with LC_MESSAGES=C and case-safe COMSPEC shim when cmd-noautorun.exe is present", () => {
    const nativeDir = mkTmp();
    mkdirSync(join(nativeDir, "bin"), { recursive: true });
    const shimPath = join(nativeDir, "bin", "cmd-noautorun.exe");
    writeFileSync(shimPath, "shim");

    const winEnv = buildPgExecEnv(nativeDir, { ComSpec: "C:\\Windows\\System32\\cmd.exe", COMSPEC: "C:\\legacy\\cmd.exe", PATH: "x" }, "win32");
    expect(winEnv.LC_MESSAGES).toBe("C");
    expect(winEnv.ComSpec).toBe(shimPath);
    expect(winEnv.COMSPEC).toBeUndefined();
    expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === "comspec")).toEqual(["ComSpec"]);

    const macEnv = buildPgExecEnv(nativeDir, { PATH: "/usr/bin" }, "darwin");
    expect(macEnv.LC_MESSAGES).toBe("C");
    expect(macEnv.ComSpec).toBeUndefined();
  });

  it("migrates account data between two servers while keeping a local backup ZIP", async () => {
    const fakeZip = Buffer.from("PK\x03\x04fake-export-payload");
    let importedSize = 0;
    let sawFullParam = false;

    const src = createServer((req, res) => {
      if (req.url?.startsWith("/api/data/export")) {
        sawFullParam = req.url.includes("include_full=1");
        res.writeHead(200, { "content-type": "application/zip" });
        res.end(fakeZip);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const dst = createServer((req, res) => {
      if (req.url === "/api/data/import" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          importedSize = Buffer.concat(chunks).byteLength;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, counts: { documents: 12, user_memories: 5 }, warnings: [] }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => src.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => dst.listen(0, "127.0.0.1", () => r()));
    try {
      const srcPort = (src.address() as { port: number }).port;
      const dstPort = (dst.address() as { port: number }).port;
      const backupDir = mkTmp();
      const res = await migrateServerData({
        fromUrl: `http://127.0.0.1:${srcPort}`,
        fromToken: "tok-src",
        toUrl: `http://127.0.0.1:${dstPort}`,
        toToken: "tok-dst",
        backupDir,
      });
      expect(res.ok).toBe(true);
      expect(sawFullParam).toBe(true);
      expect(importedSize).toBeGreaterThan(fakeZip.byteLength);
      expect(res.counts?.documents).toBe(12);
      expect(res.counts?.user_memories).toBe(5);
      expect(res.backupPath && existsSync(res.backupPath)).toBe(true);
      expect(readFileSync(res.backupPath!).equals(fakeZip)).toBe(true);
      // Temp staging files must always be cleaned up (only the promoted backup zip remains)
      expect(readdirSync(backupDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("streams multi-chunk migrateServerData via temp file + openAsBlob and cleans up temp files on empty/failed exports", async () => {
    // 1) Multi-chunk 256 KB stream round-trip
    const chunksOut = Array.from({ length: 16 }, (_, i) => Buffer.alloc(16 * 1024, 65 + i));
    const expectedPayload = Buffer.concat(chunksOut);
    let receivedMultipart = Buffer.alloc(0);

    const src = createServer((req, res) => {
      if (req.url?.startsWith("/api/data/export")) {
        res.writeHead(200, { "content-type": "application/zip" });
        let idx = 0;
        const pump = () => {
          if (idx >= chunksOut.length) {
            res.end();
            return;
          }
          res.write(chunksOut[idx++]!);
          setImmediate(pump);
        };
        pump();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const dst = createServer((req, res) => {
      if (req.url === "/api/data/import" && req.method === "POST") {
        const parts: Buffer[] = [];
        req.on("data", (c) => parts.push(Buffer.from(c)));
        req.on("end", () => {
          receivedMultipart = Buffer.concat(parts);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, counts: { conversations: 3 }, warnings: [] }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    // 2) Empty export server to verify temp file cleanup in finally
    const emptySrc = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/zip" });
      res.end();
    });

    await Promise.all([
      new Promise<void>((r) => src.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => dst.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => emptySrc.listen(0, "127.0.0.1", () => r())),
    ]);
    try {
      const srcPort = (src.address() as AddressInfo).port;
      const dstPort = (dst.address() as AddressInfo).port;
      const emptyPort = (emptySrc.address() as AddressInfo).port;
      const backupDir = mkTmp();

      const res = await migrateServerData({
        fromUrl: `http://127.0.0.1:${srcPort}`,
        fromToken: "tok-src",
        toUrl: `http://127.0.0.1:${dstPort}`,
        toToken: "tok-dst",
        backupDir,
      });
      expect(res.ok).toBe(true);
      expect(res.backupPath && readFileSync(res.backupPath).equals(expectedPayload)).toBe(true);
      expect(receivedMultipart.includes(expectedPayload)).toBe(true);
      expect(readdirSync(backupDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

      const emptyBackupDir = mkTmp();
      const emptyRes = await migrateServerData({
        fromUrl: `http://127.0.0.1:${emptyPort}`,
        fromToken: "tok-src",
        toUrl: `http://127.0.0.1:${dstPort}`,
        toToken: "tok-dst",
        backupDir: emptyBackupDir,
      });
      expect(emptyRes.ok).toBe(false);
      expect(emptyRes.error).toContain("空");
      expect(readdirSync(emptyBackupDir)).toEqual([]);
    } finally {
      src.close();
      dst.close();
      emptySrc.close();
    }
  });

  it("cleans stale postmaster.pid for dead PIDs while leaving live PIDs untouched", () => {
    const pgDir = mkTmp();
    const pidFile = join(pgDir, "postmaster.pid");
    writeFileSync(pidFile, "999999\n/tmp/pg\n1700000000\n54329\n");
    expect(cleanupStalePostmasterPid(pgDir, () => false)).toBe(true);
    expect(existsSync(pidFile)).toBe(false);

    writeFileSync(pidFile, `${process.pid}\n/tmp/pg\n1700000000\n54329\n`);
    expect(cleanupStalePostmasterPid(pgDir, (pid) => pid === process.pid)).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
  });

  it("rotates pg.log when exceeding 5MB threshold and prunes backups beyond the newest 5", () => {
    const dir = mkTmp();
    const logPath = join(dir, "pg.log");
    writeFileSync(logPath, Buffer.alloc(1024, "x"));
    expect(rotateLogIfNeeded(logPath, 2048)).toBe(false);
    expect(existsSync(`${logPath}.1`)).toBe(false);

    writeFileSync(logPath, Buffer.alloc(4096, "y"));
    expect(rotateLogIfNeeded(logPath, 2048)).toBe(true);
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(`${logPath}.1`)).toBe(true);

    const backupDir = join(dir, "backups");
    mkdirSync(backupDir, { recursive: true });
    for (let i = 1; i <= 7; i++) {
      const f = join(backupDir, `migrate-2026-12-0${i}T00-00-00.zip`);
      writeFileSync(f, `zip-${i}`);
      const t = new Date(1700000000000 + i * 1000);
      utimesSync(f, t, t);
    }
    const removed = pruneOldBackups(backupDir, 5);
    expect(removed).toHaveLength(2);
    const remaining = readdirSync(backupDir).sort();
    expect(remaining).toEqual([
      "migrate-2026-12-03T00-00-00.zip",
      "migrate-2026-12-04T00-00-00.zip",
      "migrate-2026-12-05T00-00-00.zip",
      "migrate-2026-12-06T00-00-00.zip",
      "migrate-2026-12-07T00-00-00.zip",
    ]);
  });

  it("EmbeddedServer re-picks occupied saved port, deletes .pgpass.tmp, launches web+api concurrently, and auto-restarts crashed web", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "web", "apps", "web"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "web", "apps", "web", "server.js"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    // Occupy the saved HTTP port to force re-picking a free port and writing it back to .env
    const blocker: Server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const busyPort = (blocker.address() as AddressInfo).port;
    writeFileSync(join(dataDir, ".env"), buildEmbeddedEnv({ port: busyPort, pgPort: 54329, dataDir }));

    const spawnedEntries: Array<{ entry: string; port: number; exitCb?: (code: number | null) => void; server: Server }> = [];
    const activeServers: Server[] = [blocker];

    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        // Verify .pgpass.tmp exists during initdb and simulate PG_VERSION creation
        const pwArg = args.find((a) => a.startsWith("--pwfile="));
        expect(pwArg).toBeTruthy();
        expect(existsSync(pwArg!.slice("--pwfile=".length))).toBe(true);
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return { code: 3, out: "not running" };
      return { code: 0, out: "ok" };
    };

    const spawnServer = (entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      const isWeb = entry.endsWith("server.js");
      const port = Number(isWeb ? env.PORT : env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (isWeb && (req.url === "/build-id" || req.url === "/auth/login")) {
          res.writeHead(200);
          res.end("ok");
          return;
        }
        if (!isWeb && req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      activeServers.push(srv);

      const rec: { entry: string; port: number; exitCb?: (code: number | null) => void; server: Server } = {
        entry,
        port,
        server: srv,
      };
      spawnedEntries.push(rec);
      return {
        kill: () => {
          srv.close();
          srv.closeAllConnections?.();
        },
        onExit: (cb) => {
          rec.exitCb = cb;
        },
      };
    };

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: busyPort,
      spawnServer,
      runFileFn,
      restartBaseDelayMs: 40,
      maxRestartAttempts: 3,
      stopTimeoutMs: 120,
      pgHealthCheckIntervalMs: 0,
    });

    try {
      // Before start() is called (e.g. pure cloud mode), isActive() must be false so quit skips pg_ctl stop
      expect(emb.isActive()).toBe(false);

      const res = await emb.start();
      expect(res.ok).toBe(true);
      expect(emb.isActive()).toBe(true);
      expect(res.url).toBeTruthy();
      expect(res.url).not.toBe(`http://127.0.0.1:${busyPort}`);

      // Updated port must be persisted back to .env while MEMENTO_PREFERRED_PORT remains anchored at busyPort
      const updatedEnv = parseEnv(readFileSync(join(dataDir, ".env"), "utf8"));
      expect(updatedEnv.get("MEMENTO_PUBLIC_URL")).toBe(res.url);
      expect(updatedEnv.get("MEMENTO_PREFERRED_PORT")).toBe(String(busyPort));
      expect(emb.collectorToken()).toBe(updatedEnv.get("MEMENTO_COLLECTOR_TOKEN"));
      expect(existsSync(join(dataDir, ".pgpass.tmp"))).toBe(false);

      // Both web and api launched concurrently
      expect(spawnedEntries).toHaveLength(2);
      const webRecord = spawnedEntries.find((s) => s.entry.endsWith("server.js"))!;
      expect(webRecord).toBeTruthy();

      // Simulate unexpected web crash -> supervisor restarts web automatically with backoff
      webRecord.server.close();
      webRecord.exitCb?.(1);
      await new Promise((r) => setTimeout(r, 120));
      expect(spawnedEntries.filter((s) => s.entry.endsWith("server.js")).length).toBe(2);

      // Calling stop() suppresses further restarts and clears isActive()
      await emb.stop();
      expect(emb.isActive()).toBe(false);
      const latestWeb = spawnedEntries.filter((s) => s.entry.endsWith("server.js")).at(-1)!;
      latestWeb.exitCb?.(1);
      await new Promise((r) => setTimeout(r, 120));
      expect(spawnedEntries.filter((s) => s.entry.endsWith("server.js")).length).toBe(2);

      // Once the blocker releases the preferred port, the next start reclaims it instead of permanently drifting
      await new Promise<void>((r) => blocker.close(() => r()));
      const res2 = await emb.start();
      expect(res2.ok).toBe(true);
      expect(res2.url).toBe(`http://127.0.0.1:${busyPort}`);
      const reclaimedEnv = parseEnv(readFileSync(join(dataDir, ".env"), "utf8"));
      expect(reclaimedEnv.get("MEMENTO_PORT")).toBe(String(busyPort));
      expect(reclaimedEnv.get("MEMENTO_PREFERRED_PORT")).toBe(String(busyPort));
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("self-heals crashed embedded PostgreSQL before restarting api and passes -t 6 to pg_ctl stop (never pkill -f)", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pgRunning = false;
    const pgCmdLog: Array<{ bin: string; args: string[]; lcMessages?: string }> = [];
    const apiHandles: Array<{ exitCb?: (code: number | null) => void; server: Server }> = [];

    const runFileFn = async (bin: string, args: string[], env?: NodeJS.ProcessEnv) => {
      pgCmdLog.push({ bin, args, lcMessages: env?.LC_MESSAGES });
      if (bin.includes("initdb")) {
        expect(args).toContain("--encoding=UTF8");
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) {
        return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "not running" };
      }
      if (args.includes("start")) {
        pgRunning = true;
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    const spawnServer = (_entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      const port = Number(env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      const rec: { exitCb?: (code: number | null) => void; server: Server } = { server: srv };
      apiHandles.push(rec);
      return {
        kill: () => {
          srv.close();
          srv.closeAllConnections?.();
        },
        onExit: (cb) => {
          rec.exitCb = cb;
        },
      };
    };

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      requireWeb: false,
      spawnServer,
      runFileFn,
      restartBaseDelayMs: 30,
      maxRestartAttempts: 3,
      stopTimeoutMs: 120,
      pgHealthCheckIntervalMs: 0,
    });

    try {
      const res = await emb.start();
      expect(res.ok).toBe(true);
      expect(apiHandles).toHaveLength(1);
      expect(pgRunning).toBe(true);

      // Simulate unexpected PG crash leaving a stale postmaster.pid, followed by api exiting
      pgRunning = false;
      const stalePidFile = join(dataDir, "pg", "postmaster.pid");
      writeFileSync(stalePidFile, "99999999\n/tmp/pg\n1700000000\n54329\n");
      apiHandles[0]!.server.close();
      apiHandles[0]!.exitCb?.(1);

      await new Promise((r) => setTimeout(r, 150));

      // Supervisor must have probed pg_ctl status, removed stale postmaster.pid, restarted PG with UTF8, then respawned api
      expect(existsSync(stalePidFile)).toBe(false);
      expect(pgRunning).toBe(true);
      expect(apiHandles).toHaveLength(2);
      const startCalls = pgCmdLog.filter((c) => c.args.includes("start"));
      expect(startCalls.length).toBe(2);
      expect(startCalls[1]!.lcMessages).toBe("C");
      expect(startCalls[1]!.args.join(" ")).toContain("client_encoding=UTF8");

      await emb.stop();
      const stopCall = pgCmdLog.find((c) => c.args.includes("stop"));
      expect(stopCall).toBeTruthy();
      expect(stopCall!.args).toEqual(expect.arrayContaining(["-m", "fast", "-w", "-t", "6", "stop"]));
      expect(pgCmdLog.every((c) => !c.bin.includes("pkill"))).toBe(true);
    } finally {
      await emb.stop().catch(() => {});
      for (const h of apiHandles) {
        h.server.close();
        h.server.closeAllConnections?.();
      }
    }
  });

  it("retries automatically with a new port on bind TOCTOU (EADDRINUSE), reports crashed state after max restarts + recovers cleanly", async () => {
    expect(isAddressInUseError("Error: listen EADDRINUSE: address already in use 127.0.0.1:8770")).toBe(true);
    expect(isAddressInUseError("could not bind IPv4 address")).toBe(true);
    expect(isAddressInUseError("normal startup line")).toBe(false);

    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pgRunning = false;
    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
      if (args.includes("start")) {
        pgRunning = true;
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    const seenPorts: number[] = [];
    const activeServers: Server[] = [];
    const exitHooks: Array<(code: number | null) => void> = [];
    let spawnCount = 0;

    const spawnServer = (_entry: string, env: NodeJS.ProcessEnv, onLog: (line: string) => void): EmbeddedProcessHandle => {
      spawnCount += 1;
      const port = Number(env.MEMENTO_PORT);
      seenPorts.push(port);

      // First spawn loses TOCTOU race and exits with EADDRINUSE
      if (spawnCount === 1) {
        let cb: ((code: number | null) => void) | undefined;
        setTimeout(() => {
          onLog(`Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}`);
          cb?.(1);
        }, 15);
        return {
          kill: () => cb?.(0),
          onExit: (fn) => {
            cb = fn;
          },
        };
      }

      const srv = createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      activeServers.push(srv);
      let cb: ((code: number | null) => void) | undefined;
      return {
        kill: () => {
          srv.close();
          srv.closeAllConnections?.();
          cb?.(0);
        },
        onExit: (fn) => {
          cb = fn;
          exitHooks.push(fn);
        },
      };
    };

    const healthTransitions: EmbeddedHealthSnapshot[] = [];
    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      requireWeb: false,
      spawnServer,
      runFileFn,
      restartBaseDelayMs: 20,
      maxRestartAttempts: 2,
      pgHealthCheckIntervalMs: 0,
      stopTimeoutMs: 500,
      onHealthChange: (h) => healthTransitions.push(h),
    });

    try {
      const started = await emb.start();
      expect(started.ok).toBe(true);
      // First port collided -> second attempt automatically picked a distinct free port
      expect(seenPorts.length).toBe(2);
      expect(seenPorts[1]).not.toBe(seenPorts[0]);
      expect(emb.getHealth().state).toBe("running");

      // Exhaust maxRestartAttempts (2 restarts -> 3rd crash trips breaker into crashed state)
      for (let i = 0; i < 3; i++) {
        const latestExit = exitHooks[exitHooks.length - 1]!;
        const latestSrv = activeServers[activeServers.length - 1]!;
        latestSrv.close();
        latestSrv.closeAllConnections?.();
        latestExit(1);
        await new Promise((r) => setTimeout(r, 80));
      }

      const crashed = emb.getHealth();
      expect(crashed.state).toBe("crashed");
      expect(crashed.restartExhausted).toBe(true);
      expect(crashed.crashedRole).toBe("api");
      expect(crashed.lastError).toContain("连续异常退出");

      const st = await emb.status();
      expect(st.healthState).toBe("crashed");
      expect(st.restartExhausted).toBe(true);

      // Explicit recover() resets breaker and restores healthy running state
      const recovered = await emb.recover();
      expect(recovered.ok).toBe(true);
      expect(emb.getHealth().state).toBe("running");
      expect(emb.getHealth().restartExhausted).toBe(false);
      expect(emb.getHealth().lastError).toBeNull();
      expect(healthTransitions.some((h) => h.state === "crashed")).toBe(true);
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("independent PG watchdog detects standalone PG crashes even while api stays alive, and stop() waits gracefully for children before stopping PG", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pgRunning = false;
    let pgStartCount = 0;
    const timeline: string[] = [];
    const activeServers: Server[] = [];

    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
      if (args.includes("start")) {
        pgRunning = true;
        pgStartCount += 1;
        timeline.push(`pg:start:${pgStartCount}`);
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        timeline.push("pg:stop");
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    let apiHealthy = true;
    let apiSpawnCount = 0;
    let slowShutdownDelayMs = 220;

    const spawnServer = (_entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      apiSpawnCount += 1;
      const id = apiSpawnCount;
      const port = Number(env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (req.url === "/health") {
          if (apiHealthy) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
          } else {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "db_down" }));
          }
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      activeServers.push(srv);
      let exitCb: ((code: number | null) => void) | undefined;

      return {
        kill: () => {
          timeline.push(`api:${id}:sigterm`);
          setTimeout(() => {
            srv.close();
            srv.closeAllConnections?.();
            timeline.push(`api:${id}:exited`);
            exitCb?.(0);
          }, slowShutdownDelayMs);
        },
        forceKill: () => {
          timeline.push(`api:${id}:sigkill`);
          srv.close();
          srv.closeAllConnections?.();
          exitCb?.(137);
        },
        onExit: (cb) => {
          exitCb = cb;
        },
      };
    };

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      requireWeb: false,
      spawnServer,
      runFileFn,
      pgHealthCheckIntervalMs: 40,
      stopTimeoutMs: 1500,
    });

    try {
      const res = await emb.start();
      expect(res.ok).toBe(true);
      expect(pgStartCount).toBe(1);
      expect(apiSpawnCount).toBe(1);

      // Simulate standalone PostgreSQL crash while api process stays alive returning 500
      pgRunning = false;
      apiHealthy = false;
      const stalePid = join(dataDir, "pg", "postmaster.pid");
      writeFileSync(stalePid, "99999999\n/tmp/pg\n1700000000\n54329\n");

      await new Promise((r) => setTimeout(r, 450));

      // Independent PG watchdog must have detected PG down, cleaned postmaster.pid, restarted PG, and recycled unhealthy api
      expect(existsSync(stalePid)).toBe(false);
      expect(pgRunning).toBe(true);
      expect(pgStartCount).toBeGreaterThanOrEqual(2);
      expect(apiSpawnCount).toBeGreaterThanOrEqual(2);
      expect(emb.getHealth().state).toBe("running");

      // Stop must wait for the child's actual graceful exit (550ms > old hardcoded 400ms) BEFORE calling pg_ctl stop
      apiHealthy = true;
      slowShutdownDelayMs = 550;
      timeline.length = 0;
      const t0 = Date.now();
      await emb.stop();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(480);
      const exitedIdx = timeline.findIndex((e) => e.endsWith(":exited"));
      const pgStopIdx = timeline.indexOf("pg:stop");
      expect(exitedIdx).toBeGreaterThan(-1);
      expect(pgStopIdx).toBeGreaterThan(exitedIdx);
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("real forked HTTP lifecycle: falls back on port conflict, waits for /health/ready (503 -> 200) alongside /health, and drains gracefully on stop()", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    // Write a real Node HTTP server script forked by EmbeddedServer's default spawner:
    // - /health answers 200 immediately (liveness)
    // - /health/ready returns 503 not_ready for the first 2 probes, then 200 ok (readiness)
    // - On SIGTERM: flips /health/ready to 503 draining, closes HTTP server, and exits cleanly
    const serverScript = `
import http from "node:http";
const port = Number(process.env.MEMENTO_PORT);
let readyProbes = 0;
let draining = false;
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", version: "test-lifecycle" }));
    return;
  }
  if (req.url === "/health/ready") {
    readyProbes += 1;
    if (draining) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "draining", db: "ok" }));
      return;
    }
    if (readyProbes < 3) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "not_ready", db: "initializing" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", db: "ok", redis: "local", cluster: "local", probes: readyProbes }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1", () => {
  console.log("REAL_SERVER_LISTENING:" + port);
});
process.on("SIGTERM", () => {
  draining = true;
  console.log("REAL_SERVER_DRAINING");
  setTimeout(() => {
    srv.close(() => {
      console.log("REAL_SERVER_CLOSED");
      process.exit(0);
    });
    srv.closeAllConnections?.();
  }, 60);
});
`;
    writeFileSync(join(bundle, "server", "main.mjs"), serverScript, "utf8");

    // Occupy the preferred port with a real TCP server to force port conflict fallback
    const blocker = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const occupiedPort = (blocker.address() as AddressInfo).port;

    let pgRunning = false;
    const lifecycleEvents: string[] = [];
    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
      if (args.includes("start")) {
        pgRunning = true;
        lifecycleEvents.push("pg:start");
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        lifecycleEvents.push("pg:stop");
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    // NOTE: No spawnServer mock — uses EmbeddedServer's REAL default child_process.fork spawner!
    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: occupiedPort,
      requireWeb: false,
      runFileFn,
      pgHealthCheckIntervalMs: 0,
      stopTimeoutMs: 2500,
    });

    const logs: string[] = [];
    try {
      const started = await emb.start((line) => {
        logs.push(line);
        if (line.includes("REAL_SERVER_CLOSED")) lifecycleEvents.push("child:closed");
      });
      expect(started.ok, `start failed: ${started.error}`).toBe(true);
      expect(started.url).toBeTruthy();
      expect(started.url).not.toBe(`http://127.0.0.1:${occupiedPort}`);
      expect(logs.some((l) => l.includes("REAL_SERVER_LISTENING:"))).toBe(true);

      // Verify live HTTP /health and /health/ready endpoints on the real forked child
      const healthRes = await fetch(`${started.url}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: "ok", version: "test-lifecycle" });

      const readyRes = await fetch(`${started.url}/health/ready`);
      expect(readyRes.status).toBe(200);
      const readyBody = (await readyRes.json()) as { status: string; db: string; probes: number };
      expect(readyBody.status).toBe("ok");
      expect(readyBody.db).toBe("ok");
      // Proves start() waited through the initial 503 not_ready probes until >=3rd probe returned 200
      expect(readyBody.probes).toBeGreaterThanOrEqual(4);
      expect(await emb.readyCheck(started.url)).toBe(true);

      // Graceful stop: sends SIGTERM, child drains & closes BEFORE pg_ctl stop runs
      await emb.stop();
      expect(emb.getHealth().state).toBe("stopped");
      expect(lifecycleEvents).toContain("pg:stop");
      // Windows terminates forked children via TerminateProcess without firing JS SIGTERM handlers;
      // POSIX runners verify the full in-process SIGTERM drain log & ordering before pg_ctl stop.
      if (process.platform !== "win32") {
        expect(logs.some((l) => l.includes("REAL_SERVER_DRAINING"))).toBe(true);
        expect(lifecycleEvents.indexOf("child:closed")).toBeGreaterThan(-1);
        expect(lifecycleEvents.indexOf("pg:stop")).toBeGreaterThan(lifecycleEvents.indexOf("child:closed"));
      }

      // After stop(), both /health and /health/ready are unreachable
      expect(await emb.healthy(started.url)).toBe(false);
      expect(await emb.readyCheck(started.url)).toBe(false);
    } finally {
      await emb.stop().catch(() => {});
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it("caps embedded web and api V8 heap via NODE_OPTIONS without clobbering existing flags", async () => {
    expect(EMBEDDED_CHILD_MAX_OLD_SPACE_MB).toBe(512);
    expect(withMaxOldSpaceSize(undefined)).toBe("--max-old-space-size=512");
    expect(withMaxOldSpaceSize("")).toBe("--max-old-space-size=512");
    expect(withMaxOldSpaceSize("--dns-result-order=ipv4first")).toBe("--dns-result-order=ipv4first --max-old-space-size=512");
    expect(withMaxOldSpaceSize("--max-old-space-size=1024 --enable-source-maps")).toBe("--max-old-space-size=1024 --enable-source-maps");
    expect(withMaxOldSpaceSize("--max_old_space_size=768")).toBe("--max_old_space_size=768");

    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "web", "apps", "web"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "// fake");
    writeFileSync(join(bundle, "web", "apps", "web", "server.js"), "// fake");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    const spawnedEnvs: Array<{ entry: string; nodeOptions?: string }> = [];
    const activeServers: Server[] = [];
    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      pgHealthCheckIntervalMs: 0,
      runFileFn: async (bin, args) => {
        if (bin.includes("initdb")) writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        if (args.includes("status")) return { code: 3, out: "stopped" };
        return { code: 0, out: "ok" };
      },
      spawnServer: (entry, env) => {
        spawnedEnvs.push({ entry, nodeOptions: env.NODE_OPTIONS });
        const port = Number(env.PORT || env.MEMENTO_PORT);
        const srv = createServer((req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", url: req.url }));
        });
        srv.listen(port, "127.0.0.1");
        activeServers.push(srv);
        let exitCb: ((code: number | null) => void) | undefined;
        return {
          kill: () => {
            srv.close();
            srv.closeAllConnections?.();
            exitCb?.(0);
          },
          onExit: (cb) => {
            exitCb = cb;
          },
        };
      },
    });

    try {
      const started = await emb.start();
      expect(started.ok).toBe(true);
      expect(spawnedEnvs).toHaveLength(2);
      for (const spawned of spawnedEnvs) {
        expect(spawned.nodeOptions).toContain("--max-old-space-size=");
      }
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("intentional stop during PG watchdog recovery never triggers twin API spawns, crash counting, or crash exhaustion", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pgRunning = false;
    let apiSpawnCount = 0;
    const activeServers: Server[] = [];
    const apiStates: Array<{ healthy: boolean }> = [];

    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
      if (args.includes("start")) {
        pgRunning = true;
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    const spawnServer = (_entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      apiSpawnCount += 1;
      const state = { healthy: true };
      apiStates.push(state);
      const port = Number(env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (req.url === "/health/ready" || req.url === "/health") {
          if (state.healthy) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
          } else {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "not_ready" }));
          }
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      activeServers.push(srv);
      let exitCb: ((code: number | null) => void) | undefined;
      return {
        kill: () => {
          srv.close();
          srv.closeAllConnections?.();
          setTimeout(() => exitCb?.(0), 10);
        },
        onExit: (cb) => {
          exitCb = cb;
        },
      };
    };

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      requireWeb: false,
      spawnServer,
      runFileFn,
      restartBaseDelayMs: 25,
      maxRestartAttempts: 2,
      pgHealthCheckIntervalMs: 35,
      stopTimeoutMs: 500,
    });

    try {
      const res = await emb.start();
      expect(res.ok).toBe(true);
      expect(apiSpawnCount).toBe(1);

      // Trigger 3 consecutive PG crashes (more than maxRestartAttempts=2) where watchdog intentionally recycles API
      for (let round = 1; round <= 3; round++) {
        apiStates[apiStates.length - 1]!.healthy = false;
        pgRunning = false;
        // Wait for watchdog detection + intentional terminate + replacement spawn + longer than restartBaseDelayMs
        await new Promise((r) => setTimeout(r, 140));
        expect(pgRunning).toBe(true);
        expect(apiSpawnCount).toBe(1 + round);
        expect(emb.getHealth().apiRestartAttempts).toBe(0);
        expect(emb.getHealth().restartExhausted).toBe(false);
        expect(emb.getHealth().state).toBe("running");
      }
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }

    // Dedicated twin-spawn regression: API crashes unexpectedly (scheduling 180ms apiRestartTimer),
    // PG watchdog runs at 35ms, clears apiRestartTimer, spawns exactly 1 replacement API, and 250ms later still only 1 replacement exists.
    const bundle2 = mkTmp();
    const dataDir2 = mkTmp();
    mkdirSync(join(bundle2, "server"), { recursive: true });
    mkdirSync(join(bundle2, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle2, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle2, "server", "main.mjs"), "");
    writeFileSync(join(bundle2, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle2, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pg2Running = false;
    let api2Spawns = 0;
    const servers2: Server[] = [];
    const exitCbs2: Array<(code: number | null) => void> = [];
    const emb2 = new EmbeddedServer({
      bundleDir: bundle2,
      dataDir: dataDir2,
      port: 0,
      requireWeb: false,
      restartBaseDelayMs: 180,
      maxRestartAttempts: 3,
      pgHealthCheckIntervalMs: 35,
      stopTimeoutMs: 500,
      runFileFn: async (bin, args) => {
        if (bin.includes("initdb")) {
          writeFileSync(join(dataDir2, "pg", "PG_VERSION"), "16\n");
          return { code: 0, out: "ok" };
        }
        if (args.includes("status")) return pg2Running ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
        if (args.includes("start")) {
          pg2Running = true;
          return { code: 0, out: "started" };
        }
        if (args.includes("stop")) {
          pg2Running = false;
          return { code: 0, out: "stopped" };
        }
        return { code: 0, out: "ok" };
      },
      spawnServer: (_entry, env) => {
        api2Spawns += 1;
        const port = Number(env.MEMENTO_PORT);
        const srv = createServer((req, res) => {
          if (req.url === "/health/ready" || req.url === "/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        srv.listen(port, "127.0.0.1");
        servers2.push(srv);
        let cb: ((code: number | null) => void) | undefined;
        return {
          kill: () => {
            srv.close();
            srv.closeAllConnections?.();
            cb?.(0);
          },
          onExit: (fn) => {
            cb = fn;
            exitCbs2.push(fn);
          },
        };
      },
    });
    try {
      const s2 = await emb2.start();
      expect(s2.ok).toBe(true);
      expect(api2Spawns).toBe(1);
      // PG dies AND API crashes unexpectedly -> schedules 180ms apiRestartTimer
      pg2Running = false;
      servers2[0]!.close();
      servers2[0]!.closeAllConnections?.();
      exitCbs2[0]!(1);
      // Wait 320ms (> 35ms watchdog AND > 180ms original apiRestartTimer): must spawn EXACTLY ONE replacement API (total 2, never 3)
      await new Promise((r) => setTimeout(r, 320));
      expect(pg2Running).toBe(true);
      expect(api2Spawns).toBe(2);
      expect(emb2.getHealth().state).toBe("running");
    } finally {
      await emb2.stop().catch(() => {});
      for (const s of servers2) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("API auto-restart timer aborts when PG recovery fails and waits for readyCheck before marking health running", async () => {
    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");

    let pgRunning = false;
    let allowPgStart = true;
    let nextApiReady = true;
    let apiSpawnCount = 0;
    const activeServers: Server[] = [];
    const exitCbs: Array<(code: number | null) => void> = [];

    const runFileFn = async (bin: string, args: string[]) => {
      if (bin.includes("initdb")) {
        writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");
        return { code: 0, out: "ok" };
      }
      if (args.includes("status")) return pgRunning ? { code: 0, out: "running" } : { code: 3, out: "stopped" };
      if (args.includes("start")) {
        if (!allowPgStart) return { code: 1, out: "pg start failed" };
        pgRunning = true;
        return { code: 0, out: "started" };
      }
      if (args.includes("stop")) {
        pgRunning = false;
        return { code: 0, out: "stopped" };
      }
      return { code: 0, out: "ok" };
    };

    const spawnServer = (_entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      apiSpawnCount += 1;
      const port = Number(env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (req.url === "/health/ready") {
          if (nextApiReady) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
          } else {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "not_ready" }));
          }
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(port, "127.0.0.1");
      activeServers.push(srv);
      let cb: ((code: number | null) => void) | undefined;
      return {
        kill: () => {
          srv.close();
          srv.closeAllConnections?.();
          cb?.(0);
        },
        onExit: (fn) => {
          cb = fn;
          exitCbs.push(fn);
        },
      };
    };

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: 0,
      requireWeb: false,
      spawnServer,
      runFileFn,
      restartBaseDelayMs: 30,
      maxRestartAttempts: 5,
      pgHealthCheckIntervalMs: 0,
      stopTimeoutMs: 500,
    });

    try {
      const started = await emb.start();
      expect(started.ok).toBe(true);
      expect(apiSpawnCount).toBe(1);

      // 1) API crashes while PG is healthy, but replacement API initially fails /health/ready (503)
      nextApiReady = false;
      activeServers[0]!.close();
      activeServers[0]!.closeAllConnections?.();
      exitCbs[0]!(1);
      await new Promise((r) => setTimeout(r, 90));
      expect(apiSpawnCount).toBe(2);
      // MUST NOT prematurely report running while /health/ready still returns 503
      expect(emb.getHealth().state).toBe("degraded");

      // Once /health/ready succeeds, health transitions cleanly to running
      nextApiReady = true;
      await new Promise((r) => setTimeout(r, 320));
      expect(emb.getHealth().state).toBe("running");

      // 2) API crashes while PG is down and PG restart fails -> abort spawning API & stay degraded (crashedRole="pg")
      pgRunning = false;
      allowPgStart = false;
      activeServers[1]!.close();
      activeServers[1]!.closeAllConnections?.();
      exitCbs[1]!(1);
      await new Promise((r) => setTimeout(r, 120));
      expect(apiSpawnCount).toBe(2);
      expect(emb.getHealth().state).toBe("degraded");
      expect(emb.getHealth().crashedRole).toBe("pg");
    } finally {
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });
});
