// /api/admin: user management, invites, permissions, sync status & audit log (server/server/api/admin.py).
import { randomBytes, randomUUID } from "node:crypto";

import { USER_ROLES } from "@memento/core";
import { and, asc, desc, eq, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";

import { record as recordAudit } from "../audit";
import { bumpUserTokenVersion, currentUser, invalidateUserCache, noteTokenVersionBump, requireFullAuth, requireRole } from "../auth/current-user";
import { auditRequest, type AppEnv } from "../context";
import type { Db } from "../db/client";
import {
  accessLogs,
  askConversations,
  conversationMessages,
  documentEmbeddings,
  documents,
  documentVersions,
  inviteCodes,
  knowledgeEntities,
  knowledgeObservations,
  knowledgeRelations,
  machines,
  permissions,
  projects,
  syncState,
  tools,
  users,
} from "../db/pulled/schema";
import { HttpError, normalizeUuid, pathUuid, queryInt } from "../http";
import { optionalNullableString, parseJsonBody, parseQueryParams, queryIntSchema, uuidStringSchema, z } from "../lib/validate";
import { pgToIso } from "../pytime";
import { loadAllUserConversationTurns } from "../services/ask-store";
import { askRuns } from "../services/ask-runs";
import { cluster } from "../services/cluster";
import { invalidateMachineLookupCache } from "../services/device-cache";
import { formatPrometheusMetrics, metrics, queryMetricsHistory } from "../services/metrics";
import { wsManager } from "../services/ws-manager";
import { cleanupConversationMedia } from "../services/storage";
import { getSystemSettingsView, updateSystemSettings } from "../services/system-settings";
import { invalidateUserMachineIdsCache } from "../services/visibility";
import { logServerDiagIfUnexpected } from "../diag-log";

const VALID_ROLES = new Set<string>(["pending", ...USER_ROLES]);
const VALID_STATUSES = new Set(["pending", "active", "disabled"]);

export const adminRoutes = new Hono<AppEnv>();

// Cut collector_token -> exchange JWT -> admin API escalation at the router boundary:
// ALL /api/admin/** routes require a full login JWT (never a collector_exchange token).
adminRoutes.use("*", async (c, next) => {
  await currentUser(c);
  requireFullAuth(c);
  await next();
});

const updateAdminUserBodySchema = z.object({
  role: optionalNullableString,
  status: optionalNullableString,
});

const createInviteBodySchema = z.object({
  role_on_accept: optionalNullableString,
  max_uses: z.union([z.number(), z.string()]).optional(),
  expires_days: z.number().finite().nullable().optional(),
  note: optionalNullableString,
});

const grantPermissionBodySchema = z.object({
  user_id: uuidStringSchema,
  permission: optionalNullableString,
  project_id: optionalNullableString,
  tool_id: optionalNullableString,
});

const updateSystemSettingsBodySchema = z.looseObject({
  values: z.record(z.string(), z.unknown()).optional(),
});

const metricsHistoryQuerySchema = z.object({
  hours: queryIntSchema(24, { ge: 1, le: 720 }),
  group_by: z.enum(["timeline", "version"]).optional().default("timeline"),
});

// ---- Users ----
adminRoutes.get("/users", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { db } = c.var.deps;
  const rows = await db.select().from(users).orderBy(desc(users.createdAt));
  // Never expose another user's plaintext collector_token (prevents admin -> owner/user privilege escalation).
  // Non-owners cannot view owner accounts' credentials and only ever see their own collector_token.
  return c.json(
    rows
      .filter((u) => caller.role === "owner" || u.role !== "owner")
      .map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        status: u.status,
        collector_token: u.id === caller.id ? u.collectorToken : null,
        created_at: pgToIso(u.createdAt),
      })),
  );
});

adminRoutes.post("/users/:user_id/approve", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!user) throw new HttpError(404, "Not Found");
  if (user.role === "owner" && admin.role !== "owner") {
    throw new HttpError(403, "only owner can manage owner accounts");
  }
  const nextRole = user.role === "pending" ? "viewer" : user.role;
  const nextToken = user.collectorToken || randomBytes(32).toString("hex");
  const [updated] = await db
    .update(users)
    .set({ status: "active", role: nextRole, collectorToken: nextToken, updatedAt: new Date().toISOString() })
    .where(eq(users.id, uid))
    .returning();
  invalidateUserCache(uid);
  const u = updated ?? user;
  await recordAudit(db, admin, "admin.user.approve", auditRequest(c), { targetUserId: u.id, detail: { email: u.email } });
  return c.json({
    status: "approved",
    user_id: u.id,
    collector_token: u.id === admin.id ? u.collectorToken : null,
    role: u.role,
  });
});

adminRoutes.put("/users/:user_id", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { db } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  const body = await parseJsonBody(c, updateAdminUserBodySchema);
  const role = body.role ? body.role : null;
  const status = body.status ? body.status : null;
  if (role && !VALID_ROLES.has(role)) throw new HttpError(400, `role must be one of ${JSON.stringify([...VALID_ROLES].sort())}`);
  if (status && !VALID_STATUSES.has(status)) throw new HttpError(400, `status must be one of ${JSON.stringify([...VALID_STATUSES].sort())}`);
  if (role === "owner" && caller.role !== "owner") throw new HttpError(403, "only owner can promote to owner");

  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!user) throw new HttpError(404, "Not Found");

  // Explicitly forbid non-owners from modifying owner accounts (prevents demoting owner to viewer then disabling).
  if (user.role === "owner" && caller.role !== "owner") {
    throw new HttpError(403, "only owner can modify owner accounts");
  }
  // Forbid ordinary admin from modifying other admin accounts.
  if (user.role === "admin" && user.id !== caller.id && caller.role !== "owner") {
    throw new HttpError(403, "only owner can modify other admin accounts");
  }

  const removingOwnerPrivilege = user.role === "owner" && (status === "disabled" || (role !== null && role !== "owner"));
  if (removingOwnerPrivilege) {
    const [other] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "owner"), eq(users.status, "active"), ne(users.id, uid)))
      .limit(1);
    if (!other) throw new HttpError(400, "cannot disable or demote the last active owner");
  }

  const before = { role: user.role, status: user.status };
  const nextRole = role ?? user.role;
  const nextStatus = status ?? user.status;
  const shouldRevokeSessions = nextStatus === "disabled" || (role !== null && role !== user.role);
  const [updated] = await db
    .update(users)
    .set({
      role: nextRole,
      status: nextStatus,
      ...(shouldRevokeSessions ? { tokenVersion: sql`COALESCE(${users.tokenVersion}, 1) + 1` } : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(users.id, uid))
    .returning();
  const u = updated ?? user;
  if (shouldRevokeSessions) {
    const bumped =
      typeof updated?.tokenVersion === "number" && Number.isInteger(updated.tokenVersion)
        ? updated.tokenVersion
        : (user.tokenVersion ?? 1) + 1;
    noteTokenVersionBump(uid, bumped);
  } else {
    invalidateUserCache(uid);
  }
  await recordAudit(db, caller, "admin.user.update", auditRequest(c), {
    targetUserId: u.id,
    detail: { email: u.email, before, after: { role: u.role, status: u.status } },
  });
  return c.json({ status: "updated", user_id: u.id, role: u.role, user_status: u.status });
});

adminRoutes.post("/users/:user_id/rotate-collector-token", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!user) throw new HttpError(404, "Not Found");
  if (admin.role !== "owner" && (user.role === "owner" || (user.role === "admin" && user.id !== admin.id))) {
    throw new HttpError(403, "only owner can rotate collector token for owner or other admin accounts");
  }
  const nextToken = randomBytes(32).toString("hex");
  await db.update(users).set({ collectorToken: nextToken, updatedAt: new Date().toISOString() }).where(eq(users.id, uid));
  invalidateUserCache(uid);
  await recordAudit(db, admin, "admin.user.rotate_token", auditRequest(c), { targetUserId: uid, detail: { email: user.email } });
  return c.json({ status: "rotated", user_id: uid, collector_token: uid === admin.id ? nextToken : null });
});

adminRoutes.post("/users/:user_id/revoke-sessions", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { db } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!user) throw new HttpError(404, "Not Found");
  if (caller.role !== "owner" && (user.role === "owner" || (user.role === "admin" && user.id !== caller.id))) {
    throw new HttpError(403, "only owner can revoke sessions for owner or other admin accounts");
  }
  const nextVersion = await bumpUserTokenVersion(db, uid);
  await recordAudit(db, caller, "admin.user.revoke_sessions", auditRequest(c), {
    targetUserId: uid,
    detail: { email: user.email, token_version: nextVersion },
  });
  return c.json({ status: "revoked", user_id: uid, token_version: nextVersion });
});

adminRoutes.post("/users/:user_id/transfer-ownership", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "owner");
  const { db } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  const keepSelfAs = c.req.query("keep_self_as") || "admin";
  if (!["owner", "admin", "viewer"].includes(keepSelfAs)) throw new HttpError(400, "keep_self_as must be owner / admin / viewer");
  if (uid === caller.id) throw new HttpError(400, "cannot transfer to yourself");

  const [target] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!target) throw new HttpError(404, "Not Found");
  if (target.status !== "active") throw new HttpError(400, "target user must be active");

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const nowIso = new Date().toISOString();
    await tx.update(users).set({ role: "owner", updatedAt: nowIso }).where(eq(users.id, uid));
    await tx.update(users).set({ role: keepSelfAs, updatedAt: nowIso }).where(eq(users.id, caller.id));
    await recordAudit(txDb, caller, "admin.owner.transfer", auditRequest(c), {
      targetUserId: target.id,
      detail: { email: target.email, caller_role: keepSelfAs },
    });
  });
  invalidateUserCache(uid);
  invalidateUserCache(caller.id);
  return c.json({ status: "transferred", new_owner: target.id, caller_role: keepSelfAs });
});

adminRoutes.delete("/users/:user_id", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "owner");
  const { db, settings } = c.var.deps;
  const uid = pathUuid(c, "user_id");
  if (uid === caller.id) throw new HttpError(400, "cannot delete yourself");

  const deleted = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [user] = await tx.select().from(users).where(eq(users.id, uid)).limit(1);
    if (!user) throw new HttpError(404, "Not Found");
    if (user.role === "owner") {
      const [other] = await tx.select({ id: users.id }).from(users).where(and(eq(users.role, "owner"), ne(users.id, uid))).limit(1);
      if (!other) throw new HttpError(400, "cannot delete the only owner");
    }

    const machineIds = (await tx.select({ id: machines.id }).from(machines).where(eq(machines.userId, uid))).map((r) => r.id);
    const affectedProjectIds = machineIds.length
      ? (
          await tx
            .selectDistinct({ pid: documents.projectId })
            .from(documents)
            .where(and(inArray(documents.machineId, machineIds), isNotNull(documents.projectId)))
        )
          .map((r) => r.pid)
          .filter((x): x is string => Boolean(x))
      : [];

    let docsDeleted = 0;
    if (machineIds.length) {
      const docIds = (await tx.select({ id: documents.id }).from(documents).where(inArray(documents.machineId, machineIds))).map((r) => r.id);
      docsDeleted = docIds.length;
      for (let i = 0; i < docIds.length; i += 500) {
        const batch = docIds.slice(i, i + 500);
        await tx.delete(accessLogs).where(inArray(accessLogs.documentId, batch));
        await tx.delete(conversationMessages).where(inArray(conversationMessages.documentId, batch));
        await tx.delete(documentVersions).where(inArray(documentVersions.documentId, batch));
        await tx.delete(documentEmbeddings).where(inArray(documentEmbeddings.documentId, batch));
        await tx.delete(knowledgeObservations).where(inArray(knowledgeObservations.sourceDocumentId, batch));
        await tx.delete(documents).where(inArray(documents.id, batch));
      }
      await tx.delete(syncState).where(inArray(syncState.machineId, machineIds));
      await tx.delete(machines).where(inArray(machines.id, machineIds));
    }

    const entIds = (await tx.select({ id: knowledgeEntities.id }).from(knowledgeEntities).where(eq(knowledgeEntities.userId, uid))).map((r) => r.id);
    if (entIds.length) {
      await tx.delete(knowledgeRelations).where(or(inArray(knowledgeRelations.sourceId, entIds), inArray(knowledgeRelations.targetId, entIds)));
      await tx.delete(knowledgeObservations).where(inArray(knowledgeObservations.entityId, entIds));
      await tx.delete(knowledgeEntities).where(inArray(knowledgeEntities.id, entIds));
    }

    // Only remove projects that were actually referenced by THIS user's deleted documents and now have zero remaining documents.
    // Never sweep unrelated empty projects owned or created by other users.
    let orphanProjects: string[] = [];
    if (affectedProjectIds.length) {
      const stillLinked = new Set(
        (
          await tx
            .selectDistinct({ pid: documents.projectId })
            .from(documents)
            .where(inArray(documents.projectId, affectedProjectIds))
        )
          .map((r) => r.pid)
          .filter((x): x is string => Boolean(x)),
      );
      orphanProjects = affectedProjectIds.filter((pid) => !stillLinked.has(pid));
      if (orphanProjects.length) await tx.delete(projects).where(inArray(projects.id, orphanProjects));
    }

    // Collect turns from both `ask_conversation_turns` and legacy `ask_conversations.turns` BEFORE cascading delete.
    const userConvTurns = await loadAllUserConversationTurns(txDb, uid);
    await tx.delete(askConversations).where(eq(askConversations.userId, uid));

    await tx.update(accessLogs).set({ userId: null }).where(eq(accessLogs.userId, uid));
    await tx.update(inviteCodes).set({ createdBy: null }).where(eq(inviteCodes.createdBy, uid));
    await tx.update(permissions).set({ grantedBy: null }).where(eq(permissions.grantedBy, uid));
    await recordAudit(txDb, caller, "admin.user.delete", auditRequest(c), {
      targetUserId: uid,
      detail: { email: user.email, machines: machineIds.length, documents: docsDeleted },
    });
    await tx.delete(users).where(eq(users.id, uid));

    return {
      tokenVersion: user.tokenVersion ?? 1,
      machinesDeleted: machineIds.length,
      docsDeleted,
      entitiesDeleted: entIds.length,
      orphanedProjectsDeleted: orphanProjects.length,
      userConvTurns,
    };
  });

  noteTokenVersionBump(uid, deleted.tokenVersion + 1);
  invalidateUserMachineIdsCache(uid);
  if (deleted.machinesDeleted > 0) invalidateMachineLookupCache(db);

  if (deleted.userConvTurns.length) {
    void Promise.allSettled(deleted.userConvTurns.map((turns) => cleanupConversationMedia(settings, turns, uid, { db }))).catch((diagErr) => { logServerDiagIfUnexpected("admin.top.L347", diagErr); });
  }

  return c.json({
    status: "deleted",
    user_id: uid,
    machines_deleted: deleted.machinesDeleted,
    documents_deleted: deleted.docsDeleted,
    knowledge_entities_deleted: deleted.entitiesDeleted,
    orphaned_projects_deleted: deleted.orphanedProjectsDeleted,
  });
});

// ---- Invites ----
adminRoutes.get("/invites", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const rows = await c.var.deps.db.select().from(inviteCodes).orderBy(desc(inviteCodes.createdAt));
  return c.json(
    rows.map((r) => ({
      id: r.id,
      code: r.code,
      max_uses: r.maxUses,
      use_count: r.useCount,
      expires_at: pgToIso(r.expiresAt),
      role_on_accept: r.roleOnAccept,
      note: r.note,
      created_by: r.createdBy,
      created_at: pgToIso(r.createdAt),
    })),
  );
});

adminRoutes.post("/invites", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const body = await parseJsonBody(c, createInviteBodySchema);
  const roleOnAccept = body.role_on_accept ?? "viewer";
  const maxUses = body.max_uses === undefined ? 1 : Number(body.max_uses);
  if (roleOnAccept !== "viewer" && roleOnAccept !== "admin") throw new HttpError(400, "role_on_accept must be viewer or admin");
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) throw new HttpError(400, "max_uses out of range (1..1000)");
  const expiresDays = typeof body.expires_days === "number" ? body.expires_days : null;
  const expiresAt = expiresDays !== null ? new Date(Date.now() + expiresDays * 86400_000).toISOString() : null;

  const [invite] = await db
    .insert(inviteCodes)
    .values({
      id: randomUUID(),
      code: randomBytes(12).toString("base64url"),
      maxUses,
      useCount: 0,
      roleOnAccept,
      expiresAt,
      note: body.note ?? null,
      createdBy: admin.id,
    })
    .returning();
  await recordAudit(db, admin, "admin.invite.create", auditRequest(c), {
    detail: { invite_id: invite!.id, role_on_accept: invite!.roleOnAccept, max_uses: invite!.maxUses },
  });
  return c.json({
    id: invite!.id,
    code: invite!.code,
    max_uses: invite!.maxUses,
    expires_at: pgToIso(invite!.expiresAt),
    role_on_accept: invite!.roleOnAccept,
  });
});

adminRoutes.delete("/invites/:invite_id", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const iid = pathUuid(c, "invite_id");
  const [inv] = await c.var.deps.db.select().from(inviteCodes).where(eq(inviteCodes.id, iid)).limit(1);
  if (!inv) throw new HttpError(404, "Not Found");
  await c.var.deps.db.delete(inviteCodes).where(eq(inviteCodes.id, iid));
  await recordAudit(c.var.deps.db, admin, "admin.invite.revoke", auditRequest(c), { detail: { invite_id: iid } });
  return c.json({ status: "revoked" });
});

// ---- Permissions ----
adminRoutes.get("/permissions", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const rows = await c.var.deps.db.select().from(permissions).orderBy(desc(permissions.createdAt));
  return c.json(
    rows.map((p) => ({
      id: p.id,
      user_id: p.userId,
      project_id: p.projectId,
      tool_id: p.toolId,
      permission: p.permission,
      created_at: pgToIso(p.createdAt),
    })),
  );
});

adminRoutes.post("/permissions/grant", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const body = await parseJsonBody(c, grantPermissionBodySchema);
  const permLevel = body.permission ?? "read";
  const projectId = body.project_id ? normalizeUuid(body.project_id) : null;
  const toolId = body.tool_id ? body.tool_id : null;
  const targetUid = body.user_id;
  if (permLevel !== "read" && permLevel !== "write") throw new HttpError(400, "permission must be read or write");
  if (!projectId && !toolId) throw new HttpError(400, "project_id or tool_id required");

  const [perm] = await db
    .insert(permissions)
    .values({
      id: randomUUID(),
      userId: targetUid,
      projectId,
      toolId,
      permission: permLevel,
      grantedBy: admin.id,
    })
    .returning();
  await recordAudit(db, admin, "admin.permission.grant", auditRequest(c), {
    targetUserId: perm!.userId,
    detail: { permission_id: perm!.id, project_id: projectId, tool_id: toolId, permission: permLevel },
  });
  return c.json({ status: "granted", permission_id: perm!.id });
});

adminRoutes.delete("/permissions/:perm_id", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const pid = pathUuid(c, "perm_id");
  const [perm] = await c.var.deps.db.select().from(permissions).where(eq(permissions.id, pid)).limit(1);
  if (!perm) throw new HttpError(404, "Not Found");
  await c.var.deps.db.delete(permissions).where(eq(permissions.id, pid));
  await recordAudit(c.var.deps.db, admin, "admin.permission.revoke", auditRequest(c), {
    targetUserId: perm.userId,
    detail: { permission_id: pid },
  });
  return c.json({ status: "revoked" });
});

// ---- Sync status ----
adminRoutes.get("/sync/status", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const toolRows = await db.select().from(tools).orderBy(asc(tools.displayName));
  const latestRows = (await db.execute(sql`
    SELECT tool_id, relative_path FROM (
      SELECT tool_id, relative_path,
             row_number() OVER (PARTITION BY tool_id ORDER BY last_synced_at DESC) AS rn
      FROM sync_state
    ) s WHERE rn = 1
  `)) as unknown as { tool_id: string; relative_path: string }[];
  const latestByTool = new Map(latestRows.map((r) => [r.tool_id, r.relative_path]));

  return c.json(
    toolRows.map((t) => ({
      tool_id: t.id,
      display_name: t.displayName,
      total_files: t.totalFiles,
      last_sync_at: pgToIso(t.lastSyncAt),
      latest_file: latestByTool.get(t.id) ?? null,
    })),
  );
});

// ---- Audit log ----
adminRoutes.get("/audit-log", async (c) => {
  const admin = await currentUser(c);
  requireRole(admin, "admin", "owner");
  const { db } = c.var.deps;
  const limit = queryInt(c, "limit", 100, { ge: 1, le: 500 });
  const offset = queryInt(c, "offset", 0, { ge: 0, le: 100_000 });
  const userIdRaw = c.req.query("user_id");
  const action = c.req.query("action");
  const auditOnly = (c.req.query("audit_only") ?? "").toLowerCase() === "true" || c.req.query("audit_only") === "1";

  const conds: SQL[] = [];
  if (auditOnly) conds.push(sql`${accessLogs.metadata}->>'audit' = 'true'`);
  if (userIdRaw) {
    const uid = normalizeUuid(userIdRaw);
    if (!uid) throw new HttpError(422, [{ type: "uuid_parsing", loc: ["query", "user_id"], msg: "invalid uuid", input: userIdRaw }]);
    conds.push(eq(accessLogs.userId, uid));
  }
  if (action) conds.push(eq(accessLogs.action, action));

  const rows = await db
    .select()
    .from(accessLogs)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(accessLogs.createdAt))
    .limit(limit)
    .offset(offset);

  return c.json({
    items: rows.map((l) => ({
      id: Number(l.id),
      user_id: l.userId,
      document_id: l.documentId,
      action: l.action,
      ip_address: l.ipAddress,
      user_agent: l.userAgent,
      metadata: l.metadata ?? {},
      created_at: pgToIso(l.createdAt),
    })),
    limit,
    offset,
  });
});

// ---- Dynamic system settings ----
adminRoutes.get("/system-settings", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { db, settings, redis } = c.var.deps;
  const view = await getSystemSettingsView(db, settings, redis());
  return c.json(view);
});

adminRoutes.put("/system-settings", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { db, settings, redis } = c.var.deps;
  const body = await parseJsonBody(c, updateSystemSettingsBodySchema);
  const rawPatch = body.values !== undefined ? body.values : (body as Record<string, unknown>);
  const result = await updateSystemSettings(db, settings, redis(), rawPatch, caller.id);
  await recordAudit(db, caller, "admin.system_settings.update", auditRequest(c), {
    detail: { updated: result.updated, before: result.before, after: result.after },
  });
  return c.json({
    items: result.items,
    values: result.values,
    updated: result.updated,
  });
});

// ---- Key-path runtime metrics ----
adminRoutes.get("/metrics", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const { settings } = c.var.deps;
  const meta = {
    podId: cluster.podId,
    buildSha: settings.buildSha,
    activeRuns: askRuns.localActiveCount(),
    devicesOnline: Math.max(wsManager.connectedIds().length, metrics.snapshot().device_ws.connected),
    clusterAvailable: cluster.available,
    redisConfigured: Boolean(settings.redisUrl),
  };
  if ((c.req.query("format") || "").toLowerCase() === "prometheus") {
    return new Response(formatPrometheusMetrics(meta), {
      status: 200,
      headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
    });
  }
  return c.json(metrics.snapshot(meta));
});

adminRoutes.get("/metrics/history", async (c) => {
  const caller = await currentUser(c);
  requireRole(caller, "admin", "owner");
  const query = parseQueryParams(c, metricsHistoryQuerySchema);
  const history = await queryMetricsHistory(c.var.deps.db, {
    hours: query.hours,
    groupBy: query.group_by,
  });
  return c.json(history);
});
