/**
 * Per-server collector token & last-route profile store (`~/.memento/server-profiles.json`).
 * Preserves credentials across standalone <-> cloud/self-hosted server switches so returning to
 * a previously signed-in server restores the session cleanly without forcing re-login every time.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logDesktopDiagIfUnexpected } from "./diag-log";

export interface ServerProfileEntry {
  token: string;
  lastRoute?: string;
  updatedAt: number;
}

/**
 * Normalize a server URL into a canonical profile key so `http://localhost:8770/` and
 * `http://127.0.0.1:8770` share the same profile entry.
 */
export function normalizeServerProfileKey(rawUrl: string | undefined | null): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const protocol = u.protocol.toLowerCase();
    let host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "[::1]" || host === "::1") {
      host = "127.0.0.1";
    }
    const defaultPort = protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
    const port = u.port && u.port !== defaultPort ? `:${u.port}` : "";
    return `${protocol}//${host}${port}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

export class ServerProfileStore {
  readonly filePath: string;

  constructor(filePath = join(homedir(), ".memento", "server-profiles.json")) {
    this.filePath = filePath;
  }

  private readAll(): Record<string, ServerProfileEntry> {
    if (!existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, ServerProfileEntry> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Record<string, unknown>;
        if (typeof rec.token !== "string" || !rec.token.trim()) continue;
        const normKey = normalizeServerProfileKey(k);
        if (!normKey) continue;
        out[normKey] = {
          token: rec.token.trim(),
          ...(typeof rec.lastRoute === "string" && rec.lastRoute.startsWith("/") ? { lastRoute: rec.lastRoute } : {}),
          updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeAll(data: Record<string, ServerProfileEntry>): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch (err) {
      logDesktopDiagIfUnexpected("server_profiles.chmod_tmp", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
    }
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch (err) {
      logDesktopDiagIfUnexpected("server_profiles.chmod_file", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
    }
  }

  get(serverUrl: string | undefined | null): ServerProfileEntry | null {
    const key = normalizeServerProfileKey(serverUrl);
    if (!key) return null;
    return this.readAll()[key] ?? null;
  }

  save(serverUrl: string | undefined | null, entry: { token: string; lastRoute?: string }): void {
    const key = normalizeServerProfileKey(serverUrl);
    const token = entry.token.trim();
    if (!key || !token) return;
    const all = this.readAll();
    const existing = all[key];
    all[key] = {
      token,
      ...(entry.lastRoute && entry.lastRoute.startsWith("/")
        ? { lastRoute: entry.lastRoute }
        : existing?.lastRoute
          ? { lastRoute: existing.lastRoute }
          : {}),
      updatedAt: Date.now(),
    };
    this.writeAll(all);
  }

  updateRoute(serverUrl: string | undefined | null, lastRoute: string | undefined): void {
    const key = normalizeServerProfileKey(serverUrl);
    if (!key || !lastRoute || !lastRoute.startsWith("/")) return;
    const all = this.readAll();
    const existing = all[key];
    if (!existing) return;
    if (existing.lastRoute === lastRoute) return;
    all[key] = { ...existing, lastRoute, updatedAt: Date.now() };
    this.writeAll(all);
  }

  delete(serverUrl: string | undefined | null): void {
    const key = normalizeServerProfileKey(serverUrl);
    if (!key) return;
    const all = this.readAll();
    if (!(key in all)) return;
    delete all[key];
    this.writeAll(all);
  }

  list(): Record<string, ServerProfileEntry> {
    return this.readAll();
  }
}
