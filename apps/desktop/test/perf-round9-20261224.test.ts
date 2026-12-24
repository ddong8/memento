import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { APP_USAGE_SYNC_GAP_MS, AppUsageTracker } from "../src/app-usage";
import {
  buildEmbeddedEnv,
  embeddedReadinessPollDelayMs,
  EmbeddedServer,
  type EmbeddedProcessHandle,
} from "../src/embedded-server";
import { getFrontmostAppName, resetFrontmostAppProbeStateForTests } from "../src/frontmost-app";
import { DesktopNotificationController } from "../src/notification-controller";
// @ts-expect-error Pure ESM helper script without a .d.ts file
import { shouldCopyEmbeddedJiebaFile, shouldCopyEmbeddedWebStandaloneFile } from "../scripts/packaging-filters.mjs";

const desktopRoot = join(__dirname, "..");
const repoRoot = resolve(desktopRoot, "../..");

describe("round 9 desktop & infra performance optimizations (v1.0.266)", () => {
  const tmpRoots: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-perf-r9-"));
    tmpRoots.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
  });

  it("DesktopNotificationController pauses duplicate main SSE while renderer SSE is active, forwards notifications with dedup, and resumes immediately on disconnect", async () => {
    let clockMs = Date.parse("2026-12-24T10:00:00.000Z");
    const shown: Array<{ title: string; body: string; url?: string }> = [];
    const streamSignals: Array<{ signal: AbortSignal; controller: ReadableStreamDefaultController<Uint8Array> }> = [];
    const feedRequests: string[] = [];
    const encoder = new TextEncoder();

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/events/stream")) {
        const signal = init!.signal!;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamSignals.push({ signal, controller });
            signal.addEventListener(
              "abort",
              () => {
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              },
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/notify/feed")) {
        feedRequests.push(url);
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const ctrl = new DesktopNotificationController({
      getServerOrigin: () => "https://mem.ihasy.com",
      getAuthToken: async () => "jwt-r9",
      isWindowActive: () => true,
      isQuitting: () => false,
      showNotification: (title, body, url) => shown.push({ title, body, url }),
      fetchImpl: fakeFetch,
      nowIso: () => new Date(clockMs).toISOString(),
    });

    try {
      ctrl.start();
      await new Promise((r) => setTimeout(r, 40));
      expect(streamSignals).toHaveLength(1);
      expect(streamSignals[0]!.signal.aborted).toBe(false);
      expect(ctrl.getState().live).toBe(true);
      expect(ctrl.getState().rendererSseActive).toBe(false);

      // 1) Renderer reports SSE connected -> main immediately aborts its duplicate SSE connection and does NOT reconnect
      ctrl.setRendererSseActive(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(streamSignals[0]!.signal.aborted).toBe(true);
      expect(streamSignals).toHaveLength(1);
      expect(ctrl.getState().rendererSseActive).toBe(true);
      expect(ctrl.getState().live).toBe(false);

      // 2) Forwarded notifications (both LiveEvent envelope and flat payload) trigger native notification with full dedup
      expect(
        ctrl.handleForwardedNotification({
          type: "notification",
          data: {
            id: "fwd-1",
            title: "任务完成",
            body: "渲染进程转发通知",
            url: "/ask?id=conv-1",
            created_at: "2026-12-24T10:00:10.000Z",
          },
        }),
      ).toBe(true);
      // Duplicate ID must be ignored
      expect(
        ctrl.handleForwardedNotification({
          id: "fwd-1",
          title: "任务完成",
          body: "重复通知",
          url: "/ask?id=conv-1",
          created_at: "2026-12-24T10:00:10.000Z",
        }),
      ).toBe(false);
      // Flat payload without explicit created_at also works cleanly
      expect(
        ctrl.handleForwardedNotification({
          id: "fwd-2",
          title: "提醒",
          body: "平铺负载",
          url: "/inbox",
        }),
      ).toBe(true);
      // Non-notification event envelope is ignored
      expect(ctrl.handleForwardedNotification({ type: "ask_run", data: { id: "x", title: "ignored" } })).toBe(false);
      expect(shown).toEqual([
        { title: "任务完成", body: "渲染进程转发通知", url: "/ask?id=conv-1" },
        { title: "提醒", body: "平铺负载", url: "/inbox" },
      ]);
      expect(ctrl.getState().lastSeenNotifyTime).toBe("2026-12-24T10:00:10.000Z");

      // 3) Window close / crash / SSE disconnect -> main immediately resumes direct SSE and runs catch-up feed poll
      const feedCountBeforeTakeover = feedRequests.length;
      clockMs = Date.parse("2026-12-24T10:00:20.000Z");
      ctrl.setRendererSseActive(false);
      await new Promise((r) => setTimeout(r, 60));

      expect(ctrl.getState().rendererSseActive).toBe(false);
      expect(streamSignals).toHaveLength(2);
      expect(streamSignals[1]!.signal.aborted).toBe(false);
      expect(ctrl.getState().live).toBe(true);
      expect(feedRequests.length).toBeGreaterThan(feedCountBeforeTakeover);

      // Same ID already shown via renderer forwarding is deduplicated on main's direct stream too; new ID triggers normally
      const dupPayload = JSON.stringify({
        type: "notification",
        data: { id: "fwd-1", title: "任务完成", body: "重复", created_at: "2026-12-24T10:00:10.000Z" },
      });
      const freshPayload = JSON.stringify({
        type: "notification",
        data: { id: "main-3", title: "后台托盘通知", body: "主进程接管成功", url: "/daily", created_at: "2026-12-24T10:00:25.000Z" },
      });
      streamSignals[1]!.controller.enqueue(encoder.encode(`data: ${dupPayload}\n\ndata: ${freshPayload}\n\n`));
      await new Promise((r) => setTimeout(r, 40));

      expect(shown).toHaveLength(3);
      expect(shown[2]).toEqual({ title: "后台托盘通知", body: "主进程接管成功", url: "/daily" });
    } finally {
      ctrl.stop();
    }

    // Verify preload.ts & main.ts wire reportSseState / forwardNotification and crash/close fallback
    const preloadSrc = readFileSync(join(desktopRoot, "src/preload.ts"), "utf8");
    expect(preloadSrc).toContain("reportSseState:");
    expect(preloadSrc).toContain("forwardNotification:");
    const mainSrc = readFileSync(join(desktopRoot, "src/main.ts"), "utf8");
    expect(mainSrc).toContain('"desktop:sse-state"');
    expect(mainSrc).toContain('"desktop:forward-notification"');
    expect(mainSrc).toContain("notificationController.setRendererSseActive(false)");
    expect(mainSrc).toContain("notificationController.handleForwardedNotification");
    expect(mainSrc).toContain('"render-process-gone"');
  });

  it("caches macOS frontmost ASN to skip the second lsappinfo info spawn when the active app has not changed", async () => {
    resetFrontmostAppProbeStateForTests();
    let currentAsn = "ASN:0x0-0x22022:";
    let infoResp = '"LSDisplayName"="Code"\n"CFBundleIdentifier"="com.microsoft.VSCode"\n';
    const calls: Array<{ file: string; args: readonly string[] }> = [];

    const execMock = vi.fn(async (file: string, args: readonly string[]) => {
      calls.push({ file, args });
      if (file === "lsappinfo" && args[0] === "front") {
        return { stdout: `${currentAsn}\n` };
      }
      if (file === "lsappinfo" && args[0] === "info") {
        return { stdout: infoResp };
      }
      throw new Error(`unexpected ${file}`);
    });

    // 1st sample: runs both `lsappinfo front` and `lsappinfo info`
    expect(await getFrontmostAppName("darwin", { execFileFn: execMock })).toBe("VS Code");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(["front"]);
    expect(calls[1]!.args[0]).toBe("info");

    // 2nd & 3rd samples with same ASN: only `lsappinfo front` spawns (ZERO `lsappinfo info` calls)
    expect(await getFrontmostAppName("darwin", { execFileFn: execMock })).toBe("VS Code");
    expect(await getFrontmostAppName("darwin", { execFileFn: execMock })).toBe("VS Code");
    expect(calls).toHaveLength(4);
    expect(calls.filter((c) => c.args[0] === "info")).toHaveLength(1);

    // Switching to another app ASN invalidates cache and queries `lsappinfo info` once for the new ASN
    currentAsn = "ASN:0x0-0x33033:";
    infoResp = '"LSDisplayName"="Google Chrome"\n"CFBundleIdentifier"="com.google.Chrome"\n';
    expect(await getFrontmostAppName("darwin", { execFileFn: execMock })).toBe("Google Chrome");
    expect(await getFrontmostAppName("darwin", { execFileFn: execMock })).toBe("Google Chrome");
    expect(calls.filter((c) => c.args[0] === "info")).toHaveLength(2);
  });

  it("AppUsageTracker aligns syncTimer interval with APP_USAGE_SYNC_GAP_MS (5 min) to avoid 60s empty wakeups", () => {
    vi.useFakeTimers();
    const setIntSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const tracker = new AppUsageTracker({
        frontmostApp: async () => "VS Code",
        idleSeconds: () => 0,
        endpoint: async () => null,
      });
      tracker.start();
      const intervals = setIntSpy.mock.calls.map((c) => c[1]);
      expect(intervals).toContain(APP_USAGE_SYNC_GAP_MS);
      expect(intervals).not.toContain(60_000);
      tracker.stop();
    } finally {
      setIntSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("EmbeddedServer overlaps web spawn with slow pg_ctl start, waits for PG before spawning api, probes GET /build-id with 50->100->200ms backoff, and deduplicates preferredUrl === this.url()", async () => {
    expect(embeddedReadinessPollDelayMs(0)).toBe(50);
    expect(embeddedReadinessPollDelayMs(1)).toBe(100);
    expect(embeddedReadinessPollDelayMs(2)).toBe(200);
    expect(embeddedReadinessPollDelayMs(10)).toBe(200);

    const bundle = mkTmp();
    const dataDir = mkTmp();
    mkdirSync(join(bundle, "server"), { recursive: true });
    mkdirSync(join(bundle, "web", "apps", "web"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "bin"), { recursive: true });
    mkdirSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension"), { recursive: true });
    mkdirSync(join(dataDir, "pg"), { recursive: true });
    writeFileSync(join(bundle, "server", "main.mjs"), "");
    writeFileSync(join(bundle, "web", "apps", "web", "server.js"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "bin", process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl"), "");
    writeFileSync(join(bundle, "embedded-pg", "native", "share", "postgresql", "extension", "vector.control"), "");
    writeFileSync(join(dataDir, "pg", "PG_VERSION"), "16\n");

    const timeline: string[] = [];
    const webRequests: Array<{ method?: string; url?: string }> = [];
    const activeServers: Server[] = [];

    const runFileFn = async (_bin: string, args: string[]) => {
      if (args.includes("status")) return { code: 3, out: "not running" };
      if (args.includes("start")) {
        timeline.push("pg:start:begin");
        await new Promise((r) => setTimeout(r, 80));
        timeline.push("pg:start:end");
        return { code: 0, out: "started" };
      }
      return { code: 0, out: "ok" };
    };

    const spawnServer = (entry: string, env: NodeJS.ProcessEnv): EmbeddedProcessHandle => {
      const isWeb = entry.endsWith("server.js");
      timeline.push(isWeb ? "web:spawn" : "api:spawn");
      const port = Number(isWeb ? env.PORT : env.MEMENTO_PORT);
      const srv = createServer((req, res) => {
        if (isWeb) {
          webRequests.push({ method: req.method, url: req.url });
          if (req.url === "/build-id") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("build-r9");
            return;
          }
          res.writeHead(500);
          res.end("unexpected web probe");
          return;
        }
        if (req.url === "/health/ready" || req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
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
          exitCb?.(0);
        },
        onExit: (cb) => {
          exitCb = cb;
        },
      };
    };

    // Anchor .env with preferredPort === MEMENTO_PORT to verify preferredUrl === this.url() deduplication
    const embPort = 18771;
    writeFileSync(join(dataDir, ".env"), buildEmbeddedEnv({ port: embPort, preferredPort: embPort, pgPort: 54329, dataDir }));

    const emb = new EmbeddedServer({
      bundleDir: bundle,
      dataDir,
      port: embPort,
      spawnServer,
      runFileFn,
      pgHealthCheckIntervalMs: 0,
      stopTimeoutMs: 200,
    });

    const healthySpy = vi.spyOn(emb, "healthy");
    try {
      const res = await emb.start();
      expect(res.ok).toBe(true);

      // preferredUrl === this.url() -> healthy() called only ONCE before booting
      expect(healthySpy).toHaveBeenCalledTimes(1);

      // Web spawned BEFORE pg_ctl finished (parallel), while API spawned strictly AFTER pg:start:end
      const webSpawnIdx = timeline.indexOf("web:spawn");
      const pgEndIdx = timeline.indexOf("pg:start:end");
      const apiSpawnIdx = timeline.indexOf("api:spawn");
      expect(webSpawnIdx).toBeGreaterThan(-1);
      expect(pgEndIdx).toBeGreaterThan(webSpawnIdx);
      expect(apiSpawnIdx).toBeGreaterThan(pgEndIdx);

      // Web readiness probe uses GET /build-id (never HEAD /auth/login)
      expect(webRequests.length).toBeGreaterThan(0);
      expect(webRequests.every((r) => r.method === "GET" && r.url === "/build-id")).toBe(true);
    } finally {
      healthySpy.mockRestore();
      await emb.stop().catch(() => {});
      for (const s of activeServers) {
        s.close();
        s.closeAllConnections?.();
      }
    }
  });

  it("build.mjs & packaging-filters strip ~10.5 MB dead files (idf.txt, capsize-font-metrics.json, *.d.ts, README.md) while keeping dict.txt and native .node", () => {
    // @node-rs/jieba filter
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/idf.txt")).toBe(false);
    expect(shouldCopyEmbeddedJiebaFile("C:\\repo\\node_modules\\@node-rs\\jieba\\idf.txt")).toBe(false);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/index.d.ts")).toBe(false);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/dict.d.ts")).toBe(false);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/README.md")).toBe(false);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba-darwin-arm64/README.md")).toBe(false);

    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/dict.txt")).toBe(true);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/index.js")).toBe(true);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/dict.js")).toBe(true);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba/package.json")).toBe(true);
    expect(shouldCopyEmbeddedJiebaFile("/repo/node_modules/@node-rs/jieba-darwin-arm64/jieba.darwin-arm64.node")).toBe(true);

    // Next.js standalone filter
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/node_modules/next/dist/server/capsize-font-metrics.json")).toBe(false);
    expect(shouldCopyEmbeddedWebStandaloneFile("C:\\repo\\node_modules\\next\\dist\\server\\capsize-font-metrics.json")).toBe(false);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/node_modules/next/dist/server/index.d.ts")).toBe(false);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/node_modules/next/README.md")).toBe(false);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/apps/web/public/article/hero.png")).toBe(false);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/apps/web/.next/cache/fetch")).toBe(false);

    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/apps/web/server.js")).toBe(true);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/node_modules/next/dist/server/next-server.js")).toBe(true);
    expect(shouldCopyEmbeddedWebStandaloneFile("/repo/apps/web/.next/standalone/apps/web/public/favicon.svg")).toBe(true);

    const buildSrc = readFileSync(join(desktopRoot, "scripts/build.mjs"), "utf8");
    expect(buildSrc).toContain("shouldCopyEmbeddedJiebaFile");
    expect(buildSrc).toContain("shouldCopyEmbeddedWebStandaloneFile");
  });

  it("deploy manifests harden K8s web probes (/build-id + ndots: 2), Traefik compression/static bypass, Enterprise Caddy/Compose, and Aliyun nginx proxy", () => {
    // 1) deploy/k8s/web.yaml
    const webYaml = readFileSync(join(repoRoot, "deploy/k8s/web.yaml"), "utf8");
    expect(webYaml).toContain("name: ndots");
    expect(webYaml).toContain('value: "2"');
    const probePaths = [...webYaml.matchAll(/httpGet:\s*\{\s*path:\s*([^,\s}]+)/g)].map((m) => m[1]);
    expect(probePaths).toEqual(["/build-id", "/build-id", "/build-id"]);

    // 2) deploy/k8s/ingress.yaml
    const ingressYaml = readFileSync(join(repoRoot, "deploy/k8s/ingress.yaml"), "utf8");
    expect(ingressYaml).toContain("name: memento-compress");
    expect(ingressYaml).toContain("excludedContentTypes:");
    expect(ingressYaml).toContain("- text/event-stream");
    expect(ingressYaml).toContain("memento-memento-compress@kubernetescrd");
    expect(ingressYaml).toContain("name: memento-static");
    expect(ingressYaml).toContain("path: /_next/static");
    expect(ingressYaml).toContain("customFrameOptionsValue: SAMEORIGIN");

    // 3) deploy/enterprise/Caddyfile & docker-compose.yml
    const caddyfile = readFileSync(join(repoRoot, "deploy/enterprise/Caddyfile"), "utf8");
    expect(caddyfile).toContain("encode zstd gzip");
    expect(caddyfile).toContain("/_next/static/*");
    expect(caddyfile).toContain("/landing/*");
    expect(caddyfile).toContain("/models/*");
    expect(caddyfile).toContain("Cache-Control");
    expect(caddyfile).toContain("@sse");

    const composeYaml = readFileSync(join(repoRoot, "deploy/enterprise/docker-compose.yml"), "utf8");
    expect(composeYaml).toContain('NODE_OPTIONS: "--max-old-space-size=1536"');
    expect(composeYaml).toContain('NODE_OPTIONS: "--max-old-space-size=512"');

    // 4) deploy/setup-aliyun-proxy.sh
    const aliyunSh = readFileSync(join(repoRoot, "deploy/setup-aliyun-proxy.sh"), "utf8");
    expect(aliyunSh).toContain("listen 443 ssl http2;");
    expect(aliyunSh).toContain("upstream memento_web");
    expect(aliyunSh).toContain("upstream memento_api");
    expect(aliyunSh).toContain("keepalive 64;");
    expect(aliyunSh).toContain('proxy_set_header Connection "";');
    expect(aliyunSh).toContain("gzip on;");
    expect(aliyunSh).toContain("proxy_buffering off;");
    expect(aliyunSh).not.toContain("chunked_transfer_encoding off;");
    expect(aliyunSh).toContain("location ^~ /_next/static/");
    expect(aliyunSh).toContain("immutable");
  });
});
