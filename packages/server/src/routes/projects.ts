// /api/projects: browse projects, timelines, conversations, markdown export & blueprints
// (server/server/api/projects.py). Heavy query & aggregation logic lives in
// services/project-overview.ts and services/project-timeline.ts.
import { createHash } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { currentUser } from "../auth/current-user";
import { cacheDeletePrefix } from "../cache";
import type { AppEnv, Deps } from "../context";
import { documents, projects } from "../db/pulled/schema";
import { assertRemoteExec, HttpError, MAX_PAGINATION_OFFSET, normalizeUuid, parseJsonObject, pathUuid, queryInt } from "../http";
import * as biz from "../services/business-blueprint";
import { cleanSourcePath } from "../services/ingest-service";
import {
  buildProjectExportMarkdown,
  businessBlueprintFields,
  getProjectBlueprintData,
  getProjectDetailData,
  listUserProjectsData,
} from "../services/project-overview";
import { getProjectConversationsData, getProjectTimelineData } from "../services/project-timeline";
import { seesAll, userMachineIds } from "../services/visibility";
import { matchesEtag } from "../utils/common";
import { logServerDiagIfUnexpected } from "../diag-log";

export { businessBlueprintFields, getProjectConversationsData };

export const projectRoutes = new Hono<AppEnv>();

const payloadEtagCache = new WeakMap<object, { json: string; etag: string }>();

function respondWithCachedEtag(c: Context<AppEnv>, payload: unknown): Response {
  if (payload && typeof payload === "object") {
    let entry = payloadEtagCache.get(payload);
    if (!entry) {
      const json = JSON.stringify(payload);
      const etag = `"${createHash("sha1").update(json, "utf8").digest("hex")}"`;
      entry = { json, etag };
      payloadEtagCache.set(payload, entry);
    }
    if (matchesEtag(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304, { ETag: entry.etag, "Cache-Control": "private, no-cache" });
    }
    return c.body(entry.json, 200, {
      "Content-Type": "application/json; charset=UTF-8",
      ETag: entry.etag,
      "Cache-Control": "private, no-cache",
    });
  }
  return c.json(payload);
}

async function bustProjectCache(deps: Deps, projectId?: string | null, userId?: string | null): Promise<void> {
  const redis = deps.redis();
  try {
    if (userId) {
      await cacheDeletePrefix(redis, `projects:list:${userId}:`);
      await cacheDeletePrefix(redis, `projects:list:v2:${userId}:`);
      if (projectId) {
        await cacheDeletePrefix(redis, `project:conv:${userId}:${projectId}:`);
        await cacheDeletePrefix(redis, `project:conv:v2:${userId}:${projectId}:`);
        await cacheDeletePrefix(redis, `project:conv:v3:${userId}:${projectId}:`);
        await cacheDeletePrefix(redis, `project:timeline:${userId}:${projectId}:`);
      }
    } else {
      await cacheDeletePrefix(redis, "projects:list:");
      await cacheDeletePrefix(redis, "projects:list:v2:");
      if (projectId) {
        await cacheDeletePrefix(redis, "project:conv:");
        await cacheDeletePrefix(redis, "project:conv:v2:");
        await cacheDeletePrefix(redis, "project:conv:v3:");
        await cacheDeletePrefix(redis, "project:timeline:");
      }
    }
    if (projectId) await cacheDeletePrefix(redis, "project:blueprint:");
  } catch (diagErr) {
    logServerDiagIfUnexpected("projects.bustProjectCache.L51", diagErr);
  }
}

// ---- GET /api/projects ----
projectRoutes.get("", async (c) => {
  const user = await currentUser(c);
  const toolId = c.req.query("tool_id") || null;
  const deviceId = c.req.query("device_id") || null;
  const sync = (c.req.query("sync") ?? "").toLowerCase() === "true" || c.req.query("sync") === "1";
  const data = await listUserProjectsData(c.var.deps, user, { toolId, deviceId, sync });
  return respondWithCachedEtag(c, data);
});

// ---- GET /api/projects/:project_id ----
projectRoutes.get("/:project_id", async (c) => {
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const includeContent = (c.req.query("include_content") ?? "").toLowerCase() === "true" || c.req.query("include_content") === "1";
  return c.json(await getProjectDetailData(c.var.deps, user, pid, includeContent));
});

// ---- PATCH /api/projects/:project_id ----
projectRoutes.patch("/:project_id", async (c) => {
  const deps = c.var.deps;
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const body = await parseJsonObject(c);
  const [project] = await deps.db.select().from(projects).where(eq(projects.id, pid)).limit(1);
  if (!project) throw new HttpError(404, "Not Found");

  if (!seesAll(user, deps.settings)) {
    const mids = await userMachineIds(deps.db, user, deps.settings);
    if (!mids || !mids.length) {
      throw new HttpError(403, "Project access denied");
    }
    const [ownedDoc] = await deps.db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.projectId, pid), inArray(documents.machineId, mids)))
      .limit(1);
    if (!ownedDoc) {
      throw new HttpError(403, "Project access denied");
    }
  }

  const patch: Partial<typeof projects.$inferInsert> = {};
  if ("source_path" in body && typeof body.source_path === "string") {
    const clean = cleanSourcePath(body.source_path);
    if (clean) patch.sourcePath = clean;
  }
  if ("title" in body && typeof body.title === "string") {
    const t = body.title.trim();
    if (t) patch.title = t;
  }
  let updated = project;
  if (Object.keys(patch).length) {
    const [row] = await deps.db.update(projects).set(patch).where(eq(projects.id, pid)).returning();
    if (row) updated = row;
  }
  await bustProjectCache(deps, pid, seesAll(user, deps.settings) ? null : user.id);
  return c.json({
    id: updated.id,
    slug: updated.slug,
    title: updated.title,
    source_path: updated.sourcePath,
  });
});

// ---- GET /api/projects/:project_id/timeline ----
projectRoutes.get("/:project_id/timeline", async (c) => {
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const offset = queryInt(c, "offset", 0, { ge: 0, le: MAX_PAGINATION_OFFSET });
  const limit = queryInt(c, "limit", 50, { ge: 1, le: 200 });
  const category = c.req.query("category") || null;
  const order = c.req.query("order") || "desc";
  if (order !== "asc" && order !== "desc") {
    throw new HttpError(422, [{ type: "string_pattern_mismatch", loc: ["query", "order"], msg: "asc or desc", input: order }]);
  }
  return c.json(await getProjectTimelineData(c.var.deps, user, pid, { offset, limit, category, order }));
});

// ---- GET /api/projects/:project_id/conversations ----
projectRoutes.get("/:project_id/conversations", async (c) => {
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const offsetParam = c.req.query("offset");
  const limitParam = c.req.query("limit");
  const sessionOffset =
    offsetParam !== undefined
      ? queryInt(c, "offset", 0, { ge: 0, le: MAX_PAGINATION_OFFSET })
      : queryInt(c, "session_offset", 0, { ge: 0, le: MAX_PAGINATION_OFFSET });
  const sessionLimit = limitParam !== undefined ? queryInt(c, "limit", 10, { ge: 1, le: 100 }) : queryInt(c, "session_limit", 10, { ge: 1, le: 100 });
  const maxMessagesPerSession = queryInt(c, "max_messages_per_session", 0, { ge: 0, le: 10000 });
  const order = c.req.query("order") || "asc";
  if (order !== "asc" && order !== "desc") {
    throw new HttpError(422, [{ type: "string_pattern_mismatch", loc: ["query", "order"], msg: "asc or desc", input: order }]);
  }
  const deviceId = c.req.query("device_id") || null;
  const artifactsRaw = (c.req.query("artifacts") ?? "true").toLowerCase();
  const artifacts = artifactsRaw !== "false" && artifactsRaw !== "0";
  const convIdRaw = c.req.query("conversation_id");
  const conversationId = convIdRaw ? normalizeUuid(convIdRaw) : null;
  if (convIdRaw && !conversationId) {
    throw new HttpError(422, [{ type: "uuid_parsing", loc: ["query", "conversation_id"], msg: "invalid uuid", input: convIdRaw }]);
  }
  const data = await getProjectConversationsData(c.var.deps, user, pid, {
    sessionOffset,
    sessionLimit,
    maxMessagesPerSession,
    order,
    deviceId,
    artifacts,
    conversationId,
  });
  return respondWithCachedEtag(c, data);
});

// ---- GET /api/projects/:project_id/export.md ----
projectRoutes.get("/:project_id/export.md", async (c) => {
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const incRaw = (c.req.query("include_conversations") ?? "true").toLowerCase();
  const includeConversations = incRaw !== "false" && incRaw !== "0";
  const { markdown, filename } = await buildProjectExportMarkdown(c.var.deps, user, pid, includeConversations);
  return c.body(markdown, 200, {
    "content-type": "text/markdown; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    "x-accel-buffering": "no",
  });
});

// ---- GET /api/projects/:project_id/blueprint ----
projectRoutes.get("/:project_id/blueprint", async (c) => {
  const user = await currentUser(c);
  const pid = pathUuid(c, "project_id");
  const recentConvs = queryInt(c, "recent_convs", 10, { ge: 0, le: 50 });
  return c.json(await getProjectBlueprintData(c.var.deps, user, pid, recentConvs));
});

// ---- POST /api/projects/:project_id/business-blueprint/generate ----
projectRoutes.post("/:project_id/business-blueprint/generate", async (c) => {
  const deps = c.var.deps;
  const user = await currentUser(c);
  assertRemoteExec(deps.settings);
  const pid = pathUuid(c, "project_id");
  const body = await parseJsonObject(c).catch(() => ({} as Record<string, unknown>));
  const mids = await userMachineIds(deps.db, user, deps.settings);
  const [project] = await deps.db.select().from(projects).where(eq(projects.id, pid)).limit(1);
  if (!project) throw new HttpError(404, "Not Found");
  const binary = String(body.binary || "claude").trim();
  if (!["claude", "codex", "agy", "workbuddy"].includes(binary)) throw new HttpError(400, `unknown agent: ${binary}`);
  try {
    return c.json(await biz.dispatchGeneration(deps, user, project, mids, { binary, model: String(body.model || "").trim() }));
  } catch (e) {
    if (e instanceof biz.GenerateUnavailable) throw new HttpError(409, e.message);
    throw e;
  }
});
