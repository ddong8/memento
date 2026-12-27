// Mid-run task steer input & media preparation extracted from routes/tasks.ts.
import { eq, or } from "drizzle-orm";
import type { Context } from "hono";

import { currentUser, type UserRow } from "../../auth/current-user";
import type { Settings } from "../../config";
import type { AppEnv } from "../../context";
import type { Db } from "../../db/client";
import { deviceTasks, machines } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { HttpError, normalizeUuid, parseJsonObject } from "../../http";
import { optionalNullableString, z, zodIssuesToFieldErrors } from "../../lib/validate";
import { addFollowup } from "../../services/ask-followups";
import { storeImages } from "../../services/ask-store";
import { normalizeTurnAttachments, prepareAgentAttachments, resolveMaxAttachmentBytes, signTurnAttachments } from "../../services/chat-attachments";
import { prepareAgentImages } from "../../services/chat-images";
import type { DeviceTaskRow } from "../../services/device-dispatch";
import { deviceHasFeature } from "../../services/device-reports";
import { rememberSteerMedia } from "../../services/steer-media";
import { signMediaUrl } from "../../services/storage";
import { normalizeDeviceName } from "../../services/user-filter";
import { seesAll } from "../../services/visibility";
import { wsManager } from "../../services/ws-manager";

export const TASK_INPUT_JSON_MAX_BYTES = 16 * 1024 * 1024;

const chatAttachmentSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  mime: z.string().nullable().optional(),
  size: z.number().nonnegative().optional(),
  kind: z.enum(["image", "audio", "video", "document", "text", "archive", "file"]).optional(),
  url: z.string().min(1),
  local_path: z.string().nullable().optional(),
});

export const taskInputBodySchema = z.object({
  input: z.string(),
  question_id: optionalNullableString,
  images: z.array(z.string()).max(10).nullable().optional(),
  attachments: z.array(chatAttachmentSchema).max(10).nullable().optional(),
});

async function checkDeviceMediaSteer(
  db: Db,
  task: Pick<DeviceTaskRow, "deviceId" | "machineId">,
  pl: Record<string, unknown>,
  user: UserRow,
  settings: Settings,
): Promise<{ supported: boolean; deviceKeys: string[] }> {
  const keys = new Set<string>();
  const addKey = (val: unknown) => {
    if (typeof val === "string" && val.trim()) keys.add(val.trim());
  };
  addKey(task.deviceId);
  addKey(pl.device_name);
  if (task.machineId) addKey(String(task.machineId));
  const initialKeys = [...keys];
  if (initialKeys.some((k) => deviceHasFeature(k, "media_steer", user, settings))) {
    return { supported: true, deviceKeys: initialKeys };
  }
  try {
    const cond = task.machineId
      ? or(eq(machines.id, task.machineId), eq(machines.collectorTokenHash, task.deviceId), eq(machines.name, task.deviceId))
      : or(eq(machines.collectorTokenHash, task.deviceId), eq(machines.name, task.deviceId));
    const rows = await db
      .select({ id: machines.id, name: machines.name, collectorTokenHash: machines.collectorTokenHash })
      .from(machines)
      .where(cond)
      .limit(2);
    for (const m of rows) {
      addKey(m.collectorTokenHash);
      addKey(m.name);
      if (m.name) addKey(normalizeDeviceName(m.name));
      if (m.id) addKey(String(m.id));
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("tasks.checkDeviceMediaSteer", diagErr);
  }
  const allKeys = [...keys];
  return {
    supported: allKeys.some((k) => deviceHasFeature(k, "media_steer", user, settings)),
    deviceKeys: allKeys,
  };
}

export async function handleTaskInput(c: Context<AppEnv>): Promise<Response> {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const rawId = c.req.param("task_id");
  const rawBody = await parseJsonObject(c, { maxBytes: TASK_INPUT_JSON_MAX_BYTES });
  const parsedBody = taskInputBodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    throw new HttpError(422, zodIssuesToFieldErrors(parsedBody.error.issues, "body", rawBody));
  }
  const body = parsedBody.data;
  const inputText = body.input;
  const questionId = body.question_id ? body.question_id : null;
  const images = body.images ?? [];
  const rawAttachments = body.attachments ?? [];
  const hasMedia = images.length > 0 || rawAttachments.length > 0;

  const tid = normalizeUuid(rawId);
  if (!tid) return c.json({ ok: false, reason: `invalid task id format: ${rawId}` });

  const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = String(pl.conversation_id ?? "").trim();

  if (!hasMedia) {
    if (task.status !== "queued" && task.status !== "running") {
      const queued = Boolean(convId && !questionId && (await addFollowup(task.userId ?? user.id, convId, inputText)));
      return c.json({ ok: false, queued, reason: `task status is ${task.status}, not running` });
    }
    const sent = await wsManager.sendInput(task.deviceId, String(task.id), inputText, questionId);
    if (!sent && convId && !questionId) {
      return c.json({ ok: false, queued: await addFollowup(task.userId ?? user.id, convId, inputText) });
    }
    return c.json({ ok: sent });
  }

  if (task.status !== "queued" && task.status !== "running") {
    return c.json({ ok: false, queued: false, reason: `task status is ${task.status}, not running` });
  }

  const { supported, deviceKeys } = await checkDeviceMediaSteer(db, task, pl, user, settings);
  if (!supported) {
    return c.json({ ok: false, queued: false, reason: "device does not support mid-run media steer" });
  }

  const normalizedAtts = rawAttachments.length > 0
    ? normalizeTurnAttachments(rawAttachments, user.id, resolveMaxAttachmentBytes(settings))
    : [];
  const mediaConvId = convId || tid;
  const preparedImages = images.length > 0
    ? await prepareAgentImages(settings, db, user.id, mediaConvId, task.deviceId, images).catch(() => null)
    : null;
  const preparedAtts = normalizedAtts.length > 0
    ? await prepareAgentAttachments(settings, user, mediaConvId, deviceKeys, normalizedAtts).catch(() => null)
    : null;

  const preparedImgCount = preparedImages?.data.length ?? 0;
  const preparedAttCount = preparedAtts?.dispatch.length ?? 0;
  if (preparedImgCount === 0 && preparedAttCount === 0) {
    return c.json({ ok: false, queued: false, reason: "failed to prepare media" });
  }

  const agentInput = [preparedImages?.note, preparedAtts?.note, inputText.trim()].filter(Boolean).join("\n\n") || inputText;
  const displayAtts = preparedAtts?.updated.length ? preparedAtts.updated : normalizedAtts;
  const storedDisplayImages = preparedImgCount > 0 ? await storeImages(settings, images).catch(() => []) : [];
  const signedDisplayImages = storedDisplayImages.map((u) => signMediaUrl(u, settings.secretKey));
  const signedDisplayAtts = displayAtts.length > 0 ? signTurnAttachments(displayAtts, settings.secretKey) : [];
  const displayText =
    inputText.trim() ||
    [
      preparedImgCount ? (preparedImgCount > 1 ? `[图片 ×${preparedImgCount}]` : "[图片]") : "",
      displayAtts.length
        ? displayAtts.length > 1
          ? `[附件 ×${displayAtts.length}]`
          : `[附件: ${displayAtts[0]?.name || "文件"}]`
        : "",
    ]
      .filter(Boolean)
      .join(" ");

  if (storedDisplayImages.length > 0 || displayAtts.length > 0) {
    await rememberSteerMedia(String(task.id), {
      text: displayText,
      ...(storedDisplayImages.length > 0 ? { images: storedDisplayImages } : {}),
      ...(displayAtts.length > 0 ? { attachments: displayAtts } : {}),
    });
  }

  const sent = await wsManager.sendInput(task.deviceId, String(task.id), agentInput, questionId, {
    displayText,
    conversationId: mediaConvId,
    ...(preparedImgCount > 0 && preparedImages ? { images: preparedImages.data, imageNames: preparedImages.names } : {}),
    ...(preparedAttCount > 0 && preparedAtts ? { attachments: preparedAtts.dispatch } : {}),
    ...(storedDisplayImages.length > 0 ? { displayImages: storedDisplayImages } : {}),
    ...(displayAtts.length > 0 ? { displayAttachments: displayAtts } : {}),
  });
  if (!sent) {
    return c.json({ ok: false, queued: false });
  }
  return c.json({
    ok: true,
    ...(signedDisplayImages.length > 0 ? { images: signedDisplayImages } : {}),
    ...(signedDisplayAtts.length > 0 ? { attachments: signedDisplayAtts } : {}),
  });
}
