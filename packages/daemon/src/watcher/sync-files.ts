import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { open, stat, readFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";

import { readKiroSessions, readOpenCodeSessions, type SqliteSessionToolId } from "../acp-sync.js";
import { readAlmaSessions } from "../alma-sync.js";
import { decompressCodexZstd, readCodexSqliteFallbackSessions } from "../codex-sqlite.js";
import type { CollectorConfig } from "../config.js";
import { cleanPath, isInvalidProjectName } from "../discovery.js";
import type { IngestClient, IngestDocument, UploadResult } from "../ingest.js";
import { readCodexNativeTitle } from "../native-titles.js";
import { contentHash } from "../sanitizer.js";
import { isJsonl, MAX_BATCH, RECONCILE_BATCH, sleep, WHOLE_BATCH_BYTES, WHOLE_BATCH_FILES, type Log } from "./constants.js";
import { cleanLines, extractSliceTitle, isQuiet, readHead, readLongLine } from "./jsonl-lines.js";
import { sessionMetadata } from "./metadata.js";
import { sqliteFileSignature, type WatcherStateStore } from "./state-store.js";
import { relativePathFor } from "./targets.js";
import type { UploadQueue } from "./upload-queue.js";

export interface SyncFilesContext {
  config: CollectorConfig;
  ingest: IngestClient;
  state: WatcherStateStore;
  queue: UploadQueue;
  home: string;
  log: Log;
  isDisposed: () => boolean;
  toolOf: (file: string) => string | undefined;
  clearScannedStat: (file: string) => void;
  sqliteDbSignatures: Map<string, string>;
}

/** Incrementally uploads a `.jsonl` session log slice-by-slice from its saved byte offset. */
export async function syncJsonlFile(
  ctx: SyncFilesContext,
  file: string,
  toolId: string,
  relPath: string,
  fromBacklog = false,
): Promise<boolean> {
  // Where the server's copy ends: each slice starts here
  let offset = ctx.state.offsets.get(file) ?? 0;
  const { size: size0, mtimeMs } = await stat(file);
  if (size0 < offset) {
    ctx.log(`File shrunk (${size0} < ${offset}), starting over: ${relPath}`);
    offset = 0;
    ctx.state.offsets.set(file, 0);
  }
  if (size0 === offset) return false;

  let uploaded = false;
  let conflicts = 0;
  const handle = await open(file, "r");
  try {
    // Where reading goes on: past `offset` by lines with nothing to send, which go with the next slice
    let pos = offset;
    // Read the file head & resolve sessionMetadata (SQLite / annotations) once per syncJsonl invocation
    // instead of repeating it on every 512KB slice.
    let cachedHead: string[] | undefined;
    let baseMeta: Record<string, unknown> | undefined;
    // Reuse one read buffer across slices, growing up to MAX_BATCH if a 409 rewind or burst growth increases remaining bytes.
    let readBuf = Buffer.allocUnsafe(Math.min(MAX_BATCH, Math.max(1, size0 - offset)));
    while (!ctx.isDisposed()) {
      const size = (await handle.stat()).size;
      if (size <= pos) break;
      const remaining = size - pos;
      if (remaining > readBuf.length && readBuf.length < MAX_BATCH) {
        readBuf = Buffer.allocUnsafe(Math.min(MAX_BATCH, remaining));
      }
      const want = Math.min(readBuf.length, remaining);
      const { bytesRead } = await handle.read(readBuf, 0, want, pos);
      if (!bytesRead) break;
      // Whole lines only: half of a line goes up now and the rest with the next slice, neither half
      // parses, and the server loses that message for good
      let slice: Buffer = readBuf.subarray(0, bytesRead);
      let consumed = bytesRead;
      const reachesEnd = pos + bytesRead >= size;
      const nl = slice.lastIndexOf(10);
      if (nl === -1 && !reachesEnd) {
        // One line longer than a batch: read on to its end
        const long =
          (await readLongLine(handle, pos, size)) ??
          ((await isQuiet(handle)) ? await readLongLine(handle, pos, size, true) : null);
        if (!long) break; // its end isn't written yet
        slice = long.bytes;
        consumed = long.consumed;
      } else if (nl !== slice.length - 1) {
        // At the end of the file the last line may still be being written: it waits for its newline.
        // One that never gets it goes once the file is quiet (the rescan comes back for it).
        const lastLineFinal = reachesEnd && (await isQuiet(handle));
        if (!lastLineFinal) {
          if (nl === -1) break;
          slice = slice.subarray(0, nl + 1);
          consumed = slice.length;
        }
      }
      const raw = slice.toString("utf8");
      const lines = raw.trim() ? cleanLines(raw) : [];
      // A later slice still belongs to the folder the session was started in; read head at most once per sync
      if (!cachedHead) {
        cachedHead = pos > 0 ? await readHead(handle) : lines;
      }
      pos += consumed;
      if (!lines.length) {
        if (pos >= size) {
          offset = pos;
          ctx.state.offsets.set(file, offset);
          ctx.state.offsetsDirty = true;
        }
        continue;
      }
      if (!baseMeta) {
        baseMeta = sessionMetadata(file, toolId, relPath, lines, ctx.home, cachedHead);
      } else if (toolId === "claude_code" || toolId === "workbuddy") {
        const sliceTitle = extractSliceTitle(lines);
        if (sliceTitle) baseMeta = { ...baseMeta, title: sliceTitle };
      }
      const batch = lines.join("\n");
      const mode = offset > 0 ? "delta" : "full";
      ctx.log(`Syncing ${relPath} (${toolId}) ${offset > 0 ? `delta: ${pos - offset}B at offset ${offset}` : `initial: ${pos}B`} (file size: ${size}B)`);
      const doc = {
        toolId,
        category: "conversation",
        contentType: "jsonl",
        relativePath: relPath,
        content: batch,
        contentHash: contentHash(batch),
        fileSize: size,
        offset,
        endOffset: pos,
        mode,
        mtimeMs,
        metadata: baseMeta,
      } as const;
      const result = await ctx.ingest.ingestDocument(doc);
      uploaded = true;
      if (result.ok) {
        ctx.queue.recordUploaded(file, batch.length);
        // A retry whose first try went in, after which the server got more of the log: on from there
        if (result.nextOffset !== undefined && result.nextOffset > pos && result.nextOffset <= size) pos = result.nextOffset;
        offset = pos;
        ctx.state.offsets.set(file, offset);
        ctx.state.offsetsDirty = true;
        await ctx.state.saveOffsets(false);
      } else if (result.expectedOffset !== undefined) {
        // The slice doesn't follow the server's copy: on from where that ends (from the start when it
        // ends past this file, which must have been replaced)
        ctx.queue.recordConflict();
        const next = result.expectedOffset > size ? 0 : result.expectedOffset;
        ctx.log(`Server's copy of ${relPath} ends at ${result.expectedOffset}: going on from ${next} (offset was ${offset})`);
        offset = pos = next;
        ctx.state.offsets.set(file, offset);
        ctx.state.offsetsDirty = true;
        await ctx.state.saveOffsets(false);
        if (++conflicts >= 3) break; // something keeps moving it: the next scan comes back to it
        continue;
      } else {
        const fails = ctx.queue.recordFailed(file, result);
        if (result.retryable !== false) {
          ctx.queue.requeueForRetry(file, toolId, !fromBacklog);
        }
        ctx.log(`Upload failed for ${relPath} at offset ${offset} (attempt ${fails}), retaining offset to retry`);
        await ctx.state.saveOffsets(false);
        break;
      }
      if (pos >= size) break;
      if (fromBacklog && ctx.queue.hasUrgent()) {
        ctx.queue.resumeFirst(file, toolId);
        break;
      }
      await sleep(50);
    }
    if (ctx.state.offsetsDirty) await ctx.state.saveOffsets(false);
  } finally {
    await handle.close();
  }
  return uploaded;
}

/** Uploads whole files that changed since they last went up, batched into shared requests. */
export async function syncWholeFilesBatch(
  ctx: SyncFilesContext,
  items: [string, string][],
  fromBacklog = true,
): Promise<boolean> {
  let group: { file: string; toolId: string; mtime: number; doc: IngestDocument }[] = [];
  let bytes = 0;
  let attempted = false;
  let retryableFailed = false;
  const flush = async (remainingItems: [string, string][] = []): Promise<boolean> => {
    if (!group.length) return false;
    const metas = group.map((g) => ({ file: g.file, toolId: g.toolId, mtime: g.mtime, contentLen: g.doc.content.length }));
    let docs: IngestDocument[] | null = group.map((g) => g.doc);
    group = [];
    bytes = 0;
    attempted = true;
    const req = docs.length === 1 ? ctx.ingest.ingestDocument(docs[0]!).then((r) => [r]) : ctx.ingest.ingestBatch(docs);
    // Release unsanitized content strings immediately so they can be GC'd while awaiting the HTTP response.
    docs = null;
    const results = await req;
    // Process successes first so recordUploaded does not clear backoffUntil set by retryable failures in the same batch.
    const failedEntries: { meta: (typeof metas)[number]; result: UploadResult }[] = [];
    metas.forEach((g, i) => {
      const r = results[i] ?? { ok: false, retryable: true };
      if (!r.ok) {
        failedEntries.push({ meta: g, result: r });
        return;
      }
      ctx.queue.recordUploaded(g.file, g.contentLen);
      ctx.state.mtimes.set(g.file, g.mtime);
      ctx.state.mtimesDirty = true;
    });
    if (!failedEntries.length) return false;
    // The server down or the request turned down: it waits once (the files alone, when turned
    // down). Retryable failures are re-enqueued so they resume right after backoff expires.
    const whole = failedEntries.length === metas.length;
    let waited = false;
    const toRequeue: [string, string][] = [];
    for (const { meta, result } of failedEntries) {
      const isRetryable = result.retryable !== false;
      const wait = isRetryable ? !waited : whole;
      if (isRetryable && wait) waited = true;
      ctx.queue.recordFailed(meta.file, result, wait);
      if (isRetryable) toRequeue.push([meta.file, meta.toolId]);
    }
    if (!toRequeue.length) return false;
    // Unshift remaining unattempted items then failed items in reverse so original order & lane priority are preserved.
    const combined: [string, string][] = [...toRequeue, ...remainingItems];
    for (let i = combined.length - 1; i >= 0; i--) {
      const [file, toolId] = combined[i]!;
      ctx.queue.requeueForRetry(file, toolId, !fromBacklog);
    }
    return true;
  };
  for (let idx = 0; idx < items.length; idx++) {
    if (ctx.isDisposed()) break;
    const [file, toolId] = items[idx]!;
    const isCodexZst = toolId === "codex" && file.toLowerCase().endsWith(".jsonl.zst");
    let s: Awaited<ReturnType<typeof stat>>;
    let content: string;
    let contentType = extname(file).replace(".", "");
    let codexLines: string[] | undefined;
    try {
      if (!existsSync(file)) {
        ctx.queue.forgetFile(file);
        continue;
      }
      s = await stat(file);
      if (ctx.state.mtimes.get(file) === s.mtimeMs) continue;
      if (s.size > 20 * 1024 * 1024) {
        ctx.log(`Skipping ${file}: larger than 20MB (${s.size} bytes)`);
        continue;
      }
      if (isCodexZst) {
        const raw = await readFile(file);
        const decompressed = decompressCodexZstd(raw);
        if (!decompressed) {
          ctx.log(`Skipping ${file}: unable to decompress zstd rollout`);
          continue;
        }
        const rawText = decompressed.toString("utf8");
        codexLines = rawText.trim() ? cleanLines(rawText) : [];
        if (!codexLines.length) {
          ctx.state.mtimes.set(file, s.mtimeMs);
          ctx.state.mtimesDirty = true;
          continue;
        }
        content = codexLines.join("\n");
        contentType = "jsonl";
      } else {
        content = await readFile(file, "utf8");
      }
    } catch (e) {
      ctx.log(`Error syncing ${file}: ${e instanceof Error ? e.message : e}`); // the next scan tries it again
      continue;
    }
    const relPath = relativePathFor(file, toolId, ctx.config.extraWatchDirs);
    ctx.log(`Syncing updated file: ${relPath} (${toolId})`);
    const size = Buffer.byteLength(content);
    if (group.length && (group.length >= WHOLE_BATCH_FILES || bytes + size > WHOLE_BATCH_BYTES)) {
      if (await flush(items.slice(idx))) {
        retryableFailed = true;
        break;
      }
    }
    let wholeMeta: Record<string, unknown> | undefined;
    if (isCodexZst && codexLines) {
      const virtualPath = file.replace(/\.zst$/i, "");
      const head = codexLines.slice(0, 50);
      wholeMeta = sessionMetadata(virtualPath, toolId, relPath, codexLines, ctx.home, head);
      for (const line of head.slice(0, 5)) {
        if (!line.includes('"session_meta"')) continue;
        try {
          const parsed = JSON.parse(line) as {
            type?: unknown;
            payload?: { id?: unknown; session_id?: unknown; cwd?: unknown };
          };
          if (parsed?.type !== "session_meta" || !parsed.payload || typeof parsed.payload !== "object") continue;
          const ownId =
            (typeof parsed.payload.id === "string" && parsed.payload.id.trim()) ||
            (typeof parsed.payload.session_id === "string" && parsed.payload.session_id.trim()) ||
            "";
          if (ownId) {
            wholeMeta.session_id = ownId;
            if (!wholeMeta.title) {
              const nativeTitle = readCodexNativeTitle(ownId, ctx.home);
              if (nativeTitle) wholeMeta.title = nativeTitle;
            }
          }
          if (!wholeMeta.project_path && parsed.payload.cwd != null) {
            const c = cleanPath(String(parsed.payload.cwd));
            if (c) {
              wholeMeta.project_path = c;
              const name = basename(c);
              if (!isInvalidProjectName(name)) wholeMeta.project_hash = name;
            }
          }
          break;
        } catch {
          // ignore malformed session_meta line
        }
      }
    } else if (toolId === "gemini") {
      wholeMeta = sessionMetadata(file, toolId, relPath, [content], ctx.home, [content]);
    }
    group.push({
      file,
      toolId,
      mtime: s.mtimeMs,
      doc: {
        toolId,
        category: toolId === "obsidian" ? "note" : "conversation",
        contentType,
        relativePath: relPath,
        content,
        contentHash: contentHash(content),
        fileSize: isCodexZst ? size : s.size,
        mtimeMs: s.mtimeMs,
        mode: "full",
        offset: 0,
        ...(isCodexZst ? { endOffset: size } : {}),
        ...(wholeMeta ? { metadata: wholeMeta } : {}),
      },
    });
    bytes += size;
  }
  if (!retryableFailed) await flush();
  if (attempted) await ctx.state.saveOffsets(false);
  return attempted;
}

interface ParsedSqliteSyncStamp {
  updatedMs: number;
  contentHash: string;
  bytes?: number;
  sha256?: string;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function parseSqliteSyncStamp(stamp: string | undefined): ParsedSqliteSyncStamp | undefined {
  if (!stamp) return undefined;
  const parts = stamp.split(":");
  if (parts.length < 2) return undefined;
  const updatedMs = Number(parts[0]);
  const hash = parts[1];
  if (!Number.isFinite(updatedMs) || updatedMs < 0 || !hash) return undefined;
  if (parts.length >= 4) {
    const bytes = Number(parts[2]);
    const sha256 = parts[3];
    if (Number.isFinite(bytes) && bytes > 0 && sha256 && /^[0-9a-f]{64}$/i.test(sha256)) {
      return { updatedMs, contentHash: hash, bytes, sha256 };
    }
  }
  return { updatedMs, contentHash: hash };
}

function formatSqliteSyncStamp(updatedMs: number, hash: string, bytes: number, sha256: string): string {
  return `${updatedMs}:${hash}:${bytes}:${sha256}`;
}

/** Reads changed sessions from a SQLite-backed store (OpenCode / Kiro / Alma / Codex fallback) and uploads normalized JSONL incrementally. */
export async function syncSqliteAcpStore(
  ctx: SyncFilesContext,
  toolId: SqliteSessionToolId,
  dbPath: string,
  opts?: { force?: boolean },
): Promise<number> {
  if (ctx.isDisposed() || !existsSync(dbPath)) return 0;
  if (ctx.queue.isBackedOff()) {
    ctx.sqliteDbSignatures.delete(dbPath);
    return 0;
  }
  await ctx.state.loadSqliteSynced();
  const sig = sqliteFileSignature(dbPath);
  if (!opts?.force && sig && ctx.sqliteDbSignatures.get(dbPath) === sig) {
    return 0;
  }
  const prefix = `${toolId}:`;
  const knownUpdatedMs = new Map<string, number>();
  for (const [key, stamp] of ctx.state.sqliteSynced) {
    if (!key.startsWith(prefix)) continue;
    const sid = key.slice(prefix.length);
    const parsed = parseSqliteSyncStamp(stamp);
    if (sid && parsed && parsed.updatedMs > 0) knownUpdatedMs.set(sid, parsed.updatedMs);
  }
  const sessions =
    toolId === "opencode"
      ? readOpenCodeSessions(dbPath, knownUpdatedMs)
      : toolId === "kiro"
        ? readKiroSessions(dbPath, knownUpdatedMs)
        : toolId === "alma"
          ? readAlmaSessions(dbPath, knownUpdatedMs, { home: ctx.home })
          : readCodexSqliteFallbackSessions(dirname(dbPath), knownUpdatedMs);
  let uploaded = 0;
  let failed = 0;
  let skippedBackoff = false;
  let stampUpdated = false;
  for (const s of sessions) {
    if (ctx.isDisposed()) break;
    if (ctx.queue.isBackedOff()) {
      skippedBackoff = true;
      break;
    }
    const entryKey = `${dbPath}#${s.sessionId}`;
    if (ctx.queue.isBackedOff(entryKey)) {
      skippedBackoff = true;
      continue;
    }
    const fullHash = contentHash(s.content);
    const key = `${toolId}:${s.sessionId}`;
    const prev = parseSqliteSyncStamp(ctx.state.sqliteSynced.get(key));
    const buf = Buffer.from(s.content, "utf8");
    const nextBytes = buf.byteLength;
    const nextSha256 = sha256Hex(buf);
    const nextStamp = formatSqliteSyncStamp(s.updatedMs, fullHash, nextBytes, nextSha256);

    if (prev && prev.updatedMs === s.updatedMs && prev.contentHash === fullHash && (!prev.sha256 || prev.sha256 === nextSha256)) {
      continue;
    }
    if (prev && prev.bytes === nextBytes && prev.sha256 === nextSha256) {
      ctx.state.sqliteSynced.set(key, nextStamp);
      ctx.state.sqliteSyncedDirty = true;
      stampUpdated = true;
      continue;
    }

    const metadata = {
      session_id: s.sessionId,
      ...(s.title ? { title: s.title } : {}),
      ...(s.cwd ? { project_path: s.cwd } : {}),
      ...(s.project ? { project_hash: s.project } : {}),
    };
    const buildDoc = (mode: "full" | "delta", content: string, offset: number): IngestDocument => ({
      toolId,
      category: "conversation",
      contentType: "jsonl",
      relativePath: s.relativePath,
      content,
      contentHash: mode === "full" ? fullHash : contentHash(content),
      fileSize: nextBytes,
      offset,
      endOffset: nextBytes,
      mode,
      mtimeMs: s.updatedMs,
      metadata,
    });

    const canDelta =
      Boolean(prev?.bytes && prev.sha256) &&
      nextBytes > prev!.bytes! &&
      buf[prev!.bytes!] === 0x0a &&
      prev!.bytes! + 1 < nextBytes &&
      sha256Hex(buf.subarray(0, prev!.bytes!)) === prev!.sha256;

    let payloadContent = s.content;
    let result: UploadResult;
    if (canDelta) {
      const prevBytes = prev!.bytes!;
      payloadContent = buf.subarray(prevBytes + 1).toString("utf8");
      result = await ctx.ingest.ingestDocument(buildDoc("delta", payloadContent, prevBytes));
      if (!result.ok && result.expectedOffset !== undefined) {
        ctx.queue.recordConflict();
        ctx.log(
          `SQLite ACP ${s.relativePath} offset mismatch (expected ${result.expectedOffset}, sent ${prevBytes}): falling back to full upload`,
        );
        payloadContent = s.content;
        result = await ctx.ingest.ingestDocument(buildDoc("full", s.content, 0));
      }
    } else {
      result = await ctx.ingest.ingestDocument(buildDoc("full", s.content, 0));
    }

    if (result.ok) {
      ctx.state.sqliteSynced.set(key, nextStamp);
      ctx.state.sqliteSyncedDirty = true;
      ctx.queue.recordUploaded(entryKey, payloadContent.length);
      uploaded++;
    } else {
      failed++;
      ctx.queue.recordFailed(entryKey, result, true);
      if (result.retryable !== false) break;
    }
  }
  if (uploaded > 0 || stampUpdated) {
    void ctx.state.saveOffsets();
  }
  if (!ctx.isDisposed() && failed === 0 && !skippedBackoff && sig) {
    ctx.sqliteDbSignatures.set(dbPath, sig);
  } else if (failed > 0 || skippedBackoff) {
    ctx.sqliteDbSignatures.delete(dbPath);
  }
  return uploaded;
}

/**
 * Checks local byte offsets against the server's end offsets and rewinds/advances where they differ.
 */
export async function reconcileLogOffsets(ctx: SyncFilesContext, files?: string[]): Promise<number> {
  if (ctx.isDisposed()) return 0;
  const items: { file: string; toolId: string; relativePath: string; offset: number }[] = [];
  const byKey = new Map<string, string | null>();
  for (const file of files ?? [...ctx.state.offsets.keys()]) {
    const toolId = ctx.toolOf(file);
    if (!toolId || !isJsonl(file)) continue;
    const relativePath = relativePathFor(file, toolId, ctx.config.extraWatchDirs);
    const key = `${toolId}\u0000${relativePath}`;
    byKey.set(key, byKey.has(key) ? null : file); // two files under one name: neither is touched
    items.push({ file, toolId, relativePath, offset: ctx.state.offsets.get(file) ?? 0 });
  }
  let changed = 0;
  for (let i = 0; i < items.length && !ctx.isDisposed(); i += RECONCILE_BATCH) {
    const batch = items.slice(i, i + RECONCILE_BATCH);
    const diffs = await ctx.ingest.reconcile(batch.map(({ toolId, relativePath, offset }) => ({ tool: toolId, relativePath, offset })));
    if (!diffs) return changed; // a server from before reconcile, or unreachable: next time
    const sent = new Map(batch.map((b) => [b.file, b.offset]));
    for (const d of diffs) {
      const file = byKey.get(`${d.tool}\u0000${d.relativePath}`);
      if (!file || (ctx.state.offsets.get(file) ?? 0) !== sent.get(file)) continue;
      let size = 0;
      try {
        size = (await stat(file)).size;
      } catch (err) {
        ctx.log(`Reconcile skipped unreadable file ${d.relativePath}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const next = d.expectedOffset > size ? 0 : d.expectedOffset;
      ctx.log(`Reconcile: ${d.relativePath} goes on from ${next} (offset here ${sent.get(file)}, server's copy ends at ${d.expectedOffset})`);
      ctx.state.offsets.set(file, next);
      ctx.state.offsetsDirty = true;
      ctx.clearScannedStat(file);
      ctx.queue.enqueue(file, d.tool);
      changed++;
    }
  }
  ctx.queue.recordReconciled(changed);
  if (changed) await ctx.state.saveOffsets(true);
  return changed;
}
