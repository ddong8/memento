// /api/share: public & directed share links for timelines, dailies, memory & conversations
// (server/server/api/share.py).
import { randomBytes, randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, inArray, isNull, lte, ne, or, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { AUTH_USER_COLUMNS, currentUser, hydrateAuthUser, optionalUser, type UserRow } from "../auth/current-user";
import { requestIp, type AppEnv } from "../context";
import type { Db } from "../db/client";
import {
  askConversations,
  conversationMessages,
  documents,
  knowledgeEntities,
  knowledgeRelations,
  machines,
  permissions,
  projects,
  shareLinks,
  shareViews,
  users,
} from "../db/pulled/schema";
import { HttpError, normalizeUuid, parseJsonObject, queryInt } from "../http";
import { pgToIso, pyDateFromIso } from "../pytime";
import * as rateLimit from "../rate-limit";
import { lookupGeoIp } from "../services/geoip";
import { ASK_CONV_META_COLUMNS, loadTurnsMapForConversations, signToolCallSteerMedia } from "../services/ask-store";
import { canViewDocument } from "../services/permissions";
import {
  signMediaLinksInText,
  signMediaUrl,
  signSharedDeviceLinksInText,
  signSharedImageEntry,
} from "../services/storage";
import { signTurnAttachments } from "../services/chat-attachments";
import { normalizeDeviceName } from "../services/user-filter";
import { machineFilter, userMachineIds } from "../services/visibility";
import { wsManager } from "../services/ws-manager";
import { getDailyData } from "./daily";
import { getProjectConversationsData } from "./projects";

export const shareRoutes = new Hono<AppEnv>();

const VALID_KINDS = ["timeline", "daily", "memory", "conversation"] as const;
const MAX_SHARE_CONVERSATIONS = 50;
const MAX_SHARE_EXPIRES_DAYS = 3650;
export const MAX_SHARE_MESSAGES_PER_DOC = 500;
export const MAX_SHARE_MESSAGES_TOTAL = 2000;
const B32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// Lightweight projection for public/directed conversation shares: skips multi-MB TOAST
// columns (`content`, `renderedHtml`, `metadata`, `aiSummary`) to prevent unauthenticated OOM.
export const SHARE_DOC_COLUMNS = {
  id: documents.id,
  visibility: documents.visibility,
  projectId: documents.projectId,
  toolId: documents.toolId,
  machineId: documents.machineId,
  title: documents.title,
  relativePath: documents.relativePath,
  createdAt: documents.createdAt,
};

type ShareDocRow = {
  id: string;
  visibility: string;
  projectId: string | null;
  toolId: string;
  machineId: string | null;
  title: string | null;
  relativePath: string;
  createdAt: string;
};

const SHARE_CONV_MSG_COLUMNS = {
  documentId: conversationMessages.documentId,
  lineNumber: conversationMessages.lineNumber,
  messageType: conversationMessages.messageType,
  role: conversationMessages.role,
  content: conversationMessages.content,
  metadata: conversationMessages.metadata,
  timestamp: conversationMessages.timestamp,
  createdAt: conversationMessages.createdAt,
};

type ShareConvMsgRow = {
  documentId: string;
  lineNumber: number;
  messageType: string | null;
  role: string | null;
  content: string;
  metadata: unknown;
  timestamp: string | null;
  createdAt: string;
};

function genToken(): string {
  const bytes = randomBytes(24);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31]!;
  return out;
}

function userLabel(u: Pick<UserRow, "name" | "email">): string {
  return u.name || u.email.split("@")[0]!;
}

function serializeShare(
  link: typeof shareLinks.$inferSelect,
  opts: { viewCount?: number; owner?: Pick<UserRow, "name" | "email"> | null; target?: Pick<UserRow, "name" | "email"> | null } = {},
) {
  return {
    token: link.token,
    kind: link.kind,
    target_id: link.targetId,
    title: link.title,
    expires_at: pgToIso(link.expiresAt),
    revoked_at: pgToIso(link.revokedAt),
    created_at: pgToIso(link.createdAt),
    view_count: opts.viewCount ?? 0,
    target_user_id: link.targetUserId,
    target_user_label: opts.target ? userLabel(opts.target) : null,
    owner_label: opts.owner ? userLabel(opts.owner) : null,
  };
}

function parseConversationTargets(raw: string): [string, number[] | null][] {
  const targetId = raw.trim();
  if (!targetId) return [];
  if (targetId.startsWith("[") || targetId.startsWith("{")) {
    try {
      const parsed = JSON.parse(targetId);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return list.map((item: Record<string, unknown>) => {
        const cid = normalizeUuid(String(item.id ?? "").trim());
        if (!cid) throw new Error("invalid uuid");
        let turns: number[] | null = null;
        if (Array.isArray(item.turns)) {
          turns = item.turns.map((x) => String(x)).filter((s) => /^\d+$/.test(s)).map(Number);
        }
        return [cid, turns];
      });
    } catch (e) {
      throw new HttpError(400, `invalid json conversation target_id: ${(e as Error).message}`);
    }
  }

  const chunks = targetId.includes(";")
    ? targetId.split(";").map((x) => x.trim()).filter(Boolean)
    : targetId.includes(":")
      ? [targetId]
      : targetId.split(",").map((x) => x.trim()).filter(Boolean);

  const out: [string, number[] | null][] = [];
  for (const chunk of chunks) {
    if (chunk.includes(":")) {
      const idx = chunk.indexOf(":");
      const cidStr = chunk.slice(0, idx).trim();
      const turnsStr = chunk.slice(idx + 1);
      const cid = normalizeUuid(cidStr);
      if (!cid) throw new HttpError(400, `invalid conversation UUID: ${cidStr}`);
      const tIdx = turnsStr.split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number);
      out.push([cid, tIdx.length ? tIdx : null]);
    } else {
      const cid = normalizeUuid(chunk);
      if (!cid) throw new HttpError(400, `invalid conversation UUID: ${chunk}`);
      out.push([cid, null]);
    }
  }
  return out;
}

function validateTarget(kind: string, targetId: string): void {
  if (kind === "timeline") {
    if (!normalizeUuid(targetId)) throw new HttpError(400, "timeline target_id must be a project UUID");
  } else if (kind === "daily") {
    if (!pyDateFromIso(targetId) || targetId.length !== 10) throw new HttpError(400, "daily target_id must be YYYY-MM-DD");
  } else if (kind === "memory") {
    if (targetId !== "all") throw new HttpError(400, "memory target_id must be 'all'");
  } else if (kind === "conversation") {
    if (!parseConversationTargets(targetId).length) {
      throw new HttpError(400, "conversation target_id must contain at least one conversation UUID");
    }
  }
}

async function loadActiveShare(db: Db, token: string, viewer: UserRow | null) {
  const [link] = await db.select().from(shareLinks).where(eq(shareLinks.token, token)).limit(1);
  if (!link) throw new HttpError(404, "Not Found");
  if (link.revokedAt) throw new HttpError(410, "revoked");
  if (link.expiresAt && Date.parse(pgToIso(link.expiresAt) ?? link.expiresAt) <= Date.now()) {
    throw new HttpError(410, "expired");
  }
  if (link.targetUserId) {
    if (!viewer) throw new HttpError(401, "login required");
    if (viewer.id !== link.targetUserId && viewer.id !== link.ownerUserId) {
      throw new HttpError(403, "not your share");
    }
  }
  return link;
}

async function recordView(db: Db, linkId: string, c: Context<AppEnv>): Promise<void> {
  const ip = requestIp(c);
  const geo = ip ? lookupGeoIp(ip) : {};
  await db.insert(shareViews).values({
    shareId: linkId,
    ip: ip || null,
    country: geo.country ?? null,
    region: geo.region ?? null,
    city: geo.city ?? null,
    userAgent: c.req.header("user-agent") ?? null,
    referer: c.req.header("referer") ?? null,
  });
}

interface OwnerMachineSummary {
  id: string;
  name: string;
  collectorTokenHash: string;
  lastHeartbeat: string | null;
}

function tryParseJsonRecord(val: unknown): Record<string, unknown> | null {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) return val as Record<string, unknown>;
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function pickNonAutoDeviceHint(...values: unknown[]): string | null {
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const v = raw.trim();
    if (!v || v === "auto" || v === "ask_only" || v === "all") continue;
    return v;
  }
  return null;
}

function extractDeviceHintsFromToolCalls(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return [];
  const out: string[] = [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const rec = tc as Record<string, unknown>;
    const resultObj = tryParseJsonRecord(rec.result);
    const argsObj = tryParseJsonRecord(rec.args);
    const candidates = [
      resultObj?.device_id,
      resultObj?.machine_id,
      resultObj?.device,
      argsObj?.device_id,
      argsObj?.machine_id,
      argsObj?.device,
      rec.device_id,
      rec.machine_id,
    ];
    for (const c of candidates) {
      const hit = pickNonAutoDeviceHint(c);
      if (hit && !out.includes(hit)) out.push(hit);
    }
  }
  return out;
}

function isMachineOnlineInWs(m: OwnerMachineSummary): boolean {
  return Boolean(
    (m.collectorTokenHash && wsManager.hasDevice(m.collectorTokenHash)) ||
      (m.name && wsManager.hasDevice(m.name)) ||
      (m.name && wsManager.hasDevice(normalizeDeviceName(m.name))),
  );
}

function machineMatchesPathOs(name: string, cleanPath: string): boolean {
  const lowerName = name.toLowerCase();
  if (/^[a-zA-Z]:\//.test(cleanPath)) return lowerName.includes("(windows)");
  if (cleanPath.startsWith("/Users/") || cleanPath.startsWith("/Volumes/") || cleanPath.startsWith("/Library/")) {
    return lowerName.includes("(darwin)") || lowerName.includes("mac");
  }
  if (cleanPath.startsWith("/home/") || cleanPath.startsWith("/root/") || /^\/data\d*\//.test(cleanPath)) {
    return lowerName.includes("(linux)");
  }
  return false;
}

function resolveMachineFromList(
  ownerMachines: OwnerMachineSummary[],
  cleanPath: string,
  hints: Array<string | null | undefined>,
): string | null {
  if (!ownerMachines.length) return null;

  const findByHint = (hint: string): OwnerMachineSummary | undefined => {
    const base = normalizeDeviceName(hint).toLowerCase();
    const lower = hint.toLowerCase();
    return (
      ownerMachines.find((m) => m.collectorTokenHash === hint || m.id === hint) ||
      ownerMachines.find((m) => m.name.toLowerCase() === lower || normalizeDeviceName(m.name).toLowerCase() === base)
    );
  };

  for (const h of hints) {
    const cleanHint = pickNonAutoDeviceHint(h);
    if (!cleanHint) continue;
    const matched = findByHint(cleanHint);
    if (matched) return matched.collectorTokenHash || matched.id;
  }

  // Fallback by OS path style (prefer online device, then most recent heartbeat).
  const osMatches = ownerMachines.filter((m) => machineMatchesPathOs(m.name, cleanPath));
  if (osMatches.length) {
    const online = osMatches.find(isMachineOnlineInWs);
    const chosen = online ?? osMatches[0]!;
    return chosen.collectorTokenHash || chosen.id;
  }

  if (ownerMachines.length === 1) {
    const only = ownerMachines[0]!;
    return only.collectorTokenHash || only.id;
  }

  return null;
}

function mayContainLocalDeviceRef(text: string): boolean {
  if (!text) return false;
  return text.includes("](") || text.includes("/api/devices/");
}

function makeShareDeviceContentSigner(
  secretKey: string,
  shareToken: string,
  ownerMachines: OwnerMachineSummary[],
  defaultHints: Array<string | null | undefined>,
) {
  return {
    secretKey,
    shareToken,
    resolveDeviceId: (cleanPath: string, hintDeviceId?: string | null) =>
      resolveMachineFromList(ownerMachines, cleanPath, [hintDeviceId, ...defaultHints]),
  };
}

async function loadOwnerMachinesForShare(db: Db, ownerId: string): Promise<OwnerMachineSummary[]> {
  return db
    .select({
      id: machines.id,
      name: machines.name,
      collectorTokenHash: machines.collectorTokenHash,
      lastHeartbeat: machines.lastHeartbeat,
    })
    .from(machines)
    .where(and(eq(machines.userId, ownerId), eq(machines.isArchived, false), isNull(machines.mergedInto)))
    .orderBy(desc(machines.lastHeartbeat));
}

function sanitizeSharedTurnContent(
  rawContent: string,
  secretKey: string,
  shareToken: string,
  ownerMachines: OwnerMachineSummary[],
  hints: Array<string | null | undefined>,
): string {
  const mediaSigned = signMediaLinksInText(rawContent, secretKey);
  if (!ownerMachines.length || !mayContainLocalDeviceRef(mediaSigned)) return mediaSigned;
  return signSharedDeviceLinksInText(
    mediaSigned,
    makeShareDeviceContentSigner(secretKey, shareToken, ownerMachines, hints),
  );
}

// ---- Owner & Viewer Routes ----
shareRoutes.post("", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const kind = typeof body.kind === "string" ? body.kind : "";
  let targetId = typeof body.target_id === "string" ? body.target_id : "";
  if (!targetId && Array.isArray(body.target_ids) && body.target_ids.length) {
    targetId = body.target_ids.map((x) => String(x ?? "").trim()).filter(Boolean).join(",");
  }
  if (!(VALID_KINDS as readonly string[]).includes(kind)) {
    throw new HttpError(400, `kind must be one of (${VALID_KINDS.map((k) => `'${k}'`).join(", ")})`);
  }
  validateTarget(kind, targetId);

  // Ownership / access authorization check before creating share link (prevents IDOR)
  const mids = await userMachineIds(db, user, settings);
  if (kind === "timeline") {
    const pid = normalizeUuid(targetId)!;
    const [proj] = await db.select().from(projects).where(eq(projects.id, pid)).limit(1);
    if (!proj) throw new HttpError(404, "project not found");
    if (mids !== null && proj.visibility !== "public") {
      const mf = machineFilter(mids, documents.machineId);
      const docConds: SQL[] = [eq(documents.projectId, pid)];
      if (mf) docConds.push(mf);
      const [ownedDoc] = await db.select({ id: documents.id }).from(documents).where(and(...docConds)).limit(1);
      if (!ownedDoc) {
        const [perm] = await db
          .select({ id: permissions.id })
          .from(permissions)
          .where(and(eq(permissions.userId, user.id), or(eq(permissions.projectId, pid), isNull(permissions.projectId))))
          .limit(1);
        if (!perm) throw new HttpError(403, "无权分享该项目");
      }
    }
  } else if (kind === "conversation") {
    const parsedTargets = parseConversationTargets(targetId);
    if (parsedTargets.length > MAX_SHARE_CONVERSATIONS) {
      throw new HttpError(400, `最多一次分享 ${MAX_SHARE_CONVERSATIONS} 条对话`);
    }
    const convIds = [...new Set(parsedTargets.map(([cid]) => cid))];
    const askRows = await db
      .select({ id: askConversations.id })
      .from(askConversations)
      .where(and(inArray(askConversations.id, convIds), eq(askConversations.userId, user.id)));
    const allowedIds = new Set(askRows.map((r) => r.id));
    const remIds = convIds.filter((cid) => !allowedIds.has(cid));
    if (remIds.length) {
      const docConds: SQL[] = [inArray(documents.id, remIds), eq(documents.category, "conversation")];
      const mf = machineFilter(mids, documents.machineId);
      if (mf) docConds.push(mf);
      const docRows = await db
        .select({
          id: documents.id,
          visibility: documents.visibility,
          projectId: documents.projectId,
          toolId: documents.toolId,
        })
        .from(documents)
        .where(and(...docConds));
      for (const d of docRows) {
        if (await canViewDocument(db, settings, user, d)) {
          allowedIds.add(d.id);
        }
      }
    }
    const unauthorized = convIds.filter((cid) => !allowedIds.has(cid));
    if (unauthorized.length) {
      throw new HttpError(403, "无权分享指定对话或会话不存在");
    }
  }

  let targetUserId: string | null = null;
  if (typeof body.target_user_id === "string" && body.target_user_id) {
    targetUserId = normalizeUuid(body.target_user_id);
    if (!targetUserId) throw new HttpError(400, "target_user_id must be a UUID");
    if (targetUserId === user.id) throw new HttpError(400, "cannot target yourself");
    const [target] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, targetUserId), eq(users.status, "active")))
      .limit(1);
    if (!target) throw new HttpError(404, "target user not found");
  }

  let expiresAt: string | null = null;
  if (typeof body.expires_in_days === "number" && Number.isFinite(body.expires_in_days) && body.expires_in_days > 0) {
    const clampedDays = Math.min(MAX_SHARE_EXPIRES_DAYS, body.expires_in_days);
    expiresAt = new Date(Date.now() + clampedDays * 86400_000).toISOString();
  }

  let token = "";
  for (let i = 0; i < 5; i++) {
    const cand = genToken();
    const [exists] = await db.select({ id: shareLinks.id }).from(shareLinks).where(eq(shareLinks.token, cand)).limit(1);
    if (!exists) {
      token = cand;
      break;
    }
  }
  if (!token) throw new HttpError(500, "token generation failed");

  const [link] = await db
    .insert(shareLinks)
    .values({
      id: randomUUID(),
      token,
      kind,
      targetId,
      ownerUserId: user.id,
      targetUserId,
      title: typeof body.title === "string" ? body.title : null,
      expiresAt,
    })
    .returning();
  return c.json(serializeShare(link!, { viewCount: 0 }));
});

shareRoutes.get("", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const rows = await db
    .select({ link: shareLinks, viewCount: count(shareViews.id) })
    .from(shareLinks)
    .leftJoin(shareViews, eq(shareViews.shareId, shareLinks.id))
    .where(eq(shareLinks.ownerUserId, user.id))
    .groupBy(shareLinks.id)
    .orderBy(desc(shareLinks.createdAt));

  const targetIds = [...new Set(rows.map((r) => r.link.targetUserId).filter((x): x is string => Boolean(x)))];
  const targets = new Map<string, Pick<UserRow, "name" | "email">>();
  if (targetIds.length) {
    const uRows = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, targetIds));
    for (const u of uRows) targets.set(u.id, u);
  }
  return c.json(
    rows.map((r) =>
      serializeShare(r.link, {
        viewCount: Number(r.viewCount ?? 0),
        target: r.link.targetUserId ? targets.get(r.link.targetUserId) ?? null : null,
      }),
    ),
  );
});

shareRoutes.get("/recipients", async (c) => {
  const user = await currentUser(c);
  if (user.role !== "admin" && user.role !== "owner") throw new HttpError(403, "admin only");
  const rows = await c.var.deps.db
    .select({ id: users.id, email: users.email, name: users.name, role: users.role })
    .from(users)
    .where(and(eq(users.status, "active"), ne(users.id, user.id)))
    .orderBy(asc(users.role), asc(users.email));
  return c.json(rows.map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, label: userLabel(u) })));
});

shareRoutes.get("/inbox", async (c) => {
  const user = await currentUser(c);
  const rows = await c.var.deps.db
    .select({ link: shareLinks, ownerName: users.name, ownerEmail: users.email })
    .from(shareLinks)
    .innerJoin(users, eq(users.id, shareLinks.ownerUserId))
    .where(and(eq(shareLinks.targetUserId, user.id), isNull(shareLinks.revokedAt)))
    .orderBy(desc(shareLinks.createdAt));
  const nowMs = Date.now();
  const out = [];
  for (const r of rows) {
    if (r.link.expiresAt && Date.parse(pgToIso(r.link.expiresAt) ?? r.link.expiresAt) <= nowMs) continue;
    out.push(serializeShare(r.link, { owner: { name: r.ownerName, email: r.ownerEmail }, target: user }));
  }
  return c.json(out);
});

// ---- Public / Visitor Routes ----
const SHARE_PUBLIC_LIMIT_MAX = 120;
const SHARE_PUBLIC_LIMIT_WINDOW = 60;

shareRoutes.get("/public/:token", async (c) => {
  const { db } = c.var.deps;
  const redis = c.var.deps.redis();
  const ipKey = `share_public:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, SHARE_PUBLIC_LIMIT_MAX);
  await rateLimit.hit(redis, ipKey, SHARE_PUBLIC_LIMIT_WINDOW);

  const viewer = await optionalUser(c);
  const link = await loadActiveShare(db, c.req.param("token"), viewer);
  const [owner] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, link.ownerUserId)).limit(1);
  // Allow Next.js SSR metadata / link crawlers to inspect title & summary without inflating view_count.
  const isPeek = c.req.query("peek") === "1";
  if (!isPeek) {
    await recordView(db, link.id, c);
  }
  const [vc] = await db.select({ n: count() }).from(shareViews).where(eq(shareViews.shareId, link.id));
  return c.json({
    kind: link.kind,
    target_id: link.targetId,
    title: link.title,
    owner_name: owner ? userLabel(owner) : "",
    expires_at: pgToIso(link.expiresAt),
    created_at: pgToIso(link.createdAt),
    view_count: Number(vc?.n ?? 0),
    directed: Boolean(link.targetUserId),
  });
});

shareRoutes.get("/public/:token/data", async (c) => {
  const deps = c.var.deps;
  const { db, settings } = deps;
  const redis = deps.redis();
  const ipKey = `share_public:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, SHARE_PUBLIC_LIMIT_MAX);
  await rateLimit.hit(redis, ipKey, SHARE_PUBLIC_LIMIT_WINDOW);

  const viewer = await optionalUser(c);
  const link = await loadActiveShare(db, c.req.param("token"), viewer);
  const [ownerRow] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, link.ownerUserId)).limit(1);
  if (!ownerRow) throw new HttpError(404, "Not Found");
  const owner = hydrateAuthUser(ownerRow);
  const asOfIso = pgToIso(link.createdAt) ?? link.createdAt;

  if (link.kind === "timeline") {
    const pid = normalizeUuid(link.targetId);
    if (!pid) throw new HttpError(404, "Not Found");
    const data = await getProjectConversationsData(deps, owner, pid, {
      sessionOffset: 0,
      sessionLimit: 10,
      maxMessagesPerSession: 80,
      order: "asc",
      artifacts: true,
      asOfIso,
    });
    const sessions = Array.isArray((data as { sessions?: unknown[] }).sessions)
      ? ((data as { sessions: Array<Record<string, unknown>> }).sessions)
      : [];
    const needsMachineLookup = sessions.some((sess) => {
      const msgs = Array.isArray(sess.messages) ? (sess.messages as Array<Record<string, unknown>>) : [];
      const arts = Array.isArray(sess.artifacts) ? (sess.artifacts as Array<Record<string, unknown>>) : [];
      return (
        msgs.some((m) => mayContainLocalDeviceRef(String(m.content ?? ""))) ||
        arts.some((a) => mayContainLocalDeviceRef(String(a.content ?? "")))
      );
    });
    const ownerMachines = needsMachineLookup ? await loadOwnerMachinesForShare(db, owner.id) : [];
    for (const sess of sessions) {
      const sessHints = [typeof sess.machine_id === "string" ? sess.machine_id : null];
      if (Array.isArray(sess.messages)) {
        for (const m of sess.messages as Array<Record<string, unknown>>) {
          if (typeof m.content === "string" && m.content) {
            m.content = sanitizeSharedTurnContent(m.content, settings.secretKey, link.token, ownerMachines, sessHints);
          }
        }
      }
      if (Array.isArray(sess.artifacts)) {
        for (const a of sess.artifacts as Array<Record<string, unknown>>) {
          if (typeof a.content === "string" && a.content) {
            a.content = sanitizeSharedTurnContent(a.content, settings.secretKey, link.token, ownerMachines, sessHints);
          }
        }
      }
    }
    return c.json({ kind: "timeline", data });
  }

  if (link.kind === "daily") {
    const data = await getDailyData(deps, owner, link.targetId, 0, asOfIso);
    return c.json({ kind: "daily", data });
  }

  if (link.kind === "memory") {
    const ents = await db
      .select()
      .from(knowledgeEntities)
      .where(and(eq(knowledgeEntities.userId, owner.id), lte(knowledgeEntities.updatedAt, asOfIso)))
      .orderBy(desc(knowledgeEntities.updatedAt))
      .limit(200);
    const ids = ents.map((e) => e.id);
    const nodes = ents.map((e) => ({ id: e.id, name: e.name, type: e.entityType, summary: e.summary }));
    const edges = ids.length
      ? (
          await db
            .select()
            .from(knowledgeRelations)
            .where(and(inArray(knowledgeRelations.sourceId, ids), inArray(knowledgeRelations.targetId, ids), lte(knowledgeRelations.createdAt, asOfIso)))
        ).map((r) => ({ source: r.sourceId, target: r.targetId, type: r.relationType, strength: r.strength }))
      : [];
    return c.json({ kind: "memory", data: { nodes, edges, total_entities: nodes.length, total_relations: edges.length } });
  }

  if (link.kind === "conversation") {
    const parsedTargets = parseConversationTargets(link.targetId).slice(0, MAX_SHARE_CONVERSATIONS);
    if (!parsedTargets.length) throw new HttpError(404, "no conversations in share");
    const convIds = parsedTargets.map(([cid]) => cid);
    const askRows = await db
      .select(ASK_CONV_META_COLUMNS)
      .from(askConversations)
      .where(and(inArray(askConversations.id, convIds), eq(askConversations.userId, owner.id)));
    const askMap = new Map(askRows.map((x) => [x.id, x]));
    const askTurnsMap = askRows.length ? await loadTurnsMapForConversations(db, askRows) : new Map<string, Record<string, unknown>[]>();

    const remIds = convIds.filter((cid) => !askMap.has(cid));
    const docMap = new Map<string, ShareDocRow>();
    if (remIds.length) {
      const ownerMids = await userMachineIds(db, owner, settings);
      const docConds: SQL[] = [inArray(documents.id, remIds), eq(documents.category, "conversation")];
      const mf = machineFilter(ownerMids, documents.machineId);
      if (mf) docConds.push(mf);
      const docRows = await db
        .select(SHARE_DOC_COLUMNS)
        .from(documents)
        .where(and(...docConds));
      for (const d of docRows) {
        if (await canViewDocument(db, settings, owner, d)) {
          docMap.set(d.id, d);
        }
      }
    }

    // Single batched query for all shared collected-conversation documents, bounded by asOfIso snapshot
    // and safe per-document/total message caps (prevents N+1 scans, post-share leakage & TOAST OOM).
    const docIds = [...docMap.keys()];
    const msgsByDoc = new Map<string, ShareConvMsgRow[]>();
    if (docIds.length) {
      const msgConds: SQL[] = [inArray(conversationMessages.documentId, docIds)];
      if (asOfIso) {
        msgConds.push(
          or(
            lte(conversationMessages.timestamp, asOfIso),
            and(isNull(conversationMessages.timestamp), lte(conversationMessages.createdAt, asOfIso)),
          )!,
        );
      }
      const perDocCapMap = new Map<string, number>();
      let totalCap = 0;
      for (const [cid, turnIndices] of parsedTargets) {
        if (!docMap.has(cid)) continue;
        const maxReq = turnIndices && turnIndices.length ? Math.max(...turnIndices) + 1 : 0;
        const docCap = Math.min(MAX_SHARE_MESSAGES_TOTAL, Math.max(MAX_SHARE_MESSAGES_PER_DOC, maxReq));
        const prev = perDocCapMap.get(cid) ?? 0;
        if (docCap > prev) {
          totalCap += docCap - prev;
          perDocCapMap.set(cid, docCap);
        }
      }
      const queryLimit = Math.min(MAX_SHARE_MESSAGES_TOTAL, Math.max(MAX_SHARE_MESSAGES_PER_DOC, totalCap));
      const allMsgs = await db
        .select(SHARE_CONV_MSG_COLUMNS)
        .from(conversationMessages)
        .where(and(...msgConds))
        .orderBy(asc(conversationMessages.documentId), asc(conversationMessages.lineNumber))
        .limit(queryLimit);

      const asOfMs = asOfIso ? Date.parse(asOfIso) : Number.NaN;
      for (const m of allMsgs) {
        if (Number.isFinite(asOfMs)) {
          const msgTsRaw = m.timestamp ?? m.createdAt;
          const msgIso = pgToIso(msgTsRaw) ?? msgTsRaw;
          const msgMs = msgIso ? Date.parse(msgIso) : Number.NaN;
          if (Number.isFinite(msgMs) && msgMs > asOfMs) continue;
        }
        const list = msgsByDoc.get(m.documentId) ?? [];
        const docCap = perDocCapMap.get(m.documentId) ?? MAX_SHARE_MESSAGES_PER_DOC;
        if (list.length < docCap) {
          list.push(m);
          msgsByDoc.set(m.documentId, list);
        }
      }
    }

    let ownerMachinesCache: OwnerMachineSummary[] | null = null;
    const getOwnerMachines = async (): Promise<OwnerMachineSummary[]> => {
      if (ownerMachinesCache === null) {
        ownerMachinesCache = await loadOwnerMachinesForShare(db, owner.id);
      }
      return ownerMachinesCache;
    };

    const conversationsData: Record<string, unknown>[] = [];
    for (const [cid, turnIndices] of parsedTargets) {
      const askConv = askMap.get(cid);
      if (askConv) {
        const rawTurns = askTurnsMap.get(askConv.id) ?? [];
        let effective = turnIndices;
        if (turnIndices && rawTurns.length > 100 && link.title && link.title.includes("提问：")) {
          const targetPrompt = link.title.split("提问：", 2)[1]!.trim().replace(/\.\.\.$/, "").slice(0, 24);
          if (targetPrompt) {
            for (let sIdx = rawTurns.length - 1; sIdx >= Math.max(0, rawTurns.length - 150); sIdx--) {
              const sc = String(rawTurns[sIdx]?.content ?? "");
              if (sc.includes(targetPrompt)) {
                effective = turnIndices.length === 2 && turnIndices[1] === turnIndices[0]! + 1 ? [sIdx, sIdx + 1] : [sIdx];
                break;
              }
            }
          }
        }
        const idxSet = effective ? new Set(effective) : null;
        const selectedTurns = rawTurns
          .map((t, idx) => ({ idx, t }))
          .filter(({ idx, t }) => Boolean(t && typeof t === "object") && (!idxSet || idxSet.has(idx)));

        const convConfig = tryParseJsonRecord(askConv.config);
        const convFallbackHints: string[] = [];
        for (const h of [
          askConv.deviceId,
          convConfig?.device_id,
          convConfig?.device,
          convConfig?.machine_id,
        ]) {
          const hit = pickNonAutoDeviceHint(h);
          if (hit && !convFallbackHints.includes(hit)) convFallbackHints.push(hit);
        }
        for (let rIdx = rawTurns.length - 1; rIdx >= 0; rIdx--) {
          for (const h of extractDeviceHintsFromToolCalls(rawTurns[rIdx]?.toolCalls)) {
            if (!convFallbackHints.includes(h)) convFallbackHints.push(h);
          }
        }

        const needsMachines = selectedTurns.some(({ t }) => {
          if (mayContainLocalDeviceRef(String(t.content ?? ""))) return true;
          if (Array.isArray(t.images)) {
            return t.images.some((img) => typeof img === "string" && !img.startsWith("/api/media/") && !img.startsWith("data:") && !/^https?:\/\//i.test(img));
          }
          return false;
        });
        const ownerMachines = needsMachines ? await getOwnerMachines() : [];

        const turns = selectedTurns.map(({ idx, t }) => {
          const turnHints = [...extractDeviceHintsFromToolCalls(t.toolCalls), ...convFallbackHints];
          const signerOpts = makeShareDeviceContentSigner(settings.secretKey, link.token, ownerMachines, turnHints);
          return {
            index: idx,
            role: t.role || "user",
            content: sanitizeSharedTurnContent(String(t.content ?? ""), settings.secretKey, link.token, ownerMachines, turnHints),
            images: (Array.isArray(t.images) ? t.images : []).map((i) =>
              ownerMachines.length ? signSharedImageEntry(String(i), signerOpts) : signMediaUrl(String(i), settings.secretKey),
            ),
            ...(Array.isArray(t.attachments) && t.attachments.length ? { attachments: signTurnAttachments(t.attachments, settings.secretKey) } : {}),
            thinking: t.thinking ?? null,
            toolCalls: Array.isArray(t.toolCalls)
              ? t.toolCalls.map((tc) => (tc && typeof tc === "object" ? signToolCallSteerMedia(tc as Record<string, unknown>, settings.secretKey) : tc))
              : [],
            sources: Array.isArray(t.sources) ? t.sources : [],
            created_at: t.created_at ?? null,
          };
        });
        conversationsData.push({
          id: askConv.id,
          title: askConv.title || "对话",
          type: "ask",
          tool_id: "ask",
          created_at: pgToIso(askConv.createdAt),
          updated_at: pgToIso(askConv.updatedAt),
          message_count: turns.length,
          is_partial: turnIndices !== null,
          total_original_messages: rawTurns.length,
          turns,
        });
      } else {
        const d = docMap.get(cid);
        if (!d) continue;
        const msgs = msgsByDoc.get(d.id) ?? [];
        const idxSet = turnIndices ? new Set(turnIndices) : null;
        const selectedMsgs = msgs
          .map((m, idx) => ({ idx, m }))
          .filter(({ idx }) => !idxSet || idxSet.has(idx));
        const needsMachines = selectedMsgs.some(({ m }) => mayContainLocalDeviceRef(String(m.content ?? "")));
        const ownerMachines = needsMachines ? await getOwnerMachines() : [];
        const docHints = [d.machineId];
        const turns = selectedMsgs.map(({ idx, m }) => {
          const md = (m.metadata && typeof m.metadata === "object" ? m.metadata : {}) as Record<string, unknown>;
          const isTool = m.messageType && !["user", "assistant", "system", "message"].includes(m.messageType);
          return {
            index: idx,
            role: m.role || "user",
            content: sanitizeSharedTurnContent(String(m.content ?? ""), settings.secretKey, link.token, ownerMachines, docHints),
            thinking: md.thinking ?? null,
            toolCalls: isTool ? [{ name: m.messageType, args: md.tool_input }] : [],
            created_at: pgToIso(m.timestamp ?? m.createdAt),
          };
        });
        conversationsData.push({
          id: d.id,
          title: d.title || d.relativePath || "会话",
          type: "collected",
          tool_id: d.toolId,
          created_at: pgToIso(d.createdAt),
          message_count: turns.length,
          is_partial: turnIndices !== null,
          total_original_messages: msgs.length,
          turns,
        });
      }
    }
    if (!conversationsData.length) throw new HttpError(404, "shared conversations not found");
    return c.json({ kind: "conversation", data: { total_conversations: conversationsData.length, conversations: conversationsData } });
  }

  throw new HttpError(400, `unknown share kind: ${link.kind}`);
});

shareRoutes.get("/:token/views", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const limit = queryInt(c, "limit", 100, { ge: 1, le: 200 });
  const [link] = await db.select().from(shareLinks).where(eq(shareLinks.token, c.req.param("token"))).limit(1);
  if (!link || link.ownerUserId !== user.id) throw new HttpError(404, "Not Found");
  const rows = await db
    .select()
    .from(shareViews)
    .where(eq(shareViews.shareId, link.id))
    .orderBy(desc(shareViews.viewedAt))
    .limit(limit);
  return c.json(
    rows.map((v) => ({
      id: Number(v.id),
      ip: v.ip ? String(v.ip) : null,
      country: v.country,
      region: v.region,
      city: v.city,
      user_agent: (v.userAgent || "").slice(0, 400),
      referer: v.referer,
      viewed_at: pgToIso(v.viewedAt),
    })),
  );
});

shareRoutes.delete("/:token", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const [link] = await db.select().from(shareLinks).where(eq(shareLinks.token, c.req.param("token"))).limit(1);
  if (!link || link.ownerUserId !== user.id) throw new HttpError(404, "Not Found");
  await db.update(shareLinks).set({ revokedAt: new Date().toISOString() }).where(eq(shareLinks.id, link.id));
  return c.json({ status: "revoked" });
});
