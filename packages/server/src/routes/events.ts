// /api/events/stream: real-time SSE stream (server/server/api/events.py).
// Uses `currentUserMedia` for Bearer / HttpOnly cookie / ?ticket= auth and revocable token_version checks.
import { Hono } from "hono";

import { currentUserMedia } from "../auth/current-user";
import type { AppEnv } from "../context";
import { parseEventId, subscribeStream } from "../services/sse";

export const eventRoutes = new Hono<AppEnv>();

eventRoutes.get("/stream", async (c) => {
  const user = await currentUserMedia(c);
  const since = parseEventId(c.req.header("last-event-id"));
  const stream = subscribeStream(String(user.id), since, c.req.raw.signal);
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
});
