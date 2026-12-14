import { fetchWithTimeout, type FetchLike } from "./api";
import type { OfflineSnapshotItem } from "./webview-bridge";

/** Stay safely below expo-secure-store's 2048-byte per-entry limit on iOS/Android. */
export const MAX_SECURE_SNAPSHOT_BYTES = 1800;
export const COLD_START_REFRESH_TIMEOUT_MS = 8_000;
export const FOREGROUND_TOKEN_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Decide whether returning to the foreground should proactively refresh the 24h JWT.
 * Throttled (default 30 min) so quick app switches stay zero-overhead while multi-hour / overnight
 * background sessions refresh cleanly before WebView requests hit 401.
 */
export function shouldRefreshTokenOnResume(
  lastRefreshAtMs: number,
  nowMs = Date.now(),
  intervalMs = FOREGROUND_TOKEN_REFRESH_INTERVAL_MS,
): boolean {
  if (!Number.isFinite(lastRefreshAtMs) || lastRefreshAtMs <= 0) return true;
  return nowMs - lastRefreshAtMs >= intervalMs;
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

function truncateStringToBytes(str: string, maxChars: number): string {
  const trimmed = str.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(0, maxChars - 1))}…` : trimmed;
}

/**
 * Compact and bound snapshot payloads before writing to SecureStore so we never exceed
 * its 2KB ceiling on Android Keystore / iOS Keychain.
 */
export function serializeBoundedSnapshot(data: unknown, maxBytes = MAX_SECURE_SNAPSHOT_BYTES): string | null {
  if (Array.isArray(data)) {
    const compact: OfflineSnapshotItem[] = [];
    for (const raw of data.slice(0, 5)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.slice(0, 64) : "";
      const title = typeof rec.title === "string" ? truncateStringToBytes(rec.title, 60) : "未命名会话";
      const time = typeof rec.time === "string" ? rec.time.slice(0, 32) : undefined;
      compact.push(time ? { id, title, time } : { id, title });
    }
    while (compact.length > 0) {
      const json = JSON.stringify(compact);
      if (utf8ByteLength(json) <= maxBytes) return json;
      compact.pop();
    }
    return null;
  }
  try {
    const json = JSON.stringify(data);
    return utf8ByteLength(json) <= maxBytes ? json : null;
  } catch {
    return null;
  }
}

export type TokenRefreshOutcome =
  | { kind: "refreshed"; token: string }
  | { kind: "unauthorized" }
  | { kind: "keep-existing"; token: string };

/**
 * Refresh the persisted JWT during cold start with an 8s AbortController timeout so poor networks
 * never trap the mobile app on a permanent blank screen.
 */
export async function refreshStoredToken(
  activeApi: string,
  storedToken: string,
  opts: { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<TokenRefreshOutcome> {
  const timeoutMs = opts.timeoutMs ?? COLD_START_REFRESH_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const base = activeApi.replace(/\/+$/, "");
    const res = await fetchWithTimeout(
      `${base}/api/auth/refresh`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${storedToken}` },
      },
      timeoutMs,
      fetchImpl,
    );
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { access_token?: string } | null;
      if (body?.access_token) {
        return { kind: "refreshed", token: body.access_token };
      }
      return { kind: "keep-existing", token: storedToken };
    }
    if (res.status === 401) {
      return { kind: "unauthorized" };
    }
    return { kind: "keep-existing", token: storedToken };
  } catch {
    return { kind: "keep-existing", token: storedToken };
  }
}
