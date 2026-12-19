// Enterprise policy helpers (server/server/services/enterprise_policy.py).
import type { Settings } from "../config";
import { hostForCheck } from "./public-address";
import { logServerDiagIfUnexpected } from "../diag-log";

function allowedHosts(settings: Pick<Settings, "allowedModelHosts">): string[] {
  return (settings.allowedModelHosts || "")
    .split(",")
    .map((h) => hostForCheck(h.trim()).toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
}

function extractNormalizedHost(url: string): string {
  try {
    const parsed = new URL(url.includes("://") ? url : `http://${url.replace(/^\/\//, "")}`);
    return hostForCheck(parsed.hostname).toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

function matchesAllowlistEntry(host: string, entry: string): boolean {
  if (!entry || entry === "*") return false;
  if (entry.startsWith("*.")) {
    const suffix = entry.slice(2);
    if (!suffix) return false;
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === entry;
}

export function hostAllowed(url: string, settings: Pick<Settings, "allowedModelHosts">): boolean {
  const allowed = allowedHosts(settings);
  if (!allowed.length) return true;
  const host = extractNormalizedHost(url);
  if (!host) return false;
  return allowed.some((a) => matchesAllowlistEntry(host, a));
}

/**
 * True ONLY when `MEMENTO_ALLOWED_MODEL_HOSTS` is explicitly configured (non-empty)
 * AND `url`'s exact hostname matches an entry in the configured allowlist.
 * Never treats a non-empty allowlist as globally disabling private-IP SSRF checks for other hosts.
 */
export function isExplicitlyAllowedModelHost(
  url: string,
  settings?: Pick<Settings, "allowedModelHosts"> | null,
): boolean {
  if (!settings) return false;
  const allowed = allowedHosts(settings);
  if (!allowed.length) return false;
  const host = extractNormalizedHost(url);
  if (!host) return false;
  return allowed.some((a) => matchesAllowlistEntry(host, a));
}

export function modelEndpointViolation(
  data: Record<string, unknown>,
  settings: Pick<Settings, "allowedModelHosts">,
): string | null {
  for (const field of ["base_url", "fallback_base_url", "api_url", "rerank_api_url", "embedding_api_url"] as const) {
    const url = String(data[field] ?? "").trim();
    if (url && !hostAllowed(url, settings)) {
      let host = url;
      try {
        host = new URL(url.includes("://") ? url : `http://${url.replace(/^\/\//, "")}`).hostname || url;
      } catch (diagErr) {
        logServerDiagIfUnexpected("enterprise-policy.modelEndpointViolation.L66", diagErr);
      }
      return `管理员只允许使用指定的模型服务，${host} 不在允许范围内`;
    }
  }
  return null;
}
