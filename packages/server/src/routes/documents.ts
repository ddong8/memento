// /api/documents: view individual documents, backlinks, and safe proxy-fetch (server/server/api/documents.py).
import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";

import { and, countDistinct, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import { requestIp, type AppEnv } from "../context";
import { accessLogs, documents, knowledgeEntities, knowledgeObservations } from "../db/pulled/schema";
import { logServerDiag } from "../diag-log";
import { HttpError, pathUuid, queryInt, queryRequiredString } from "../http";
import { pgToIso } from "../pytime";
import * as rateLimit from "../rate-limit";
import { documentHappenedAt } from "../services/ask-retrieval";
import { withPending } from "../services/content-staging";
import { canViewDocument } from "../services/permissions";
import { hostForCheck, isPublicIp } from "../services/public-address";
import { machineFilter, seesAll, userMachineIds } from "../services/visibility";

export const documentRoutes = new Hono<AppEnv>();

const PROXY_MAX_BYTES = 5 * 1024 * 1024;
const PROXY_MAX_REDIRECTS = 5;
const PROXY_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  Accept: "text/markdown, text/plain, text/html, */*",
};

async function publicAddresses(host: string): Promise<string[]> {
  let addrs: string[];
  try {
    const cleanHost = hostForCheck(host);
    if (isIP(cleanHost)) {
      addrs = [cleanHost];
    } else {
      const records = await lookup(cleanHost, { all: true, verbatim: true });
      addrs = records.map((r) => r.address);
    }
  } catch {
    throw new HttpError(502, `无法解析域名 ${host}`);
  }
  if (!addrs.length || !addrs.every(isPublicIp)) {
    throw new HttpError(403, "不允许访问内网地址");
  }
  const unique = [...new Set(addrs)];
  // IPv4 first
  unique.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  return unique;
}

type PinnedResult = { redirect: string } | { content: string; content_type: string };

function fetchPinned(parsed: URL, ip: string, port: number, hostHeader: string): Promise<PinnedResult> {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        host: ip,
        port,
        path: parsed.pathname + parsed.search,
        method: "GET",
        timeout: 15_000,
        headers: { ...PROXY_HEADERS, Host: hostHeader },
        ...(isHttps ? { servername: parsed.hostname.replace(/^\[|\]$/g, "") } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        if (status >= 300 && status < 400 && loc) {
          res.resume();
          resolve({ redirect: loc });
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new HttpError(502, `对方网站返回 HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          const buf = Buffer.concat(chunks).subarray(0, PROXY_MAX_BYTES);
          resolve({
            content: buf.toString("utf8"),
            content_type: String(res.headers["content-type"] || "text/markdown"),
          });
        };
        res.on("data", (chunk: Buffer) => {
          if (done) return;
          chunks.push(chunk);
          total += chunk.length;
          if (total >= PROXY_MAX_BYTES) {
            res.destroy();
            finish();
          }
        });
        res.on("end", finish);
        res.on("error", (err) => {
          if (!done) reject(err);
        });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("ConnectTimeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end();
  });
}

const PROXY_FETCH_LIMIT_MAX = 30;
const PROXY_FETCH_LIMIT_WINDOW = 60;

documentRoutes.get("/proxy-fetch", async (c) => {
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `proxy_fetch:user:${user.id}`;
  await rateLimit.check(redis, rlKey, PROXY_FETCH_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, PROXY_FETCH_LIMIT_WINDOW);
  const rawUrl = queryRequiredString(c, "url");
  let current = rawUrl.trim();

  for (let hop = 0; hop <= PROXY_MAX_REDIRECTS; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new HttpError(400, "只支持 http / https 地址");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      throw new HttpError(400, "只支持 http / https 地址");
    }
    if (parsed.username || parsed.password) {
      throw new HttpError(400, "地址里不能带用户名密码");
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const addrs = await publicAddresses(parsed.hostname);
    const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    let result: PinnedResult | null = null;
    let lastError: unknown = null;
    for (const ip of addrs.slice(0, 4)) {
      try {
        result = await fetchPinned(parsed, ip, port, hostHeader);
        break;
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const code = (e as { code?: string })?.code ?? "";
        if (["ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "ECONNRESET"].includes(code)) {
          lastError = e;
          continue;
        }
        throw new HttpError(502, `读取对方网站失败：${(e as Error)?.name || "Error"} ${(e as Error)?.message || e}`);
      }
    }
    if (!result) {
      throw new HttpError(502, `连不上对方网站：${(lastError as Error)?.name || "ConnectError"}`);
    }
    if ("redirect" in result) {
      current = new URL(result.redirect, current).toString();
      continue;
    }
    return c.json({ url: current, content: result.content, content_type: result.content_type });
  }
  throw new HttpError(502, "重定向次数过多");
});

const DOCUMENT_MAX_SLICE_CHARS = 500_000;

async function getDocWithPermission(
  c: Parameters<typeof currentUser>[0],
  docId: string,
  user: UserRow | null,
  mids: string[] | null,
  opts: boolean | { includeContent?: boolean; slice?: { offsetChars: number; maxChars: number | null } } = true,
) {
  const { db, settings } = c.var.deps;
  const includeContent = typeof opts === "boolean" ? opts : opts.includeContent !== false;
  const slice = typeof opts === "boolean" ? undefined : opts.slice;

  const baseCols = {
    id: documents.id,
    toolId: documents.toolId,
    projectId: documents.projectId,
    machineId: documents.machineId,
    relativePath: documents.relativePath,
    category: documents.category,
    contentType: documents.contentType,
    title: documents.title,
    contentHash: documents.contentHash,
    fileSizeBytes: documents.fileSizeBytes,
    aiSummary: documents.aiSummary,
    visibility: documents.visibility,
    syncedAt: documents.syncedAt,
    sourceModifiedAt: documents.sourceModifiedAt,
    createdAt: documents.createdAt,
    updatedAt: documents.updatedAt,
  };

  let doc:
    | {
        id: string;
        toolId: string;
        projectId: string | null;
        machineId: string | null;
        relativePath: string;
        category: string;
        contentType: string;
        title: string | null;
        contentHash: string;
        fileSizeBytes: number;
        aiSummary: string | null;
        visibility: string;
        syncedAt: string;
        sourceModifiedAt: string | null;
        createdAt: string;
        updatedAt: string;
        content?: string | null;
        metadata?: unknown;
        totalChars?: number;
        hasPending?: boolean;
      }
    | undefined;

  if (slice) {
    const start1 = slice.offsetChars + 1;
    // Keep the ::int casts: untyped parameters resolve to substring(text FROM pattern FOR escape), a regex match.
    const slicedExpr =
      slice.maxChars !== null
        ? sql<string | null>`substring(${documents.content} FROM ${start1}::int FOR ${slice.maxChars}::int)`
        : sql<string | null>`substring(${documents.content} FROM ${start1}::int)`;
    const [row] = await db
      .select({
        ...baseCols,
        metadata: documents.metadata,
        totalChars: sql<number>`coalesce(char_length(${documents.content}), 0)::int`,
        content: slicedExpr,
        // Bind docId: in a select field drizzle writes ${documents.id} as a bare "id", which here means document_pending_deltas.id.
        hasPending: sql<boolean>`CASE WHEN ${documents.category} = 'conversation' THEN exists(SELECT 1 FROM document_pending_deltas WHERE document_id = ${docId}) ELSE false END`,
      })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    doc = row;
  } else if (includeContent) {
    const [row] = await db
      .select({ ...baseCols, content: documents.content, metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    doc = row;
  } else {
    const [row] = await db.select(baseCols).from(documents).where(eq(documents.id, docId)).limit(1);
    doc = row;
  }

  if (!doc) throw new HttpError(404, "Not Found");
  if (!(await canViewDocument(db, settings, user, doc))) throw new HttpError(404, "Not Found");
  if (mids !== null && (!doc.machineId || !mids.includes(doc.machineId))) throw new HttpError(404, "Not Found");
  return doc;
}

documentRoutes.get("/:docId", async (c) => {
  const { db, settings } = c.var.deps;
  const authUser = await currentUser(c);
  const docId = pathUuid(c, "docId");
  const rawOffset = c.req.query("offset_chars");
  const rawMax = c.req.query("max_chars");
  const sliceRequested = rawOffset !== undefined || rawMax !== undefined;
  const offsetChars = rawOffset !== undefined ? queryInt(c, "offset_chars", 0, { ge: 0 }) : 0;
  const maxChars = rawMax !== undefined ? queryInt(c, "max_chars", DOCUMENT_MAX_SLICE_CHARS, { ge: 1, le: DOCUMENT_MAX_SLICE_CHARS }) : null;

  const mids = await userMachineIds(db, authUser, settings);
  const doc = await getDocWithPermission(
    c,
    docId,
    authUser,
    mids,
    sliceRequested ? { includeContent: true, slice: { offsetChars, maxChars } } : true,
  );

  const viewIp = requestIp(c);
  const viewUa = c.req.header("user-agent") ?? null;
  const viewPath = c.req.path;
  const viewMethod = c.req.method;
  void Promise.resolve()
    .then(() =>
      db.insert(accessLogs).values({
        userId: authUser.id,
        documentId: doc.id,
        action: "view_document",
        ipAddress: viewIp,
        userAgent: viewUa,
        metadata: { path: viewPath, method: viewMethod },
      }),
    )
    .catch((diagErr) => {
      logServerDiag("documents.view.accessLog", diagErr, { docId: doc.id });
    });

  let finalContent: string | null;
  let totalChars: number;
  let truncated = false;

  if (sliceRequested) {
    const hasPending = Boolean("hasPending" in doc && doc.hasPending);
    if (doc.category === "conversation" && hasPending) {
      const [fullRow] = await db
        .select({ content: documents.content })
        .from(documents)
        .where(eq(documents.id, doc.id))
        .limit(1);
      const merged = await withPending(db, doc.id, fullRow?.content ?? null, {
        category: doc.category,
        redis: c.var.deps.redis(),
        skipHint: true,
      });
      totalChars = merged ? merged.length : 0;
      finalContent =
        merged === null
          ? null
          : maxChars !== null
            ? merged.slice(offsetChars, offsetChars + maxChars)
            : merged.slice(offsetChars);
    } else {
      const sliced = "content" in doc ? (doc.content as string | null) : null;
      const rawTotal = "totalChars" in doc ? Number(doc.totalChars) : Number.NaN;
      totalChars = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : (sliced ? sliced.length : 0);
      finalContent = sliced;
    }
    truncated = finalContent !== null && offsetChars + finalContent.length < totalChars;
  } else {
    finalContent =
      doc.category === "conversation"
        ? await withPending(db, doc.id, "content" in doc ? (doc.content as string | null) : null, {
            category: doc.category,
            redis: c.var.deps.redis(),
          })
        : "content" in doc
          ? (doc.content as string | null)
          : null;
    totalChars = finalContent ? finalContent.length : 0;
  }

  return c.json({
    id: doc.id,
    tool_id: doc.toolId,
    project_id: doc.projectId ?? null,
    relative_path: doc.relativePath,
    category: doc.category,
    content_type: doc.contentType,
    title: doc.title,
    content: finalContent,
    total_chars: totalChars,
    ...(sliceRequested ? { offset_chars: offsetChars, truncated } : {}),
    content_hash: doc.contentHash,
    file_size_bytes: doc.fileSizeBytes,
    metadata: "metadata" in doc ? doc.metadata : {},
    ai_summary: doc.aiSummary,
    synced_at: pgToIso(doc.syncedAt),
    happened_at: documentHappenedAt(doc),
    created_at: pgToIso(doc.createdAt),
    updated_at: pgToIso(doc.updatedAt),
  });
});

documentRoutes.get("/:docId/backlinks", async (c) => {
  const { db, settings } = c.var.deps;
  const authUser = await currentUser(c);
  const docId = pathUuid(c, "docId");
  const limit = queryInt(c, "limit", 50, { ge: 1, le: 200 });
  const mids = await userMachineIds(db, authUser, settings);
  await getDocWithPermission(c, docId, authUser, mids, false);

  const entConds: (SQL | undefined)[] = [eq(knowledgeObservations.sourceDocumentId, docId)];
  if (!seesAll(authUser, settings)) entConds.push(eq(knowledgeEntities.userId, authUser.id));

  const entRows = await db
    .selectDistinct({
      id: knowledgeEntities.id,
      name: knowledgeEntities.name,
      entityType: knowledgeEntities.entityType,
    })
    .from(knowledgeEntities)
    .innerJoin(knowledgeObservations, eq(knowledgeObservations.entityId, knowledgeEntities.id))
    .where(and(...entConds))
    .limit(limit);

  if (!entRows.length) return c.json({ entities: [], related_documents: [] });

  const entIds = entRows.map((e) => e.id);
  const sharedExpr = countDistinct(knowledgeObservations.entityId);
  const relRows = await db
    .select({
      id: documents.id,
      title: documents.title,
      relativePath: documents.relativePath,
      toolId: documents.toolId,
      category: documents.category,
      syncedAt: documents.syncedAt,
      shared: sharedExpr,
    })
    .from(documents)
    .innerJoin(knowledgeObservations, eq(knowledgeObservations.sourceDocumentId, documents.id))
    .where(and(inArray(knowledgeObservations.entityId, entIds), ne(documents.id, docId), machineFilter(mids, documents.machineId)))
    .groupBy(documents.id, documents.title, documents.relativePath, documents.toolId, documents.category, documents.syncedAt)
    .orderBy(desc(sharedExpr), desc(documents.syncedAt))
    .limit(limit);

  return c.json({
    entities: entRows.map((e) => ({ id: e.id, name: e.name, type: e.entityType })),
    related_documents: relRows.map((r) => ({
      id: r.id,
      title: r.title || (r.relativePath ? r.relativePath.split("/").pop() ?? "" : ""),
      relative_path: r.relativePath,
      tool_id: r.toolId,
      category: r.category,
      synced_at: pgToIso(r.syncedAt),
      shared_entities: Number(r.shared),
    })),
  });
});
