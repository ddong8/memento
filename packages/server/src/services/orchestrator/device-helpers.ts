// Shared device path compatibility, environment fingerprint & task row summary helpers.
import { and, eq } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Settings } from "../../config";
import type { Deps } from "../../context";
import { deviceTasks, machines } from "../../db/pulled/schema";
import { pgToIso } from "../../pytime";
import { deviceOs } from "../agent-ids";
import { classifyAgentFailure, extractWorktreeFromEvents, findWaitingQuestion, markUsageLimit } from "../agent-limits";
import type { MachineRow } from "../device-merge";
import { getDeviceEnvironmentSummary } from "../device-reports";
import { normalizeDeviceName } from "../user-filter";
import { seesAll } from "../visibility";
import { wsManager } from "../ws-manager";

export const AUTO_DEVICE_IDS = new Set(["", "auto", "ask_only", "all"]);

export function pickAutoDevice<
  M extends { id: string; name: string; collectorTokenHash: string; lastHeartbeat: string | null; mergedInto?: string | null },
>(rows: M[], connected: (alias: string) => boolean = (a) => wsManager.hasDevice(a)): M | null {
  const live = (m: M) =>
    [m.collectorTokenHash, m.name, normalizeDeviceName(m.name), String(m.id)].some((a) => Boolean(a) && connected(a));
  const beat = (m: M) => Date.parse(pgToIso(m.lastHeartbeat) ?? "") || 0;
  const ranked = rows.filter((m) => !m.mergedInto).sort((a, b) => Number(live(b)) - Number(live(a)) || beat(b) - beat(a));
  return ranked[0] ?? null;
}

export async function lookupUserDevice(deps: Deps, user: UserRow, target: string, opts: { pickAuto?: boolean } = {}) {
  const { db, settings } = deps;
  const rows = seesAll(user, settings)
    ? await db.select().from(machines).where(eq(machines.isArchived, false))
    : await db.select().from(machines).where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)));
  const raw = (target ?? "").trim();
  if (AUTO_DEVICE_IDS.has(raw)) {
    if (opts.pickAuto === false) return null;
    const own = rows.filter((m) => m.userId === user.id);
    return pickAutoDevice(own.length ? own : rows);
  }
  const norm = normalizeDeviceName(raw);
  return (
    rows.find((m) => m.id === raw || m.collectorTokenHash === raw || m.name === raw || normalizeDeviceName(m.name) === norm) ??
    rows.find((m) => m.name.toLowerCase().includes(raw.toLowerCase())) ??
    null
  );
}

export function deviceCwd(machineName: string, requestedCwd?: string | null): string | null {
  const cwd = (requestedCwd ?? "").trim();
  if (!cwd) return null;
  const os = deviceOs(machineName);
  const looksWinPath = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes("\\");
  const looksPosixPath = cwd.startsWith("/");
  if (os === "windows" && looksPosixPath) return null;
  if ((os === "macos" || os === "linux") && looksWinPath) return null;
  return cwd;
}

export function deviceEnvBlock(machine: MachineRow | null | undefined, user: UserRow, settings: Settings): string {
  if (!machine) return "";
  const deviceId = machine.collectorTokenHash || machine.name;
  const envSummary =
    getDeviceEnvironmentSummary(deviceId, user, settings) ??
    getDeviceEnvironmentSummary(machine.name, user, settings);
  return envSummary ? `【目标设备就绪环境指纹画像】\n${envSummary}` : "";
}

export function summarizeTaskRow(t: typeof deviceTasks.$inferSelect) {
  const pl = t.payload && typeof t.payload === "object" && !Array.isArray(t.payload) ? (t.payload as Record<string, unknown>) : {};
  const events = Array.isArray(t.events) ? t.events : [];
  const waiting = findWaitingQuestion(events);
  const worktree = extractWorktreeFromEvents(events);
  const marked = markUsageLimit({
    action: t.action,
    status: t.status,
    exit_code: t.exitCode,
    finished_at: t.finishedAt,
    error: t.error,
    stderr: t.stderr,
    events,
  });
  const diag = classifyAgentFailure(marked);
  const createdMs = t.createdAt ? Date.parse(pgToIso(t.createdAt) || "") : Number.NaN;
  const finishedMs = t.finishedAt ? Date.parse(pgToIso(t.finishedAt) || "") : Number.NaN;
  const elapsedSec = Number.isFinite(createdMs)
    ? Math.max(0, Math.round(((Number.isFinite(finishedMs) ? finishedMs : Date.now()) - createdMs) / 1000))
    : null;
  const stdout = String(t.stdout || "").trim();
  const stderr = String(t.stderr || "").trim();
  return {
    task_id: String(t.id),
    device_id: t.deviceId,
    action: t.action,
    binary: typeof pl.binary === "string" ? pl.binary : t.action,
    model: typeof pl.model === "string" ? pl.model : null,
    cwd: typeof pl.cwd === "string" ? pl.cwd : null,
    status: String(marked.status || t.status),
    exit_code: t.exitCode,
    session_id: t.sessionId,
    elapsed_seconds: elapsedSec,
    ...(typeof pl.parent_task_id === "string" && pl.parent_task_id ? { parent_task_id: pl.parent_task_id } : {}),
    ...(worktree ? { worktree } : {}),
    ...(waiting ? { waiting_question: waiting } : {}),
    ...(marked.error ? { error: String(marked.error) } : {}),
    ...(marked.error_type ? { error_type: String(marked.error_type) } : {}),
    diagnosis: diag,
    ...(stderr && diag.category !== "none" ? { stderr_tail: stderr.slice(-2000) } : {}),
    ...(stdout ? { stdout_tail: stdout.slice(-3000) } : {}),
  };
}
