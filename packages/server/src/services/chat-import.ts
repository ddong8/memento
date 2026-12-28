// Active chat archiving (MCP / API) and official export importer for ChatGPT, Claude, and Google Gemini.
import { createHash, randomUUID } from "node:crypto";

import type {
  ArchivedChatMessage,
  ChatArchiveRequest,
  ChatArchiveResponse,
  ChatImportResponse,
  ExternalChatSource,
} from "@memento/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { unzipSync } from "fflate";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import { cacheDeletePrefixes } from "../cache";
import { loadSettings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { conversationMessages, documents, machines, tools, userMemories } from "../db/pulled/schema";
import { HttpError } from "../http";
import {
  dailyDatesPrefix,
  dailyDetailPrefix,
  dashboardPrefix,
  devicesStatsPrefix,
  hybridRankPrefix,
  projectConvPrefix,
  projectsListPrefix,
  searchPrefix,
  semanticPrefix,
  toolsListPrefix,
  userBlueprintKey,
} from "./cache-keys";
import { invalidateMachineLookupCache } from "./device-cache";
import { ImportPackageError } from "./import";
import { upsertDocumentSearchIndex } from "./ingest/message-sync";
import { TOOL_DISPLAY_NAMES } from "./ingest/title-category";
import { invalidateActiveUserMemoriesCache } from "./mind-resonance/active-memories-cache";
import { invalidateUserMachineIdsCache } from "./visibility";

const _importLimits = loadSettings();
export const CHAT_IMPORT_MAX_ENTRY_BYTES = _importLimits.importMaxEntryBytes;
export const CHAT_IMPORT_MAX_TOTAL_BYTES = _importLimits.importMaxTotalBytes;
export const CHAT_IMPORT_MAX_RATIO = 200;
export const CHAT_IMPORT_MAX_CONVERSATIONS = 5_000;
const MSG_INSERT_BATCH_SIZE = 500;
const EXISTING_DOC_LOOKUP_BATCH_SIZE = 500;
const MAX_TITLE_CHARS = 200;

export const CLOUD_ARCHIVE_MACHINE_NAME = "云端与桌面对话归档";

export type VendorExportKind = "chatgpt" | "claude" | "gemini";

export interface ParsedExternalChat {
  externalId?: string;
  title: string;
  messages: ArchivedChatMessage[];
  happenedAt?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ParsedExternalExport {
  vendor: VendorExportKind;
  detectedSource: ExternalChatSource;
  toolId: string;
  chats: ParsedExternalChat[];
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

function cloudArchiveCollectorHash(userId: string): string {
  return createHash("sha256").update(`memento-cloud-archive:${userId}`, "utf8").digest("hex");
}

function cleanText(raw: string): string {
  return raw.replaceAll("\u0000", "").replace(/\r\n?/g, "\n").trim();
}

function parseIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function unixSecondsToIso(raw: unknown): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normalizeRole(raw: unknown): "user" | "assistant" | "system" | null {
  if (typeof raw !== "string") return null;
  const low = raw.trim().toLowerCase();
  if (low === "user" || low === "human") return "user";
  if (low === "assistant" || low === "model" || low === "gemini" || low === "ai") return "assistant";
  if (low === "system") return "system";
  return null;
}

function buildExternalKey(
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

function deriveFallbackTitle(messages: ArchivedChatMessage[], fallback: string): string {
  const first = messages.find((m) => m.role === "user") ?? messages[0];
  if (!first) return fallback;
  const line = first.content.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!line) return fallback;
  return line.slice(0, 80);
}

function sanitizeTitle(raw: string | null | undefined, fallback: string): string {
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
      // Unclosed block tag: drop remainder safely without backtracking
      break;
    }
    cursor = end + closeToken.length;
  }
  return parts.join("");
}

export function htmlToReadableText(rawHtml: string): string {
  if (!rawHtml) return "";
  let s = stripTagBlocksLinear(stripTagBlocksLinear(rawHtml, "script"), "style");
  // Convert structural tags to clean line breaks/lists (bounded quantifiers prevent ReDoS)
  s = s.replace(/<br\s{0,10}\/?\s{0,10}>/gi, "\n");
  s = s.replace(/<li(?:\s[^<>]{0,400})?>/gi, "\n- ");
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6]|pre|blockquote|section|article|ul|ol)>/gi, "\n");
  s = s.replace(/<(?:p|div|h[1-6]|pre|blockquote|tr)(?:\s[^<>]{0,400})?>/gi, "\n");
  // Strip remaining HTML tags in linear scan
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
      // Malformed unclosed '<': keep literal text and resume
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

const GEMINI_PROMPT_PREFIX_RE = /^(?:Prompted|Asked(?:\s+Gemini)?|已提问|向\s*Gemini\s*提问)\s*[：:]?\s*/i;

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

  // Chinese Google Takeout format: "2026年4月12日 16:30:00 CST" or "2026年4月12日 下午4:30:00 GMT+8"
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

  // English / ISO formats: normalize trailing timezone token like "CST" / "PDT" / "GMT+8"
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

// ============================================================================
// Vendor Parsers: ChatGPT, Claude, Google Gemini (JSON & Takeout HTML)
// ============================================================================

function extractChatGptMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return typeof content === "string" ? cleanText(content) : "";
  }
  const c = content as Record<string, unknown>;
  const pieces: string[] = [];
  if (Array.isArray(c.parts)) {
    for (const part of c.parts) {
      if (typeof part === "string") {
        const t = cleanText(part);
        if (t) pieces.push(t);
      } else if (part && typeof part === "object" && !Array.isArray(part)) {
        const rec = part as Record<string, unknown>;
        const txt = typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
        const t = cleanText(txt);
        if (t) pieces.push(t);
      }
    }
  }
  if (!pieces.length && typeof c.text === "string") {
    const t = cleanText(c.text);
    if (t) pieces.push(t);
  }
  if (!pieces.length && typeof c.result === "string") {
    const t = cleanText(c.result);
    if (t) pieces.push(t);
  }
  return pieces.join("\n").trim();
}

function isChatGptConversationObject(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return Boolean(rec.mapping && typeof rec.mapping === "object" && !Array.isArray(rec.mapping));
}

export function parseChatGptExport(data: unknown): ParsedExternalChat[] {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).conversations)
      ? ((data as Record<string, unknown>).conversations as unknown[])
      : [];

  const chats: ParsedExternalChat[] = [];
  for (const item of list) {
    if (!isChatGptConversationObject(item)) continue;
    const mapping = item.mapping as Record<string, unknown>;
    const currentNode = typeof item.current_node === "string" ? item.current_node : null;

    const orderedNodes: Record<string, unknown>[] = [];
    if (currentNode && mapping[currentNode] && typeof mapping[currentNode] === "object") {
      const visited = new Set<string>();
      const maxSteps = Object.keys(mapping).length + 1;
      let cursor: string | null = currentNode;
      while (cursor && !visited.has(cursor) && visited.size < maxSteps) {
        visited.add(cursor);
        const node = mapping[cursor];
        if (!node || typeof node !== "object" || Array.isArray(node)) break;
        const nodeRec = node as Record<string, unknown>;
        orderedNodes.push(nodeRec);
        cursor = typeof nodeRec.parent === "string" ? nodeRec.parent : null;
      }
      orderedNodes.reverse();
    }

    const extractNodes = (nodes: Record<string, unknown>[]): ArchivedChatMessage[] => {
      const out: ArchivedChatMessage[] = [];
      for (const node of nodes) {
        const rawMsg = node.message;
        if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
        const msg = rawMsg as Record<string, unknown>;
        const meta = msg.metadata && typeof msg.metadata === "object" && !Array.isArray(msg.metadata)
          ? (msg.metadata as Record<string, unknown>)
          : null;
        if (meta?.is_visually_hidden_from_conversation === true) continue;
        const author = msg.author && typeof msg.author === "object" && !Array.isArray(msg.author)
          ? (msg.author as Record<string, unknown>)
          : null;
        const role = normalizeRole(author?.role);
        if (!role) continue;
        const text = extractChatGptMessageText(msg);
        if (!text) continue;
        const ts = unixSecondsToIso(msg.create_time) ?? unixSecondsToIso(msg.update_time) ?? undefined;
        out.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
      }
      return out;
    };

    let messages = extractNodes(orderedNodes);
    if (!messages.length) {
      // Fallback: chronological ordering by message.create_time when current_node is missing or empty
      const fallbackNodes: Array<{ node: Record<string, unknown>; createTime: number; index: number }> = [];
      let idx = 0;
      for (const val of Object.values(mapping)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const nodeRec = val as Record<string, unknown>;
        const rawMsg = nodeRec.message;
        const ct =
          rawMsg && typeof rawMsg === "object" && !Array.isArray(rawMsg) && typeof (rawMsg as Record<string, unknown>).create_time === "number"
            ? ((rawMsg as Record<string, unknown>).create_time as number)
            : Number.POSITIVE_INFINITY;
        fallbackNodes.push({ node: nodeRec, createTime: ct, index: idx++ });
      }
      fallbackNodes.sort((a, b) => (a.createTime !== b.createTime ? a.createTime - b.createTime : a.index - b.index));
      messages = extractNodes(fallbackNodes.map((f) => f.node));
    }

    if (!messages.length) continue;
    const externalId =
      typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : typeof item.conversation_id === "string" && item.conversation_id.trim()
          ? item.conversation_id.trim()
          : undefined;
    const createdAt = unixSecondsToIso(item.create_time) ?? messages[0]?.timestamp;
    const happenedAt =
      unixSecondsToIso(item.update_time) ??
      messages[messages.length - 1]?.timestamp ??
      createdAt;
    const title = sanitizeTitle(typeof item.title === "string" ? item.title : null, deriveFallbackTitle(messages, "ChatGPT 对话"));
    chats.push({
      externalId,
      title,
      messages,
      createdAt,
      happenedAt,
    });
  }
  return chats;
}

function isClaudeConversationObject(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return Array.isArray(rec.chat_messages);
}

function extractClaudeMessageText(msg: Record<string, unknown>): string {
  const blocks: string[] = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (typeof block === "string") {
        const t = cleanText(block);
        if (t) blocks.push(t);
      } else if (block && typeof block === "object" && !Array.isArray(block)) {
        const rec = block as Record<string, unknown>;
        const bType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
        if (!bType || bType === "text") {
          const t = typeof rec.text === "string" ? cleanText(rec.text) : "";
          if (t) blocks.push(t);
        }
      }
    }
  }
  if (blocks.length) return blocks.join("\n\n");
  if (typeof msg.text === "string") return cleanText(msg.text);
  return "";
}

export function parseClaudeExport(data: unknown): ParsedExternalChat[] {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).conversations)
      ? ((data as Record<string, unknown>).conversations as unknown[])
      : [];

  const chats: ParsedExternalChat[] = [];
  for (const item of list) {
    if (!isClaudeConversationObject(item)) continue;
    const rawMsgs = item.chat_messages as unknown[];
    const messages: ArchivedChatMessage[] = [];
    for (const entry of rawMsgs) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const msg = entry as Record<string, unknown>;
      const role = normalizeRole(msg.sender ?? msg.role);
      if (!role) continue;
      const text = extractClaudeMessageText(msg);
      if (!text) continue;
      const ts = parseIsoOrNull(msg.created_at) ?? parseIsoOrNull(msg.updated_at) ?? undefined;
      messages.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
    }
    if (!messages.length) continue;
    const externalId =
      typeof item.uuid === "string" && item.uuid.trim()
        ? item.uuid.trim()
        : typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : undefined;
    const createdAt = parseIsoOrNull(item.created_at) ?? messages[0]?.timestamp;
    const happenedAt =
      parseIsoOrNull(item.updated_at) ??
      messages[messages.length - 1]?.timestamp ??
      createdAt;
    const rawTitle = typeof item.name === "string" ? item.name : typeof item.title === "string" ? item.title : null;
    const title = sanitizeTitle(rawTitle, deriveFallbackTitle(messages, "Claude 对话"));
    chats.push({
      externalId,
      title,
      messages,
      createdAt,
      happenedAt,
    });
  }
  return chats;
}

function isGeminiTakeoutActivityEntry(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if (typeof rec.title !== "string") return false;
  const hasSafeHtml = Array.isArray(rec.safeHtmlItem);
  const hasSubtitles = Array.isArray(rec.subtitles);
  const hasTime = typeof rec.time === "string";
  const header = typeof rec.header === "string" ? rec.header.toLowerCase() : "";
  const products = Array.isArray(rec.products) ? rec.products.map(String).join(" ").toLowerCase() : "";
  const matchesGeminiBrand = header.includes("gemini") || products.includes("gemini") || header.includes("bard") || products.includes("bard");
  const matchesPromptPrefix = GEMINI_PROMPT_PREFIX_RE.test(rec.title.trim());
  if (!matchesGeminiBrand && !matchesPromptPrefix) return false;
  return Boolean(hasTime && (hasSafeHtml || hasSubtitles || matchesPromptPrefix));
}

export function parseGeminiTakeoutJson(data: unknown): ParsedExternalChat[] {
  if (!Array.isArray(data)) return [];
  const chats: ParsedExternalChat[] = [];
  for (const item of data) {
    if (!isGeminiTakeoutActivityEntry(item)) continue;
    const rawTitle = cleanText(String(item.title ?? ""));
    const header = typeof item.header === "string" ? cleanText(item.header) : "";
    const matchedPrefix = GEMINI_PROMPT_PREFIX_RE.test(rawTitle);
    const prompt = cleanText(rawTitle.replace(GEMINI_PROMPT_PREFIX_RE, ""));

    const responseParts: string[] = [];
    if (Array.isArray(item.safeHtmlItem)) {
      for (const h of item.safeHtmlItem) {
        if (h && typeof h === "object" && !Array.isArray(h)) {
          const html = (h as Record<string, unknown>).html;
          if (typeof html === "string") {
            const text = htmlToReadableText(html);
            if (text) responseParts.push(text);
          }
        }
      }
    }
    if (!responseParts.length && Array.isArray(item.subtitles)) {
      for (const sub of item.subtitles) {
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          const name = (sub as Record<string, unknown>).name;
          if (typeof name === "string") {
            const text = htmlToReadableText(name);
            if (text && text.toLowerCase() !== header.toLowerCase()) {
              responseParts.push(text);
            }
          }
        }
      }
    }

    const response = responseParts.join("\n\n").trim();
    if (!prompt && !response) continue;
    // Skip non-conversation Takeout metadata rows (e.g. "Visited Gemini") that have no prompt prefix and no response
    if (!matchedPrefix && !response) continue;

    const ts = parseIsoOrNull(item.time) ?? undefined;
    const messages: ArchivedChatMessage[] = [];
    if (prompt) messages.push({ role: "user", content: prompt, ...(ts ? { timestamp: ts } : {}) });
    if (response) messages.push({ role: "assistant", content: response, ...(ts ? { timestamp: ts } : {}) });
    if (!messages.length) continue;

    const fingerprint = createHash("sha256")
      .update(`gemini-takeout|${ts ?? ""}|${prompt.slice(0, 160)}|${response.slice(0, 160)}`, "utf8")
      .digest("hex")
      .slice(0, 32);

    chats.push({
      externalId: fingerprint,
      title: sanitizeTitle(prompt.split("\n")[0] ?? null, "Gemini 对话"),
      messages,
      createdAt: ts,
      happenedAt: ts,
    });
  }
  return chats;
}

function extractGenericMessageText(msg: Record<string, unknown>): string {
  if (typeof msg.content === "string") return cleanText(msg.content);
  if (typeof msg.text === "string") return cleanText(msg.text);
  const parts = Array.isArray(msg.parts)
    ? msg.parts
    : Array.isArray(msg.content)
      ? msg.content
      : null;
  if (parts) {
    const out: string[] = [];
    for (const p of parts) {
      if (typeof p === "string") {
        const t = cleanText(p);
        if (t) out.push(t);
      } else if (p && typeof p === "object" && !Array.isArray(p)) {
        const rec = p as Record<string, unknown>;
        const txt = typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
        const t = cleanText(txt);
        if (t) out.push(t);
      }
    }
    return out.join("\n").trim();
  }
  return "";
}

export function parseGenericGeminiJson(data: unknown): ParsedExternalChat[] {
  let rawConvs: unknown[] = [];
  if (Array.isArray(data)) {
    // Either array of conversation objects `{ messages: [...] }` or a single flat array of messages `{ role, content }`
    const hasMessageContainer = data.some(
      (item) => item && typeof item === "object" && !Array.isArray(item) && (Array.isArray((item as Record<string, unknown>).messages) || Array.isArray((item as Record<string, unknown>).turns)),
    );
    if (hasMessageContainer) {
      rawConvs = data;
    } else if (
      data.some(
        (item) => item && typeof item === "object" && !Array.isArray(item) && normalizeRole((item as Record<string, unknown>).role ?? (item as Record<string, unknown>).sender) !== null,
      )
    ) {
      rawConvs = [{ messages: data }];
    }
  } else if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.conversations)) rawConvs = rec.conversations;
    else if (Array.isArray(rec.messages) || Array.isArray(rec.turns)) rawConvs = [rec];
  }

  const chats: ParsedExternalChat[] = [];
  for (const item of rawConvs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawMsgs = Array.isArray(rec.messages) ? rec.messages : Array.isArray(rec.turns) ? rec.turns : [];
    const messages: ArchivedChatMessage[] = [];
    for (const entry of rawMsgs) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const msg = entry as Record<string, unknown>;
      const role = normalizeRole(msg.role ?? msg.sender ?? msg.author);
      if (!role) continue;
      const text = extractGenericMessageText(msg);
      if (!text) continue;
      const ts =
        parseIsoOrNull(msg.timestamp) ??
        parseIsoOrNull(msg.created_at) ??
        parseIsoOrNull(msg.time) ??
        unixSecondsToIso(msg.create_time) ??
        undefined;
      messages.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
    }
    if (!messages.length) continue;
    const externalId =
      typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.uuid === "string" && rec.uuid.trim()
          ? rec.uuid.trim()
          : undefined;
    const createdAt = parseIsoOrNull(rec.created_at) ?? unixSecondsToIso(rec.create_time) ?? messages[0]?.timestamp;
    const happenedAt =
      parseIsoOrNull(rec.updated_at) ??
      unixSecondsToIso(rec.update_time) ??
      messages[messages.length - 1]?.timestamp ??
      createdAt;
    const rawTitle = typeof rec.title === "string" ? rec.title : typeof rec.name === "string" ? rec.name : null;
    chats.push({
      externalId,
      title: sanitizeTitle(rawTitle, deriveFallbackTitle(messages, "Gemini 对话")),
      messages,
      createdAt,
      happenedAt,
    });
  }
  return chats;
}

/** Extracts top-level `<div ...class="...token...">...</div>` inner HTML chunks using an O(N) depth scanner (ReDoS-safe). */
function extractDivsByClassToken(html: string, classToken: string): string[] {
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

    // Walk nested <div> / </div> linearly to locate the matching closing tag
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

function parseTakeoutContentCellText(cellText: string): ParsedExternalChat | null {
  const lines = cellText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (!lines.length) return null;

  let ts: string | undefined;
  const lastLine = lines[lines.length - 1]!;
  const parsedLast = parseTakeoutTimestamp(lastLine);
  if (parsedLast) {
    ts = parsedLast;
    lines.pop();
  }
  if (!lines.length) return null;

  // Skip footer/caption cells like "Products: Gemini Apps"
  const firstLine = lines[0]!;
  if (/^(?:Products|产品|Why is this here|为什么会显示此内容)\s*[：:]/i.test(firstLine)) {
    return null;
  }

  const hasPromptPrefix = GEMINI_PROMPT_PREFIX_RE.test(firstLine);
  const prompt = cleanText(firstLine.replace(GEMINI_PROMPT_PREFIX_RE, ""));
  const response = cleanText(lines.slice(1).join("\n"));

  if (!prompt && !response) return null;
  if (!hasPromptPrefix && !response) return null;

  const messages: ArchivedChatMessage[] = [];
  if (prompt) messages.push({ role: "user", content: prompt, ...(ts ? { timestamp: ts } : {}) });
  if (response) messages.push({ role: "assistant", content: response, ...(ts ? { timestamp: ts } : {}) });
  if (!messages.length) return null;

  const fingerprint = createHash("sha256")
    .update(`gemini-takeout-html|${ts ?? ""}|${prompt.slice(0, 160)}|${response.slice(0, 160)}`, "utf8")
    .digest("hex")
    .slice(0, 32);

  return {
    externalId: fingerprint,
    title: sanitizeTitle(prompt.split("\n")[0] ?? null, "Gemini 对话"),
    messages,
    createdAt: ts,
    happenedAt: ts,
  };
}

export function parseGeminiTakeoutHtml(rawHtml: string): ParsedExternalChat[] {
  if (!rawHtml || !rawHtml.trim()) return [];
  const chats: ParsedExternalChat[] = [];

  const outerCells = extractDivsByClassToken(rawHtml, "outer-cell");
  if (outerCells.length) {
    for (const card of outerCells) {
      const contentCells = extractDivsByClassToken(card, "content-cell");
      const candidates = contentCells.length ? contentCells : [card];
      for (const cell of candidates) {
        const text = htmlToReadableText(cell);
        if (!text) continue;
        const parsed = parseTakeoutContentCellText(text);
        if (parsed) {
          chats.push(parsed);
          break; // Primary activity content cell extracted for this card
        }
      }
    }
    return chats;
  }

  const directCells = extractDivsByClassToken(rawHtml, "content-cell");
  for (const cell of directCells) {
    const text = htmlToReadableText(cell);
    if (!text) continue;
    const parsed = parseTakeoutContentCellText(text);
    if (parsed) chats.push(parsed);
  }
  return chats;
}

// ============================================================================
// ZIP inspection & Format Auto-Detection
// ============================================================================

function isZipNoise(name: string): boolean {
  return (
    name.endsWith("/") ||
    name.startsWith("__MACOSX/") ||
    name === ".DS_Store" ||
    name.endsWith("/.DS_Store") ||
    name === "Thumbs.db" ||
    name.endsWith("/Thumbs.db")
  );
}

function isSafeZipMemberName(name: string): boolean {
  if (!name || name !== name.trim()) return false;
  if (name.includes("\\") || name.includes("\x00")) return false;
  if (name.startsWith("/") || name.split("/").includes("..")) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  return true;
}

function isZipBytes(bytes: Uint8Array, filename?: string): boolean {
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)) {
    return true;
  }
  return Boolean(filename && filename.trim().toLowerCase().endsWith(".zip"));
}

function isRelevantExportZipMember(name: string): boolean {
  const low = name.toLowerCase();
  if (low.endsWith(".json") || low.endsWith(".html") || low.endsWith(".htm")) {
    return true;
  }
  return false;
}

function decodeUtf8(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeSourceHint(source?: string | null): VendorExportKind | "auto" {
  const key = (source ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key || key === "auto") return "auto";
  if (key === "chatgpt" || key === "openai") return "chatgpt";
  if (key === "claude" || key === "claude_desktop" || key === "claude_web") return "claude";
  if (key === "gemini" || key === "gemini_app" || key === "gemini_web" || key === "gemini_takeout") return "gemini";
  throw new ImportPackageError(`不支持的导入来源 "${source}"，支持 auto / chatgpt / claude / gemini`);
}

function vendorToSourceAndTool(vendor: VendorExportKind, rawSource?: string | null): { detectedSource: ExternalChatSource; toolId: string } {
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

function detectAndParseJsonPayload(
  data: unknown,
  hint: VendorExportKind | "auto",
  rawSource?: string | null,
): ParsedExternalExport | null {
  if (hint === "chatgpt") {
    const chats = parseChatGptExport(data);
    if (!chats.length) return null;
    return { vendor: "chatgpt", ...vendorToSourceAndTool("chatgpt", rawSource), chats, warnings: [] };
  }
  if (hint === "claude") {
    const chats = parseClaudeExport(data);
    if (!chats.length) return null;
    return { vendor: "claude", ...vendorToSourceAndTool("claude", rawSource), chats, warnings: [] };
  }
  if (hint === "gemini") {
    const takeout = parseGeminiTakeoutJson(data);
    if (takeout.length) {
      return { vendor: "gemini", ...vendorToSourceAndTool("gemini", rawSource), chats: takeout, warnings: [] };
    }
    const generic = parseGenericGeminiJson(data);
    if (generic.length) {
      return { vendor: "gemini", ...vendorToSourceAndTool("gemini", rawSource), chats: generic, warnings: [] };
    }
    return null;
  }

  // Auto-detect order: ChatGPT -> Claude -> Gemini Takeout -> Generic Gemini
  const chatgptChats = parseChatGptExport(data);
  if (chatgptChats.length) {
    return { vendor: "chatgpt", ...vendorToSourceAndTool("chatgpt", rawSource), chats: chatgptChats, warnings: [] };
  }
  const claudeChats = parseClaudeExport(data);
  if (claudeChats.length) {
    return { vendor: "claude", ...vendorToSourceAndTool("claude", rawSource), chats: claudeChats, warnings: [] };
  }
  const geminiTakeout = parseGeminiTakeoutJson(data);
  if (geminiTakeout.length) {
    return { vendor: "gemini", ...vendorToSourceAndTool("gemini", rawSource), chats: geminiTakeout, warnings: [] };
  }
  const genericGemini = parseGenericGeminiJson(data);
  if (genericGemini.length) {
    return { vendor: "gemini", ...vendorToSourceAndTool("gemini", rawSource), chats: genericGemini, warnings: [] };
  }
  return null;
}

const SKIPPED_EXPORT_JSON_NAMES = new Set([
  "user.json",
  "users.json",
  "projects.json",
  "message_feedback.json",
  "shared_conversations.json",
  "model_comparisons.json",
  "archive_browser.json",
]);

function rankZipCandidate(name: string): number {
  const low = name.toLowerCase();
  const base = low.split("/").pop() ?? low;
  if (base === "conversations.json" || /^conversations-\d+\.json$/.test(base)) return 0;
  if (low.includes("gemini") && (base === "myactivity.json" || base === "我的活动记录.json")) return 1;
  if (base === "myactivity.json" || base === "我的活动记录.json") return 2;
  if (low.includes("gemini") && (base === "myactivity.html" || base === "我的活动记录.html")) return 3;
  if (base === "myactivity.html" || base === "我的活动记录.html") return 4;
  if (low.endsWith(".json")) return 5;
  return 6;
}

export function parseExternalChatExportBytes(
  bytes: Uint8Array,
  opts?: { filename?: string; source?: string },
): ParsedExternalExport {
  if (!bytes || bytes.byteLength === 0) {
    throw new ImportPackageError("上传的文件为空 / Uploaded file is empty");
  }
  const hint = normalizeSourceHint(opts?.source);
  const filename = opts?.filename?.trim() ?? "";

  if (isZipBytes(bytes, filename)) {
    let totalDeclared = 0;
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes, {
        filter(file) {
          if (isZipNoise(file.name)) return false;
          if (!isSafeZipMemberName(file.name)) {
            throw new ImportPackageError(`不安全的压缩包路径 / unsafe zip member name: ${file.name}`);
          }
          if (file.originalSize > CHAT_IMPORT_MAX_ENTRY_BYTES) {
            throw new ImportPackageError(
              `${file.name}: 解压大小 ${file.originalSize} 超过单文件上限 ${CHAT_IMPORT_MAX_ENTRY_BYTES} / uncompressed size exceeds entry cap`,
            );
          }
          if (file.size > 0 && file.originalSize / file.size > CHAT_IMPORT_MAX_RATIO) {
            throw new ImportPackageError(`${file.name}: 压缩率异常，已拦截（防止 zip 炸弹） / compression ratio exceeds cap (zip-bomb defense)`);
          }
          totalDeclared += file.originalSize;
          if (totalDeclared > CHAT_IMPORT_MAX_TOTAL_BYTES) {
            throw new ImportPackageError(`压缩包总解压体积超过上限 ${CHAT_IMPORT_MAX_TOTAL_BYTES} / total uncompressed bytes exceed cap`);
          }
          return isRelevantExportZipMember(file.name);
        },
      });
    } catch (e) {
      if (e instanceof ImportPackageError) throw e;
      throw new ImportPackageError(`无效的 ZIP 压缩包 / invalid zip archive: ${(e as Error).message}`);
    }

    // Verify actual decompressed byte lengths (guards against spoofed ZIP headers)
    let totalActual = 0;
    for (const [memberName, memberBytes] of Object.entries(entries)) {
      if (memberBytes.byteLength > CHAT_IMPORT_MAX_ENTRY_BYTES) {
        throw new ImportPackageError(`${memberName}: 解压后体积超限 / decompressed entry exceeds cap`);
      }
      totalActual += memberBytes.byteLength;
      if (totalActual > CHAT_IMPORT_MAX_TOTAL_BYTES) {
        throw new ImportPackageError(`解压后总体积超过上限 / total decompressed bytes exceed cap`);
      }
    }
    if (bytes.byteLength > 0 && totalActual > 1024 * 1024 && totalActual / bytes.byteLength > CHAT_IMPORT_MAX_RATIO) {
      throw new ImportPackageError("压缩率异常，已拦截（防止 zip 炸弹） / compression ratio exceeds cap (zip-bomb defense)");
    }

    const memberNames = Object.keys(entries).sort((a, b) => {
      const ra = rankZipCandidate(a);
      const rb = rankZipCandidate(b);
      return ra !== rb ? ra - rb : a.localeCompare(b);
    });

    if (entries["manifest.json"] && !memberNames.some((n) => n.toLowerCase().endsWith("conversations.json") || n.toLowerCase().includes("myactivity"))) {
      throw new ImportPackageError("检测到这是 Memento 账号备份包，请使用账号数据导入接口（/api/data/import） / Detected a Memento account backup archive; use /api/data/import instead");
    }

    // Merge multi-shard ChatGPT/Claude exports (e.g. conversations-000.json + conversations-001.json)
    let detectedVendor: VendorExportKind | null = null;
    const mergedChats: ParsedExternalChat[] = [];
    const warnings: string[] = [];

    for (const name of memberNames) {
      const low = name.toLowerCase();
      const base = low.split("/").pop() ?? low;
      if (SKIPPED_EXPORT_JSON_NAMES.has(base)) continue;
      if (base === "archive_browser.html" || base === "chat.html") continue;

      const text = decodeUtf8(entries[name]!);
      if (low.endsWith(".json")) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          warnings.push(`跳过无法解析的 JSON 文件: ${name}`);
          continue;
        }
        const effectiveHint = detectedVendor ?? hint;
        const result = detectAndParseJsonPayload(parsedJson, effectiveHint, opts?.source);
        if (result && result.chats.length) {
          detectedVendor = result.vendor;
          mergedChats.push(...result.chats);
        }
      } else if (low.endsWith(".html") || low.endsWith(".htm")) {
        if (detectedVendor && detectedVendor !== "gemini") continue;
        if (hint !== "auto" && hint !== "gemini") continue;
        // If we already extracted structured Gemini Takeout JSON, don't duplicate from companion HTML
        if (detectedVendor === "gemini" && mergedChats.length > 0) continue;
        const htmlChats = parseGeminiTakeoutHtml(text);
        if (htmlChats.length) {
          detectedVendor = "gemini";
          mergedChats.push(...htmlChats);
        }
      }
    }

    if (!detectedVendor || !mergedChats.length) {
      throw new ImportPackageError(
        "未在压缩包中识别到有效的 ChatGPT、Claude 或 Google Gemini 对话导出数据 / No valid ChatGPT, Claude, or Google Gemini conversations found in archive",
      );
    }

    return {
      vendor: detectedVendor,
      ...vendorToSourceAndTool(detectedVendor, opts?.source),
      chats: mergedChats,
      warnings,
    };
  }

  // Non-ZIP: JSON or HTML
  const text = decodeUtf8(bytes).trim();
  if (!text) {
    throw new ImportPackageError("上传的文件内容为空 / Uploaded file content is empty");
  }

  const looksHtml =
    filename.toLowerCase().endsWith(".html") ||
    filename.toLowerCase().endsWith(".htm") ||
    text.startsWith("<!DOCTYPE") ||
    text.startsWith("<!doctype") ||
    text.startsWith("<html") ||
    text.startsWith("<HTML") ||
    text.startsWith("<div");

  if (looksHtml) {
    if (hint !== "auto" && hint !== "gemini") {
      throw new ImportPackageError(
        `HTML 导出仅支持 Google Takeout Gemini（MyActivity.html），${hint} 请上传 conversations.json 或官方 ZIP 压缩包 / HTML import only supports Google Takeout Gemini`,
      );
    }
    const htmlChats = parseGeminiTakeoutHtml(text);
    if (!htmlChats.length) {
      throw new ImportPackageError("未能在 HTML 文件中解析出 Google Gemini 对话记录 / No Gemini conversations found in HTML file");
    }
    return {
      vendor: "gemini",
      ...vendorToSourceAndTool("gemini", opts?.source),
      chats: htmlChats,
      warnings: [],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (e) {
    throw new ImportPackageError(`文件不是有效的 JSON、HTML 或 ZIP 导出包 / Invalid JSON/HTML/ZIP export: ${(e as Error).message}`);
  }

  const parsed = detectAndParseJsonPayload(parsedJson, hint, opts?.source);
  if (!parsed || !parsed.chats.length) {
    throw new ImportPackageError(
      "无法识别的对话导出格式或对话内容为空，支持 ChatGPT conversations.json、Claude conversations.json、Google Takeout Gemini MyActivity.json/html / Unrecognized or empty chat export format",
    );
  }
  return parsed;
}

// ============================================================================
// Database & Cache Helpers
// ============================================================================

export async function ensureCloudArchiveMachine(db: Db, user: Pick<UserRow, "id">): Promise<string> {
  const tokenHash = cloudArchiveCollectorHash(user.id);
  const [existing] = await db
    .select({ id: machines.id })
    .from(machines)
    .where(and(eq(machines.userId, user.id), eq(machines.collectorTokenHash, tokenHash)))
    .limit(1);
  if (existing) return existing.id;

  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.insert(machines).values({
    id,
    name: CLOUD_ARCHIVE_MACHINE_NAME,
    collectorTokenHash: tokenHash,
    collectorVersion: null,
    userId: user.id,
    isArchived: true,
    archivedAt: nowIso,
  });
  invalidateUserMachineIdsCache(user.id);
  invalidateMachineLookupCache(db, id);
  return id;
}

export async function ensureToolRow(db: Db, toolId: string): Promise<void> {
  const displayName =
    TOOL_DISPLAY_NAMES[toolId] ??
    toolId.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
  await db
    .insert(tools)
    .values({
      id: toolId,
      displayName,
      totalFiles: 0,
      totalSizeBytes: 0,
      lastSyncAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: tools.id });
}

async function replaceConversationMessages(
  db: Db,
  docId: string,
  messages: ArchivedChatMessage[],
  fallbackTs: string,
  toolId: string,
  deleteExisting: boolean,
): Promise<void> {
  if (deleteExisting) {
    await db.delete(conversationMessages).where(eq(conversationMessages.documentId, docId));
  }
  if (!messages.length) return;
  for (let i = 0; i < messages.length; i += MSG_INSERT_BATCH_SIZE) {
    const slice = messages.slice(i, i + MSG_INSERT_BATCH_SIZE);
    const rows: (typeof conversationMessages.$inferInsert)[] = slice.map((m, idx) =>
      withoutNul({
        documentId: docId,
        lineNumber: i + idx + 1,
        messageType: m.role,
        role: m.role,
        content: m.content,
        metadata: { source: toolId },
        timestamp: m.timestamp ?? fallbackTs,
      }),
    );
    await db.insert(conversationMessages).values(rows);
  }
}

async function touchToolCounters(
  db: Db,
  toolId: string,
  addedFiles: number,
  addedBytes: number,
  nowIso: string,
): Promise<void> {
  const patch: Record<string, unknown> = { lastSyncAt: nowIso };
  if (addedFiles > 0) {
    patch.totalFiles = sql`coalesce(${tools.totalFiles}, 0) + ${addedFiles}`;
  }
  if (addedBytes > 0) {
    patch.totalSizeBytes = sql`coalesce(${tools.totalSizeBytes}, 0) + ${addedBytes}`;
  }
  await db.update(tools).set(patch).where(eq(tools.id, toolId));
}

async function upsertSummaryMemory(
  db: Db,
  userId: string,
  toolId: string,
  externalKey: string,
  title: string,
  summary: string,
  project: string | null,
  nowIso: string,
): Promise<boolean> {
  const category = "context";
  const rawKey = `chat_${toolId}_${externalKey}`.toLowerCase();
  const key =
    rawKey.length <= 120
      ? rawKey
      : `chat_${toolId.slice(0, 24)}_${createHash("sha256").update(rawKey, "utf8").digest("hex").slice(0, 32)}`;
  const treePath = `/${category}/${key}`;
  const content = project ? `[${title} · ${project}] ${summary}` : `[${title}] ${summary}`;
  const source = "chat_archive";

  const [existing] = await db
    .select({ id: userMemories.id })
    .from(userMemories)
    .where(and(eq(userMemories.userId, userId), eq(userMemories.category, category), eq(userMemories.key, key)))
    .limit(1);

  if (existing) {
    await db
      .update(userMemories)
      .set(
        withoutNul({
          content,
          embedding: null,
          confidence: 0.9,
          source,
          treePath,
          isFolder: false,
          status: "active",
          updatedAt: nowIso,
        }),
      )
      .where(eq(userMemories.id, existing.id));
  } else {
    await db.insert(userMemories).values(
      withoutNul({
        id: randomUUID(),
        userId,
        category,
        key,
        content,
        confidence: 0.9,
        source,
        parentId: null,
        treePath,
        isFolder: false,
        status: "active",
        recallCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );
  }
  invalidateActiveUserMemoriesCache(userId, db);
  return true;
}

async function bustChatImportCaches(redis: Redis | null, userId: string, includeMemoryCore: boolean): Promise<void> {
  const prefixes = [
    searchPrefix(userId),
    semanticPrefix(userId),
    hybridRankPrefix(userId),
    dailyDetailPrefix(userId),
    dailyDatesPrefix(userId),
    toolsListPrefix(userId),
    dashboardPrefix(userId),
    devicesStatsPrefix(userId),
    projectsListPrefix(userId),
    projectConvPrefix(userId),
    `ask_conv_list:${userId}:`,
    `memory:tiers:${userId}:`,
    `memory:resonance:${userId}:`,
    userBlueprintKey(userId),
  ];
  if (includeMemoryCore) {
    prefixes.push(
      `memory:tree:${userId}:`,
      `memory:core:${userId}:`,
      `memory:markdown:${userId}:`,
      `learning:check:${userId}:`,
    );
  }
  await cacheDeletePrefixes(redis, prefixes).catch(() => 0);
}

// ============================================================================
// Public Service APIs
// ============================================================================

export async function archiveExternalChat(
  db: Db,
  redis: Redis | null,
  user: UserRow,
  req: ChatArchiveRequest,
): Promise<ChatArchiveResponse> {
  const rawTitle = typeof req.title === "string" ? cleanText(req.title).replace(/\s+/g, " ") : "";
  if (!rawTitle) {
    throw new HttpError(422, [{ type: "string_too_short", loc: ["body", "title"], msg: "title must not be empty", input: req.title }]);
  }
  if (rawTitle.length > MAX_TITLE_CHARS) {
    throw new HttpError(422, [{ type: "string_too_long", loc: ["body", "title"], msg: `title must be at most ${MAX_TITLE_CHARS} characters`, input: req.title }]);
  }

  const summary = typeof req.summary === "string" ? cleanText(req.summary) : "";
  const project = typeof req.project === "string" && cleanText(req.project) ? cleanText(req.project).slice(0, 120) : null;

  const cleanMessages: ArchivedChatMessage[] = [];
  if (Array.isArray(req.messages)) {
    for (const m of req.messages) {
      if (!m || typeof m !== "object") continue;
      const role = normalizeRole(m.role);
      const content = typeof m.content === "string" ? cleanText(m.content) : "";
      if (!role || !content) continue;
      const ts = parseIsoOrNull(m.timestamp) ?? undefined;
      cleanMessages.push({ role, content, ...(ts ? { timestamp: ts } : {}) });
    }
  }

  if (!summary && !cleanMessages.length) {
    throw new HttpError(422, [
      {
        type: "value_error",
        loc: ["body", "messages"],
        msg: "summary or at least one non-empty message is required",
        input: req.messages ?? null,
      },
    ]);
  }

  const nowIso = new Date().toISOString();
  const toolId = normalizeExternalSourceToToolId(req.source);
  const lastMsgTs = cleanMessages.reduce<string | null>((acc, m) => (m.timestamp ? m.timestamp : acc), null);
  const happenedAtIso = parseIsoOrNull(req.happened_at) ?? lastMsgTs ?? nowIso;
  const happenedAtDay = happenedAtIso.slice(0, 10);

  const firstMsgOrSummary = cleanMessages[0]?.content ?? summary;
  const externalKey = buildExternalKey(toolId, rawTitle, happenedAtDay, firstMsgOrSummary, req.external_id);
  const relativePath = `${toolId}/${externalKey}.md`;

  const markdownContent = buildArchivedChatMarkdown({
    title: rawTitle,
    toolId,
    happenedAtIso,
    project,
    summary,
    messages: cleanMessages,
  });
  const contentHash = createHash("sha256").update(markdownContent, "utf8").digest("hex");
  const fileSizeBytes = Buffer.byteLength(markdownContent, "utf8");

  const machineId = await ensureCloudArchiveMachine(db, user);
  await ensureToolRow(db, toolId);

  const metadata: Record<string, unknown> = {
    origin: "chat_archive",
    import_source: (req.source ?? toolId).toString().trim() || toolId,
    ...(req.external_id?.trim() ? { external_id: req.external_id.trim() } : {}),
    ...(project ? { project_name: project } : {}),
  };

  const [existing] = await db
    .select({ id: documents.id, aiSummaryGeneratedAt: documents.aiSummaryGeneratedAt })
    .from(documents)
    .where(and(eq(documents.machineId, machineId), eq(documents.toolId, toolId), eq(documents.relativePath, relativePath)))
    .limit(1);

  let docId: string;
  let updated: boolean;

  if (existing) {
    docId = existing.id;
    updated = true;
    await db
      .update(documents)
      .set(
        withoutNul({
          title: rawTitle,
          content: markdownContent,
          contentHash,
          fileSizeBytes,
          aiSummary: summary || null,
          aiSummaryGeneratedAt: summary ? nowIso : existing.aiSummaryGeneratedAt,
          sourceModifiedAt: happenedAtIso,
          syncedAt: nowIso,
          updatedAt: nowIso,
          metadata,
          embeddingStatus: "pending",
          knowledgeStatus: "pending",
        }),
      )
      .where(eq(documents.id, docId));
    await replaceConversationMessages(db, docId, cleanMessages, happenedAtIso, toolId, true);
    await upsertDocumentSearchIndex(db, docId, rawTitle, markdownContent);
    await touchToolCounters(db, toolId, 0, 0, nowIso);
  } else {
    docId = randomUUID();
    updated = false;
    await db.insert(documents).values(
      withoutNul({
        id: docId,
        toolId,
        projectId: null,
        machineId,
        relativePath,
        category: "conversation",
        contentType: "markdown",
        title: rawTitle,
        content: markdownContent,
        contentHash,
        fileSizeBytes,
        metadata,
        renderedHtml: null,
        aiSummary: summary || null,
        aiSummaryGeneratedAt: summary ? nowIso : null,
        visibility: "private",
        needsReview: false,
        embeddingStatus: "pending",
        embeddingAttempts: 0,
        knowledgeStatus: "pending",
        knowledgeAttempts: 0,
        sourceModifiedAt: happenedAtIso,
        syncedAt: nowIso,
      }),
    );
    await replaceConversationMessages(db, docId, cleanMessages, happenedAtIso, toolId, false);
    await upsertDocumentSearchIndex(db, docId, rawTitle, markdownContent);
    await touchToolCounters(db, toolId, 1, fileSizeBytes, nowIso);
  }

  let memorySaved = false;
  if (summary) {
    memorySaved = await upsertSummaryMemory(db, user.id, toolId, externalKey, rawTitle, summary, project, nowIso);
  }

  await bustChatImportCaches(redis, user.id, memorySaved);

  return {
    ok: true,
    document_id: docId,
    tool_id: toolId,
    relative_path: relativePath,
    message_count: cleanMessages.length,
    updated,
    memory_saved: memorySaved,
  };
}

export async function importExternalChats(
  db: Db,
  redis: Redis | null,
  user: UserRow,
  bytes: Uint8Array,
  opts?: { filename?: string; source?: string },
): Promise<ChatImportResponse> {
  const parsed = parseExternalChatExportBytes(bytes, opts);
  const warnings = [...parsed.warnings];
  let chats = parsed.chats;
  if (chats.length > CHAT_IMPORT_MAX_CONVERSATIONS) {
    const omitted = chats.length - CHAT_IMPORT_MAX_CONVERSATIONS;
    chats = chats.slice(0, CHAT_IMPORT_MAX_CONVERSATIONS);
    warnings.push(
      `单次最多导入 ${CHAT_IMPORT_MAX_CONVERSATIONS} 条对话，已截断剩余 ${omitted} 条 / Capped at ${CHAT_IMPORT_MAX_CONVERSATIONS} conversations per upload (${omitted} omitted)`,
    );
  }

  const nowIso = new Date().toISOString();
  const toolId = parsed.toolId;
  const machineId = await ensureCloudArchiveMachine(db, user);
  await ensureToolRow(db, toolId);

  // Prepare normalized documents ahead of batched existence lookup
  interface PreparedChatDoc {
    title: string;
    relativePath: string;
    externalId?: string;
    markdownContent: string;
    contentHash: string;
    fileSizeBytes: number;
    happenedAtIso: string;
    messages: ArchivedChatMessage[];
  }

  const prepared: PreparedChatDoc[] = [];
  for (const chat of chats) {
    if (!chat.messages.length) continue;
    const happenedAtIso =
      chat.happenedAt ??
      chat.messages[chat.messages.length - 1]?.timestamp ??
      chat.createdAt ??
      nowIso;
    const happenedAtDay = happenedAtIso.slice(0, 10);
    const title = sanitizeTitle(chat.title, deriveFallbackTitle(chat.messages, `${TOOL_DISPLAY_NAMES[toolId] ?? toolId} 对话`));
    const externalKey = buildExternalKey(toolId, title, happenedAtDay, chat.messages[0]?.content ?? title, chat.externalId);
    const relativePath = `${toolId}/${externalKey}.md`;
    const markdownContent = buildArchivedChatMarkdown({
      title,
      toolId,
      happenedAtIso,
      messages: chat.messages,
    });
    const contentHash = createHash("sha256").update(markdownContent, "utf8").digest("hex");
    const fileSizeBytes = Buffer.byteLength(markdownContent, "utf8");
    prepared.push({
      title,
      relativePath,
      externalId: chat.externalId,
      markdownContent,
      contentHash,
      fileSizeBytes,
      happenedAtIso,
      messages: chat.messages,
    });
  }

  // Batched lookup of existing docs for idempotent deduplication
  const existingByPath = new Map<string, { id: string; contentHash: string }>();
  const uniquePaths = [...new Set(prepared.map((p) => p.relativePath))];
  for (let i = 0; i < uniquePaths.length; i += EXISTING_DOC_LOOKUP_BATCH_SIZE) {
    const chunk = uniquePaths.slice(i, i + EXISTING_DOC_LOOKUP_BATCH_SIZE);
    const rows = await db
      .select({ id: documents.id, relativePath: documents.relativePath, contentHash: documents.contentHash })
      .from(documents)
      .where(and(eq(documents.machineId, machineId), eq(documents.toolId, toolId), inArray(documents.relativePath, chunk)));
    for (const r of rows) {
      existingByPath.set(r.relativePath, { id: r.id, contentHash: r.contentHash });
    }
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let totalMessages = 0;
  let addedBytes = 0;

  for (const item of prepared) {
    const existing = existingByPath.get(item.relativePath);
    if (existing && existing.contentHash === item.contentHash) {
      skipped++;
      continue;
    }

    const metadata: Record<string, unknown> = {
      origin: "chat_export_import",
      import_source: parsed.detectedSource,
      vendor_format: parsed.vendor,
      ...(item.externalId ? { external_id: item.externalId } : {}),
    };

    if (existing) {
      await db
        .update(documents)
        .set(
          withoutNul({
            title: item.title,
            content: item.markdownContent,
            contentHash: item.contentHash,
            fileSizeBytes: item.fileSizeBytes,
            sourceModifiedAt: item.happenedAtIso,
            syncedAt: nowIso,
            updatedAt: nowIso,
            metadata,
            embeddingStatus: "pending",
            knowledgeStatus: "pending",
          }),
        )
        .where(eq(documents.id, existing.id));
      await replaceConversationMessages(db, existing.id, item.messages, item.happenedAtIso, toolId, true);
      await upsertDocumentSearchIndex(db, existing.id, item.title, item.markdownContent);
      existingByPath.set(item.relativePath, { id: existing.id, contentHash: item.contentHash });
      updated++;
      totalMessages += item.messages.length;
    } else {
      const docId = randomUUID();
      await db.insert(documents).values(
        withoutNul({
          id: docId,
          toolId,
          projectId: null,
          machineId,
          relativePath: item.relativePath,
          category: "conversation",
          contentType: "markdown",
          title: item.title,
          content: item.markdownContent,
          contentHash: item.contentHash,
          fileSizeBytes: item.fileSizeBytes,
          metadata,
          renderedHtml: null,
          aiSummary: null,
          aiSummaryGeneratedAt: null,
          visibility: "private",
          needsReview: false,
          embeddingStatus: "pending",
          embeddingAttempts: 0,
          knowledgeStatus: "pending",
          knowledgeAttempts: 0,
          sourceModifiedAt: item.happenedAtIso,
          syncedAt: nowIso,
        }),
      );
      await replaceConversationMessages(db, docId, item.messages, item.happenedAtIso, toolId, false);
      await upsertDocumentSearchIndex(db, docId, item.title, item.markdownContent);
      existingByPath.set(item.relativePath, { id: docId, contentHash: item.contentHash });
      imported++;
      totalMessages += item.messages.length;
      addedBytes += item.fileSizeBytes;
    }
  }

  if (imported > 0 || updated > 0) {
    await touchToolCounters(db, toolId, imported, addedBytes, nowIso);
    await bustChatImportCaches(redis, user.id, false);
  }

  return {
    ok: true,
    detected_source: parsed.detectedSource,
    tool_id: toolId,
    imported,
    updated,
    skipped,
    messages: totalMessages,
    warnings,
  };
}
