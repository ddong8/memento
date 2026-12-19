// Chat images persisted in object storage under /tmp/memento_images/<conv>/<name> (server/server/services/chat_images.py).
import { randomUUID } from "node:crypto";

import { and, eq, like, ne, or, sql } from "drizzle-orm";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { askConversations, machines, storageObjectRefs } from "../db/pulled/schema";
import { getBytes, MEDIA_IMAGE_PREFIX, mediaKey, mediaSignatureOk, uploadBytes } from "./storage";
import { normalizeDeviceName } from "./user-filter";

export const NAMED_IMAGES_FROM: readonly [number, number, number] = [1, 0, 125];

const PATH_RE = /^(?:\/tmp\/memento_images|\/data2\/memento\/images)\/([A-Za-z0-9_-]{1,80})\/(image_[A-Za-z0-9_]{1,40}\.(?:png|jpe?g|webp|gif|bmp|avif))$/i;
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
};

function parseVersion(v: string | null | undefined): number[] {
  return (v ?? "").match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
}

function versionGte(a: number[], b: readonly number[]): boolean {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

export async function deviceNamesImages(db: Db, deviceId: string | null | undefined): Promise<boolean> {
  if (!deviceId || deviceId === "auto" || deviceId === "all" || deviceId === "ask_only") return false;
  const base = normalizeDeviceName(deviceId);
  try {
    const rows = await db
      .select({ collectorVersion: machines.collectorVersion })
      .from(machines)
      .where(
        or(
          eq(machines.collectorTokenHash, deviceId),
          eq(machines.name, deviceId),
          eq(machines.name, base),
          like(machines.name, `${base} (%`),
        ),
      );
    const versions = rows.map((r) => r.collectorVersion).filter((v): v is string => Boolean(v));
    return versions.length > 0 && versions.every((v) => versionGte(parseVersion(v), NAMED_IMAGES_FROM));
  } catch {
    return false;
  }
}

export function imageNames(exts: string[], unique: boolean): string[] {
  if (!unique) return exts.map((ext, i) => `image_${i + 1}.${ext}`);
  const tag = `${Math.floor(Date.now() / 1000).toString(16)}${randomUUID().replaceAll("-", "").slice(0, 4)}`;
  return exts.map((ext, i) => `image_${tag}_${i + 1}.${ext}`);
}

export function agentPath(convId: string, name: string): string {
  return `/tmp/memento_images/${convId}/${name}`;
}

export function storageKey(userId: string, path: string): string | null {
  const m = PATH_RE.exec(path || "");
  return m ? `chat-images/${userId}/${m[1]}/${m[2]!.toLowerCase()}` : null;
}

export async function keepChatImage(settings: Settings, userId: string, convId: string, name: string, data: Buffer): Promise<boolean> {
  const key = storageKey(userId, agentPath(convId, name));
  if (!key) return false;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return (await uploadBytes(settings, key, data, MIME[ext] ?? "application/octet-stream")) !== null;
}

export async function loadChatImage(settings: Settings, userId: string, path: string): Promise<[Buffer, string] | null> {
  const key = storageKey(userId, path);
  if (!key) return null;
  const [data, contentType] = await getBytes(settings, key);
  if (!data || !data.length) return null;
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return [data, contentType.startsWith("image/") ? contentType : (MIME[ext] ?? "application/octet-stream")];
}

const DATA_URL_IMG_RE = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/s;

async function loadMediaImage(settings: Settings, db: Db, userId: string, raw: string): Promise<[Buffer, string] | null> {
  if (!raw.startsWith(MEDIA_IMAGE_PREFIX)) return null;
  const qIdx = raw.indexOf("?");
  const path = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const rawKey = path.slice(MEDIA_IMAGE_PREFIX.length);
  let key: string;
  try {
    key = mediaKey(rawKey);
  } catch {
    return null;
  }

  let signed = false;
  if (qIdx >= 0) {
    const sp = new URLSearchParams(raw.slice(qIdx + 1));
    const exp = Number(sp.get("exp") ?? "");
    const sig = sp.get("sig");
    if (Number.isInteger(exp) && sig && mediaSignatureOk(settings.secretKey, rawKey, exp, sig)) {
      signed = true;
    }
  }

  if (!signed) {
    const parts = key.split("/");
    if (parts.length >= 4 && parts[1] === "u") {
      if (parts[2] !== userId) return null;
    } else {
      const [refRow] = await db
        .select({ objectKey: storageObjectRefs.objectKey })
        .from(storageObjectRefs)
        .where(and(eq(storageObjectRefs.objectKey, key), eq(storageObjectRefs.ownerUserId, userId)))
        .limit(1);
      if (!refRow) {
        const shortKey = key.startsWith("images/") ? key.slice("images/".length) : key;
        const fullPattern = `%${MEDIA_IMAGE_PREFIX}${key}%`;
        const shortPattern = `%${MEDIA_IMAGE_PREFIX}${shortKey}%`;
        const [convRow] = await db
          .select({ id: askConversations.id })
          .from(askConversations)
          .where(
            and(
              eq(askConversations.userId, userId),
              or(
                sql`EXISTS (
                  SELECT 1 FROM ask_conversation_turns t
                  WHERE t.conversation_id = ${askConversations.id}
                    AND (t.payload::text LIKE ${fullPattern} OR t.payload::text LIKE ${shortPattern})
                )`,
                and(
                  ne(askConversations.turnsStorage, "table"),
                  or(sql`${askConversations.turns}::text LIKE ${fullPattern}`, sql`${askConversations.turns}::text LIKE ${shortPattern}`),
                ),
              )!,
            ),
          )
          .limit(1);
        if (!convRow) return null;
      }
    }
  }

  const [data, contentType] = await getBytes(settings, key);
  if (!data || !data.length) return null;
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return [data, contentType.startsWith("image/") ? contentType : (MIME[ext] ?? "application/octet-stream")];
}

/**
 * Images for an agent on a device: the data itself (the device writes it under /tmp/memento_images/<conv>/<name>),
 * the names to write them under, and a note for the prompt saying where they are. The TS port sent the device the
 * object-storage path instead of the data, with no names and no note, so the agent never saw the screenshot (the
 * user, 2026-12-03: "我带了截图啊"). A path already stored (a resumed run or retried turn) is read back from storage.
 */
export async function prepareAgentImages(
  settings: Settings,
  db: Db,
  userId: string,
  convId: string,
  deviceId: string | null | undefined,
  images: string[],
): Promise<{ data: string[]; names: string[]; paths: string[]; note: string }> {
  const data: string[] = [];
  const exts: string[] = [];
  for (const raw of images) {
    let url = raw;
    if (!DATA_URL_IMG_RE.test(raw)) {
      const loaded =
        (await loadMediaImage(settings, db, userId, raw).catch(() => null)) ??
        (await loadChatImage(settings, userId, raw).catch(() => null));
      if (!loaded) continue;
      url = `data:${loaded[1]};base64,${loaded[0].toString("base64")}`;
    }
    const m = DATA_URL_IMG_RE.exec(url);
    if (!m) continue;
    const extRaw = m[1]!.toLowerCase().replace("jpeg", "jpg");
    exts.push(["png", "jpg", "webp", "gif", "bmp", "avif"].includes(extRaw) ? extRaw : "png");
    data.push(url);
  }
  if (!data.length) return { data, names: [], paths: [], note: "" };
  const names = imageNames(exts, await deviceNamesImages(db, deviceId));
  const paths = names.map((n) => agentPath(convId, n));
  // A copy every replica can serve: the workbench opens these paths
  await Promise.all(
    data.map((url, i) => keepChatImage(settings, userId, convId, names[i]!, Buffer.from(DATA_URL_IMG_RE.exec(url)![2]!, "base64")).catch(() => false)),
  );
  const note = paths
    .map((p, i) => `【用户上传了图片 #${i + 1}】\n本地文件路径: ${p}\n提示: 你可以使用视觉/文件查看工具（如 Read / view_file）直接读取该文件进行图像分析。`)
    .join("\n\n");
  return { data, names, paths, note };
}
