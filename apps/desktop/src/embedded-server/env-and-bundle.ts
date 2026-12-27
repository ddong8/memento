import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import { EMBEDDED_CHILD_MAX_OLD_SPACE_MB, PG_CTL_BIN } from "./constants";

/** Parse `KEY=value` lines of an embedded `.env` file (comments & blank lines skipped). */
export function parseEmbeddedEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out.set(line.slice(0, eq).trim(), line.slice(eq + 1));
  }
  return out;
}

export function readEmbeddedEnvFile(envPath: string): Map<string, string> {
  if (!existsSync(envPath)) return new Map<string, string>();
  try {
    return parseEmbeddedEnv(readFileSync(envPath, "utf8"));
  } catch {
    return new Map<string, string>();
  }
}

export function writeEmbeddedEnvFile(envPath: string, envText: string): void {
  writeFileSync(envPath, envText, { mode: 0o600 });
  try {
    chmodSync(envPath, 0o600);
  } catch (err) {
    logDesktopDiagIfUnexpected("embedded.chmod_env", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
  }
}

/**
 * Append `--max-old-space-size=<maxMb>` to `NODE_OPTIONS` without clobbering existing flags
 * or overriding a caller-configured `--max-old-space-size` / `--max_old_space_size` setting.
 */
export function withMaxOldSpaceSize(
  existingNodeOptions: string | undefined,
  maxMb: number = EMBEDDED_CHILD_MAX_OLD_SPACE_MB,
): string {
  const trimmed = (existingNodeOptions ?? "").trim();
  if (/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/i.test(trimmed)) {
    return trimmed;
  }
  const flag = `--max-old-space-size=${maxMb}`;
  return trimmed ? `${trimmed} ${flag}` : flag;
}

/** Allowed CORS origins covering localhost, RFC1918 LAN pairing, mDNS `.local`, Tailscale `.ts.net`, and official relay host. */
export const EMBEDDED_CORS_ALLOW_ORIGIN_REGEX =
  "^https?://(localhost|127\\.0\\.0\\.1|192\\.168\\.\\d+\\.\\d+|10\\.\\d+\\.\\d+\\.\\d+|172\\.(1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+|[a-z0-9-]+\\.local)(:\\d+)?$|^https://([a-z0-9.-]+\\.ts\\.net|mem\\.ihasy\\.com)$";

/** Generate persistent per-machine secrets and standalone server environment (0600, never leaves the machine). */
export function buildEmbeddedEnv(opts: {
  port: number;
  preferredPort?: number;
  pgPort: number;
  webPort?: number;
  dataDir: string;
  existing?: Map<string, string>;
  rand?: (n: number) => string;
}): string {
  const rand = opts.rand ?? ((n) => randomBytes(n).toString("hex"));
  const prev = opts.existing ?? new Map<string, string>();
  const pgPass = prev.get("POSTGRES_PASSWORD") || rand(24);
  const preferredPort = opts.preferredPort ?? (Number(prev.get("MEMENTO_PREFERRED_PORT")) || opts.port);
  const entries: [string, string][] = [
    ["POSTGRES_PASSWORD", pgPass],
    ["MEMENTO_DATABASE_URL", `postgres://postgres:${pgPass}@127.0.0.1:${opts.pgPort}/postgres`],
    // Use "none" rather than "" because Electron utilityProcess.fork strips empty-string env vars
    ["MEMENTO_REDIS_URL", "none"],
    // Standalone desktop mode has no bundled Docker embedding container; avoid per-minute timeouts to host.docker.internal:8002
    ["MEMENTO_EMBEDDING_SERVER_URL", prev.get("MEMENTO_EMBEDDING_SERVER_URL") || "none"],
    ["MEMENTO_STORAGE_DIR", join(opts.dataDir, "storage")],
    ["MEMENTO_SECRET_KEY", prev.get("MEMENTO_SECRET_KEY") || rand(32)],
    ["MEMENTO_COLLECTOR_TOKEN", prev.get("MEMENTO_COLLECTOR_TOKEN") || rand(32)],
    ["MEMENTO_DATA_KEY", prev.get("MEMENTO_DATA_KEY") || rand(32)],
    ["MEMENTO_HOST", "127.0.0.1"],
    ["MEMENTO_PORT", String(opts.port)],
    ["MEMENTO_PREFERRED_PORT", String(preferredPort)],
    ["MEMENTO_PUBLIC_URL", `http://127.0.0.1:${opts.port}`],
    ["MEMENTO_CORS_ALLOW_ORIGIN_REGEX", EMBEDDED_CORS_ALLOW_ORIGIN_REGEX],
    ["MEMENTO_REGISTRATION_MODE", prev.get("MEMENTO_REGISTRATION_MODE") || "closed"],
    ["MEMENTO_ENABLE_SCHEDULER", "true"],
    ["MEMENTO_REMOTE_EXEC", "1"],
    ["MEMENTO_EMBEDDED_PG_PORT", String(opts.pgPort)],
  ];
  if (opts.webPort) {
    entries.push(["MEMENTO_WEB_UPSTREAM", `http://127.0.0.1:${opts.webPort}`]);
  }
  return entries.map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
}

/** Locate bundled native Postgres directory (embedded/embedded-pg/native or node_modules/@embedded-postgres/<plat>/native). */
export function locateEmbeddedPgNative(bundleDir: string): string | null {
  const plat = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  const candidates = [
    join(bundleDir, "embedded-pg", "native"),
    join(bundleDir, "node_modules", `@embedded-postgres/${plat}`, "native"),
    join(bundleDir, "..", "node_modules", `@embedded-postgres/${plat}`, "native"),
    join(bundleDir, "..", "..", "node_modules", `@embedded-postgres/${plat}`, "native"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "bin", PG_CTL_BIN))) return dir;
  }
  return null;
}

/** Locate bundled Next.js standalone server root (contains apps/web/server.js). */
export function locateEmbeddedWebDir(bundleDir: string): string | null {
  const candidates = [join(bundleDir, "web"), join(bundleDir, "..", "web")];
  for (const dir of candidates) {
    if (existsSync(join(dir, "apps", "web", "server.js"))) return dir;
  }
  return null;
}

/** Check whether pgvector extension SQL is already pre-installed in the native Postgres tree. */
export function hasPgvectorInstalled(pgNativeDir: string): boolean {
  return (
    existsSync(join(pgNativeDir, "share", "postgresql", "extension", "vector.control")) ||
    existsSync(join(pgNativeDir, "share", "extension", "vector.control"))
  );
}

/** Copy prebuilt pgvector library & extension SQL into the embedded Postgres native tree when not already installed. */
export function installBundledPgvector(bundleDir: string, pgNativeDir: string): boolean {
  if (hasPgvectorInstalled(pgNativeDir)) return true;
  const plat = `${process.platform}-${process.arch}`;
  const srcCandidates = [join(bundleDir, "pgvector"), join(bundleDir, "pgvector", plat)];
  const src = srcCandidates.find((d) => existsSync(join(d, "lib")) && existsSync(join(d, "extension")));
  if (!src) return false;
  const pkglib = existsSync(join(pgNativeDir, "lib", "postgresql"))
    ? join(pgNativeDir, "lib", "postgresql")
    : join(pgNativeDir, "lib");
  const extDir = existsSync(join(pgNativeDir, "share", "postgresql", "extension"))
    ? join(pgNativeDir, "share", "postgresql", "extension")
    : join(pgNativeDir, "share", "extension");
  try {
    for (const f of readdirSync(join(src, "lib"))) {
      const dst = join(pkglib, f);
      if (!existsSync(dst)) cpSync(join(src, "lib", f), dst);
    }
    for (const f of readdirSync(join(src, "extension"))) {
      const dst = join(extDir, f);
      if (!existsSync(dst)) cpSync(join(src, "extension", f), dst);
    }
    return true;
  } catch {
    return false;
  }
}
