// /api/proactive: proactive agent settings & test brief/reflection endpoints (server/server/api/proactive.py).
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, invalidateUserCache } from "../auth/current-user";
import type { AppEnv } from "../context";
import { withoutNul } from "../db/client";
import { users } from "../db/pulled/schema";
import { parseJsonObject } from "../http";
import { DEFAULT_PROACTIVE_SETTINGS, getProactiveSettings, sendEveningReflection, sendMorningBrief } from "../services/pulse";
import { logServerDiagIfUnexpected } from "../diag-log";

export const proactiveRoutes = new Hono<AppEnv>();

proactiveRoutes.get("/settings", async (c) => {
  const user = await currentUser(c);
  return c.json(getProactiveSettings(user));
});

proactiveRoutes.put("/settings", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const current = getProactiveSettings(user);
  const rawMinSeen = body.auto_publish_skills_min_seen !== undefined ? Number(body.auto_publish_skills_min_seen) : Number(current.auto_publish_skills_min_seen ?? DEFAULT_PROACTIVE_SETTINGS.auto_publish_skills_min_seen);
  const minSeen = Number.isFinite(rawMinSeen) ? Math.max(2, Math.min(10, Math.round(rawMinSeen))) : DEFAULT_PROACTIVE_SETTINGS.auto_publish_skills_min_seen;
  const merged: Record<string, unknown> = {
    ...current,
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(current.enabled ?? DEFAULT_PROACTIVE_SETTINGS.enabled),
    morning_brief_enabled:
      body.morning_brief_enabled !== undefined ? Boolean(body.morning_brief_enabled) : Boolean(current.morning_brief_enabled ?? DEFAULT_PROACTIVE_SETTINGS.morning_brief_enabled),
    morning_brief_time:
      body.morning_brief_time !== undefined ? String(body.morning_brief_time) : String(current.morning_brief_time ?? DEFAULT_PROACTIVE_SETTINGS.morning_brief_time),
    evening_reflection_enabled:
      body.evening_reflection_enabled !== undefined
        ? Boolean(body.evening_reflection_enabled)
        : Boolean(current.evening_reflection_enabled ?? DEFAULT_PROACTIVE_SETTINGS.evening_reflection_enabled),
    evening_reflection_time:
      body.evening_reflection_time !== undefined ? String(body.evening_reflection_time) : String(current.evening_reflection_time ?? DEFAULT_PROACTIVE_SETTINGS.evening_reflection_time),
    device_alert_enabled:
      body.device_alert_enabled !== undefined ? Boolean(body.device_alert_enabled) : Boolean(current.device_alert_enabled ?? DEFAULT_PROACTIVE_SETTINGS.device_alert_enabled),
    quiet_hours_start:
      body.quiet_hours_start !== undefined ? String(body.quiet_hours_start) : String(current.quiet_hours_start ?? DEFAULT_PROACTIVE_SETTINGS.quiet_hours_start),
    quiet_hours_end:
      body.quiet_hours_end !== undefined ? String(body.quiet_hours_end) : String(current.quiet_hours_end ?? DEFAULT_PROACTIVE_SETTINGS.quiet_hours_end),
    timezone_offset_hours:
      body.timezone_offset_hours !== undefined ? Number(body.timezone_offset_hours) : Number(current.timezone_offset_hours ?? DEFAULT_PROACTIVE_SETTINGS.timezone_offset_hours),
    auto_approve_safe:
      body.auto_approve_safe !== undefined ? Boolean(body.auto_approve_safe) : Boolean(current.auto_approve_safe ?? DEFAULT_PROACTIVE_SETTINGS.auto_approve_safe),
    auto_accept_corrections:
      body.auto_accept_corrections !== undefined ? Boolean(body.auto_accept_corrections) : current.auto_accept_corrections !== false,
    auto_publish_skills:
      body.auto_publish_skills !== undefined ? Boolean(body.auto_publish_skills) : current.auto_publish_skills !== false,
    auto_publish_skills_min_seen: minSeen,
    auto_publish_profile:
      body.auto_publish_profile !== undefined ? Boolean(body.auto_publish_profile) : current.auto_publish_profile !== false,
    auto_tune_retrieval:
      body.auto_tune_retrieval !== undefined ? Boolean(body.auto_tune_retrieval) : current.auto_tune_retrieval !== false,
  };
  await db.update(users).set({ proactiveSettings: withoutNul(merged) }).where(eq(users.id, user.id));
  invalidateUserCache(user.id);
  return c.json({ status: "ok", settings: merged });
});

proactiveRoutes.post("/test-morning-brief", async (c) => {
  const user = await currentUser(c);
  const prefs = getProactiveSettings(user);
  const offsetHours = Number(prefs.timezone_offset_hours ?? 8);
  const userNow = new Date(Date.now() + offsetHours * 3600_000);
  void sendMorningBrief(c.var.deps, user, userNow).catch((diagErr) => { logServerDiagIfUnexpected("proactive.top.L68", diagErr); });
  return c.json({ status: "ok", message: "Morning brief triggered" });
});

proactiveRoutes.post("/test-evening-reflection", async (c) => {
  const user = await currentUser(c);
  const prefs = getProactiveSettings(user);
  const offsetHours = Number(prefs.timezone_offset_hours ?? 8);
  const userNow = new Date(Date.now() + offsetHours * 3600_000);
  const body = await sendEveningReflection(c.var.deps, user, userNow);
  return c.json({
    status: body ? "ok" : "empty",
    message: body || "今天还没有会话、新记忆、纠正或待办，没有可推送的内容。",
  });
});
