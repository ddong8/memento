import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

const IMAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const IMAGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastImageSweepAt = 0;
let lastAttachmentSweepAt = 0;

/** Resolves the writable directory for materialized conversation image attachments. */
export function resolveImageBaseDir(opts?: { platform?: NodeJS.Platform; tmpRoot?: string; home?: string }): string {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const primary = join(opts?.tmpRoot ?? tmpdir(), "memento_images");
    try {
      mkdirSync(primary, { recursive: true });
      return primary;
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.resolveImageBaseDir", err, { primary });
      const fallback = join(opts?.home ?? homeDir(), ".memento", "tmp_images");
      mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }
  return "/tmp/memento_images";
}

/** Resolves the writable directory for materialized conversation general attachments. */
export function resolveAttachmentBaseDir(opts?: { platform?: NodeJS.Platform; tmpRoot?: string; home?: string }): string {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const primary = join(opts?.tmpRoot ?? tmpdir(), "memento_attachments");
    try {
      mkdirSync(primary, { recursive: true });
      return primary;
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.resolveAttachmentBaseDir", err, { primary });
      const fallback = join(opts?.home ?? homeDir(), ".memento", "tmp_attachments");
      mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }
  return "/tmp/memento_attachments";
}

/** Removes expired image/attachment directories older than `maxAgeMs` (never touches `keepDirName`). */
export function cleanupExpiredImageDirs(
  baseDir: string,
  opts?: { maxAgeMs?: number; now?: number; keepDirName?: string },
): number {
  const maxAgeMs = opts?.maxAgeMs ?? IMAGE_CACHE_TTL_MS;
  const now = opts?.now ?? Date.now();
  const keep = opts?.keepDirName;
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(baseDir);
  } catch (err) {
    logDaemonDiagIfUnexpected("task-runner.cleanupExpiredImageDirs.readdir", err, { baseDir });
    return 0;
  }
  for (const name of entries) {
    if (keep && name === keep) continue;
    const full = join(baseDir, name);
    try {
      const st = statSync(full);
      if (now - st.mtimeMs >= maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.cleanupExpiredImageDirs.entry", err, { full }, { extraExpectedCodes: ["EBUSY"] });
    }
  }
  return removed;
}

/** The prompt's /tmp/memento_images/<conv>/ paths pointed at where the images really are on this device. */
export function localImagePaths(prompt: string, convId: string, realDir: string): string {
  const from = `/tmp/memento_images/${convId}/`;
  const to = `${realDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  return from === to ? prompt : prompt.split(from).join(to);
}

/** The prompt's /tmp/memento_attachments/<conv>/ paths pointed at where the attachments really are on this device. */
export function localAttachmentPaths(prompt: string, convId: string, realDir: string): string {
  const from = `/tmp/memento_attachments/${convId}/`;
  const to = `${realDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  return from === to ? prompt : prompt.split(from).join(to);
}

function preferData2Symlink(baseDir: string, tmpDir: string, bigDir: string, diagKey: string): string {
  if (process.platform === "win32" || !existsSync("/data2")) return tmpDir;
  try {
    mkdirSync(bigDir, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    if (!existsSync(tmpDir)) symlinkSync(bigDir, tmpDir);
    if (realpathSync(tmpDir) === realpathSync(bigDir)) return bigDir;
  } catch (err) {
    logDaemonDiagIfUnexpected(diagKey, err, { bigDir, tmpDir }, { extraExpectedCodes: ["EEXIST", "EROFS"] });
  }
  return tmpDir;
}

export interface MaterializeImagesOptions {
  payload: Record<string, unknown>;
  prompt: string;
  taskId: string;
  conversationId: string;
  log: (message: string) => void;
}

/** Materializes uploaded base64 images on the local device and returns both the updated prompt and local paths. */
export function materializeTaskImagesWithPaths(opts: MaterializeImagesOptions): { prompt: string; imagePaths: string[] } {
  const { payload, taskId, conversationId, log } = opts;
  let { prompt } = opts;
  const imagePaths: string[] = [];
  if (!Array.isArray(payload.images) || payload.images.length === 0) return { prompt, imagePaths };

  const convId =
    conversationId ||
    prompt.match(/\/tmp\/memento_images\/([a-zA-Z0-9_-]+)\//)?.[1] ||
    taskId;
  // On Windows use tmpdir()/memento_images (falling back to ~/.memento/tmp_images) instead of /tmp;
  // on POSIX keep /tmp/memento_images/<conv>/… (linking into /data2 when present & writable).
  const imageBaseDir = resolveImageBaseDir();
  if (Date.now() - lastImageSweepAt >= IMAGE_SWEEP_INTERVAL_MS) {
    lastImageSweepAt = Date.now();
    cleanupExpiredImageDirs(imageBaseDir, { keepDirName: convId });
  }
  const tmpDir = join(imageBaseDir, convId);
  const imgDir = preferData2Symlink(imageBaseDir, tmpDir, join("/data2/memento/images", convId), "task-runner.imageData2Link");
  try {
    mkdirSync(imgDir, { recursive: true });
    // The names the prompt gives them (each question its own, so a later one doesn't overwrite this one's);
    // a server that doesn't send them still says image_<n>
    const names = Array.isArray(payload.image_names) ? payload.image_names.map((n) => String(n ?? "")) : [];
    for (let idx = 0; idx < payload.images.length; idx++) {
      const img = String(payload.images[idx] ?? "");
      if (img.startsWith("data:image/")) {
        const commaIdx = img.indexOf(",");
        if (commaIdx > 0) {
          const header = img.slice(0, commaIdx);
          const b64data = img.slice(commaIdx + 1);
          const mime = header.split(";")[0]?.split(":")[1] ?? "image/png";
          let ext = mime.split("/")[1] ?? "png";
          if (ext === "jpeg") ext = "jpg";
          const given = names[idx] ?? "";
          const imgPath = join(imgDir, /^image_[A-Za-z0-9_]{1,40}\.[a-z0-9]{2,5}$/i.test(given) ? given : `image_${idx + 1}.${ext}`);
          writeFileSync(imgPath, Buffer.from(b64data, "base64"));
          imagePaths.push(resolve(imgPath));
        }
      }
    }
  } catch (err) {
    log(`Failed to materialize local image attachments: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Point /tmp/memento_images/<conv>/… at the actual writable path on Windows (or whenever redirected)
  if (process.platform === "win32") prompt = localImagePaths(prompt, convId, resolve(imgDir));
  return { prompt, imagePaths };
}

/** Materializes uploaded base64 images on the local device so local Agent CLIs can inspect them. */
export function materializeTaskImages(opts: MaterializeImagesOptions): string {
  return materializeTaskImagesWithPaths(opts).prompt;
}

export interface MaterializeAttachmentsOptions {
  payload: Record<string, unknown>;
  prompt: string;
  taskId: string;
  conversationId: string;
  downloadServerFile?: (urlPath: string, destPath: string, signal?: AbortSignal) => Promise<number>;
  fetchServerFile?: (urlPath: string, signal?: AbortSignal) => Promise<Buffer>;
  signal?: AbortSignal;
  log: (message: string) => void;
}

/** Materializes uploaded general attachments (audio, docs, video, code, archives) on the local device. */
export async function materializeTaskAttachments(opts: MaterializeAttachmentsOptions): Promise<string> {
  const { payload, taskId, conversationId, downloadServerFile, fetchServerFile, signal, log } = opts;
  let { prompt } = opts;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已取消");
  if (!Array.isArray(payload.attachments) || payload.attachments.length === 0) return prompt;

  const convId =
    conversationId ||
    prompt.match(/\/tmp\/memento_attachments\/([a-zA-Z0-9_-]+)\//)?.[1] ||
    taskId;
  const attBaseDir = resolveAttachmentBaseDir();
  if (Date.now() - lastAttachmentSweepAt >= IMAGE_SWEEP_INTERVAL_MS) {
    lastAttachmentSweepAt = Date.now();
    cleanupExpiredImageDirs(attBaseDir, { keepDirName: convId });
  }
  const tmpAttDir = join(attBaseDir, convId);
  const attDir = preferData2Symlink(attBaseDir, tmpAttDir, join("/data2/memento/attachments", convId), "task-runner.attachmentData2Link");
  const failedNames: string[] = [];
  try {
    mkdirSync(attDir, { recursive: true });
    const rawList = payload.attachments.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    const concurrency = 3;
    let cursor = 0;
    const worker = async () => {
      while (cursor < rawList.length) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已取消");
        const idx = cursor++;
        const item = rawList[idx]!;
        const given = String(item.disk_name ?? "");
        const safeDisk = /^att_[A-Za-z0-9_.-]{1,96}$/i.test(given) && !given.includes("..") ? given : `att_${idx + 1}.bin`;
        const destPath = join(attDir, safeDisk);
        try {
          if (typeof item.data_base64 === "string" && item.data_base64) {
            const bytes = Buffer.from(item.data_base64, "base64");
            if (bytes.length > 0) writeFileSync(destPath, bytes);
            else failedNames.push(String(item.name || safeDisk));
          } else if (typeof item.url === "string" && item.url && downloadServerFile) {
            const written = await downloadServerFile(item.url, destPath, signal);
            if (written <= 0) failedNames.push(String(item.name || safeDisk));
          } else if (typeof item.url === "string" && item.url && fetchServerFile) {
            const bytes = await fetchServerFile(item.url, signal);
            if (bytes && bytes.length > 0) writeFileSync(destPath, bytes);
            else failedNames.push(String(item.name || safeDisk));
          } else {
            failedNames.push(String(item.name || safeDisk));
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          log(`Failed to download attachment ${safeDisk}: ${err instanceof Error ? err.message : String(err)}`);
          failedNames.push(String(item.name || safeDisk));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, rawList.length) }, () => worker()));
  } catch (err) {
    if (signal?.aborted) throw err;
    log(`Failed to materialize local file attachments: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (failedNames.length > 0) {
    prompt = `${prompt}\n\n[注意] 以下附件未能下载到本地设备：${failedNames.join("、")}。请告知用户检查网络连接后重试。`;
  }
  if (process.platform === "win32") prompt = localAttachmentPaths(prompt, convId, resolve(attDir));
  return prompt;
}
