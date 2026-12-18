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
  EmbeddedServer,
  hasPgvectorInstalled,
  installBundledPgvector,
  locateEmbeddedPgNative,
  locateEmbeddedWebDir,
  migrateServerData,
  pruneOldBackups,
  rotateLogIfNeeded,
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
    // Source verification: never buffer the full ZIP via expRes.arrayBuffer() or new Blob([zipBuf])
    const srcText = readFileSync(join(__dirname, "../src/embedded-server.ts"), "utf8");
    expect(srcText).toContain("createWriteStream(");
    expect(srcText).toContain("openAsBlob(");
    expect(srcText).not.toContain("expRes.arrayBuffer()");
    expect(srcText).not.toContain("new Blob([zipBuf]");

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
        if (isWeb && req.url === "/auth/login") {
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
    const srcText = readFileSync(join(__dirname, "../src/embedded-server.ts"), "utf8");
    expect(srcText).not.toContain("pkill -f");
    expect(srcText).toContain('"-t", "6", "stop"');
    expect(srcText).toContain("--encoding=UTF8");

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
    } finally {
      await emb.stop().catch(() => {});
      for (const h of apiHandles) {
        h.server.close();
        h.server.closeAllConnections?.();
      }
    }
  });
});
