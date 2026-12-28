// Vendor export parsers (ChatGPT, Claude, Google Gemini Takeout JSON/HTML, generic JSON) and auto-detection entry point.
import { createHash } from "node:crypto";

import type { ArchivedChatMessage } from "@memento/core";

import { ImportPackageError } from "../import";
import {
  cleanText,
  decodeUtf8,
  deriveFallbackTitle,
  extractDivsByClassToken,
  GEMINI_PROMPT_PREFIX_RE,
  htmlToReadableText,
  normalizeRole,
  normalizeSourceHint,
  parseIsoOrNull,
  parseTakeoutTimestamp,
  sanitizeTitle,
  unixSecondsToIso,
  vendorToSourceAndTool,
  type ParsedExternalChat,
  type ParsedExternalExport,
  type VendorExportKind,
} from "./types";
import {
  extractRelevantZipEntries,
  formatSkippedAttachmentsWarning,
  isZipBytes,
  SKIPPED_EXPORT_JSON_NAMES,
} from "./zip-filter";

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function asConversationArray(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data) && Array.isArray(data.conversations)) return data.conversations as unknown[];
  return [];
}

function firstNonEmptyString(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function extractPartsArrayText(parts: unknown[]): string {
  const pieces: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      const t = cleanText(part);
      if (t) pieces.push(t);
    } else if (isRecord(part)) {
      const txt = typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : "";
      const t = cleanText(txt);
      if (t) pieces.push(t);
    }
  }
  return pieces.join("\n").trim();
}

function buildTakeoutTurnChat(
  kind: "gemini-takeout" | "gemini-takeout-html",
  prompt: string,
  response: string,
  ts: string | undefined,
): ParsedExternalChat | null {
  const messages: ArchivedChatMessage[] = [];
  if (prompt) messages.push({ role: "user", content: prompt, ...(ts ? { timestamp: ts } : {}) });
  if (response) messages.push({ role: "assistant", content: response, ...(ts ? { timestamp: ts } : {}) });
  if (!messages.length) return null;

  const fingerprint = createHash("sha256")
    .update(`${kind}|${ts ?? ""}|${prompt.slice(0, 160)}|${response.slice(0, 160)}`, "utf8")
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

// ChatGPT Official Export Parser
function extractChatGptMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (!isRecord(content)) return typeof content === "string" ? cleanText(content) : "";
  if (Array.isArray(content.parts)) {
    const joined = extractPartsArrayText(content.parts);
    if (joined) return joined;
  }
  if (typeof content.text === "string") {
    const t = cleanText(content.text);
    if (t) return t;
  }
  if (typeof content.result === "string") {
    const t = cleanText(content.result);
    if (t) return t;
  }
  return "";
}

function extractChatGptNodes(nodes: Record<string, unknown>[]): ArchivedChatMessage[] {
  const out: ArchivedChatMessage[] = [];
  for (const node of nodes) {
    if (!isRecord(node.message)) continue;
    const msg = node.message;
    const meta = isRecord(msg.metadata) ? msg.metadata : null;
    if (meta?.is_visually_hidden_from_conversation === true) continue;
    const author = isRecord(msg.author) ? msg.author : null;
    const role = normalizeRole(author?.role);
    if (!role) continue;
    const text = extractChatGptMessageText(msg);
    if (!text) continue;
    const ts = unixSecondsToIso(msg.create_time) ?? unixSecondsToIso(msg.update_time) ?? undefined;
    out.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
  }
  return out;
}

export function parseChatGptExport(data: unknown): ParsedExternalChat[] {
  const chats: ParsedExternalChat[] = [];
  for (const item of asConversationArray(data)) {
    if (!isRecord(item) || !isRecord(item.mapping)) continue;
    const mapping = item.mapping;
    const currentNode = typeof item.current_node === "string" ? item.current_node : null;

    const orderedNodes: Record<string, unknown>[] = [];
    if (currentNode && isRecord(mapping[currentNode])) {
      const visited = new Set<string>();
      const maxSteps = Object.keys(mapping).length + 1;
      let cursor: string | null = currentNode;
      while (cursor && !visited.has(cursor) && visited.size < maxSteps) {
        visited.add(cursor);
        const node: unknown = mapping[cursor];
        if (!isRecord(node)) break;
        orderedNodes.push(node);
        cursor = typeof node.parent === "string" ? node.parent : null;
      }
      orderedNodes.reverse();
    }

    let messages = extractChatGptNodes(orderedNodes);
    if (!messages.length) {
      const fallbackNodes: Array<{ node: Record<string, unknown>; createTime: number; index: number }> = [];
      let idx = 0;
      for (const val of Object.values(mapping)) {
        if (!isRecord(val)) continue;
        const ct = isRecord(val.message) && typeof val.message.create_time === "number"
          ? val.message.create_time
          : Number.POSITIVE_INFINITY;
        fallbackNodes.push({ node: val, createTime: ct, index: idx++ });
      }
      fallbackNodes.sort((a, b) => (a.createTime !== b.createTime ? a.createTime - b.createTime : a.index - b.index));
      messages = extractChatGptNodes(fallbackNodes.map((f) => f.node));
    }

    if (!messages.length) continue;
    const externalId = firstNonEmptyString(item.id, item.conversation_id);
    const createdAt = unixSecondsToIso(item.create_time) ?? messages[0]?.timestamp;
    const happenedAt = unixSecondsToIso(item.update_time) ?? messages[messages.length - 1]?.timestamp ?? createdAt;
    const title = sanitizeTitle(typeof item.title === "string" ? item.title : null, deriveFallbackTitle(messages, "ChatGPT 对话"));
    chats.push({ externalId, title, messages, createdAt, happenedAt });
  }
  return chats;
}

// Claude Official Export Parser
function extractClaudeMessageText(msg: Record<string, unknown>): string {
  const blocks: string[] = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (typeof block === "string") {
        const t = cleanText(block);
        if (t) blocks.push(t);
      } else if (isRecord(block)) {
        const bType = typeof block.type === "string" ? block.type.trim().toLowerCase() : "";
        if (!bType || bType === "text") {
          const t = typeof block.text === "string" ? cleanText(block.text) : "";
          if (t) blocks.push(t);
        }
      }
    }
  }
  if (blocks.length) return blocks.join("\n\n");
  return typeof msg.text === "string" ? cleanText(msg.text) : "";
}

export function parseClaudeExport(data: unknown): ParsedExternalChat[] {
  const chats: ParsedExternalChat[] = [];
  for (const item of asConversationArray(data)) {
    if (!isRecord(item) || !Array.isArray(item.chat_messages)) continue;
    const messages: ArchivedChatMessage[] = [];
    for (const entry of item.chat_messages) {
      if (!isRecord(entry)) continue;
      const role = normalizeRole(entry.sender ?? entry.role);
      if (!role) continue;
      const text = extractClaudeMessageText(entry);
      if (!text) continue;
      const ts = parseIsoOrNull(entry.created_at) ?? parseIsoOrNull(entry.updated_at) ?? undefined;
      messages.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
    }
    if (!messages.length) continue;
    const externalId = firstNonEmptyString(item.uuid, item.id);
    const createdAt = parseIsoOrNull(item.created_at) ?? messages[0]?.timestamp;
    const happenedAt = parseIsoOrNull(item.updated_at) ?? messages[messages.length - 1]?.timestamp ?? createdAt;
    const rawTitle = typeof item.name === "string" ? item.name : typeof item.title === "string" ? item.title : null;
    chats.push({ externalId, title: sanitizeTitle(rawTitle, deriveFallbackTitle(messages, "Claude 对话")), messages, createdAt, happenedAt });
  }
  return chats;
}

// Google Gemini Export Parsers (Takeout JSON, Generic JSON, Takeout HTML)
function isGeminiTakeoutActivityEntry(item: unknown): item is Record<string, unknown> {
  if (!isRecord(item) || typeof item.title !== "string" || typeof item.time !== "string") return false;
  const header = typeof item.header === "string" ? item.header.toLowerCase() : "";
  const products = Array.isArray(item.products) ? item.products.map(String).join(" ").toLowerCase() : "";
  const matchesGeminiBrand =
    header.includes("gemini") || products.includes("gemini") || header.includes("bard") || products.includes("bard");
  const matchesPromptPrefix = GEMINI_PROMPT_PREFIX_RE.test(item.title.trim());
  if (!matchesGeminiBrand && !matchesPromptPrefix) return false;
  return Boolean(Array.isArray(item.safeHtmlItem) || Array.isArray(item.subtitles) || matchesPromptPrefix);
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
        if (isRecord(h) && typeof h.html === "string") {
          const text = htmlToReadableText(h.html);
          if (text) responseParts.push(text);
        }
      }
    }
    if (!responseParts.length && Array.isArray(item.subtitles)) {
      for (const sub of item.subtitles) {
        if (isRecord(sub) && typeof sub.name === "string") {
          const text = htmlToReadableText(sub.name);
          if (text && text.toLowerCase() !== header.toLowerCase()) responseParts.push(text);
        }
      }
    }

    const response = responseParts.join("\n\n").trim();
    if ((!prompt && !response) || (!matchedPrefix && !response)) continue;
    const chat = buildTakeoutTurnChat("gemini-takeout", prompt, response, parseIsoOrNull(item.time) ?? undefined);
    if (chat) chats.push(chat);
  }
  return chats;
}

function extractGenericMessageText(msg: Record<string, unknown>): string {
  if (typeof msg.content === "string") return cleanText(msg.content);
  if (typeof msg.text === "string") return cleanText(msg.text);
  const parts = Array.isArray(msg.parts) ? msg.parts : Array.isArray(msg.content) ? msg.content : null;
  return parts ? extractPartsArrayText(parts) : "";
}

export function parseGenericGeminiJson(data: unknown): ParsedExternalChat[] {
  let rawConvs: unknown[] = [];
  if (Array.isArray(data)) {
    const hasContainer = data.some((it) => isRecord(it) && (Array.isArray(it.messages) || Array.isArray(it.turns)));
    if (hasContainer) {
      rawConvs = data;
    } else if (data.some((it) => isRecord(it) && normalizeRole(it.role ?? it.sender) !== null)) {
      rawConvs = [{ messages: data }];
    }
  } else if (isRecord(data)) {
    if (Array.isArray(data.conversations)) rawConvs = data.conversations;
    else if (Array.isArray(data.messages) || Array.isArray(data.turns)) rawConvs = [data];
  }

  const chats: ParsedExternalChat[] = [];
  for (const item of rawConvs) {
    if (!isRecord(item)) continue;
    const rawMsgs = Array.isArray(item.messages) ? item.messages : Array.isArray(item.turns) ? item.turns : [];
    const messages: ArchivedChatMessage[] = [];
    for (const entry of rawMsgs) {
      if (!isRecord(entry)) continue;
      const role = normalizeRole(entry.role ?? entry.sender ?? entry.author);
      if (!role) continue;
      const text = extractGenericMessageText(entry);
      if (!text) continue;
      const ts =
        parseIsoOrNull(entry.timestamp) ??
        parseIsoOrNull(entry.created_at) ??
        parseIsoOrNull(entry.time) ??
        unixSecondsToIso(entry.create_time) ??
        undefined;
      messages.push({ role, content: text, ...(ts ? { timestamp: ts } : {}) });
    }
    if (!messages.length) continue;
    const externalId = firstNonEmptyString(item.id, item.uuid);
    const createdAt = parseIsoOrNull(item.created_at) ?? unixSecondsToIso(item.create_time) ?? messages[0]?.timestamp;
    const happenedAt =
      parseIsoOrNull(item.updated_at) ?? unixSecondsToIso(item.update_time) ?? messages[messages.length - 1]?.timestamp ?? createdAt;
    const rawTitle = typeof item.title === "string" ? item.title : typeof item.name === "string" ? item.name : null;
    chats.push({ externalId, title: sanitizeTitle(rawTitle, deriveFallbackTitle(messages, "Gemini 对话")), messages, createdAt, happenedAt });
  }
  return chats;
}

function parseTakeoutContentCellText(cellText: string): ParsedExternalChat | null {
  const lines = cellText.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (!lines.length) return null;

  let ts: string | undefined;
  const parsedLast = parseTakeoutTimestamp(lines[lines.length - 1]!);
  if (parsedLast) {
    ts = parsedLast;
    lines.pop();
  }
  if (!lines.length) return null;

  const firstLine = lines[0]!;
  if (/^(?:Products|产品|Why is this here|为什么会显示此内容)\s*[：:]/i.test(firstLine)) return null;

  const hasPromptPrefix = GEMINI_PROMPT_PREFIX_RE.test(firstLine);
  const prompt = cleanText(firstLine.replace(GEMINI_PROMPT_PREFIX_RE, ""));
  const response = cleanText(lines.slice(1).join("\n"));
  if ((!prompt && !response) || (!hasPromptPrefix && !response)) return null;

  return buildTakeoutTurnChat("gemini-takeout-html", prompt, response, ts);
}

export function parseGeminiTakeoutHtml(rawHtml: string): ParsedExternalChat[] {
  if (!rawHtml || !rawHtml.trim()) return [];
  const chats: ParsedExternalChat[] = [];

  const outerCells = extractDivsByClassToken(rawHtml, "outer-cell");
  if (outerCells.length) {
    for (const card of outerCells) {
      const contentCells = extractDivsByClassToken(card, "content-cell");
      for (const cell of contentCells.length ? contentCells : [card]) {
        const text = htmlToReadableText(cell);
        if (!text) continue;
        const parsed = parseTakeoutContentCellText(text);
        if (parsed) {
          chats.push(parsed);
          break;
        }
      }
    }
    return chats;
  }

  for (const cell of extractDivsByClassToken(rawHtml, "content-cell")) {
    const text = htmlToReadableText(cell);
    if (!text) continue;
    const parsed = parseTakeoutContentCellText(text);
    if (parsed) chats.push(parsed);
  }
  return chats;
}

// Auto-Detection & Package Entry Point
function buildParsedResult(
  vendor: VendorExportKind,
  chats: ParsedExternalChat[],
  rawSource: string | null | undefined,
  skippedAttachments: number,
  warnings: string[],
): ParsedExternalExport {
  return {
    vendor,
    ...vendorToSourceAndTool(vendor, rawSource),
    chats,
    conversations: chats,
    skippedAttachments,
    warnings,
  };
}

function detectAndParseJsonPayload(
  data: unknown,
  hint: VendorExportKind | "auto",
  rawSource?: string | null,
): ParsedExternalExport | null {
  const tryVendor = (vendor: VendorExportKind): ParsedExternalExport | null => {
    const chats =
      vendor === "chatgpt"
        ? parseChatGptExport(data)
        : vendor === "claude"
          ? parseClaudeExport(data)
          : (() => {
              const takeout = parseGeminiTakeoutJson(data);
              return takeout.length ? takeout : parseGenericGeminiJson(data);
            })();
    return chats.length ? buildParsedResult(vendor, chats, rawSource, 0, []) : null;
  };
  if (hint !== "auto") return tryVendor(hint);
  return tryVendor("chatgpt") ?? tryVendor("claude") ?? tryVendor("gemini");
}

export function parseExternalChatPackage(
  bytes: Uint8Array,
  opts?: { filename?: string; source?: string },
): ParsedExternalExport {
  if (!bytes || bytes.byteLength === 0) {
    throw new ImportPackageError("上传的文件为空 / Uploaded file is empty");
  }
  const hint = normalizeSourceHint(opts?.source);
  const filename = opts?.filename?.trim() ?? "";

  if (isZipBytes(bytes, filename)) {
    const { entries, skippedAttachments, orderedNames } = extractRelevantZipEntries(bytes);
    if (
      entries["manifest.json"] &&
      !orderedNames.some((n) => n.toLowerCase().endsWith("conversations.json") || n.toLowerCase().includes("myactivity"))
    ) {
      throw new ImportPackageError(
        "检测到这是 Memento 账号备份包，请使用账号数据导入接口（/api/data/import） / Detected a Memento account backup archive; use /api/data/import instead",
      );
    }

    let detectedVendor: VendorExportKind | null = null;
    const mergedChats: ParsedExternalChat[] = [];
    const warnings: string[] = skippedAttachments > 0 ? [formatSkippedAttachmentsWarning(skippedAttachments)] : [];

    for (const name of orderedNames) {
      const low = name.toLowerCase();
      const base = low.split("/").pop() ?? low;
      if (SKIPPED_EXPORT_JSON_NAMES.has(base) || base === "archive_browser.html" || base === "chat.html") continue;

      const text = decodeUtf8(entries[name]!);
      if (low.endsWith(".json")) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          warnings.push(`跳过无法解析的 JSON 文件: ${name}`);
          continue;
        }
        const result = detectAndParseJsonPayload(parsedJson, detectedVendor ?? hint, opts?.source);
        if (result && result.chats.length) {
          detectedVendor = result.vendor;
          mergedChats.push(...result.chats);
        }
      } else if (low.endsWith(".html") || low.endsWith(".htm")) {
        if ((detectedVendor && detectedVendor !== "gemini") || (hint !== "auto" && hint !== "gemini")) continue;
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
    return buildParsedResult(detectedVendor, mergedChats, opts?.source, skippedAttachments, warnings);
  }

  const text = decodeUtf8(bytes).trim();
  if (!text) throw new ImportPackageError("上传的文件内容为空 / Uploaded file content is empty");

  const looksHtml =
    filename.toLowerCase().endsWith(".html") ||
    filename.toLowerCase().endsWith(".htm") ||
    /^(?:<!doctype|<html|<div)/i.test(text);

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
    return buildParsedResult("gemini", htmlChats, opts?.source, 0, []);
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

export const parseExternalChatExportBytes = parseExternalChatPackage;
