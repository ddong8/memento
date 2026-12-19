#!/usr/bin/env node
/**
 * Deterministic same-origin E2E gateway for Playwright real-browser tests:
 * - Boots the real production Next.js standalone server (`.next/standalone/apps/web/server.js`)
 *   on `E2E_NEXT_PORT` (default 3200), after ensuring `.next/static` and `public` are linked in.
 * - Listens on `E2E_PORT` (default 3199) and serves:
 *   - `/health`, `/health/ready`, `/api/**` from an in-process deterministic mock backend
 *     (supporting real login, logout token revocation, short-lived `/api/auth/media-ticket`
 *     with HttpOnly cookie, SSE `/api/events/stream`, SSE `/api/ask` streaming, 120-turn
 *     conversation for bidirectional virtual scrolling, and public `/api/share/public/xss-demo`).
 *   - All other paths (`/`, `/auth/login`, `/ask`, `/s/[token]`, `/privacy`, `/_next/**`, ...)
 *     proxied transparently to the real Next.js server so real SSR HTML, security headers,
 *     and hydration run end-to-end.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webRoot = dirname(__dirname);
const GATEWAY_PORT = Number(process.env.E2E_PORT || "3199");
const NEXT_PORT = Number(process.env.E2E_NEXT_PORT || "3200");

const MAIN_JWT = "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig";
const REFRESH_JWT = "e2e-refresh-jwt-header.e2e-refresh-jwt-payload.e2e-refresh-jwt-sig";
const SCOPED_MEDIA_TICKET = [
  Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "user-e2e-1", role: "owner", scope: "media_ticket", exp: Math.floor(Date.now() / 1000) + 900 })).toString("base64url"),
  "e2e-sig",
].join(".");

const revokedTokens = new Set();
const state = {
  logoutCount: 0,
  mediaTicketCount: 0,
  refreshCount: 0,
  observedQueryMainJwt: [],
};

const E2E_USER = {
  id: "user-e2e-1",
  email: "e2e@memento.test",
  name: "E2E Tester",
  role: "owner",
  status: "active",
  collector_token: "e2e-collector-token",
  avatar_url: null,
};

function buildLongTurns(count = 120) {
  const turns = [];
  const baseTs = Date.UTC(2026, 11, 19, 10, 0, 0);
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    turns.push({
      role: isUser ? "user" : "assistant",
      content: isUser
        ? `长对话虚拟化测试提问 #${i + 1}：检查滚动窗口渲染稳定性。`
        : `长对话虚拟化测试回复 #${i + 1}：\n\n第 ${i + 1} 条内容用于验证双向虚拟滚动高度估算、上下滚动无白屏且 DOM 节点有界。`,
      created_at: new Date(baseTs + i * 15_000).toISOString(),
    });
  }
  return turns;
}

const LONG_CONV_ID = "conv-e2e-long-120";
const LONG_CONV_TURNS = buildLongTurns(120);
const conversations = new Map([
  [
    LONG_CONV_ID,
    {
      id: LONG_CONV_ID,
      title: "长对话双向虚拟化验收（120轮）",
      turns: LONG_CONV_TURNS,
      config: { mode: "ask" },
      created_at: "2026-12-19T10:00:00.000Z",
      updated_at: "2026-12-19T10:30:00.000Z",
    },
  ],
]);

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function getBearer(req) {
  const auth = req.headers.authorization || "";
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function isAuthorized(req) {
  const tok = getBearer(req);
  if (!tok) return false;
  if (revokedTokens.has(tok)) return false;
  return tok === MAIN_JWT || tok.startsWith("e2e-main-jwt-refreshed-");
}

function ensureStandaloneAssets() {
  const standaloneDir = join(webRoot, ".next", "standalone", "apps", "web");
  const serverJs = join(standaloneDir, "server.js");
  if (!existsSync(serverJs)) {
    throw new Error(`Next.js standalone build not found at ${serverJs}. Run 'npm run build -w web' first.`);
  }
  const srcStatic = join(webRoot, ".next", "static");
  const dstStatic = join(standaloneDir, ".next", "static");
  if (existsSync(srcStatic) && !existsSync(dstStatic)) {
    mkdirSync(dirname(dstStatic), { recursive: true });
    cpSync(srcStatic, dstStatic, { recursive: true });
  }
  const srcPublic = join(webRoot, "public");
  const dstPublic = join(standaloneDir, "public");
  if (existsSync(srcPublic) && !existsSync(dstPublic)) {
    cpSync(srcPublic, dstPublic, { recursive: true });
  }
  return serverJs;
}

async function waitForUrl(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url);
      if (resp.status < 500) return;
    } catch {
      // retry until Next.js finishes booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = (req.method || "GET").toUpperCase();

  // Track if any client accidentally leaks the long-lived main JWT in query string
  const qToken = url.searchParams.get("token") || url.searchParams.get("access_token") || "";
  if (qToken && (qToken === MAIN_JWT || qToken.startsWith("e2e-main-jwt-"))) {
    state.observedQueryMainJwt.push(`${method} ${pathname}`);
  }

  // Test control endpoint for resetting state between specs
  if (pathname === "/api/__e2e/state") {
    if (method === "POST") {
      revokedTokens.clear();
      state.logoutCount = 0;
      state.mediaTicketCount = 0;
      state.refreshCount = 0;
      state.observedQueryMainJwt = [];
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 200, {
      ...state,
      revokedCount: revokedTokens.size,
    });
  }

  if (pathname === "/health") {
    return sendJson(res, 200, { status: "ok", version: "e2e-local" });
  }
  if (pathname === "/health/ready") {
    return sendJson(res, 200, { status: "ok", version: "e2e-local", cluster: "ok", redis: "ok", db: "ok" });
  }
  if (pathname === "/api/system/update/check") {
    return sendJson(res, 200, { has_update: false, latest_version: "1.0.219" });
  }
  if (pathname === "/api/auth/options") {
    return sendJson(res, 200, {
      has_any_user: true,
      password_login: true,
      github_enabled: false,
      wechat_enabled: false,
      sso_enabled: false,
      registration_mode: "open",
    });
  }
  if (pathname === "/api/auth/login" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (body.email === "e2e@memento.test" && body.password === "e2e-secret-pass") {
      revokedTokens.delete(MAIN_JWT);
      return sendJson(res, 200, {
        access_token: MAIN_JWT,
        refresh_token: REFRESH_JWT,
        token_type: "bearer",
        user_id: E2E_USER.id,
        role: E2E_USER.role,
      });
    }
    return sendJson(res, 401, { detail: "Invalid credentials" });
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    const tok = getBearer(req);
    if (tok) revokedTokens.add(tok);
    state.logoutCount += 1;
    return sendJson(
      res,
      200,
      { ok: true, revoked: true },
      { "Set-Cookie": "memento_media_ticket=; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=0" },
    );
  }
  if (pathname === "/api/auth/refresh" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (isAuthorized(req) || (body.refresh_token === REFRESH_JWT && !revokedTokens.has(MAIN_JWT))) {
      state.refreshCount += 1;
      return sendJson(res, 200, {
        access_token: MAIN_JWT,
        refresh_token: REFRESH_JWT,
        token_type: "bearer",
        user_id: E2E_USER.id,
        role: E2E_USER.role,
      });
    }
    return sendJson(res, 401, { detail: "Token has been revoked" });
  }
  if (pathname === "/api/auth/media-ticket" && method === "POST") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    state.mediaTicketCount += 1;
    return sendJson(
      res,
      200,
      {
        ticket: SCOPED_MEDIA_TICKET,
        scope: "media_ticket",
        expires_in: 900,
        expires_at: Math.floor(Date.now() / 1000) + 900,
      },
      { "Set-Cookie": `memento_media_ticket=${SCOPED_MEDIA_TICKET}; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=900` },
    );
  }
  if (pathname === "/api/auth/me") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    return sendJson(res, 200, E2E_USER);
  }

  // Public share endpoints with XSS payloads + safe Markdown & Mermaid
  if (pathname === "/api/share/public/xss-demo") {
    return sendJson(res, 200, {
      kind: "conversation",
      target_id: "conv-xss-demo",
      title: "公开分享 XSS 防护实测",
      owner_name: "E2E Tester",
      expires_at: null,
      created_at: "2026-12-19T12:00:00.000Z",
      view_count: 7,
      directed: false,
    });
  }
  if (pathname === "/api/share/public/xss-demo/data") {
    return sendJson(res, 200, {
      kind: "conversation",
      data: {
        total_conversations: 1,
        conversations: [
          {
            id: "conv-xss-demo",
            title: "安全分享回归验证",
            type: "ask",
            tool_id: "ask",
            created_at: "2026-12-19T12:00:00.000Z",
            message_count: 2,
            turns: [
              {
                role: "user",
                content: "请验证公开分享页的 XSS 拦截能力与正常 Markdown 渲染。",
                created_at: "2026-12-19T12:00:00.000Z",
              },
              {
                role: "assistant",
                content: [
                  "## 安全渲染验收报告",
                  "",
                  "合法正文段落与行内公式 $E = mc^2$ 应正常展示。",
                  "",
                  "<script>window.__xssTriggered = 'script';</script>",
                  "<img src=\"x\" onerror=\"window.__xssTriggered = 'img-onerror'\" />",
                  "<iframe src=\"javascript:window.__xssTriggered='iframe'\"></iframe>",
                  "<svg onload=\"window.__xssTriggered = 'svg-onload'\"></svg>",
                  "[危险链接](javascript:window.__xssTriggered='js-link')",
                  "",
                  "```ts",
                  "export const safeCheck = 'rendered-ok';",
                  "```",
                  "",
                  "```mermaid",
                  "flowchart LR",
                  "  A[用户输入] --> B[rehype-sanitize]",
                  "  B --> C[安全 DOM]",
                  "```",
                ].join("\n"),
                created_at: "2026-12-19T12:00:05.000Z",
              },
            ],
          },
        ],
      },
    });
  }

  // SSE live events stream
  if (pathname === "/api/events/stream") {
    if (!isAuthorized(req)) return sendJson(res, 401, { detail: "Unauthorized" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": keepalive\n\n");
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, 15_000);
    req.on("close", () => clearInterval(timer));
    return;
  }

  // Authenticated app bootstrap APIs
  if (!isAuthorized(req)) {
    return sendJson(res, 401, { detail: "Unauthorized" });
  }

  if (pathname === "/api/ask/conversations" && method === "GET") {
    const items = Array.from(conversations.values()).map((c) => ({
      id: c.id,
      title: c.title,
      turn_count: c.turns.length,
      config: c.config,
      created_at: c.created_at,
      updated_at: c.updated_at,
    }));
    return sendJson(res, 200, { items, total: items.length, conversations: items });
  }
  if (pathname === "/api/ask/active-runs" || pathname === "/api/ask/runs/active") {
    return sendJson(res, 200, { runs: [] });
  }
  const convMatch = pathname.match(/^\/api\/ask\/conversations\/([^/]+)$/);
  if (convMatch && method === "GET") {
    const cid = decodeURIComponent(convMatch[1]);
    const conv = conversations.get(cid);
    if (!conv) return sendJson(res, 404, { detail: "Not Found" });
    return sendJson(res, 200, {
      ...conv,
      total_turns: conv.turns.length,
      has_more: false,
      active_run: null,
    });
  }
  if (pathname === "/api/ask" && method === "POST") {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const cid = body.conversation_id || "conv-e2e-stream-1";
    const question = String(body.question || "");
    const answerText = `已完成 E2E 流式回复：收到「${question}」，并验证了思考过程、工具调用与正文增量渲染。`;
    const existing = conversations.get(cid) || {
      id: cid,
      title: question.slice(0, 28) || "新对话",
      turns: [],
      config: { mode: "ask" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    existing.turns.push(
      { role: "user", content: question, created_at: new Date().toISOString() },
      {
        role: "assistant",
        content: answerText,
        thinking: "正在分析 E2E 请求并组织结构化回复...",
        toolCalls: [{ id: "tc-e2e-1", name: "memory_search", args: { query: question }, result: { count: 2 } }],
        created_at: new Date().toISOString(),
      },
    );
    existing.updated_at = new Date().toISOString();
    conversations.set(cid, existing);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const frames = [
      { id: 1, data: { type: "run_started", run_id: "run-e2e-1", conversation_id: cid } },
      { id: 2, data: { type: "conversation_id", id: cid } },
      { id: 3, data: { type: "thinking", text: "正在分析 E2E 请求并组织结构化回复..." } },
      { id: 4, data: { type: "tool_call", id: "tc-e2e-1", name: "memory_search", args: { query: question } } },
      { id: 5, data: { type: "tool_result", id: "tc-e2e-1", name: "memory_search", result: { count: 2 } } },
      { id: 6, data: { type: "delta", text: "已完成 E2E 流式回复：" } },
      { id: 7, data: { type: "delta", text: `收到「${question}」，并验证了思考过程、工具调用与正文增量渲染。` } },
      { id: 8, data: { type: "done", conversation_id: cid } },
    ];
    for (const f of frames) {
      res.write(`id: ${f.id}\ndata: ${JSON.stringify(f.data)}\n\n`);
      await new Promise((r) => setTimeout(r, 25));
    }
    res.end();
    return;
  }

  // Generic safe empty responses for auxiliary dashboard/sidebar/memory endpoints
  if (pathname === "/api/devices") return sendJson(res, 200, []);
  if (pathname === "/api/projects") return sendJson(res, 200, []);
  if (pathname === "/api/agent/quotas") return sendJson(res, 200, { timestamp: new Date().toISOString(), tools: {} });
  if (pathname === "/api/notifications" || pathname === "/api/notifications/feed") return sendJson(res, 200, { items: [], unread: 0 });
  if (pathname === "/api/memory" || pathname === "/api/memory/list") return sendJson(res, 200, { items: [], total: 0 });
  if (pathname === "/api/memory/stats") return sendJson(res, 200, { total: 0, categories: {} });
  if (pathname === "/api/memory/profile") return sendJson(res, 200, { profile: {}, updated_at: null });
  if (pathname === "/api/documents") return sendJson(res, 200, { items: [], total: 0 });
  if (pathname.startsWith("/api/documents/")) {
    const docId = pathname.split("/").pop();
    if (pathname.endsWith("/backlinks")) {
      return sendJson(res, 200, { entities: [], related_documents: [] });
    }
    return sendJson(res, 200, {
      id: docId,
      title: "E2E 文档详情验证",
      relative_path: "notes/e2e-doc.md",
      category: "note",
      content_type: "markdown",
      file_size_bytes: 512,
      tool_id: "claude_code",
      content: "# E2E 文档标题\n\n这是文档详情页的端到端渲染内容。",
      ai_summary: null,
      metadata: {},
      synced_at: "2026-12-19T12:00:00.000Z",
      created_at: "2026-12-19T12:00:00.000Z",
    });
  }

  return sendJson(res, 200, { ok: true, items: [] });
}

function proxyToNext(req, res) {
  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: NEXT_PORT,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        host: `127.0.0.1:${GATEWAY_PORT}`,
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end(`Next upstream error: ${err.message}`);
  });
  req.pipe(upstream);
}

async function main() {
  const serverJs = ensureStandaloneAssets();
  const nextProc = spawn(process.execPath, [serverJs], {
    cwd: dirname(serverJs),
    env: {
      ...process.env,
      PORT: String(NEXT_PORT),
      HOSTNAME: "127.0.0.1",
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  nextProc.stderr.on("data", (d) => process.stderr.write(d));

  const shutdown = () => {
    try {
      nextProc.kill("SIGTERM");
    } catch {
      // ignore on exit
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await waitForUrl(`http://127.0.0.1:${NEXT_PORT}/privacy`);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${GATEWAY_PORT}`);
    if (url.pathname.startsWith("/api/") || url.pathname === "/health" || url.pathname === "/health/ready") {
      void handleApi(req, res, url);
      return;
    }
    proxyToNext(req, res);
  });

  server.listen(GATEWAY_PORT, "127.0.0.1", () => {
    console.log(`[e2e-server] Gateway ready at http://127.0.0.1:${GATEWAY_PORT} (Next.js at :${NEXT_PORT})`);
  });
}

main().catch((err) => {
  console.error("[e2e-server] fatal:", err);
  process.exit(1);
});
