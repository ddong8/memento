// The Hono app: serves all Memento API routes, and in standalone mode (MEMENTO_WEB_UPSTREAM)
// transparently proxies non-API page & static asset requests to the bundled Next.js server.
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";

import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { etag } from "hono/etag";

import type { AppEnv, Deps } from "./context";
import { gzipRequest } from "./gzip-request";
import { errorResponse, HttpError } from "./http";
import { adminRoutes } from "./routes/admin";
import { agentCapabilitiesRoutes, askRoutes } from "./routes/ask";
import { attentionRoutes } from "./routes/attention";
import { authRoutes } from "./routes/auth";
import { collectExclusionRoutes } from "./routes/collect-exclusions";
import { conversationRoutes } from "./routes/conversations";
import { dailyRoutes } from "./routes/daily";
import { dashboardRoutes } from "./routes/dashboard";
import { dataIoRoutes } from "./routes/data-io";
import { deviceRoutes } from "./routes/devices";
import { documentRoutes } from "./routes/documents";
import { eventRoutes } from "./routes/events";
import { gitReviewRoutes } from "./routes/git-review";
import { healthRoutes } from "./routes/health";
import { healthOverviewRoutes } from "./routes/health-overview";
import { hierarchyRoutes } from "./routes/hierarchy";
import { ingestRoutes } from "./routes/ingest";
import { installRoutes } from "./routes/install";
import { learningRoutes } from "./routes/learning";
import { lifeRoutes } from "./routes/life";
import { llmRoutes } from "./routes/llm";
import { mcpOauthRoutes } from "./routes/mcp-oauth";
import { mediaRoutes } from "./routes/media";
import { memoryRoutes } from "./routes/memory";
import { metricsRoutes } from "./routes/metrics";
import { missionRoutes } from "./routes/missions";
import { notifyRoutes } from "./routes/notify";
import { planRoutes } from "./routes/plans";
import { pluginRoutes } from "./routes/plugins";
import { previewRoutes } from "./routes/preview";
import { proactiveRoutes } from "./routes/proactive";
import { profileRoutes } from "./routes/profile";
import { projectRoutes } from "./routes/projects";
import { quotaRoutes } from "./routes/quotas";
import { relayRoutes } from "./routes/relay";
import { remoteDesktopRoutes } from "./routes/remote-desktop";
import { createRemoteMcpRoutes } from "./routes/remote-mcp";
import { scheduledTaskRoutes } from "./routes/scheduled-tasks";
import { scimRoutes } from "./routes/scim";
import { searchRoutes } from "./routes/search";
import { shareRoutes } from "./routes/share";
import { skillRoutes } from "./routes/skills";
import { ssoRoutes } from "./routes/sso";
import { studioRoutes } from "./routes/studio";
import { taskRoutes } from "./routes/tasks";
import { terminalRoutes } from "./routes/terminal";
import { todoRoutes } from "./routes/todos";
import { publicRoutes, toolRoutes } from "./routes/tools";
import { updateRoutes } from "./routes/updates";
import { accessLogEnabled, logLine, shouldLogRequest } from "./access-log";
import type { UserRow } from "./auth/current-user";
import { registerLocalAgentBridgeAvailability, registerLocalAgentChatFallback } from "./services/ai-provider";
import {
  callLocalAgentBridgeChat,
  hasEligibleLocalAgentBridgeSync,
  rerankWithLocalAgent,
} from "./services/local-agent-bridge";
import { metrics } from "./services/metrics";
import { registerLocalAgentRerankFallback } from "./services/rerank";
import { logServerDiagIfUnexpected } from "./diag-log";

export function skipStreamMiddleware(path: string): boolean {
  return (
    path === "/api/events/stream" ||
    path === "/api/ask" ||
    path === "/api/media/upload" ||
    path.startsWith("/api/media/upload/") ||
    path.startsWith("/api/media/file/") ||
    path.startsWith("/api/media/video/") ||
    path.startsWith("/api/media/image/") ||
    path.startsWith("/api/media/public/") ||
    path === "/api/data/export" ||
    path === "/api/system/update/download" ||
    (path.startsWith("/api/system/update/") && path !== "/api/system/update/check") ||
    path.endsWith("/stream") ||
    path.includes("/files/stream") ||
    path.startsWith("/api/preview/t/") ||
    path.startsWith("/api/relay/t/") ||
    (path.startsWith("/api/remote-desktop/sessions/") && path.endsWith("/events")) ||
    path === "/mcp" ||
    path.startsWith("/mcp/") ||
    path === "/.well-known" ||
    path.startsWith("/.well-known/") ||
    path === "/oauth" ||
    path.startsWith("/oauth/") ||
    path === "/api/studio/assets" ||
    (path.startsWith("/api/studio/tasks/") && path.endsWith("/video")) ||
    (path.startsWith("/api/studio/episodes/") && (path.endsWith("/latest-video") || path.endsWith("/bundle.zip")))
  );
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Reusable keep-alive agents for single-port standalone mode so proxying to local Next.js avoids per-asset TCP setup. */
const webHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30_000 });
const webHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30_000 });

function isServerOwnedPath(path: string): boolean {
  return (
    path === "/health" ||
    path.startsWith("/health/") ||
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/install" ||
    path.startsWith("/install/") ||
    path === "/install.sh" ||
    path === "/install.ps1" ||
    path === "/agent/quotas" ||
    path.startsWith("/agent/quotas/") ||
    path === "/quotas" ||
    path.startsWith("/quotas/") ||
    path === "/mcp" ||
    path.startsWith("/mcp/") ||
    path === "/.well-known" ||
    path.startsWith("/.well-known/") ||
    path === "/oauth" ||
    path.startsWith("/oauth/")
  );
}

function isPublicMcpCorsPath(path: string): boolean {
  return (
    path === "/mcp" ||
    path.startsWith("/mcp/") ||
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp" ||
    path === "/.well-known/oauth-authorization-server" ||
    path === "/oauth/register" ||
    path === "/oauth/token"
  );
}

function proxyToWebUpstream(req: Request, upstreamBase: string): Promise<Response> {
  const incoming = new URL(req.url);
  const target = new URL(`${incoming.pathname}${incoming.search}`, upstreamBase);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    const low = k.toLowerCase();
    if (low === "host" || HOP_BY_HOP.has(low)) return;
    headers[k] = v;
  });
  headers["x-forwarded-host"] = incoming.host;
  headers["x-forwarded-proto"] = incoming.protocol.replace(/:$/, "");

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return (hasBody ? req.arrayBuffer().then((ab) => Buffer.from(ab)) : Promise.resolve(null)).then(
    (bodyBuf) =>
      new Promise<Response>((resolve) => {
        const isHttps = target.protocol === "https:";
        const mod = isHttps ? https : http;
        if (bodyBuf) headers["content-length"] = String(bodyBuf.byteLength);
        const upReq = mod.request(
          target,
          { method: req.method, headers, timeout: 60_000, agent: isHttps ? webHttpsAgent : webHttpAgent },
          (upRes) => {
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(upRes.headers)) {
              if (!v || HOP_BY_HOP.has(k.toLowerCase())) continue;
              if (Array.isArray(v)) {
                for (const item of v) outHeaders.append(k, item);
              } else {
                outHeaders.set(k, v);
              }
            }
            const status = upRes.statusCode ?? 502;
            const bodyless = req.method === "HEAD" || status === 204 || status === 304;
            if (bodyless) {
              upRes.resume();
              resolve(new Response(null, { status, headers: outHeaders }));
              return;
            }
            let streamClosed = false;
            const cleanup = () => {
              if (streamClosed) return;
              streamClosed = true;
              upRes.destroy();
            };
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                upRes.on("data", (chunk: Buffer) => {
                  if (streamClosed) return;
                  try {
                    controller.enqueue(new Uint8Array(chunk));
                    if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                      upRes.pause();
                    }
                  } catch {
                    cleanup();
                  }
                });
                upRes.on("end", () => {
                  if (streamClosed) return;
                  streamClosed = true;
                  try {
                    controller.close();
                  } catch (diagErr) {
                    logServerDiagIfUnexpected("app.proxyToWebUpstream.end", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
                  }
                });
                upRes.on("error", (err) => {
                  if (streamClosed) return;
                  streamClosed = true;
                  try {
                    controller.error(err);
                  } catch (diagErr) {
                    logServerDiagIfUnexpected("app.proxyToWebUpstream.error", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
                  }
                });
              },
              pull() {
                if (!streamClosed) upRes.resume();
              },
              cancel() {
                cleanup();
              },
            });
            resolve(new Response(stream, { status, headers: outHeaders }));
          },
        );
        upReq.on("timeout", () => {
          upReq.destroy(new Error("Web upstream timeout"));
        });
        upReq.on("error", (err) => {
          resolve(
            new Response(`Web upstream unavailable: ${err.message}`, {
              status: 502,
              headers: { "content-type": "text/plain; charset=utf-8" },
            }),
          );
        });
        if (bodyBuf && bodyBuf.byteLength > 0) upReq.write(bodyBuf);
        upReq.end();
      }),
  );
}

export function createApp(deps: Deps) {
  registerLocalAgentChatFallback(async (user, messages, opts) => {
    if (!user?.id) return null;
    const res = await callLocalAgentBridgeChat(deps, user as UserRow, messages, opts);
    if (!res) return null;
    return { text: res.text, agent: res.agent, model: res.model, deviceName: res.deviceName };
  });
  registerLocalAgentBridgeAvailability((user) => hasEligibleLocalAgentBridgeSync(user, deps.settings));
  registerLocalAgentRerankFallback(async (user, query, items, opts) => {
    if (!user?.id) return { items, scores: new Map(), used: false, degraded: true };
    return rerankWithLocalAgent(deps, user as UserRow, query, items, opts);
  });

  const app = new Hono<AppEnv>();
  const webUpstream = deps.settings.webUpstream;
  let originRe: RegExp;
  try {
    originRe = new RegExp(`^(?:${deps.settings.corsAllowOriginRegex})$`);
  } catch {
    originRe = /^$/;
  }
  const accessLog = accessLogEnabled();
  app.use("*", async (c, next) => {
    const incomingReqId = (c.req.header("x-request-id") || "").trim();
    const requestId = /^[A-Za-z0-9_.:-]{1,128}$/.test(incomingReqId) ? incomingReqId : randomUUID();
    c.set("deps", deps);
    c.set("requestId", requestId);
    const started = performance.now();
    let status = 500;
    try {
      await next();
      status = c.res.status;
    } finally {
      const elapsedMs = performance.now() - started;
      const path = c.req.path;
      if (path === "/api" || path.startsWith("/api/")) {
        metrics.recordHttpApi(status, elapsedMs);
      }
      if (accessLog) {
        const ms = Math.round(elapsedMs);
        if (shouldLogRequest(c.req.method, path, status, ms)) {
          logLine("req", {
            req_id: requestId,
            m: c.req.method,
            p: path,
            s: status,
            ms,
            dev: c.req.header("x-device-id"),
            ver: c.req.header("x-collector-version"),
          });
        }
      }
    }
    c.header("x-request-id", requestId);
    // Which server answered: the deploy job checks the migrated paths are live on this build
    c.header("x-memento-server", `ts ${deps.settings.buildSha}`);
    if (!c.res.headers.has("x-content-type-options")) {
      c.header("x-content-type-options", "nosniff");
    }
    if (!c.res.headers.has("referrer-policy")) {
      c.header("referrer-policy", "strict-origin-when-cross-origin");
    }
    if (!c.res.headers.has("x-frame-options")) {
      c.header("x-frame-options", "SAMEORIGIN");
    }
  });
  const appCors = cors({
    origin: (origin, c) => {
      if (!origin) return null;
      if (originRe.test(origin)) return origin;
      const reqHost = c.req.header("host")?.trim();
      if (reqHost) {
        try {
          const u = new URL(origin);
          if ((u.protocol === "http:" || u.protocol === "https:") && u.host.toLowerCase() === reqHost.toLowerCase()) {
            return origin;
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("app.origin.L241", diagErr);
        }
      }
      return null;
    },
    credentials: true,
    allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [],
    maxAge: 600,
  });
  app.use("*", (c, next) => {
    if (isPublicMcpCorsPath(c.req.path)) return next();
    return appCors(c, next);
  });
  // Collectors gzip what they upload: inflated here so every route reads plain JSON
  app.use("*", gzipRequest());
  app.use("*", async (c, next) => {
    if (skipStreamMiddleware(c.req.path) || (webUpstream && !isServerOwnedPath(c.req.path))) return next();
    return compress({ threshold: 1000 })(c, next);
  });
  app.use("*", async (c, next) => {
    // Skip automatic ETag on streams, /api/devices, /api/ask/conversations/:id, /api/projects, daemon injection/blueprint endpoints (which manage their own deterministic ETag 304), /api/metrics/prometheus, and proxied web pages
    if (
      skipStreamMiddleware(c.req.path) ||
      c.req.path === "/api/devices" ||
      c.req.path === "/api/metrics/prometheus" ||
      c.req.path === "/api/projects" ||
      c.req.path === "/api/profile/blueprint" ||
      c.req.path === "/api/profile/injection" ||
      c.req.path === "/api/skills/injection" ||
      /^\/api\/projects\/[^/]+\/conversations$/.test(c.req.path) ||
      c.req.path.startsWith("/api/ask/conversations/") ||
      (webUpstream && !isServerOwnedPath(c.req.path))
    ) {
      return next();
    }
    return etag()(c, next);
  });
  app.route("/", healthRoutes);
  app.route("/", installRoutes);
  app.route("/", mcpOauthRoutes);
  app.route("/mcp", createRemoteMcpRoutes(async (input, init) => app.fetch(new Request(input, init))));
  app.route("/api/auth/oidc", ssoRoutes);
  app.route("/api/auth", authRoutes);
  app.route("/api/scim/v2", scimRoutes);
  app.route("/api/admin", adminRoutes);
  app.route("/api/metrics", metricsRoutes);
  app.route("/api/todos", todoRoutes);
  app.route("/api/inbox", attentionRoutes);
  app.route("/api/tools", toolRoutes);
  app.route("/api/public", publicRoutes);
  app.route("/api/dashboard", dashboardRoutes);
  app.route("/api/hierarchy", hierarchyRoutes);
  app.route("/api/documents", documentRoutes);
  app.route("/api/media", mediaRoutes);
  app.route("/api/skills", skillRoutes);
  app.route("/api/plugins", pluginRoutes);
  app.route("/api/system/update", updateRoutes);
  app.route("/api/events", eventRoutes);
  app.route("/api/notify", notifyRoutes);
  app.route("/api/profile/llm", llmRoutes);
  app.route("/api/profile", profileRoutes);
  app.route("/api/daily", dailyRoutes);
  app.route("/api/life", lifeRoutes);
  app.route("/api/proactive", proactiveRoutes);
  app.route("/api/data", dataIoRoutes);
  app.route("/api/search", searchRoutes);
  app.route("/api/ingest", ingestRoutes);
  app.route("/api/conversations", conversationRoutes);
  app.route("/api/collect/exclusions", collectExclusionRoutes);
  app.route("/api/devices", deviceRoutes);
  app.route("/api/tasks", taskRoutes);
  app.route("/api/terminal", terminalRoutes);
  app.route("/api/preview", previewRoutes);
  app.route("/api/git", gitReviewRoutes);
  app.route("/api/agent/quotas", quotaRoutes);
  app.route("/api/quotas", quotaRoutes);
  app.route("/agent/quotas", quotaRoutes);
  app.route("/quotas", quotaRoutes);
  app.route("/api/scheduled-tasks", scheduledTaskRoutes);
  app.route("/api/ask", askRoutes);
  app.route("/api/agent", agentCapabilitiesRoutes);
  app.route("/api/learning", learningRoutes);
  app.route("/api/health", healthOverviewRoutes);
  app.route("/api/projects", projectRoutes);
  app.route("/api/memory", memoryRoutes);
  app.route("/api/share", shareRoutes);
  app.route("/api/studio", studioRoutes);
  app.route("/api/plans", planRoutes);
  app.route("/api/missions", missionRoutes);
  app.route("/api/relay", relayRoutes);
  app.route("/api/remote-desktop", remoteDesktopRoutes);
  if (webUpstream) {
    app.all("*", (c, next) => {
      if (isServerOwnedPath(c.req.path)) return next();
      return proxyToWebUpstream(c.req.raw, webUpstream);
    });
  }
  app.notFound((c) => c.json({ detail: "Not Found" }, 404));
  app.onError((err, c) => errorResponse(c, err));
  return app;
}

export { HttpError };
