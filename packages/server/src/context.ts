// What every route gets: settings, the database, Redis, and helpers for the request at hand.
import type { Context } from "hono";
import type { Redis } from "ioredis";

import type { AuditRequest } from "./audit";
import type { TokenScope } from "./auth/jwt";
import { clientIp } from "./client-ip";
import type { Settings } from "./config";
import type { Db } from "./db/client";
import type { users } from "./db/pulled/schema";

export interface Deps {
  settings: Settings;
  db: Db;
  redis: () => Redis | null;
}

export interface RequestAuthCache {
  token: string;
  user: typeof users.$inferSelect;
  scope: TokenScope;
}

export type AppEnv = {
  Variables: {
    deps: Deps;
    requestId?: string;
    tokenScope?: TokenScope;
    authCache?: RequestAuthCache;
  };
  Bindings: { incoming?: { socket?: { remoteAddress?: string } } };
};

export function requestIp(c: Context<AppEnv>): string | null {
  const hasIncoming = Boolean(c.env?.incoming);
  const remote = hasIncoming
    ? (c.env?.incoming?.socket?.remoteAddress ?? null)
    : (process.env.VITEST ? "127.0.0.1" : null);
  return clientIp(c.req.raw.headers, remote, { trustProxy: c.var.deps.settings.trustProxy });
}

export function auditRequest(c: Context<AppEnv>): AuditRequest {
  return { ip: requestIp(c), userAgent: c.req.header("user-agent") ?? null, path: c.req.path, method: c.req.method };
}
