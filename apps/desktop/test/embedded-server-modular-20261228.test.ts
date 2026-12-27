import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as embeddedFacade from "../src/embedded-server";
import type {
  EmbeddedHealthSnapshot,
  EmbeddedHealthState,
  EmbeddedProcessHandle,
  EmbeddedRunFile,
  EmbeddedServerConfig,
  EmbeddedSpawner,
  EmbeddedStatus,
  ManagedChildRecord,
  MigrationOptions,
  MigrationResult,
} from "../src/embedded-server/types";
import {
  EMBEDDED_CORS_ALLOW_ORIGIN_REGEX,
  parseEmbeddedEnv,
  readEmbeddedEnvFile,
  writeEmbeddedEnvFile,
} from "../src/embedded-server/env-and-bundle";
import {
  probeServerReady,
  resolveEmbeddedPorts,
} from "../src/embedded-server/network-probes";
import {
  initEmbeddedPgCluster,
  isPgClusterInitialized,
  stopEmbeddedPgInstance,
} from "../src/embedded-server/pg-lifecycle";
import { terminateManagedChild } from "../src/embedded-server/process-runtime";

const desktopRoot = join(__dirname, "..");

describe("Round 13 embedded-server modularization & submodule boundaries", () => {
  const tmpDirs: string[] = [];
  const activeServers: Server[] = [];

  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-r13-embedded-"));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
    while (tmpDirs.length > 0) {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("keeps embedded-server.ts slim (< 950 lines), cycle-free, with cohesive submodules and 100% legacy exports intact", () => {
    const facadePath = join(desktopRoot, "src/embedded-server.ts");
    const facadeSource = readFileSync(facadePath, "utf8");
    const lineCount = facadeSource.split("\n").length;

    expect(lineCount).toBeLessThan(950);
    // Facade no longer imports ./local-server, removing the legacy bidirectional import cycle.
    expect(facadeSource).not.toContain('from "./local-server"');

    const expectedSubmodules = [
      "types.ts",
      "constants.ts",
      "network-probes.ts",
      "env-and-bundle.ts",
      "process-runtime.ts",
      "pg-lifecycle.ts",
      "migration.ts",
    ];
    for (const moduleFile of expectedSubmodules) {
      const fullPath = join(desktopRoot, "src/embedded-server", moduleFile);
      expect(existsSync(fullPath), `missing submodule ${moduleFile}`).toBe(true);
      const src = readFileSync(fullPath, "utf8");
      expect(src.trim().length, `empty submodule ${moduleFile}`).toBeGreaterThan(0);
      // Submodules must never import back into the facade or local-server.
      expect(src).not.toContain("../embedded-server");
      expect(src).not.toContain("../local-server");
    }

    const expectedRuntimeExports: Array<keyof typeof embeddedFacade> = [
      "PG_LOG_MAX_BYTES",
      "MAX_BACKUP_KEEP",
      "EMBEDDED_CHILD_MAX_OLD_SPACE_MB",
      "embeddedReadinessPollDelayMs",
      "withMaxOldSpaceSize",
      "buildPgExecEnv",
      "isPidAlive",
      "cleanupStalePostmasterPid",
      "rotateLogIfNeeded",
      "pruneOldBackups",
      "isPortFree",
      "isAddressInUseError",
      "pickFreePort",
      "buildEmbeddedEnv",
      "locateEmbeddedPgNative",
      "locateEmbeddedWebDir",
      "hasPgvectorInstalled",
      "installBundledPgvector",
      "EmbeddedServer",
      "migrateServerData",
    ];

    for (const exportName of expectedRuntimeExports) {
      expect(embeddedFacade[exportName], `missing facade export ${String(exportName)}`).toBeDefined();
    }

    // Compile-time check that every legacy exported type remains re-exported from the facade.
    const typeCheck: {
      spawner?: embeddedFacade.EmbeddedSpawner;
      runFile?: embeddedFacade.EmbeddedRunFile;
      healthState?: embeddedFacade.EmbeddedHealthState;
      healthSnapshot?: embeddedFacade.EmbeddedHealthSnapshot;
      config?: embeddedFacade.EmbeddedServerConfig;
      handle?: embeddedFacade.EmbeddedProcessHandle;
      status?: embeddedFacade.EmbeddedStatus;
      migrationOptions?: embeddedFacade.MigrationOptions;
      migrationResult?: embeddedFacade.MigrationResult;
      typesCheck?: [
        EmbeddedSpawner?,
        EmbeddedRunFile?,
        EmbeddedHealthState?,
        EmbeddedHealthSnapshot?,
        EmbeddedServerConfig?,
        EmbeddedProcessHandle?,
        EmbeddedStatus?,
        MigrationOptions?,
        MigrationResult?,
      ];
    } = {};
    expect(typeCheck).toEqual({});
  });

  it("env-and-bundle parses/persists .env files cleanly and allows LAN/Tailscale/relay CORS origins only", () => {
    const dir = mkTmp();
    const envPath = join(dir, ".env");
    expect(readEmbeddedEnvFile(envPath).size).toBe(0);

    const sample = "# comment\n\nMEMENTO_PORT=8770\nMEMENTO_DATABASE_URL=postgres://u:p=1@127.0.0.1:54329/postgres\nINVALID_LINE\n";
    writeEmbeddedEnvFile(envPath, sample);
    const parsed = readEmbeddedEnvFile(envPath);
    expect(parsed.get("MEMENTO_PORT")).toBe("8770");
    expect(parsed.get("MEMENTO_DATABASE_URL")).toBe("postgres://u:p=1@127.0.0.1:54329/postgres");
    expect(parseEmbeddedEnv("  KEY = value=with=equals ").get("KEY")).toBe(" value=with=equals");

    const corsRe = new RegExp(EMBEDDED_CORS_ALLOW_ORIGIN_REGEX);
    expect(corsRe.test("http://127.0.0.1:8770")).toBe(true);
    expect(corsRe.test("http://192.168.1.20:8770")).toBe(true);
    expect(corsRe.test("http://mac-studio.local:8770")).toBe(true);
    expect(corsRe.test("https://mac.tail1234.ts.net")).toBe(true);
    expect(corsRe.test("https://mem.ihasy.com")).toBe(true);
    expect(corsRe.test("https://evil.example.com")).toBe(false);
  });

  it("network-probes resolves non-conflicting ports and honors /health/ready 503 vs 404 fallback", async () => {
    const blocker = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    activeServers.push(blocker);
    const busyPort = (blocker.address() as AddressInfo).port;

    const ports = await resolveEmbeddedPorts({
      attempt: 2,
      preferredPort: busyPort,
      existing: new Map([
        ["MEMENTO_EMBEDDED_PG_PORT", "54329"],
        ["MEMENTO_PORT", String(busyPort)],
      ]),
      pgAlreadyRunning: true,
      hasWebDir: true,
      excludedPgPorts: new Set(),
      excludedHttpPorts: new Set(),
      excludedWebPorts: new Set(),
    });
    expect(ports.pgPort).toBe(54329);
    expect(ports.httpPort).not.toBe(busyPort);
    expect(ports.webPort).toBeGreaterThan(0);

    let readyStatus = 503;
    const probeSrv = createServer((req, res) => {
      if (req.url === "/health/ready") {
        res.writeHead(readyStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: readyStatus === 200 ? "ok" : "draining" }));
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", () => r()));
    activeServers.push(probeSrv);
    const base = `http://127.0.0.1:${(probeSrv.address() as AddressInfo).port}`;

    // 503 draining must NOT fall back to /health
    const fallbackSpy = vi.fn(async () => true);
    expect(await probeServerReady(base, fallbackSpy)).toBe(false);
    expect(fallbackSpy).not.toHaveBeenCalled();

    // 404 on older builds MUST fall back to fallbackHealth
    readyStatus = 404;
    expect(await probeServerReady(base, fallbackSpy)).toBe(true);
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
  });

  it("process-runtime escalates terminateManagedChild to forceKill on timeout and pg-lifecycle wipes .pgpass.tmp on initdb failure", async () => {
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const kill = vi.fn();
    const forceKill = vi.fn(() => {
      record.exited = true;
      resolveExit();
    });
    const record: ManagedChildRecord = {
      handle: { kill, forceKill, onExit: () => {} },
      exited: false,
      exitPromise,
    };

    await terminateManagedChild(record, 30);
    expect(record.intentionalStop).toBe(true);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(forceKill).toHaveBeenCalledTimes(1);

    const dir = mkTmp();
    const pgDataDir = join(dir, "pg");
    const pgPassFile = join(dir, ".pgpass.tmp");
    const pgNative = join(dir, "native");
    mkdirSync(join(pgNative, "bin"), { recursive: true });

    expect(isPgClusterInitialized(pgDataDir)).toBe(false);
    const runCmdMock = vi.fn(async () => ({ code: 1, out: "initdb simulated error" }));
    const initRes = await initEmbeddedPgCluster({
      pgNative,
      pgDataDir,
      pgPassFile,
      password: "secret-password",
      runCmd: runCmdMock,
    });
    expect(initRes.ok).toBe(false);
    expect(initRes.error).toContain("initdb simulated error");
    expect(existsSync(pgPassFile)).toBe(false);

    // stopEmbeddedPgInstance skips pg_ctl when PG_VERSION is missing
    const stopCmdMock = vi.fn(async () => ({ code: 0, out: "ok" }));
    await stopEmbeddedPgInstance(pgNative, pgDataDir, stopCmdMock);
    expect(stopCmdMock).not.toHaveBeenCalled();
  });
});
