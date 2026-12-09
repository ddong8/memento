// A device's own log, uploaded when asked (devices/:id/command?action=upload_logs): the daemon's lines and the
// desktop app's decisions about it (~/.memento/logs/desktop-daemon.log). Kept 7 days in Redis; in memory on
// a 单机模式 server without Redis. Looking into a device that went offline used to mean guessing (2026-12-03).
import type { Deps } from "../context";

const TTL_SECONDS = 7 * 86400;
export const MAX_LOG_LINES = 600;
const MAX_LOCAL_DEVICE_LOGS = 500;
const memory = new Map<string, { lines: string[]; at: string; expiresAt: number }>();

const key = (machineId: string) => `device_logs:${machineId}`;

function pruneLocalLogs(nowMs = Date.now()): void {
  for (const [k, v] of memory) {
    if (v.expiresAt <= nowMs) memory.delete(k);
  }
  while (memory.size >= MAX_LOCAL_DEVICE_LOGS) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

export function cleanLogLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is string => typeof l === "string")
    .map((l) => l.replace(/\u0000/g, "").slice(0, 2000))
    .slice(-MAX_LOG_LINES);
}

export async function storeDeviceLog(deps: Deps, machineId: string, lines: string[]): Promise<void> {
  const now = Date.now();
  const entry = { lines, at: new Date(now).toISOString() };
  const redis = deps.redis();
  if (redis) {
    await redis.set(key(machineId), JSON.stringify(entry), "EX", TTL_SECONDS);
  } else {
    if (!memory.has(machineId) && memory.size >= MAX_LOCAL_DEVICE_LOGS) pruneLocalLogs(now);
    memory.delete(machineId);
    memory.set(machineId, { ...entry, expiresAt: now + TTL_SECONDS * 1000 });
  }
}

export async function loadDeviceLog(deps: Deps, machineId: string): Promise<{ lines: string[]; at: string } | null> {
  const redis = deps.redis();
  if (!redis) {
    const hit = memory.get(machineId);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      memory.delete(machineId);
      return null;
    }
    return { lines: hit.lines, at: hit.at };
  }
  const raw = await redis.get(key(machineId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { lines: string[]; at: string };
  } catch {
    return null;
  }
}
