import { extractApiErrorMessage } from "@memento/core";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openAsBlob,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import { MAX_BACKUP_KEEP } from "./constants";
import type { MigrationOptions, MigrationResult } from "./types";

/** Keep only the newest `keep` migration backup ZIP files inside backupDir and delete older ones. */
export function pruneOldBackups(backupDir: string, keep = MAX_BACKUP_KEEP): string[] {
  const removed: string[] = [];
  if (!existsSync(backupDir)) return removed;
  try {
    const files = readdirSync(backupDir)
      .filter((name) => /^migrate-.*\.zip$/i.test(name))
      .map((name) => {
        const full = join(backupDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          logDesktopDiagIfUnexpected("embedded.backup_stat", err);
        }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

    for (const item of files.slice(Math.max(0, keep))) {
      try {
        rmSync(item.full, { force: true });
        removed.push(item.full);
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.backup_prune_rm", err);
      }
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("embedded.backup_prune_dir", err);
  }
  return removed;
}

/**
 * Bidirectional account data migration between any two Memento servers (standalone <-> self-hosted / cloud).
 * Always saves a timestamped local backup ZIP before importing into the target server.
 */
export async function migrateServerData(opts: MigrationOptions): Promise<MigrationResult> {
  const log = opts.onProgress ?? (() => {});
  const fromBase = opts.fromUrl.trim().replace(/\/+$/, "");
  const toBase = opts.toUrl.trim().replace(/\/+$/, "");
  if (!fromBase || !toBase) return { ok: false, error: "缺少源或目标服务器地址" };
  if (!opts.fromToken || !opts.toToken) return { ok: false, error: "需要分别提供源服务器和目标服务器的登录凭据" };

  let tmpPath: string | null = null;
  try {
    log(`正在从 ${fromBase} 导出完整账号数据…`);
    const expRes = await fetch(`${fromBase}/api/data/export?include_full=1`, {
      headers: { Authorization: `Bearer ${opts.fromToken}` },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!expRes.ok) {
      const txt = await expRes.text().catch(() => "");
      return { ok: false, error: `源服务器导出失败（HTTP ${expRes.status}）：${txt.slice(0, 200)}` };
    }
    if (!expRes.body) {
      return { ok: false, error: "导出的备份包为空" };
    }

    // Stream export directly to a temporary file on disk to avoid buffering 2-3x ZIP size in RAM.
    const backupDir = opts.backupDir ?? join(homedir(), ".memento", "server-data", "backups");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const stagingPath = join(backupDir, `.migrate-${stamp}-${randomBytes(4).toString("hex")}.zip.tmp`);
    tmpPath = stagingPath;
    await pipeline(
      Readable.fromWeb(expRes.body as unknown as NodeWebReadableStream),
      createWriteStream(stagingPath, { mode: 0o600 }),
    );

    const byteLength = statSync(stagingPath).size;
    if (!byteLength) return { ok: false, error: "导出的备份包为空" };

    // Atomically promote temp file to the timestamped local backup and prune older backups beyond 5.
    const backupPath = join(backupDir, `migrate-${stamp}.zip`);
    renameSync(stagingPath, backupPath);
    tmpPath = null;
    try {
      chmodSync(backupPath, 0o600);
    } catch (err) {
      logDesktopDiagIfUnexpected("embedded.migrate_chmod_backup", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
    }
    pruneOldBackups(backupDir, MAX_BACKUP_KEEP);
    log(`已保存本地备份（${(byteLength / 1024 / 1024).toFixed(2)} MB）：${backupPath}`);

    log(`正在向 ${toBase} 导入数据…`);
    // File-backed Blob streams straight from disk without loading the full archive into RAM.
    const fileBlob = await openAsBlob(backupPath, { type: "application/zip" });
    const form = new FormData();
    form.append("file", fileBlob, `migrate-${stamp}.zip`);
    const impRes = await fetch(`${toBase}/api/data/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.toToken}` },
      body: form,
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const impText = await impRes.text();
    let impJson: Record<string, unknown> = {};
    try {
      impJson = JSON.parse(impText) as Record<string, unknown>;
    } catch (parseErr) {
      logDesktopDiagIfUnexpected("embedded.migrate_import_json", parseErr, undefined, { ignoreSyntaxError: true });
    }
    if (!impRes.ok) {
      const detail = extractApiErrorMessage(impJson, impText);
      return {
        ok: false,
        backupPath,
        error: `目标服务器导入失败（HTTP ${impRes.status}）：${detail.slice(0, 240)}`,
      };
    }

    log("数据迁移完成");
    return {
      ok: true,
      backupPath,
      counts: (impJson.counts && typeof impJson.counts === "object"
        ? (impJson.counts as Record<string, number>)
        : {}) as Record<string, number>,
      warnings: Array.isArray(impJson.warnings) ? (impJson.warnings as string[]) : [],
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.migrate_cleanup_tmp", err);
      }
    }
  }
}
