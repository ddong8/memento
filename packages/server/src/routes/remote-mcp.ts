// Remote Streamable HTTP MCP endpoint (/mcp): stateless per-request WebStandardStreamableHTTPServerTransport
// bridging external AI clients (Claude, ChatGPT, Gemini, curl) in-process to Memento's REST API via @memento/mcp.
import {
  ALL_TOOLSETS,
  createServer,
  RemoteClient,
  resolveEnabledToolsets,
  type ToolsetName,
} from "@memento/mcp";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono, type Context } from "hono";

import { userFromToken, verifyCollectorTokenValue, type UserRow } from "../auth/current-user";
import { createAccessToken } from "../auth/jwt";
import { requestIp, type AppEnv } from "../context";
import { logServerDiagIfUnexpected } from "../diag-log";
import { readBoundedBody } from "../gzip-request";
import { DEFAULT_JSON_BODY_MAX_BYTES, HttpError } from "../http";
import {
  derivePublicOrigin,
  formatIpHint,
  McpTokenRevokedError,
  recordMcpClientActivity,
  resolveRegisteredClientName,
  verifyMcpAccessToken,
  type McpAuthMethod,
  type McpScope,
} from "../services/mcp-oauth";

const MEMORY_ONLY_TOOLSETS: readonly ToolsetName[] = ["memory", "resonance", "todos"];

const MCP_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
  "Access-Control-Max-Age": "600",
};

function applyMcpCorsHeaders(c: Context<AppEnv>): void {
  for (const [k, v] of Object.entries(MCP_CORS_HEADERS)) {
    c.header(k, v);
  }
}

function withMcpCorsResponse(resp: Response): Response {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(MCP_CORS_HEADERS)) {
    headers.set(k, v);
  }
  headers.set("Cache-Control", "no-store");
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

function unauthorizedMcpResponse(c: Context<AppEnv>, message = "Authentication required"): Response {
  const origin = derivePublicOrigin(c);
  applyMcpCorsHeaders(c);
  c.header("Cache-Control", "no-store");
  c.header(
    "WWW-Authenticate",
    `Bearer realm="Memento MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
  );
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message },
      id: null,
    },
    401,
  );
}

interface AuthenticatedMcpRequest {
  user: UserRow;
  mcpScope: McpScope;
  authMethod: McpAuthMethod;
  clientId?: string;
}

async function authenticateMcpBearer(
  c: Context<AppEnv>,
): Promise<AuthenticatedMcpRequest | null> {
  const header = c.req.header("authorization");
  if (!header || header.length <= 7 || header.slice(0, 7).toLowerCase() !== "bearer ") {
    return null;
  }
  const token = header.slice(7).trim();
  if (!token) return null;

  // 1) Domain-separated MCP OAuth / personal MCP access token
  try {
    const verified = await verifyMcpAccessToken(token, c.var.deps);
    return {
      user: verified.user,
      mcpScope: verified.mcpScope,
      authMethod: verified.clientId ? "oauth" : "personal_token",
      clientId: verified.clientId,
    };
  } catch (err) {
    if (err instanceof McpTokenRevokedError) return null;
    if (!(err instanceof HttpError && err.status === 401)) throw err;
  }

  // 2) Standard Memento JWT (full or collector_exchange)
  try {
    const user = await userFromToken(c, token);
    return { user, mcpScope: "mcp:full", authMethod: "session_jwt" };
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 401)) throw err;
  }

  // 3) Collector token fallback
  try {
    const user = await verifyCollectorTokenValue(c, token);
    return { user, mcpScope: "mcp:full", authMethod: "collector_token" };
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 401)) throw err;
  }

  return null;
}

function extractInitializeClientName(bodyBytes: Uint8Array): string | null {
  if (bodyBytes.byteLength === 0 || bodyBytes.byteLength > 16_384) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bodyBytes).toString("utf8")) as {
      params?: { clientInfo?: { name?: unknown } };
    };
    const infoName = parsed?.params?.clientInfo?.name;
    return typeof infoName === "string" && infoName.trim() ? infoName.trim() : null;
  } catch {
    return null;
  }
}

function resolveActivityClientName(
  c: Context<AppEnv>,
  auth: AuthenticatedMcpRequest,
  bodyBytes: Uint8Array,
): string {
  if (auth.clientId) {
    const registeredName = resolveRegisteredClientName(c.var.deps.settings.secretKey, auth.clientId);
    if (registeredName) return registeredName;
  }
  const initClientName = extractInitializeClientName(bodyBytes);
  if (initClientName) return initClientName;

  const ua = (c.req.header("user-agent") ?? "").trim();
  if (ua) {
    const firstToken = ua.split(/\s+/, 1)[0]?.trim();
    if (firstToken) return firstToken.slice(0, 64);
  }

  switch (auth.authMethod) {
    case "oauth":
      return "OAuth MCP Client";
    case "personal_token":
      return "Personal MCP Token";
    case "session_jwt":
      return "Memento Session";
    case "collector_token":
      return "Collector Client";
  }
}

function resolveRequestToolsets(mcpScope: McpScope, rawQuery: string | undefined): ToolsetName[] {
  const allowed: readonly ToolsetName[] = mcpScope === "mcp:memory" ? MEMORY_ONLY_TOOLSETS : ALL_TOOLSETS;
  const trimmed = rawQuery?.trim();
  if (!trimmed) return [...allowed];
  const allowedSet = new Set<ToolsetName>(allowed);
  const requested = resolveEnabledToolsets({ env: { MEMENTO_MCP_TOOLSETS: trimmed } });
  return [...requested].filter((name) => allowedSet.has(name));
}

export function createRemoteMcpRoutes(internalFetch: typeof fetch): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  const handleOptions = (c: Context<AppEnv>) => {
    applyMcpCorsHeaders(c);
    return c.body(null, 204);
  };

  const handleGet = (c: Context<AppEnv>) => {
    applyMcpCorsHeaders(c);
    c.header("Allow", "POST, DELETE, OPTIONS");
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method Not Allowed: use POST for stateless MCP requests" },
        id: null,
      },
      405,
    );
  };

  const handleDelete = (c: Context<AppEnv>) => {
    applyMcpCorsHeaders(c);
    c.header("Cache-Control", "no-store");
    return c.body(null, 204);
  };

  const handlePost = async (c: Context<AppEnv>) => {
    const auth = await authenticateMcpBearer(c);
    if (!auth) {
      return unauthorizedMcpResponse(c, "Missing or invalid Bearer token");
    }

    const bodyBytes = await readBoundedBody(c.req.raw, DEFAULT_JSON_BODY_MAX_BYTES);
    if (bodyBytes === null) {
      applyMcpCorsHeaders(c);
      return c.json(
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Request body too large" },
          id: null,
        },
        413,
      );
    }

    const { settings } = c.var.deps;
    const toolsets = resolveRequestToolsets(auth.mcpScope, c.req.query("toolsets"));

    void recordMcpClientActivity(c.var.deps.redis(), auth.user.id, {
      client_name: resolveActivityClientName(c, auth, bodyBytes),
      scope: auth.mcpScope,
      auth_method: auth.authMethod,
      last_used_at: new Date().toISOString(),
      ip_hint: formatIpHint(requestIp(c)),
    }).catch((err) => {
      logServerDiagIfUnexpected("remote-mcp.recordActivity", err);
    });

    // Mint a short-lived (1 min) collector_exchange JWT so in-process MCP calls never escalate to /api/admin/**
    const internalJwt = await createAccessToken(
      auth.user.id,
      auth.user.role,
      settings.secretKey,
      1,
      settings.algorithm,
      {
        tokenVersion: auth.user.tokenVersion,
        scope: "collector_exchange",
      },
    );

    const remote = new RemoteClient("http://memento.internal", internalJwt, {
      timeoutMs: 25_000,
      retry: { maxRetries: 0 },
      fetchImpl: internalFetch,
    });

    // WebStandardStreamableHTTPServerTransport strictly checks for BOTH application/json and text/event-stream
    // in Accept even when enableJsonResponse is true; normalize missing/JSON-only Accept headers so simple
    // JSON clients (curl, web connectors) succeed alongside strict MCP clients.
    const headers = new Headers(c.req.raw.headers);
    const accept = headers.get("accept") ?? "";
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      headers.set("accept", "application/json, text/event-stream");
    }
    const bodyCopy = new Uint8Array(bodyBytes.byteLength);
    bodyCopy.set(bodyBytes);
    headers.set("content-length", String(bodyCopy.byteLength));
    const transportReq = new Request(c.req.raw.url, {
      method: "POST",
      headers,
      body: bodyCopy,
    });

    const server = createServer(remote, undefined, { toolsets });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      const mcpResponse = await transport.handleRequest(transportReq);
      return withMcpCorsResponse(mcpResponse);
    } finally {
      await transport.close().catch((err) => {
        logServerDiagIfUnexpected("remote-mcp.transport.close", err);
      });
      await server.close().catch((err) => {
        logServerDiagIfUnexpected("remote-mcp.server.close", err);
      });
    }
  };

  router.options("/", handleOptions);
  router.options("/*", handleOptions);
  router.get("/", handleGet);
  router.get("/*", handleGet);
  router.delete("/", handleDelete);
  router.delete("/*", handleDelete);
  router.post("/", handlePost);
  router.post("/*", handlePost);

  return router;
}
