import { parseManagedPolicySchema, type NormalizedManagedPolicy } from "@memento/core";
import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deviceFilePath, managedPolicy, type ManagedPolicy } from "@memento/daemon";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { isSensitiveLocalPath } from "./helpers";

/** Parse an enterprise MDM `managed.json` payload using `@memento/core`'s shared schema contract. */
export function parseDesktopManagedPolicy(raw: unknown): NormalizedManagedPolicy {
  return parseManagedPolicySchema(raw);
}

export type LocalFileGuardDenyCode =
  | "invalid_path"
  | "sensitive_path"
  | "policy_denied"
  | "not_found"
  | "not_a_file"
  | "stat_error";

export type LocalFileGuardResult =
  | {
      ok: true;
      normalizedPath: string;
      realPath: string;
      isFile: boolean;
      isDirectory: boolean;
      size: number;
    }
  | {
      ok: false;
      code: LocalFileGuardDenyCode;
      error: string;
      normalizedPath?: string;
    };

export interface LocalFileGuardOptions {
  /** Require the target to be a regular file (reject directories). Default: false. */
  requireFile?: boolean;
  /** Override managed policy (used in tests). Defaults to `managedPolicy()`. */
  policy?: ManagedPolicy;
  /** Override platform (used in tests). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Optional custom realpath implementation (used in tests). */
  realpathFn?: (p: string) => string;
}

/**
 * Normalize an incoming renderer path (`file://` URL, URI-encoded path, Git Bash `/c/...` path)
 * into a clean OS path string, rejecting non-strings, empty strings, and NUL bytes.
 */
export function normalizeLocalFilePath(
  rawPath: unknown,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (typeof rawPath !== "string") return null;
  let clean = rawPath.trim();
  if (!clean || clean.includes("\0")) return null;

  if (/^file:\/\//i.test(clean)) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      return null;
    }
  } else {
    try {
      clean = decodeURI(clean);
    } catch (err) {
      // keep raw path if it contains literal '%' not part of a valid escape
      if (!(err instanceof URIError)) {
        logDesktopDiagIfUnexpected("file_guard.decode_uri", err);
      }
    }
  }

  if (!clean || clean.includes("\0")) return null;
  clean = deviceFilePath(clean, platform);
  if (!clean || clean.includes("\0")) return null;
  return clean;
}

function normalizeForBoundary(p: string, platform: NodeJS.Platform): string {
  const abs = resolve(p);
  return platform === "win32" || platform === "darwin" ? abs.toLowerCase() : abs;
}

function isInsideRoot(target: string, root: string, platform: NodeJS.Platform): boolean {
  const normTarget = normalizeForBoundary(target, platform);
  const normRoot = normalizeForBoundary(root, platform);
  if (normTarget === normRoot) return true;
  const boundary = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(boundary);
}

/**
 * Check whether `candidatePath` is inside at least one `policy.allowedRoots` entry.
 * Also resolves canonical `realpathSync` for each configured root so platform symlinks
 * like macOS `/tmp` -> `/private/tmp` or `/var` -> `/private/var` never cause false denials
 * when comparing against a `realpathSync`-resolved target path.
 */
export function isPathWithinAllowedRoots(
  candidatePath: string,
  policy: ManagedPolicy = managedPolicy(),
  platform: NodeJS.Platform = process.platform,
  realpathFn: (p: string) => string = realpathSync,
): boolean {
  if (!policy.allowedRoots.length) return true;
  for (const root of policy.allowedRoots) {
    if (isInsideRoot(candidatePath, root, platform)) return true;
    try {
      const canonicalRoot = realpathFn(root);
      if (canonicalRoot !== root && isInsideRoot(candidatePath, canonicalRoot, platform)) {
        return true;
      }
    } catch (err) {
      // configured root may not exist yet; fall back to lexical check above
      logDesktopDiagIfUnexpected("file_guard.realpath_root", err);
    }
  }
  return false;
}

/**
 * Unified local file access guard enforced across all desktop `fs:*`, `share:*`, `shell:*`,
 * and `memento-media://` handlers:
 *   1) Normalize path (`file://`, URI decoding, Git Bash conversion, NUL rejection)
 *   2) Pre-check `isSensitiveLocalPath` & `managedPolicy().allowedRoots` before touching disk
 *   3) Stat target (verify existence and file/directory kind)
 *   4) Resolve final canonical path via `realpathSync` (defeating symlink escape chains)
 *   5) Re-check `isSensitiveLocalPath` & `managedPolicy().allowedRoots` on the resolved real path
 */
export function guardLocalFileAccess(
  rawPath: unknown,
  opts: LocalFileGuardOptions = {},
): LocalFileGuardResult {
  const platform = opts.platform ?? process.platform;
  const policy = opts.policy ?? managedPolicy();
  const realpathFn = opts.realpathFn ?? realpathSync;

  const normalizedPath = normalizeLocalFilePath(rawPath, platform);
  if (!normalizedPath) {
    return { ok: false, code: "invalid_path", error: "无效的本地路径" };
  }

  // 1) Pre-stat checks on normalized path (prevent probing sensitive/disallowed files via error side-channels)
  if (isSensitiveLocalPath(normalizedPath, platform)) {
    return {
      ok: false,
      code: "sensitive_path",
      error: "禁止访问敏感本地凭证文件",
      normalizedPath,
    };
  }
  if (policy.allowedRoots.length > 0 && !isPathWithinAllowedRoots(normalizedPath, policy, platform, realpathFn)) {
    return {
      ok: false,
      code: "policy_denied",
      error: "这台电脑的管理员策略不允许访问该路径",
      normalizedPath,
    };
  }

  // 2) Verify target exists and resolve symlink chain via realpathSync
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(normalizedPath);
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        code: "not_found",
        error: "本地文件不存在",
        normalizedPath,
      };
    }
    return {
      ok: false,
      code: "stat_error",
      error: err instanceof Error ? err.message : String(err),
      normalizedPath,
    };
  }

  let realPath: string;
  try {
    realPath = realpathFn(normalizedPath);
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        code: "not_found",
        error: "本地文件不存在",
        normalizedPath,
      };
    }
    return {
      ok: false,
      code: "stat_error",
      error: err instanceof Error ? err.message : String(err),
      normalizedPath,
    };
  }

  // 3) Post-realpath enforcement (defeats symlink escapes to sensitive files or outside allowedRoots)
  if (isSensitiveLocalPath(realPath, platform)) {
    return {
      ok: false,
      code: "sensitive_path",
      error: "禁止访问敏感本地凭证文件",
      normalizedPath,
    };
  }
  if (policy.allowedRoots.length > 0 && !isPathWithinAllowedRoots(realPath, policy, platform, realpathFn)) {
    return {
      ok: false,
      code: "policy_denied",
      error: "这台电脑的管理员策略不允许访问该路径",
      normalizedPath,
    };
  }

  const isFile = st.isFile();
  const isDirectory = st.isDirectory();
  if (opts.requireFile && !isFile) {
    return {
      ok: false,
      code: "not_a_file",
      error: isDirectory ? "目标路径是目录而非文件" : "目标路径不是普通文件",
      normalizedPath,
    };
  }

  return {
    ok: true,
    normalizedPath,
    realPath,
    isFile,
    isDirectory,
    size: st.size,
  };
}
