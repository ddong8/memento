// /api/inbox/attention: unified cross-device Attention Center feed & dismissal controls.
import { Hono } from "hono";

import { currentUser } from "../auth/current-user";
import type { AppEnv } from "../context";
import { HttpError } from "../http";
import { parseJsonBody, z } from "../lib/validate";
import {
  ATTENTION_KEY_MAX_LEN,
  dismissAttentionItem,
  getUserAttentionFeed,
  restoreAttentionItem,
} from "../services/attention-service";

export const attentionRoutes = new Hono<AppEnv>();

const attentionKeyBodySchema = z.object({
  key: z.string().trim().min(1).max(ATTENTION_KEY_MAX_LEN),
});

attentionRoutes.get("/attention", async (c) => {
  const user = await currentUser(c);
  const feed = await getUserAttentionFeed(c.var.deps.db, user.id);
  return c.json(feed);
});

attentionRoutes.post("/attention/dismiss", async (c) => {
  const user = await currentUser(c);
  const body = await parseJsonBody(c, attentionKeyBodySchema);
  const key = await dismissAttentionItem(c.var.deps.db, user.id, body.key);
  return c.json({ ok: true, key });
});

attentionRoutes.post("/attention/restore", async (c) => {
  const user = await currentUser(c);
  const body = await parseJsonBody(c, attentionKeyBodySchema);
  const key = await restoreAttentionItem(c.var.deps.db, user.id, body.key);
  return c.json({ ok: true, key });
});

attentionRoutes.post("/attention/:key/dismiss", async (c) => {
  const user = await currentUser(c);
  const rawKey = (c.req.param("key") ?? "").trim();
  if (!rawKey || rawKey.length > ATTENTION_KEY_MAX_LEN) {
    throw new HttpError(400, `Attention key must be 1..${ATTENTION_KEY_MAX_LEN} characters`);
  }
  const key = await dismissAttentionItem(c.var.deps.db, user.id, rawKey);
  return c.json({ ok: true, key });
});
