// Shared types, constants, source normalization, HTML sanitization, timestamps, and Markdown rendering for chat-import.
import { createHash } from "node:crypto";

import type { ArchivedChatMessage, ExternalChatSource } from "@memento/core";

import { loadSettings } from "../../config";
import { ImportPackageError } from "../import";
import { TOOL_DISPLAY_NAMES } from "../ingest/title-category";

const _importLimits = loadSettings();
export const CHAT_IMPORT_MAX_ENTRY_BYTES = _importLimits.importMaxEntryBytes;
export const CHAT_IMPORT_MAX_TOTAL_BYTES = _importLimits.importMaxTotalBytes;
export const CHAT_IMPORT_MAX_RATIO = 200;
export const CHAT_IMPORT_MAX_CONVERSATIONS = 5_000;
export const MAX_TITLE_CHARS = 200;

export const CLOUD_ARCHIVE_MACHINE_NAME = "云端与桌面对话归档";

export type VendorExportKind = "chatgpt" | "claude" | "gemini";

export type ParsedChatMessage = ArchivedChatMessage;

export interface ParsedExternalChat {
  externalId?: string;
  title: string;
  messages: ArchivedChatMessage[];
  happenedAt?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

export type NormalizedExternalChat = ParsedExternalChat;

export interface ParsedExternalExport {
  vendor: VendorExportKind;
  detectedSource: ExternalChatSource;
  toolId: string;
  chats: ParsedExternalChat[];
  conversations: ParsedExternalChat[];
  skippedAttachments: number;
  warnings: string[];
}

export interface ChatImportPreviewResponse {
  ok: true;
  detected_source: ExternalChatSource;
  tool_id: string;
  total_conversations: number;
  total_messages: number;
  skipped_attachments: number;
  sample_titles: string[];
  warnings: string[];
}

export function normalizeExternalSourceToToolId(source?: string | null): string {
  const key = (source ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "claude_desktop" || key === "claude_web" || key === "claude") return "claude_desktop";
  if (key === "gemini_app" || key === "gemini_web" || key === "gemini_takeout") return "gemini_app";
  if (key === "gemini" || key === "gemini_cli") return "gemini";
  if (key === "chatgpt" || key === "openai") return "chatgpt";
  return "external_chat";
}

export const normalizeExternalChatSource = normalizeExternalSourceToToolId;

export function normalizeSourceHint(source?: string | null): VendorExportKind | "auto" {
  const key = (source ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key || key === "auto") return "auto";
  if (key === "chatgpt" || key === "openai") return "chatgpt";
  if (key === "claude" || key === "claude_desktop" || key === "claude_web") return "claude";
  if (key === "gemini" || key === "gemini_app" || key === "gemini_web" || key === "gemini_takeout") return "gemini";
  throw new ImportPackageError(`不支持的导入来源 "${source}"，支持 auto / chatgpt / claude / gemini`);
}

export function vendorToSourceAndTool(
  vendor: VendorExportKind,
  rawSource?: string | null,
): { detectedSource: ExternalChatSource; toolId: string } {
  if (vendor === "chatgpt") {
    return { detectedSource: "chatgpt", toolId: "chatgpt" };
  }
  if (vendor === "claude") {
    const key = (rawSource ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    return {
      detectedSource: key === "claude_desktop" ? "claude_desktop" : "claude_web",
      toolId: "claude_desktop",
    };
  }
  return { detectedSource: "gemini_app", toolId: "gemini_app" };
}

export function cloudArchiveCollectorHash(userId: string): string {
  return createHash("sha256").update(`memento-cloud-archive:${userId}`, "utf8").digest("hex");
}

export function cleanText(raw: string): string {
  return raw.replaceAll("\u0000", "").replace(/\r\n?/g, "\n").trim();
}

export function decodeUtf8(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function unixSecondsToIso(raw: unknown): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export function normalizeRole(raw: unknown): "user" | "assistant" | "system" | null {
  if (typeof raw !== "string") return null;
  const low = raw.trim().toLowerCase();
  if (low === "user" || low === "human") return "user";
  if (low === "assistant" || low === "model" || low === "gemini" || low === "ai") return "assistant";
  if (low === "system") return "system";
  return null;
}

export function buildExternalKey(
  toolId: string,
  title: string,
  happenedAtDay: string,
  firstMsgOrSummary: string,
  externalId?: string | null,
): string {
  const rawId = typeof externalId === "string" ? externalId.trim() : "";
  if (rawId) {
    if (/^[a-zA-Z0-9._-]{1,80}$/.test(rawId) && !rawId.includes("..")) {
      return rawId;
    }
    return createHash("sha256").update(rawId, "utf8").digest("hex");
  }
  return createHash("sha256")
    .update(`${toolId}|${title}|${happenedAtDay}|${firstMsgOrSummary.slice(0, 200)}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function deriveFallbackTitle(messages: ArchivedChatMessage[], fallback: string): string {
  const first = messages.find((m) => m.role === "user") ?? messages[0];
  if (!first) return fallback;
  const line = first.content.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!line) return fallback;
  return line.slice(0, 80);
}

export function sanitizeTitle(raw: string | null | undefined, fallback: string): string {
  const cleaned = cleanText(String(raw ?? "")).replace(/\s+/g, " ").trim();
  const base = cleaned || fallback;
  return base.slice(0, MAX_TITLE_CHARS);
}

export function buildArchivedChatMarkdown(opts: {
  title: string;
  toolId: string;
  happenedAtIso: string;
  project?: string | null;
  summary?: string | null;
  messages: ArchivedChatMessage[];
}): string {
  const displaySource = TOOL_DISPLAY_NAMES[opts.toolId] ?? opts.toolId;
  const dateDisplay = opts.happenedAtIso.slice(0, 19).replace("T", " ") + " UTC";
  const lines: string[] = [
    `# ${opts.title}`,
    "",
    `- 来源：${displaySource}`,
    `- 日期：${dateDisplay}`,
  ];
  const project = opts.project ? cleanText(opts.project) : "";
  if (project) {
    lines.push(`- 项目：${project}`);
  }
  const summary = opts.summary ? cleanText(opts.summary) : "";
  if (summary) {
    lines.push("", "## 摘要", "", summary);
  }
  for (const msg of opts.messages) {
    const heading = msg.role === "user" ? "## 用户" : msg.role === "assistant" ? "## 助手" : "## 系统";
    lines.push("", heading, "", msg.content);
  }
  return `${lines.join("\n")}\n`;
}

// ============================================================================
// Safe HTML & Google Takeout helpers (zero external DOM, ReDoS-safe O(N))
// ============================================================================

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  emsp: " ",
  ensp: " ",
  thinsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
};

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,12}));/g, (full, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10);
      if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (named) {
      const hit = NAMED_HTML_ENTITIES[named.toLowerCase()];
      if (hit !== undefined) return hit;
    }
    return full;
  });
}

function stripTagBlocksLinear(html: string, tagName: string): string {
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let cursor = 0;
  const parts: string[] = [];
  while (cursor < html.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) {
      parts.push(html.slice(cursor));
      break;
    }
    const nextChar = lower[start + openToken.length];
    if (nextChar && nextChar !== ">" && nextChar !== " " && nextChar !== "\t" && nextChar !== "\n" && nextChar !== "\r" && nextChar !== "/") {
      parts.push(html.slice(cursor, start + openToken.length));
      cursor = start + openToken.length;
      continue;
    }
    parts.push(html.slice(cursor, start));
    const end = lower.indexOf(closeToken, start + openToken.length);
    if (end === -1) {
      break;
    }
    cursor = end + closeToken.length;
  }
  return parts.join("");
}

export function htmlToReadableText(rawHtml: string): string {
  if (!rawHtml) return "";
  let s = stripTagBlocksLinear(stripTagBlocksLinear(rawHtml, "script"), "style");
  s = s.replace(/<br\s{0,10}\/?\s{0,10}>/gi, "\n");
  s = s.replace(/<li(?:\s[^<>]{0,400})?>/gi, "\n- ");
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6]|pre|blockquote|section|article|ul|ol)>/gi, "\n");
  s = s.replace(/<(?:p|div|h[1-6]|pre|blockquote|tr)(?:\s[^<>]{0,400})?>/gi, "\n");
  const stripped: string[] = [];
  let inTag = false;
  let tagStart = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (!inTag) {
      if (ch === "<") {
        inTag = true;
        tagStart = i;
      } else {
        stripped.push(ch);
      }
    } else if (ch === ">") {
      inTag = false;
    } else if (i - tagStart > 2048) {
      stripped.push(s.slice(tagStart, i + 1));
      inTag = false;
    }
  }
  if (inTag) {
    stripped.push(s.slice(tagStart));
  }
  const decoded = decodeHtmlEntities(stripped.join(""));
  const lines = decoded
    .replaceAll("\u0000", "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim());
  const compact: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (!line) {
      blankRun++;
      if (blankRun <= 1 && compact.length > 0) compact.push("");
    } else {
      blankRun = 0;
      compact.push(line);
    }
  }
  while (compact.length > 0 && compact[compact.length - 1] === "") compact.pop();
  return compact.join("\n").trim();
}

/** Extracts top-level `<div ...class="...token...">...</div>` inner HTML chunks using an O(N) depth scanner (ReDoS-safe). */
export function extractDivsByClassToken(html: string, classToken: string): string[] {
  const lower = html.toLowerCase();
  const target = classToken.toLowerCase();
  const results: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const divStart = lower.indexOf("<div", cursor);
    if (divStart === -1) break;
    const tagEnd = lower.indexOf(">", divStart + 4);
    if (tagEnd === -1) break;
    const openTag = lower.slice(divStart, tagEnd + 1);
    const hasToken = openTag.includes(target) && new RegExp(`class\\s*=\\s*["'][^"']{0,300}\\b${target}\\b`).test(openTag);
    if (!hasToken) {
      cursor = tagEnd + 1;
      continue;
    }

    let depth = 1;
    let scan = tagEnd + 1;
    while (scan < html.length && depth > 0) {
      const nextOpen = lower.indexOf("<div", scan);
      const nextClose = lower.indexOf("</div>", scan);
      if (nextClose === -1) {
        scan = html.length;
        break;
      }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        const afterOpen = lower[nextOpen + 4];
        if (afterOpen === ">" || afterOpen === " " || afterOpen === "\t" || afterOpen === "\n" || afterOpen === "\r") {
          depth++;
        }
        scan = nextOpen + 4;
      } else {
        depth--;
        if (depth === 0) {
          results.push(html.slice(tagEnd + 1, nextClose));
          cursor = nextClose + 6;
          break;
        }
        scan = nextClose + 6;
      }
    }
    if (depth > 0) {
      results.push(html.slice(tagEnd + 1));
      break;
    }
  }
  return results;
}

export const GEMINI_PROMPT_PREFIX_RE = /^(?:Prompted|Asked(?:\s+Gemini)?|已提问|向\s*Gemini\s*提问)\s*[：:]?\s*/i;

const TZ_OFFSET_MAP: Readonly<Record<string, string>> = {
  UTC: "Z",
  GMT: "Z",
  CST: "+08:00",
  HKT: "+08:00",
  SGT: "+08:00",
  JST: "+09:00",
  KST: "+09:00",
  PST: "-08:00",
  PDT: "-07:00",
  MST: "-07:00",
  MDT: "-06:00",
  EST: "-05:00",
  EDT: "-04:00",
  CET: "+01:00",
  CEST: "+02:00",
  BST: "+01:00",
};

function normalizeGmtOffset(rawTz: string | undefined): string {
  if (!rawTz) return "Z";
  const tz = rawTz.trim().toUpperCase();
  if (TZ_OFFSET_MAP[tz]) return TZ_OFFSET_MAP[tz]!;
  const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(tz);
  if (m) {
    const sign = m[1]!;
    const hh = m[2]!.padStart(2, "0");
    const mm = (m[3] ?? "00").padStart(2, "0");
    return `${sign}${hh}:${mm}`;
  }
  return "Z";
}

export function parseTakeoutTimestamp(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!/\b20\d{2}\b/.test(trimmed) || !trimmed.includes(":")) return null;

  const cnMatch =
    /^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(上午|下午)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([A-Za-z]{2,5}|(?:GMT|UTC)[+-]\d{1,2}(?::?\d{2})?)?$/.exec(
      trimmed,
    );
  if (cnMatch) {
    const year = Number(cnMatch[1]);
    const month = String(Number(cnMatch[2])).padStart(2, "0");
    const day = String(Number(cnMatch[3])).padStart(2, "0");
    const meridiem = cnMatch[4];
    let hour = Number(cnMatch[5]);
    if (meridiem === "下午" && hour < 12) hour += 12;
    else if (meridiem === "上午" && hour === 12) hour = 0;
    const min = cnMatch[6]!;
    const sec = cnMatch[7] ?? "00";
    const offset = normalizeGmtOffset(cnMatch[8] ?? "CST");
    const isoCandidate = `${year}-${month}-${day}T${String(hour).padStart(2, "0")}:${min}:${sec}${offset}`;
    const ms = Date.parse(isoCandidate);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  const tzMatch = /\s+([A-Za-z]{2,5}|(?:GMT|UTC)[+-]\d{1,2}(?::?\d{2})?)$/.exec(trimmed);
  let candidate = trimmed;
  if (tzMatch) {
    const tzToken = tzMatch[1]!.toUpperCase();
    if (TZ_OFFSET_MAP[tzToken] || /^(?:GMT|UTC)[+-]\d/.test(tzToken)) {
      const offset = normalizeGmtOffset(tzToken);
      const base = trimmed.slice(0, tzMatch.index).trim();
      candidate = `${base} ${offset === "Z" ? "UTC" : `GMT${offset}`}`;
    }
  }
  const ms = Date.parse(candidate);
  if (Number.isFinite(ms)) {
    const year = new Date(ms).getUTCFullYear();
    if (year >= 2015 && year <= 2100) return new Date(ms).toISOString();
  }
  return null;
}
