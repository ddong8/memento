// /api/data: account-level export & import ZIP endpoints (server/server/api/data_io.py)
// plus active external chat archive & official export import (ChatGPT / Claude / Google Gemini).
import type { ChatArchiveRequest } from "@memento/core";
import { Hono } from "hono";

import { currentUser } from "../auth/current-user";
import { parseBool } from "../config";
import type { AppEnv } from "../context";
import { HttpError } from "../http";
import { optionalNullableString, parseJsonBody, z } from "../lib/validate";
import * as rateLimit from "../rate-limit";
import { archiveExternalChat, importExternalChats, previewExternalChats } from "../services/chat-import";
import { cluster } from "../services/cluster";
import { buildExport } from "../services/export";
import { ImportPackageError, runImport } from "../services/import";

export const dataIoRoutes = new Hono<AppEnv>();

const DATA_IO_LIMIT_MAX = 10;
const DATA_IO_LIMIT_WINDOW = 600;
const ARCHIVE_CHAT_LIMIT_MAX = 120;
const ARCHIVE_CHAT_LIMIT_WINDOW = 600;
const CHAT_PREVIEW_LIMIT_MAX = 20;
const CHAT_PREVIEW_LIMIT_WINDOW = 600;

const archivedChatMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  timestamp: optionalNullableString,
});

const archiveChatBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    source: optionalNullableString,
    summary: optionalNullableString,
    messages: z.array(archivedChatMessageSchema).max(5_000).optional(),
    external_id: optionalNullableString,
    project: optionalNullableString,
    happened_at: optionalNullableString,
  })
  .refine(
    (data) => {
      const hasSummary = Boolean(data.summary && data.summary.trim().length > 0);
      const hasMessage = Boolean(data.messages && data.messages.some((m) => m.content.trim().length > 0));
      return hasSummary || hasMessage;
    },
    { message: "summary or at least one non-empty message is required", path: ["messages"] },
  );

dataIoRoutes.get("/export", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `data_export:user:${user.id}`;
  await rateLimit.check(redis, rlKey, DATA_IO_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, DATA_IO_LIMIT_WINDOW);
  let includeAccessLogs = false;
  const rawFlag = c.req.query("include_access_logs");
  if (rawFlag !== undefined) {
    try {
      includeAccessLogs = parseBool(rawFlag, false);
    } catch {
      throw new HttpError(422, [{ type: "bool_parsing", loc: ["query", "include_access_logs"], msg: "Input should be a valid boolean", input: rawFlag }]);
    }
  }

  let includeFull = false;
  const rawFull = c.req.query("include_full");
  if (rawFull !== undefined) {
    try {
      includeFull = parseBool(rawFull, false);
    } catch {
      throw new HttpError(422, [{ type: "bool_parsing", loc: ["query", "include_full"], msg: "Input should be a valid boolean", input: rawFull }]);
    }
  }

  const lock = await cluster.mutex(`export:${user.id}`);
  if (!lock) throw new HttpError(429, "Another export is already running for this account");

  try {
    const result = await buildExport(db, user, { includeAccessLogs, includeFull });
    const countsHeader = Object.entries(result.counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
    return new Response(new Uint8Array(result.bytes), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${result.filename}"`,
        "content-length": String(result.bytes.byteLength),
        "x-accel-buffering": "no",
        "x-memento-counts": countsHeader,
      },
    });
  } catch (e) {
    if (e instanceof Error && e.message.includes("uncompressed budget")) throw new HttpError(413, e.message);
    if (e instanceof HttpError) throw e;
    console.error(
      JSON.stringify({
        level: "error",
        event: "data_export_failed",
        user_id: user.id,
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack : undefined,
        ts: new Date().toISOString(),
      }),
    );
    throw new HttpError(500, "export failed; check server logs");
  } finally {
    await lock.release();
  }
});

dataIoRoutes.post("/import", async (c) => {
  const { db, settings } = c.var.deps;
  const maxUploadBytes = settings.importMaxUploadBytes;
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `data_import:user:${user.id}`;
  await rateLimit.check(redis, rlKey, DATA_IO_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, DATA_IO_LIMIT_WINDOW);
  const clHeader = c.req.header("content-length");
  if (clHeader && Number(clHeader) > maxUploadBytes) {
    throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
  }

  const lock = await cluster.mutex(`import:${user.id}`);
  if (!lock) throw new HttpError(429, "Another import is already running for this account");

  try {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || !(file instanceof File)) {
      throw new HttpError(422, [{ type: "missing", loc: ["body", "file"], msg: "Field required", input: null }]);
    }
    if (file.size > maxUploadBytes) {
      throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > maxUploadBytes) {
      throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
    }

    try {
      const result = await runImport(db, user, bytes);
      return c.json({ ok: true, machine_id: result.machine_id, counts: result.counts, warnings: result.warnings });
    } catch (e) {
      if (e instanceof ImportPackageError) throw new HttpError(400, e.message);
      if (e instanceof HttpError) throw e;
      console.error(
        JSON.stringify({
          level: "error",
          event: "data_import_failed",
          user_id: user.id,
          message: e instanceof Error ? e.message : String(e),
          stack: e instanceof Error ? e.stack : undefined,
          ts: new Date().toISOString(),
        }),
      );
      throw new HttpError(500, "import failed; check server logs");
    }
  } finally {
    await lock.release();
  }
});

dataIoRoutes.post("/archive-chat", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `archive_chat:user:${user.id}`;
  await rateLimit.check(redis, rlKey, ARCHIVE_CHAT_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, ARCHIVE_CHAT_LIMIT_WINDOW);

  const body = await parseJsonBody(c, archiveChatBodySchema);
  const req: ChatArchiveRequest = {
    title: body.title,
    ...(body.source ? { source: body.source } : {}),
    ...(body.summary ? { summary: body.summary } : {}),
    ...(body.messages
      ? {
          messages: body.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.timestamp ? { timestamp: m.timestamp } : {}),
          })),
        }
      : {}),
    ...(body.external_id ? { external_id: body.external_id } : {}),
    ...(body.project ? { project: body.project } : {}),
    ...(body.happened_at ? { happened_at: body.happened_at } : {}),
  };

  try {
    const result = await archiveExternalChat(db, redis, user, req);
    return c.json(result);
  } catch (e) {
    if (e instanceof ImportPackageError) throw new HttpError(400, e.message);
    if (e instanceof HttpError) throw e;
    console.error(
      JSON.stringify({
        level: "error",
        event: "archive_chat_failed",
        user_id: user.id,
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack : undefined,
        ts: new Date().toISOString(),
      }),
    );
    throw new HttpError(500, "archive chat failed; check server logs");
  }
});

dataIoRoutes.post("/import-chats", async (c) => {
  const { db, settings } = c.var.deps;
  const maxUploadBytes = settings.importMaxUploadBytes;
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `import_chats:user:${user.id}`;
  await rateLimit.check(redis, rlKey, DATA_IO_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, DATA_IO_LIMIT_WINDOW);

  const clHeader = c.req.header("content-length");
  if (clHeader && Number(clHeader) > maxUploadBytes) {
    throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
  }

  const lock = await cluster.mutex(`import-chats:${user.id}`);
  if (!lock) throw new HttpError(429, "Another chat import is already running for this account");

  try {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || !(file instanceof File)) {
      throw new HttpError(422, [{ type: "missing", loc: ["body", "file"], msg: "Field required", input: null }]);
    }
    if (file.size > maxUploadBytes) {
      throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > maxUploadBytes) {
      throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
    }
    const rawSource = form?.get("source");
    const source = typeof rawSource === "string" && rawSource.trim() ? rawSource.trim() : undefined;

    try {
      const result = await importExternalChats(db, redis, user, bytes, { filename: file.name, source });
      return c.json(result);
    } catch (e) {
      if (e instanceof ImportPackageError) throw new HttpError(400, e.message);
      if (e instanceof HttpError) throw e;
      console.error(
        JSON.stringify({
          level: "error",
          event: "import_chats_failed",
          user_id: user.id,
          message: e instanceof Error ? e.message : String(e),
          stack: e instanceof Error ? e.stack : undefined,
          ts: new Date().toISOString(),
        }),
      );
      throw new HttpError(500, "chat import failed; check server logs");
    }
  } finally {
    await lock.release();
  }
});

dataIoRoutes.post("/import-chats/preview", async (c) => {
  const { settings } = c.var.deps;
  const maxUploadBytes = settings.importMaxUploadBytes;
  const user = await currentUser(c);
  const redis = c.var.deps.redis();
  const rlKey = `chat_preview:user:${user.id}`;
  await rateLimit.check(redis, rlKey, CHAT_PREVIEW_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, CHAT_PREVIEW_LIMIT_WINDOW);

  const clHeader = c.req.header("content-length");
  if (clHeader && Number(clHeader) > maxUploadBytes) {
    throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
  }

  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!file || !(file instanceof File)) {
    throw new HttpError(422, [{ type: "missing", loc: ["body", "file"], msg: "Field required", input: null }]);
  }
  if (file.size > maxUploadBytes) {
    throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > maxUploadBytes) {
    throw new HttpError(413, `upload exceeds ${Math.floor(maxUploadBytes / (1024 * 1024))} MiB cap`);
  }
  const rawSource = form?.get("source");
  const source = typeof rawSource === "string" && rawSource.trim() ? rawSource.trim() : undefined;

  try {
    const result = previewExternalChats(bytes, { filename: file.name, source });
    return c.json(result);
  } catch (e) {
    if (e instanceof ImportPackageError) throw new HttpError(400, e.message);
    if (e instanceof HttpError) throw e;
    console.error(
      JSON.stringify({
        level: "error",
        event: "import_chats_preview_failed",
        user_id: user.id,
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack : undefined,
        ts: new Date().toISOString(),
      }),
    );
    throw new HttpError(500, "chat preview failed; check server logs");
  }
});
