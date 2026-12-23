import { logDaemonDiag } from "./diag-log.js";

/** Strips secrets, tokens and big inline images from text before it leaves the machine. */

interface SanitizeRule {
  pattern: RegExp;
  minLen: number;
  mightMatch: (s: string) => boolean;
  format: (match: string, p1?: string) => string;
}

const RULES: readonly SanitizeRule[] = [
  // OpenAI / general API keys
  { pattern: /sk-[a-zA-Z0-9]{20,}/g, minLen: 23, mightMatch: (s) => s.includes("sk-"), format: () => "[API_KEY_REDACTED]" },
  { pattern: /sk-ant-[a-zA-Z0-9-]{20,}/g, minLen: 27, mightMatch: (s) => s.includes("sk-ant-"), format: () => "[ANTHROPIC_KEY_REDACTED]" },
  { pattern: /sk-proj-[a-zA-Z0-9-]{20,}/g, minLen: 28, mightMatch: (s) => s.includes("sk-proj-"), format: () => "[OPENAI_KEY_REDACTED]" },
  // GitHub tokens
  { pattern: /ghp_[a-zA-Z0-9]{36}/g, minLen: 40, mightMatch: (s) => s.includes("ghp_"), format: () => "[GITHUB_TOKEN_REDACTED]" },
  { pattern: /gho_[a-zA-Z0-9]{36}/g, minLen: 40, mightMatch: (s) => s.includes("gho_"), format: () => "[GITHUB_OAUTH_REDACTED]" },
  { pattern: /github_pat_[a-zA-Z0-9_]{22,}/g, minLen: 33, mightMatch: (s) => s.includes("github_pat_"), format: () => "[GITHUB_PAT_REDACTED]" },
  // Slack / Telegram tokens
  { pattern: /xox[baprs]-[a-zA-Z0-9-]+/g, minLen: 6, mightMatch: (s) => s.includes("xox"), format: () => "[SLACK_TOKEN_REDACTED]" },
  {
    pattern: /bot\d+:[A-Za-z0-9_-]{35}/g,
    minLen: 40,
    mightMatch: (s) => s.includes("bot") && s.includes(":"),
    format: () => "[TELEGRAM_BOT_TOKEN_REDACTED]",
  },
  {
    pattern: /\d{8,}:[A-Za-z0-9_-]{35}/g,
    minLen: 44,
    mightMatch: (s) => s.includes(":"),
    format: () => "[TELEGRAM_TOKEN_REDACTED]",
  },
  // AWS keys
  { pattern: /AKIA[0-9A-Z]{16}/g, minLen: 20, mightMatch: (s) => s.includes("AKIA"), format: () => "[AWS_ACCESS_KEY_REDACTED]" },
  // Private keys (bounded so a missing END can't make the regex run away)
  {
    pattern: /-----BEGIN\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]{1,4096}?-----END\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/gm,
    minLen: 50,
    mightMatch: (s) => s.includes("-----BEGIN"),
    format: () => "[PRIVATE_KEY_REDACTED]",
  },
  // Generic key=value or key: value
  {
    pattern: /(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?([^\s"']{8,256})["']?/gi,
    minLen: 15,
    mightMatch: (s) => s.includes("=") || s.includes(":"),
    format: (_m, key) => `${key ?? ""}=[REDACTED]`,
  },
  // Bearer tokens in headers
  { pattern: /Bearer\s+[a-zA-Z0-9\-_.]+/g, minLen: 8, mightMatch: (s) => s.includes("Bearer"), format: () => "Bearer [TOKEN_REDACTED]" },
  // Credentials in URLs (https://user:pass@host)
  {
    pattern: /(https?:\/\/)[^\s:]{1,100}:[^\s@]{1,100}@/g,
    minLen: 11,
    mightMatch: (s) => s.includes("://") && s.includes("@"),
    format: (_m, scheme) => `${scheme ?? ""}[CREDS_REDACTED]@`,
  },
  // Inline base64 images (unbounded length so large screenshots leave no residual base64 tail)
  {
    pattern: /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{100,}/g,
    minLen: 120,
    mightMatch: (s) => s.includes("data:image/"),
    format: () => "[IMAGE_DATA_OMITTED]",
  },
];

/** Shortest possible match across all rules (`xoxb-a` = 6 chars). */
const MIN_PATTERN_LEN = 6;

/** Single-pass pre-check so normal strings skip all 15 redaction regexes. */
const FAST_PRECHECK =
  /sk-|gh[po]_|github_pat_|xox[baprs]-|bot\d+:|\d{8,}:|AKIA|-----BEGIN|password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|Bearer\s|data:image\//i;

/** Superset check for raw JSON/JSONL lines (accounts for JSON `\/` and whitespace escapes + sensitive key names). */
const JSON_LINE_PRECHECK =
  /sk-|gh[po]_|github_pat_|xox[baprs]-|bot\d+:|\d{8,}:|AKIA|-----BEGIN|password|passwd|secret|api[_-]?key|private[_-]?key|token|credentials|Bearer|data:image\\?\//i;

const SENSITIVE_KEYS = new Set([
  "token", "secret", "password", "apikey", "api_key", "accesstoken", "access_token", "refreshtoken",
  "refresh_token", "bottoken", "bot_token", "authtoken", "auth_token", "privatekey", "private_key", "credentials",
]);

export interface SanitizeResult {
  content: string;
  redactionCount: number;
}

function sanitizeChunk(chunk: string): SanitizeResult {
  if (chunk.length < MIN_PATTERN_LEN) return { content: chunk, redactionCount: 0 };
  const hasUrlCredsHint = chunk.length >= 11 && chunk.includes("://") && chunk.includes("@");
  if (!hasUrlCredsHint && !FAST_PRECHECK.test(chunk)) {
    return { content: chunk, redactionCount: 0 };
  }
  let count = 0;
  let current = chunk;
  for (const rule of RULES) {
    if (current.length < rule.minLen || !rule.mightMatch(current)) continue;
    try {
      rule.pattern.lastIndex = 0;
      current = current.replace(rule.pattern, (...args: unknown[]) => {
        count++;
        return rule.format(args[0] as string, args[1] as string | undefined);
      });
    } catch (err) {
      logDaemonDiag("sanitizer.applyPattern", err);
    }
  }
  return { content: current, redactionCount: count };
}

export function sanitizeText(text: string): SanitizeResult {
  if (!text) return { content: "", redactionCount: 0 };
  if (text.length < MIN_PATTERN_LEN) return { content: text, redactionCount: 0 };
  try {
    // Big multi-line text (session logs) goes line by line, so one regex never sees megabytes.
    if (text.length > 64 * 1024 && text.includes("\n")) {
      let total = 0;
      const lines = text.split("\n");
      let changed = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line) continue;
        const r = sanitizeChunk(line);
        if (r.redactionCount > 0) {
          total += r.redactionCount;
          lines[i] = r.content;
          changed = true;
        }
      }
      return { content: changed ? lines.join("\n") : text, redactionCount: total };
    }
    return sanitizeChunk(text);
  } catch {
    return { content: text, redactionCount: 0 };
  }
}

export function sanitizeJson(data: unknown): unknown {
  if (typeof data === "string") return sanitizeText(data).content;
  if (Array.isArray(data)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < data.length; i++) {
      const item = data[i];
      const sanitized = sanitizeJson(item);
      if (sanitized !== item) {
        if (!out) out = data.slice();
        out[i] = sanitized;
      }
    }
    return out ?? data;
  }
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(record)) {
      const value = record[key];
      const sanitized = SENSITIVE_KEYS.has(key.toLowerCase()) ? "[REDACTED]" : sanitizeJson(value);
      if (sanitized !== value) {
        if (!out) out = { ...record };
        out[key] = sanitized;
      }
    }
    return out ?? data;
  }
  return data;
}

/**
 * 32-bit content hash (UTF-16 code units). Its output is stored with every upload
 * on the server, so changing the formula would make already-synced content look new.
 */
export function contentHash(s: string): string {
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (Math.imul(31, hash) + s.charCodeAt(i)) >>> 0;
  return hash.toString(16);
}

function jsonLineNeedsParse(trimmed: string): boolean {
  if (trimmed.length < MIN_PATTERN_LEN) return false;
  if (trimmed.includes("\\u")) return true;
  if (trimmed.includes("@") && (trimmed.includes("://") || trimmed.includes(":\\/\\/"))) return true;
  return JSON_LINE_PRECHECK.test(trimmed);
}

/** Sanitize text or structured JSON/JSONL content before uploading to server. */
export function sanitizeDocumentContent(content: string, contentType: string): string {
  if (contentType === "json") {
    const trimmed = content.trim();
    if (!trimmed || !jsonLineNeedsParse(trimmed)) return content;
    try {
      const parsed = JSON.parse(content);
      const sanitized = sanitizeJson(parsed);
      return sanitized === parsed ? content : JSON.stringify(sanitized);
    } catch {
      return sanitizeText(content).content;
    }
  }
  if (contentType === "jsonl") {
    try {
      const lines = content.split("\n");
      let anyChanged = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (!trimmed || !jsonLineNeedsParse(trimmed)) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const sanitized = sanitizeJson(parsed);
          if (sanitized !== parsed) {
            lines[i] = JSON.stringify(sanitized);
            anyChanged = true;
          }
        } catch {
          const res = sanitizeText(line);
          if (res.redactionCount > 0) {
            lines[i] = res.content;
            anyChanged = true;
          }
        }
      }
      return anyChanged ? lines.join("\n") : content;
    } catch {
      return sanitizeText(content).content;
    }
  }
  return sanitizeText(content).content;
}
