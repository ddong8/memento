// Tests for Workstream 3A & Workstream 2: Active Chat Archive API + Official Chat Export Importer (ChatGPT / Claude / Google Gemini)
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests, clearTokenVersionCacheForTests, type UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetLocalForTests as resetRateLimitForTests } from "../src/rate-limit";
import {
  archiveExternalChat,
  buildArchivedChatMarkdown,
  CHAT_IMPORT_MAX_CONVERSATIONS,
  CLOUD_ARCHIVE_MACHINE_NAME,
  decodeHtmlEntities,
  extractRelevantZipEntries,
  htmlToReadableText,
  importExternalChats,
  normalizeExternalSourceToToolId,
  parseChatGptExport,
  parseClaudeExport,
  parseExternalChatExportBytes,
  parseExternalChatPackage,
  parseGeminiTakeoutHtml,
  parseGeminiTakeoutJson,
  parseGenericGeminiJson,
  parseTakeoutTimestamp,
  previewExternalChats,
} from "../src/services/chat-import";
import { clearMachineLookupCacheForTests } from "../src/services/device-cache";
import { ImportPackageError } from "../src/services/import";
import { TOOL_DISPLAY_NAMES } from "../src/services/ingest/title-category";
import { clearUserMachineIdsCacheForTests } from "../src/services/visibility";

const SECRET = "chat-import-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const COLLECTOR_TOKEN = "chat-import-collector-tok-001";

const pgDialect = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  try {
    return pgDialect.sqlToQuery(expr as SQL);
  } catch {
    return { sql: "", params: [] };
  }
}

function tableNameOf(tbl: unknown): string {
  if (!tbl || typeof tbl !== "object") return "";
  const sym = Object.getOwnPropertySymbols(tbl).find((s) => s.toString().includes("Name"));
  return sym ? String((tbl as Record<symbol, unknown>)[sym]) : "";
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "legacy-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "archive-user@example.com",
    name: "Archive User",
    avatarUrl: null,
    role: "member",
    status: "active",
    hashedPassword: null,
    collectorToken: COLLECTOR_TOKEN,
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

interface InMemoryStore {
  users: UserRow[];
  machines: Record<string, unknown>[];
  tools: Record<string, unknown>[];
  documents: Record<string, unknown>[];
  conversationMessages: Record<string, unknown>[];
  documentSearch: Map<string, string>;
  userMemories: Record<string, unknown>[];
  counts: {
    docInserts: number;
    docUpdates: number;
    msgInserts: number;
    msgDeletes: number;
    searchUpserts: number;
    memoryInserts: number;
    memoryUpdates: number;
  };
}

function createStatefulMockDb(seedUsers: UserRow[] = []): { db: Db; store: InMemoryStore } {
  const store: InMemoryStore = {
    users: [...seedUsers],
    machines: [],
    tools: [],
    documents: [],
    conversationMessages: [],
    documentSearch: new Map(),
    userMemories: [],
    counts: {
      docInserts: 0,
      docUpdates: 0,
      msgInserts: 0,
      msgDeletes: 0,
      searchUpserts: 0,
      memoryInserts: 0,
      memoryUpdates: 0,
    },
  };

  function filterRows(tableName: string, whereExpr: unknown): Record<string, unknown>[] {
    const compiled = compileSql(whereExpr);
    const sqlText = compiled.sql;
    const params = compiled.params;

    if (tableName === "users") {
      return store.users.filter((u) => {
        if (sqlText.includes('"users"."id" =') && !params.includes(u.id)) return false;
        if (sqlText.includes('"users"."collector_token" =') && !params.includes(u.collectorToken)) return false;
        return true;
      }) as unknown as Record<string, unknown>[];
    }

    if (tableName === "machines") {
      return store.machines.filter((m) => {
        if (sqlText.includes('"machines"."user_id" =') && !params.includes(m.userId)) return false;
        if (sqlText.includes('"machines"."collector_token_hash" =') && !params.includes(m.collectorTokenHash)) return false;
        if (sqlText.includes('"machines"."id" =') && !params.includes(m.id)) return false;
        return true;
      });
    }

    if (tableName === "tools") {
      return store.tools.filter((t) => {
        if (sqlText.includes('"tools"."id" =') && !params.includes(t.id)) return false;
        return true;
      });
    }

    if (tableName === "documents") {
      return store.documents.filter((d) => {
        if (sqlText.includes('"documents"."id" =') && !params.includes(d.id)) return false;
        if (sqlText.includes('"documents"."machine_id" =') && !params.includes(d.machineId)) return false;
        if (sqlText.includes('"documents"."tool_id" =') && !params.includes(d.toolId)) return false;
        if (sqlText.includes('"documents"."relative_path" =') && !params.includes(d.relativePath)) return false;
        if (sqlText.includes('"documents"."relative_path" in')) {
          if (!params.includes(d.relativePath)) return false;
        }
        return true;
      });
    }

    if (tableName === "conversation_messages") {
      return store.conversationMessages.filter((m) => {
        if (sqlText.includes('"conversation_messages"."document_id" =') && !params.includes(m.documentId)) return false;
        return true;
      });
    }

    if (tableName === "user_memories") {
      return store.userMemories.filter((m) => {
        if (sqlText.includes('"user_memories"."id" =') && !params.includes(m.id)) return false;
        if (sqlText.includes('"user_memories"."user_id" =') && !params.includes(m.userId)) return false;
        if (sqlText.includes('"user_memories"."category" =') && !params.includes(m.category)) return false;
        if (sqlText.includes('"user_memories"."key" =') && !params.includes(m.key)) return false;
        return true;
      });
    }

    return [];
  }

  const db = {
    select(_projection?: unknown) {
      let tblName = "";
      let whereExpr: unknown;
      let limitVal: number | undefined;
      const chain = {
        from(tbl: unknown) {
          tblName = tableNameOf(tbl);
          return chain;
        },
        where(expr: unknown) {
          whereExpr = expr;
          return chain;
        },
        limit(n: number) {
          limitVal = n;
          return chain;
        },
        orderBy() {
          return chain;
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: Record<string, unknown>[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          const rows = filterRows(tblName, whereExpr);
          const out = limitVal !== undefined ? rows.slice(0, limitVal) : rows;
          return Promise.resolve(out).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },

    insert(tbl: unknown) {
      const tblName = tableNameOf(tbl);
      let rowsToInsert: Record<string, unknown>[] = [];
      let ignoreConflict = false;
      const runInsert = () => {
        for (const row of rowsToInsert) {
          if (tblName === "machines") {
            store.machines.push({
              isArchived: false,
              archivedAt: null,
              mergedInto: null,
              profileStatus: {},
              ...row,
            });
          } else if (tblName === "tools") {
            const exists = store.tools.some((t) => t.id === row.id);
            if (exists && ignoreConflict) continue;
            if (!exists) store.tools.push({ ...row });
          } else if (tblName === "documents") {
            const dup = store.documents.some(
              (d) => d.machineId === row.machineId && d.toolId === row.toolId && d.relativePath === row.relativePath,
            );
            if (dup) throw new Error(`duplicate key uq_documents_machine_tool_path: ${String(row.relativePath)}`);
            store.documents.push({ ...row });
            store.counts.docInserts++;
          } else if (tblName === "conversation_messages") {
            store.conversationMessages.push({ ...row });
            store.counts.msgInserts++;
          } else if (tblName === "user_memories") {
            const dup = store.userMemories.some(
              (m) => m.userId === row.userId && m.category === row.category && m.key === row.key,
            );
            if (dup && ignoreConflict) continue;
            if (dup) throw new Error(`duplicate key uq_user_memory_key: ${String(row.key)}`);
            store.userMemories.push({ ...row });
            store.counts.memoryInserts++;
          }
        }
      };

      const chain = {
        values(v: Record<string, unknown> | Record<string, unknown>[]) {
          rowsToInsert = Array.isArray(v) ? v : [v];
          return chain;
        },
        onConflictDoNothing() {
          ignoreConflict = true;
          return chain;
        },
        returning() {
          runInsert();
          return Promise.resolve(rowsToInsert);
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: undefined) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          try {
            runInsert();
            return Promise.resolve(undefined).then(onfulfilled, onrejected);
          } catch (err) {
            return Promise.reject(err).then(onfulfilled, onrejected);
          }
        },
      };
      return chain;
    },

    update(tbl: unknown) {
      const tblName = tableNameOf(tbl);
      let patch: Record<string, unknown> = {};
      let whereExpr: unknown;
      const applyUpdate = () => {
        const matched = filterRows(tblName, whereExpr);
        for (const row of matched) {
          for (const [k, v] of Object.entries(patch)) {
            if (v && typeof v === "object" && "queryChunks" in v) {
              // Handle SQL counter increments on tools table
              const compiled = compileSql(v);
              const delta = Number(compiled.params[0] ?? 0);
              if (Number.isFinite(delta)) {
                row[k] = Number(row[k] ?? 0) + delta;
              }
            } else {
              row[k] = v;
            }
          }
          if (tblName === "documents") store.counts.docUpdates++;
          if (tblName === "user_memories") store.counts.memoryUpdates++;
        }
        return matched;
      };
      const chain = {
        set(p: Record<string, unknown>) {
          patch = p;
          return chain;
        },
        where(expr: unknown) {
          whereExpr = expr;
          return chain;
        },
        returning() {
          return Promise.resolve(applyUpdate());
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: undefined) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          applyUpdate();
          return Promise.resolve(undefined).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },

    delete(tbl: unknown) {
      const tblName = tableNameOf(tbl);
      let whereExpr: unknown;
      const runDelete = () => {
        if (tblName === "conversation_messages") {
          const compiled = compileSql(whereExpr);
          const before = store.conversationMessages.length;
          store.conversationMessages = store.conversationMessages.filter(
            (m) => !compiled.params.includes(m.documentId),
          );
          if (store.conversationMessages.length < before) store.counts.msgDeletes++;
        }
      };
      const chain = {
        where(expr: unknown) {
          whereExpr = expr;
          return chain;
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: undefined) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          runDelete();
          return Promise.resolve(undefined).then(onfulfilled, onrejected);
        },
      };
      return chain;
    },

    async execute(expr: unknown) {
      const compiled = compileSql(expr);
      if (compiled.sql.includes("INSERT INTO document_search")) {
        const docId = String(compiled.params[0] ?? "");
        const tsv = String(compiled.params[1] ?? "");
        if (docId) {
          store.documentSearch.set(docId, tsv);
          store.counts.searchUpserts++;
        }
      }
      return [];
    },
  } as unknown as Db;

  return { db, store };
}

beforeEach(() => {
  vi.restoreAllMocks();
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearTokenVersionCacheForTests();
  clearUserMachineIdsCacheForTests();
  clearMachineLookupCacheForTests();
  resetRateLimitForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ============================================================================
// 1. Source Normalization, Display Names & HTML Helpers
// ============================================================================
describe("Source normalization & text helpers", () => {
  it("normalizes all external chat sources to canonical tool IDs with display names", () => {
    expect(normalizeExternalSourceToToolId("claude_desktop")).toBe("claude_desktop");
    expect(normalizeExternalSourceToToolId("claude_web")).toBe("claude_desktop");
    expect(normalizeExternalSourceToToolId("claude")).toBe("claude_desktop");
    expect(normalizeExternalSourceToToolId("Claude-Desktop")).toBe("claude_desktop");

    expect(normalizeExternalSourceToToolId("gemini_app")).toBe("gemini_app");
    expect(normalizeExternalSourceToToolId("gemini_web")).toBe("gemini_app");
    expect(normalizeExternalSourceToToolId("gemini_takeout")).toBe("gemini_app");

    expect(normalizeExternalSourceToToolId("gemini")).toBe("gemini");
    expect(normalizeExternalSourceToToolId("gemini_cli")).toBe("gemini");

    expect(normalizeExternalSourceToToolId("chatgpt")).toBe("chatgpt");
    expect(normalizeExternalSourceToToolId("openai")).toBe("chatgpt");

    expect(normalizeExternalSourceToToolId("other")).toBe("external_chat");
    expect(normalizeExternalSourceToToolId("perplexity")).toBe("external_chat");
    expect(normalizeExternalSourceToToolId("")).toBe("external_chat");
    expect(normalizeExternalSourceToToolId(undefined)).toBe("external_chat");

    expect(TOOL_DISPLAY_NAMES.claude_desktop).toBe("Claude Desktop");
    expect(TOOL_DISPLAY_NAMES.gemini_app).toBe("Google Gemini");
    expect(TOOL_DISPLAY_NAMES.chatgpt).toBe("ChatGPT");
    expect(TOOL_DISPLAY_NAMES.external_chat).toBe("外部对话归档");
  });

  it("decodes HTML entities in single pass, strips script/style safely, and converts block HTML to readable text", () => {
    expect(decodeHtmlEntities("A &amp; B &lt;tag&gt; &#39;ok&#39; &#x4E2D;&#x6587; &amp;lt;")).toBe(
      "A & B <tag> 'ok' 中文 &lt;",
    );
    const html =
      "<style>body{color:red}</style><script>alert(1)</script><p>Intro &amp; overview</p><ul><li>First</li><li>Second<br>Line 2</li></ul>";
    const text = htmlToReadableText(html);
    expect(text).not.toContain("alert(1)");
    expect(text).not.toContain("color:red");
    expect(text).toContain("Intro & overview");
    expect(text).toContain("- First");
    expect(text).toContain("- Second");
    expect(text).toContain("Line 2");
  });

  it("parses English and Chinese Google Takeout timestamps", () => {
    expect(parseTakeoutTimestamp("Apr 12, 2026, 8:30:00 AM UTC")).toBe("2026-04-12T08:30:00.000Z");
    expect(parseTakeoutTimestamp("2026年4月12日 下午4:30:00 CST")).toBe("2026-04-12T08:30:00.000Z");
    expect(parseTakeoutTimestamp("2026年4月12日 16:30:00 GMT+8")).toBe("2026-04-12T08:30:00.000Z");
    expect(parseTakeoutTimestamp("Not a timestamp")).toBeNull();
  });

  it("renders clean YAML-free Markdown for archived chats", () => {
    const md = buildArchivedChatMarkdown({
      title: "Redis Pipeline 调优",
      toolId: "claude_desktop",
      happenedAtIso: "2026-05-01T12:00:00.000Z",
      project: "memento",
      summary: "改为单次 pipeline 批量失效缓存前缀。",
      messages: [
        { role: "user", content: "为什么缓存失效很慢？" },
        { role: "assistant", content: "因为逐个前缀串行往返 Redis。" },
      ],
    });
    expect(md.startsWith("---")).toBe(false);
    expect(md).toContain("# Redis Pipeline 调优");
    expect(md).toContain("- 来源：Claude Desktop");
    expect(md).toContain("- 项目：memento");
    expect(md).toContain("## 摘要");
    expect(md).toContain("## 用户");
    expect(md).toContain("## 助手");
  });
});

// ============================================================================
// 2. ChatGPT Official Export Parser (JSON + ZIP)
// ============================================================================
describe("ChatGPT official export parser", () => {
  const sampleChatGptConversations = [
    {
      id: "chatgpt-conv-001",
      title: "Distributed Lock Design",
      create_time: 1712900000,
      update_time: 1712900300,
      current_node: "node-3b",
      mapping: {
        root: { id: "root", message: null, parent: null, children: ["sys-0"] },
        "sys-0": {
          id: "sys-0",
          parent: "root",
          children: ["node-1"],
          message: {
            author: { role: "system" },
            create_time: 1712900001,
            content: { content_type: "text", parts: ["Hidden internal prompt"] },
            metadata: { is_visually_hidden_from_conversation: true },
          },
        },
        "node-1": {
          id: "node-1",
          parent: "sys-0",
          children: ["node-2a", "node-2b"],
          message: {
            author: { role: "user" },
            create_time: 1712900010,
            content: {
              content_type: "multimodal_text",
              parts: [
                { content_type: "image_asset_pointer", asset_pointer: "file-service://img1" },
                "Compare Redlock vs Postgres advisory locks",
                { text: "Focus on single-region reliability." },
              ],
            },
          },
        },
        "node-2a": {
          id: "node-2a",
          parent: "node-1",
          children: [],
          message: {
            author: { role: "assistant" },
            create_time: 1712900020,
            content: { content_type: "text", parts: ["ABANDONED BRANCH REPLY"] },
          },
        },
        "node-2b": {
          id: "node-2b",
          parent: "node-1",
          children: ["node-3b"],
          message: {
            author: { role: "assistant" },
            create_time: 1712900100,
            content: { content_type: "text", parts: ["Postgres pg_advisory_xact_lock is transaction-scoped and linearizable."] },
          },
        },
        "node-3b": {
          id: "node-3b",
          parent: "node-2b",
          children: [],
          message: {
            author: { role: "user" },
            create_time: 1712900300,
            content: { content_type: "code", text: "SELECT pg_advisory_xact_lock(42);" },
          },
        },
      },
    },
    {
      conversation_id: "chatgpt-conv-fallback",
      title: "Fallback Without current_node",
      create_time: 1712910000,
      mapping: {
        b: {
          id: "b",
          parent: "a",
          children: [],
          message: {
            author: { role: "assistant" },
            create_time: 1712910020,
            content: { content_type: "text", parts: ["Second chronologically"] },
          },
        },
        a: {
          id: "a",
          parent: null,
          children: ["b"],
          message: {
            author: { role: "user" },
            create_time: 1712910010,
            content: { content_type: "text", parts: ["First chronologically"] },
          },
        },
      },
    },
  ];

  it("walks active branch from current_node, decodes multi-part content & Unix timestamps, and falls back when current_node is missing", () => {
    const chats = parseChatGptExport(sampleChatGptConversations);
    expect(chats).toHaveLength(2);

    const first = chats[0]!;
    expect(first.externalId).toBe("chatgpt-conv-001");
    expect(first.title).toBe("Distributed Lock Design");
    expect(first.happenedAt).toBe(new Date(1712900300 * 1000).toISOString());
    expect(first.messages).toHaveLength(3);
    expect(first.messages[0]!.role).toBe("user");
    expect(first.messages[0]!.content).toBe("Compare Redlock vs Postgres advisory locks\nFocus on single-region reliability.");
    expect(first.messages[1]!.role).toBe("assistant");
    expect(first.messages[1]!.content).toContain("pg_advisory_xact_lock");
    expect(first.messages[1]!.content).not.toContain("ABANDONED");
    expect(first.messages[2]!.content).toBe("SELECT pg_advisory_xact_lock(42);");

    const second = chats[1]!;
    expect(second.externalId).toBe("chatgpt-conv-fallback");
    expect(second.messages.map((m) => m.content)).toEqual(["First chronologically", "Second chronologically"]);
  });

  it("auto-detects and merges ChatGPT conversations inside an official .zip archive", () => {
    const zipBytes = zipSync({
      "__MACOSX/._conversations.json": strToU8("noise"),
      "user.json": strToU8(JSON.stringify({ id: "u1", email: "a@b.com" })),
      "conversations-000.json": strToU8(JSON.stringify([sampleChatGptConversations[0]])),
      "conversations-001.json": strToU8(JSON.stringify([sampleChatGptConversations[1]])),
      "dalle-generations/pic.webp": new Uint8Array([0x52, 0x49, 0x46, 0x46]),
    });

    const parsed = parseExternalChatExportBytes(zipBytes, { filename: "chatgpt-export.zip" });
    expect(parsed.vendor).toBe("chatgpt");
    expect(parsed.detectedSource).toBe("chatgpt");
    expect(parsed.toolId).toBe("chatgpt");
    expect(parsed.chats).toHaveLength(2);
  });
});

// ============================================================================
// 3. Claude Official Export Parser (JSON + ZIP)
// ============================================================================
describe("Claude official export parser", () => {
  const sampleClaudeConversations = [
    {
      uuid: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      name: "TypeScript Monorepo Architecture",
      created_at: "2026-04-01T10:00:00.000Z",
      updated_at: "2026-04-01T10:15:00.000Z",
      chat_messages: [
        {
          uuid: "m1",
          sender: "human",
          text: "Should we keep core contracts dependency-free?",
          content: [{ type: "text", text: "Should we keep core contracts dependency-free?" }],
          created_at: "2026-04-01T10:00:05.000Z",
        },
        {
          uuid: "m2",
          sender: "assistant",
          text: "",
          content: [
            { type: "thinking", thinking: "Internal scratchpad reasoning..." },
            { type: "text", text: "Yes, zero runtime dependencies lets web, desktop, and mobile share DTOs cleanly." },
            { type: "text", text: "Also add compile-time exhaustiveness assertions." },
          ],
          created_at: "2026-04-01T10:01:00.000Z",
        },
        {
          uuid: "m3",
          sender: "human",
          text: "Legacy plain-text fallback works too?",
          created_at: "2026-04-01T10:15:00.000Z",
        },
      ],
    },
  ];

  it("parses human/assistant turns, structured content blocks without duplicating text, and text fallback", () => {
    const chats = parseClaudeExport(sampleClaudeConversations);
    expect(chats).toHaveLength(1);
    const conv = chats[0]!;
    expect(conv.externalId).toBe("f47ac10b-58cc-4372-a567-0e02b2c3d479");
    expect(conv.title).toBe("TypeScript Monorepo Architecture");
    expect(conv.happenedAt).toBe("2026-04-01T10:15:00.000Z");
    expect(conv.messages).toHaveLength(3);
    expect(conv.messages[0]).toEqual({
      role: "user",
      content: "Should we keep core contracts dependency-free?",
      timestamp: "2026-04-01T10:00:05.000Z",
    });
    expect(conv.messages[1]!.role).toBe("assistant");
    expect(conv.messages[1]!.content).toBe(
      "Yes, zero runtime dependencies lets web, desktop, and mobile share DTOs cleanly.\n\nAlso add compile-time exhaustiveness assertions.",
    );
    expect(conv.messages[1]!.content).not.toContain("Internal scratchpad");
    expect(conv.messages[2]!.content).toBe("Legacy plain-text fallback works too?");
  });

  it("auto-detects Claude export inside official .zip archive", () => {
    const zipBytes = zipSync({
      "users.json": strToU8(JSON.stringify([{ uuid: "u-1" }])),
      "projects.json": strToU8(JSON.stringify([])),
      "conversations.json": strToU8(JSON.stringify(sampleClaudeConversations)),
    });
    const parsed = parseExternalChatExportBytes(zipBytes, { filename: "data-2026-04-01-claude.zip" });
    expect(parsed.vendor).toBe("claude");
    expect(parsed.detectedSource).toBe("claude_web");
    expect(parsed.toolId).toBe("claude_desktop");
    expect(parsed.chats).toHaveLength(1);
  });
});

// ============================================================================
// 4. Google Gemini Official Export Parser (Takeout JSON, Takeout HTML, Generic JSON)
// ============================================================================
describe("Google Gemini export parser", () => {
  const sampleTakeoutJson = [
    {
      header: "Gemini Apps",
      title: "Prompted Explain PostgreSQL GIN write amplification",
      time: "2026-04-12T08:30:00.000Z",
      products: ["Gemini Apps"],
      safeHtmlItem: [
        {
          html: "<p>Updating indexed columns prevents HOT updates &amp; rewrites GIN entries.</p><ul><li>Split FTS into document_search</li><li>Keep hot columns separate</li></ul>",
        },
      ],
    },
    {
      header: "Gemini 应用",
      title: "已提问 帮我对比 WebRTC 与 WebSocket 中继延迟",
      time: "2026-04-12T09:00:00.000Z",
      products: ["Gemini 应用"],
      safeHtmlItem: [{ html: "<p>局域网直连优先 WebRTC，公网兜底走 WebSocket。</p>" }],
    },
    {
      header: "Gemini Apps",
      title: "Visited Gemini Apps",
      time: "2026-04-12T09:05:00.000Z",
      products: ["Gemini Apps"],
    },
    {
      header: "Search",
      title: "Searched for weather tomorrow",
      time: "2026-04-12T09:08:00.000Z",
      products: ["Search"],
      subtitles: [{ name: "Google Search" }],
    },
    {
      header: "Gemini 应用",
      title: "向 Gemini 提问：列举 HTTP/3 优点",
      time: "2026-04-12T09:10:00.000Z",
      products: ["Gemini 应用"],
      subtitles: [{ name: "0-RTT 建连与避免队头阻塞" }],
    },
  ];

  const sampleTakeoutHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>My Activity</title></head>
<body>
  <div class="mdl-grid">
    <div class="outer-cell mdl-cell mdl-cell--12-col">
      <div class="mdl-grid">
        <div class="header-cell"><p>Gemini Apps<br></p></div>
        <div class="content-cell mdl-typography--body-1">
          Prompted How does QUIC avoid head-of-line blocking?<br>
          <div><p>QUIC multiplexes independent streams over UDP &amp; handles loss per stream.</p></div>
          Apr 12, 2026, 8:30:00 AM UTC
        </div>
        <div class="content-cell mdl-typography--caption">
          <b>Products:</b><br>&emsp;Gemini Apps<br>
        </div>
      </div>
    </div>
    <div class="outer-cell mdl-cell mdl-cell--12-col">
      <div class="mdl-grid">
        <div class="header-cell"><p>Gemini 应用<br></p></div>
        <div class="content-cell mdl-typography--body-1">
          已提问 总结 SQLite WAL 模式注意事项<br>
          <p>需要定期 checkpoint，且避免网络文件系统 &#39;NFS&#39; 共享。</p>
          2026年4月12日 下午4:30:00 CST
        </div>
        <div class="content-cell mdl-typography--caption">
          <b>产品：</b><br>&emsp;Gemini 应用<br>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;

  it("parses Google Takeout MyActivity.json (English & Chinese headers, safeHtmlItem, subtitles, skips non-prompt noise)", () => {
    const chats = parseGeminiTakeoutJson(sampleTakeoutJson);
    expect(chats).toHaveLength(3);

    expect(chats[0]!.title).toBe("Explain PostgreSQL GIN write amplification");
    expect(chats[0]!.messages[0]!.role).toBe("user");
    expect(chats[0]!.messages[1]!.role).toBe("assistant");
    expect(chats[0]!.messages[1]!.content).toContain("HOT updates & rewrites GIN entries");
    expect(chats[0]!.messages[1]!.content).toContain("- Split FTS into document_search");

    expect(chats[1]!.title).toBe("帮我对比 WebRTC 与 WebSocket 中继延迟");
    expect(chats[1]!.messages[1]!.content).toBe("局域网直连优先 WebRTC，公网兜底走 WebSocket。");

    expect(chats[2]!.title).toBe("列举 HTTP/3 优点");
    expect(chats[2]!.messages[1]!.content).toBe("0-RTT 建连与避免队头阻塞");
  });

  it("parses Google Takeout MyActivity.html (outer-cell/content-cell, entity decoding, EN & ZH timestamps, ignores caption cells)", () => {
    const chats = parseGeminiTakeoutHtml(sampleTakeoutHtml);
    expect(chats).toHaveLength(2);

    expect(chats[0]!.title).toBe("How does QUIC avoid head-of-line blocking?");
    expect(chats[0]!.happenedAt).toBe("2026-04-12T08:30:00.000Z");
    expect(chats[0]!.messages[0]!.content).toBe("How does QUIC avoid head-of-line blocking?");
    expect(chats[0]!.messages[1]!.content).toBe("QUIC multiplexes independent streams over UDP & handles loss per stream.");

    expect(chats[1]!.title).toBe("总结 SQLite WAL 模式注意事项");
    expect(chats[1]!.happenedAt).toBe("2026-04-12T08:30:00.000Z");
    expect(chats[1]!.messages[1]!.content).toBe("需要定期 checkpoint，且避免网络文件系统 'NFS' 共享。");
  });

  it("handles generic Gemini JSON conversation exports with model role and avoids double-importing Takeout ZIP containing both JSON and HTML", () => {
    const generic = parseGenericGeminiJson({
      conversations: [
        {
          id: "gem-generic-1",
          title: "Gemini API Chat",
          messages: [
            { role: "user", parts: [{ text: "Hello Gemini" }] },
            { role: "model", parts: [{ text: "Hello! How can I help?" }] },
          ],
        },
      ],
    });
    expect(generic).toHaveLength(1);
    expect(generic[0]!.messages[1]!.role).toBe("assistant");

    const takeoutZip = zipSync({
      "Takeout/My Activity/Gemini Apps/MyActivity.json": strToU8(JSON.stringify(sampleTakeoutJson)),
      "Takeout/My Activity/Gemini Apps/MyActivity.html": strToU8(sampleTakeoutHtml),
      "Takeout/archive_browser.html": strToU8("<html><body>Archive</body></html>"),
    });
    const parsed = parseExternalChatExportBytes(takeoutZip, { filename: "takeout-20260412.zip" });
    expect(parsed.vendor).toBe("gemini");
    expect(parsed.detectedSource).toBe("gemini_app");
    expect(parsed.toolId).toBe("gemini_app");
    expect(parsed.chats).toHaveLength(3); // Uses JSON without duplicating HTML
  });
});

// ============================================================================
// 5. Security & Error Rejection (Zip Bomb, Path Traversal, Invalid Files)
// ============================================================================
describe("Security & invalid input rejection", () => {
  it("rejects zip-bomb archives exceeding compression ratio cap", () => {
    // 2 MiB of zeros compresses to ~2 KiB -> ratio ~1000x > 200x cap
    const bomb = zipSync({ "conversations.json": new Uint8Array(2 * 1024 * 1024) }, { level: 9 });
    expect(() => parseExternalChatExportBytes(bomb, { filename: "bomb.zip" })).toThrow(ImportPackageError);
    expect(() => parseExternalChatExportBytes(bomb, { filename: "bomb.zip" })).toThrow(/zip-bomb|压缩率/);
  });

  it("rejects zip archives with path traversal or unsafe member names", () => {
    const traversalZip = zipSync({ "../escape.json": strToU8("[]") });
    expect(() => parseExternalChatExportBytes(traversalZip, { filename: "evil.zip" })).toThrow(ImportPackageError);
    expect(() => parseExternalChatExportBytes(traversalZip, { filename: "evil.zip" })).toThrow(/unsafe|不安全/);

    const absoluteZip = zipSync({ "/etc/passwd": strToU8("root:x:0:0") });
    expect(() => parseExternalChatExportBytes(absoluteZip, { filename: "abs.zip" })).toThrow(ImportPackageError);

    const backslashZip = zipSync({ "dir\\conversations.json": strToU8("[]") });
    expect(() => parseExternalChatExportBytes(backslashZip, { filename: "win.zip" })).toThrow(ImportPackageError);
  });

  it("rejects empty files, invalid JSON, unrecognized structures, Memento backup zips, and HTML with non-Gemini source", () => {
    expect(() => parseExternalChatExportBytes(new Uint8Array(0))).toThrow(ImportPackageError);
    expect(() => parseExternalChatExportBytes(strToU8("{not-json"), { filename: "bad.json" })).toThrow(ImportPackageError);
    expect(() => parseExternalChatExportBytes(strToU8(JSON.stringify({ random: 123 })), { filename: "unknown.json" })).toThrow(ImportPackageError);

    const mementoBackup = zipSync({
      "manifest.json": strToU8(JSON.stringify({ format_version: "1.0" })),
      "documents.jsonl": strToU8(""),
    });
    expect(() => parseExternalChatExportBytes(mementoBackup, { filename: "memento-export.zip" })).toThrow(/\/api\/data\/import/);

    expect(() =>
      parseExternalChatExportBytes(strToU8("<!DOCTYPE html><div>Prompted hi</div>"), {
        filename: "MyActivity.html",
        source: "chatgpt",
      }),
    ).toThrow(ImportPackageError);
  });
});

// ============================================================================
// 6. Idempotent Import Deduplication & Conversation Cap
// ============================================================================
describe("importExternalChats idempotent deduplication & cap", () => {
  it("imports new chats, skips identical re-imports with zero extra DB writes, and updates modified chats", async () => {
    const user = makeUser();
    const { db, store } = createStatefulMockDb([user]);

    const exportV1 = [
      {
        uuid: "claude-conv-1",
        name: "Auth Refactor",
        created_at: "2026-04-10T10:00:00.000Z",
        updated_at: "2026-04-10T10:05:00.000Z",
        chat_messages: [
          { sender: "human", text: "How to rotate refresh tokens?", created_at: "2026-04-10T10:00:00.000Z" },
          { sender: "assistant", text: "Bump token_version and issue a sliding refresh pair.", created_at: "2026-04-10T10:05:00.000Z" },
        ],
      },
      {
        uuid: "claude-conv-2",
        name: "SQLite WAL",
        created_at: "2026-04-11T10:00:00.000Z",
        updated_at: "2026-04-11T10:05:00.000Z",
        chat_messages: [
          { sender: "human", text: "Why WAL mode?", created_at: "2026-04-11T10:00:00.000Z" },
          { sender: "assistant", text: "Readers do not block writers.", created_at: "2026-04-11T10:05:00.000Z" },
        ],
      },
    ];

    // 1st import -> 2 imported
    const res1 = await importExternalChats(db, null, user, strToU8(JSON.stringify(exportV1)), { filename: "conversations.json" });
    expect(res1).toEqual({
      ok: true,
      detected_source: "claude_web",
      tool_id: "claude_desktop",
      imported: 2,
      updated: 0,
      skipped: 0,
      messages: 4,
      warnings: [],
    });
    expect(store.machines).toHaveLength(1);
    expect(store.machines[0]!.name).toBe(CLOUD_ARCHIVE_MACHINE_NAME);
    expect(store.machines[0]!.isArchived).toBe(true);
    expect(store.machines[0]!.archivedAt).toBeTruthy();
    expect(store.tools).toHaveLength(1);
    expect(store.tools[0]!.id).toBe("claude_desktop");
    expect(store.documents).toHaveLength(2);
    expect(store.conversationMessages).toHaveLength(4);
    expect(store.documentSearch.size).toBe(2);

    const writesAfterFirst = { ...store.counts };

    // 2nd identical import -> 2 skipped, ZERO DB document/message/search writes
    const res2 = await importExternalChats(db, null, user, strToU8(JSON.stringify(exportV1)), { filename: "conversations.json" });
    expect(res2).toEqual({
      ok: true,
      detected_source: "claude_web",
      tool_id: "claude_desktop",
      imported: 0,
      updated: 0,
      skipped: 2,
      messages: 0,
      warnings: [],
    });
    expect(store.counts).toEqual(writesAfterFirst);

    // 3rd import with a new turn added to conv 1 -> 1 updated, 1 skipped
    const exportV2 = [
      {
        ...exportV1[0]!,
        updated_at: "2026-04-10T10:10:00.000Z",
        chat_messages: [
          ...exportV1[0]!.chat_messages,
          { sender: "human", text: "What about collector tokens?", created_at: "2026-04-10T10:10:00.000Z" },
        ],
      },
      exportV1[1]!,
    ];

    const res3 = await importExternalChats(db, null, user, strToU8(JSON.stringify(exportV2)), { filename: "conversations.json" });
    expect(res3).toEqual({
      ok: true,
      detected_source: "claude_web",
      tool_id: "claude_desktop",
      imported: 0,
      updated: 1,
      skipped: 1,
      messages: 3,
      warnings: [],
    });
    expect(store.documents).toHaveLength(2);
    expect(store.conversationMessages).toHaveLength(5); // 3 in conv-1 + 2 in conv-2
    expect(store.counts.docUpdates).toBe(1);
    expect(store.counts.msgDeletes).toBe(1);
    expect(store.counts.searchUpserts).toBe(3);
  });

  it("caps single upload at 5,000 conversations and records a warning", async () => {
    const user = makeUser();
    const { db } = createStatefulMockDb([user]);
    const overLimit = Array.from({ length: CHAT_IMPORT_MAX_CONVERSATIONS + 5 }, (_, idx) => ({
      uuid: `bulk-${idx}`,
      name: `Chat ${idx}`,
      chat_messages: [{ sender: "human", text: `Msg ${idx}`, created_at: "2026-04-12T00:00:00.000Z" }],
    }));

    const res = await importExternalChats(db, null, user, strToU8(JSON.stringify(overLimit)), { filename: "conversations.json" });
    expect(res.imported).toBe(CHAT_IMPORT_MAX_CONVERSATIONS);
    expect(res.warnings.some((w) => w.includes("5000"))).toBe(true);
  });
});

// ============================================================================
// 7. archiveExternalChat Validation, Archiving & Deduplicated Updates
// ============================================================================
describe("archiveExternalChat service", () => {
  it("validates title and requires summary or non-empty messages", async () => {
    const user = makeUser();
    const { db } = createStatefulMockDb([user]);

    await expect(archiveExternalChat(db, null, user, { title: "   ", summary: "ok" })).rejects.toThrow();
    await expect(archiveExternalChat(db, null, user, { title: "x".repeat(201), summary: "ok" })).rejects.toThrow();
    await expect(archiveExternalChat(db, null, user, { title: "Empty content" })).rejects.toThrow();
    await expect(
      archiveExternalChat(db, null, user, { title: "Blank msg", messages: [{ role: "user", content: "   " }] }),
    ).rejects.toThrow();
  });

  it("archives external chat, stores deduplicated summary memory, hashes unsafe external_id, and updates in-place", async () => {
    const user = makeUser();
    const { db, store } = createStatefulMockDb([user]);

    const first = await archiveExternalChat(db, null, user, {
      title: "Kubernetes Zero-Downtime Rollout",
      source: "claude_desktop",
      project: "memento",
      external_id: "../unsafe/path/id",
      happened_at: "2026-04-15T12:00:00.000Z",
      summary: "Always configure readinessProbe + preStop sleep before rolling update.",
      messages: [
        { role: "user", content: "How to avoid 502 during K8s deploy?" },
        { role: "assistant", content: "Add readinessProbe and a preStop sleep of 10s." },
      ],
    });

    expect(first.ok).toBe(true);
    expect(first.tool_id).toBe("claude_desktop");
    expect(first.relative_path).toMatch(/^claude_desktop\/[0-9a-f]{64}\.md$/);
    expect(first.relative_path).not.toContain("..");
    expect(first.message_count).toBe(2);
    expect(first.updated).toBe(false);
    expect(first.memory_saved).toBe(true);

    expect(store.documents).toHaveLength(1);
    expect(store.conversationMessages).toHaveLength(2);
    expect(store.documentSearch.has(first.document_id)).toBe(true);
    expect(store.userMemories).toHaveLength(1);
    expect(store.userMemories[0]!.category).toBe("context");

    // Update same external_id with new message & refined summary -> updates doc + memory in-place
    const second = await archiveExternalChat(db, null, user, {
      title: "Kubernetes Zero-Downtime Rollout",
      source: "claude_desktop",
      project: "memento",
      external_id: "../unsafe/path/id",
      happened_at: "2026-04-15T12:10:00.000Z",
      summary: "Configure readinessProbe, preStop sleep 10s, and maxUnavailable=0.",
      messages: [
        { role: "user", content: "How to avoid 502 during K8s deploy?" },
        { role: "assistant", content: "Add readinessProbe and a preStop sleep of 10s." },
        { role: "user", content: "Also set maxUnavailable=0?" },
      ],
    });

    expect(second.document_id).toBe(first.document_id);
    expect(second.updated).toBe(true);
    expect(second.message_count).toBe(3);
    expect(second.memory_saved).toBe(true);
    expect(store.documents).toHaveLength(1);
    expect(store.conversationMessages).toHaveLength(3);
    expect(store.userMemories).toHaveLength(1);
    expect(String(store.userMemories[0]!.content)).toContain("maxUnavailable=0");

    // Messages-only archive does not create a userMemories row
    const msgOnly = await archiveExternalChat(db, null, user, {
      title: "Quick Gemini CLI Note",
      source: "gemini_cli",
      messages: [{ role: "user", content: "Explain drizzle-orm transactions" }],
    });
    expect(msgOnly.tool_id).toBe("gemini");
    expect(msgOnly.memory_saved).toBe(false);
    expect(store.userMemories).toHaveLength(1);

    // Summary-only archive (no messages) creates doc + memory cleanly
    const summaryOnly = await archiveExternalChat(db, null, user, {
      title: "Architecture Decision Summary",
      source: "other",
      summary: "Adopted virtual archive machine with isArchived=true for external chats.",
    });
    expect(summaryOnly.tool_id).toBe("external_chat");
    expect(summaryOnly.message_count).toBe(0);
    expect(summaryOnly.memory_saved).toBe(true);
    expect(store.userMemories).toHaveLength(2);
  });
});

// ============================================================================
// 8. HTTP Route Integration (/api/data/archive-chat, /api/data/import-chats, /api/profile/mcp/status)
// ============================================================================
describe("HTTP routes integration", () => {
  it("handles /api/data/archive-chat auth, Zod validation, and archiving end-to-end", async () => {
    const user = makeUser();
    const { db } = createStatefulMockDb([user]);
    const settings = makeSettings();
    const app = createApp({ settings, db, redis: () => null });
    const token = await createAccessToken(user.id, user.role, settings.secretKey, 60);

    // Unauthenticated -> 401
    const unauth = await app.request("/api/data/archive-chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Hi", summary: "Summary" }),
    });
    expect(unauth.status).toBe(401);

    // Invalid body (no summary or messages) -> 422
    const invalid = await app.request("/api/data/archive-chat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: "Missing payload" }),
    });
    expect(invalid.status).toBe(422);

    // Valid archive request -> 200
    const okRes = await app.request("/api/data/archive-chat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: "MCP Active Archive",
        source: "chatgpt",
        summary: "Stored directly via MCP archive endpoint.",
        messages: [
          { role: "user", content: "Remember this decision." },
          { role: "assistant", content: "Archived to Memento." },
        ],
      }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.tool_id).toBe("chatgpt");
    expect(body.message_count).toBe(2);
    expect(body.memory_saved).toBe(true);
  });

  it("handles /api/data/import-chats multipart upload, size cap, error status, and idempotency", async () => {
    const user = makeUser();
    const { db } = createStatefulMockDb([user]);
    const settings = makeSettings({ MEMENTO_IMPORT_MAX_UPLOAD_BYTES: String(1024 * 1024) });
    const app = createApp({ settings, db, redis: () => null });
    const token = await createAccessToken(user.id, user.role, settings.secretKey, 60);

    // Missing file -> 422
    const missingForm = new FormData();
    const missingRes = await app.request("/api/data/import-chats", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: missingForm,
    });
    expect(missingRes.status).toBe(422);

    // Unrecognized file -> 400
    const badForm = new FormData();
    badForm.set("file", new File([JSON.stringify({ nope: true })], "bad.json", { type: "application/json" }));
    const badRes = await app.request("/api/data/import-chats", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // Oversized file -> 413
    const bigForm = new FormData();
    bigForm.set("file", new File([new Uint8Array(1024 * 1024 + 10)], "big.json", { type: "application/json" }));
    const bigRes = await app.request("/api/data/import-chats", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: bigForm,
    });
    expect(bigRes.status).toBe(413);

    // Valid Gemini Takeout HTML upload -> 200
    const htmlPayload = `<!DOCTYPE html><div class="outer-cell"><div class="content-cell">Prompted Test route import<br><p>Imported successfully!</p>Apr 12, 2026, 8:30:00 AM UTC</div></div>`;
    const okForm = new FormData();
    okForm.set("file", new File([htmlPayload], "MyActivity.html", { type: "text/html" }));
    okForm.set("source", "gemini");
    const okRes = await app.request("/api/data/import-chats", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: okForm,
    });
    expect(okRes.status).toBe(200);
    const json1 = (await okRes.json()) as Record<string, unknown>;
    expect(json1.ok).toBe(true);
    expect(json1.detected_source).toBe("gemini_app");
    expect(json1.tool_id).toBe("gemini_app");
    expect(json1.imported).toBe(1);

    // Re-upload same file -> skipped: 1
    const okForm2 = new FormData();
    okForm2.set("file", new File([htmlPayload], "MyActivity.html", { type: "text/html" }));
    const okRes2 = await app.request("/api/data/import-chats", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: okForm2,
    });
    expect(okRes2.status).toBe(200);
    const json2 = (await okRes2.json()) as Record<string, unknown>;
    expect(json2.imported).toBe(0);
    expect(json2.skipped).toBe(1);
  });

  it("accepts claude_desktop and gemini_cli in /api/profile/mcp/status", async () => {
    const user = makeUser();
    const { db, store } = createStatefulMockDb([user]);
    store.machines.push({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Mac-Dev",
      collectorTokenHash: "dev-mcp-001",
      collectorVersion: "1.0.280",
      userId: user.id,
      profileStatus: {},
      isArchived: false,
      archivedAt: null,
      mergedInto: null,
    });
    const settings = makeSettings();
    const app = createApp({ settings, db, redis: () => null });

    const res = await app.request("/api/profile/mcp/status", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-collector-token": COLLECTOR_TOKEN,
        "x-device-id": "dev-mcp-001",
      },
      body: JSON.stringify({
        results: {
          claude_desktop: "installed",
          gemini_cli: "installed",
          claude_code: "installed",
          unknown_tool: "should_be_filtered",
        },
      }),
    });
    expect(res.status).toBe(200);
    const status = store.machines[0]!.profileStatus as { mcp?: { results?: Record<string, string> } };
    expect(status.mcp?.results).toEqual({
      claude_desktop: "installed",
      gemini_cli: "installed",
      claude_code: "installed",
    });
  });
});

// ============================================================================
// 9. Selective ZIP Filtering, Pre-Decompression Zip-Bomb Defense & Dry-Run Preview
// ============================================================================
describe("Selective ZIP extraction, pre-decompression zip-bomb filter & preview API", () => {
  const sampleClaudeChats = Array.from({ length: 8 }, (_, idx) => ({
    uuid: `preview-claude-${idx + 1}`,
    name: `Preview Conversation ${idx + 1}`,
    created_at: "2026-04-20T10:00:00.000Z",
    updated_at: "2026-04-20T10:05:00.000Z",
    chat_messages: [
      { sender: "human", text: `Question ${idx + 1}`, created_at: "2026-04-20T10:00:00.000Z" },
      { sender: "assistant", text: `Answer ${idx + 1}`, created_at: "2026-04-20T10:05:00.000Z" },
    ],
  }));

  it("skips binary/media attachments before decompression without blowing memory budget and surfaces warning", async () => {
    const fakeLargePng = new Uint8Array(256 * 1024);
    const fakeLargeMp4 = new Uint8Array(256 * 1024);
    for (let i = 0; i < 1024; i++) {
      fakeLargePng[i] = (i * 31) & 0xff;
      fakeLargeMp4[i] = (i * 17) & 0xff;
    }

    const zipBytes = zipSync({
      "__MACOSX/._conversations.json": strToU8("macos noise"),
      ".DS_Store": strToU8("finder noise"),
      "images/": new Uint8Array(0),
      "conversations.json": strToU8(JSON.stringify(sampleClaudeChats.slice(0, 2))),
      "photo.png": fakeLargePng,
      "clip.mp4": fakeLargeMp4,
      "dalle-generations/img.webp": new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]),
      "audio/voice.m4a": new Uint8Array([0x00, 0x00, 0x00, 0x20]),
      "media/recording.wav": new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      "docs/spec.pdf": strToU8("%PDF-1.7"),
      "fonts/ui.woff2": new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
    });

    // Strict 64 KiB cap would fail if 256 KiB PNG/MP4 were decompressed, but selective filter skips them first
    const extracted = extractRelevantZipEntries(zipBytes, {
      maxEntryBytes: 64 * 1024,
      maxTotalBytes: 128 * 1024,
    });
    expect(Object.keys(extracted.entries)).toEqual(["conversations.json"]);
    expect(extracted.skippedAttachments).toBe(7);

    const parsed = parseExternalChatPackage(zipBytes, { filename: "claude-with-media.zip" });
    expect(parsed.detectedSource).toBe("claude_web");
    expect(parsed.toolId).toBe("claude_desktop");
    expect(parsed.conversations).toHaveLength(2);
    expect(parsed.chats).toHaveLength(2);
    expect(parsed.skippedAttachments).toBe(7);
    expect(parsed.warnings).toContain("已自动跳过 7 个图片/音视频附件，仅提取文字对话记录");

    const user = makeUser();
    const { db } = createStatefulMockDb([user]);
    const imported = await importExternalChats(db, null, user, zipBytes, { filename: "claude-with-media.zip" });
    expect(imported.imported).toBe(2);
    expect(imported.warnings).toContain("已自动跳过 7 个图片/音视频附件，仅提取文字对话记录");
  });

  it("rejects zip bombs and path-traversal entries inside filter before decompression", () => {
    // 1) Declared single-entry originalSize exceeds cap inside filter
    const bigJson = strToU8(JSON.stringify(sampleClaudeChats));
    const singleOversizedZip = zipSync({ "conversations.json": bigJson });
    expect(() =>
      extractRelevantZipEntries(singleOversizedZip, { maxEntryBytes: 256, maxTotalBytes: 1024 * 1024 }),
    ).toThrow(ImportPackageError);
    expect(() =>
      extractRelevantZipEntries(singleOversizedZip, { maxEntryBytes: 256, maxTotalBytes: 1024 * 1024 }),
    ).toThrow(/超过单文件上限|entry cap/);

    // 2) Cumulative declared total size across shards exceeds cap inside filter
    const multiShardZip = zipSync({
      "conversations-000.json": bigJson,
      "conversations-001.json": bigJson,
    });
    expect(() =>
      extractRelevantZipEntries(multiShardZip, {
        maxEntryBytes: bigJson.byteLength + 100,
        maxTotalBytes: bigJson.byteLength + 100,
      }),
    ).toThrow(/总解压体积超过上限|total uncompressed/);

    // 3) Compression ratio bomb on text entry rejected inside filter
    const ratioBombZip = zipSync({ "conversations.json": new Uint8Array(2 * 1024 * 1024) }, { level: 9 });
    expect(() => extractRelevantZipEntries(ratioBombZip)).toThrow(/zip-bomb|压缩率/);

    // 4) Traversal disguised as attachment or OS noise still rejected immediately inside filter
    const traversalImgZip = zipSync({ "../images/evil.png": new Uint8Array([1, 2, 3]) });
    expect(() => extractRelevantZipEntries(traversalImgZip)).toThrow(/unsafe|不安全/);
    const traversalNoiseZip = zipSync({ "../.DS_Store": strToU8("x") });
    expect(() => extractRelevantZipEntries(traversalNoiseZip)).toThrow(/unsafe|不安全/);
  });

  it("previewExternalChats returns accurate dry-run counts, capped sample_titles, and skipped_attachments", () => {
    const zipBytes = zipSync({
      "conversations.json": strToU8(JSON.stringify(sampleClaudeChats)),
      "dalle-generations/pic1.webp": new Uint8Array([1, 2, 3, 4]),
      "attachments/demo.png": new Uint8Array([5, 6, 7, 8]),
      "media/clip.mp4": new Uint8Array([9, 10, 11, 12]),
    });

    const preview = previewExternalChats(zipBytes, { filename: "export.zip" });
    expect(preview).toEqual({
      ok: true,
      detected_source: "claude_web",
      tool_id: "claude_desktop",
      total_conversations: 8,
      total_messages: 16,
      skipped_attachments: 3,
      sample_titles: [
        "Preview Conversation 1",
        "Preview Conversation 2",
        "Preview Conversation 3",
        "Preview Conversation 4",
        "Preview Conversation 5",
        "Preview Conversation 6",
      ],
      warnings: ["已自动跳过 3 个图片/音视频附件，仅提取文字对话记录"],
    });
  });

  it("handles POST /api/data/import-chats/preview end-to-end with ZERO DB writes, error handling, and rate limiting", async () => {
    const user = makeUser();
    const { db, store } = createStatefulMockDb([user]);
    const settings = makeSettings({ MEMENTO_IMPORT_MAX_UPLOAD_BYTES: String(1024 * 1024) });
    const app = createApp({ settings, db, redis: () => null });
    const token = await createAccessToken(user.id, user.role, settings.secretKey, 60);

    // Unauthenticated -> 401
    const unauth = await app.request("/api/data/import-chats/preview", { method: "POST" });
    expect(unauth.status).toBe(401);

    // Missing file -> 422
    const missingRes = await app.request("/api/data/import-chats/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: new FormData(),
    });
    expect(missingRes.status).toBe(422);

    // Unrecognized content -> 400
    const badForm = new FormData();
    badForm.set("file", new File([JSON.stringify({ nope: true })], "bad.json", { type: "application/json" }));
    const badRes = await app.request("/api/data/import-chats/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // Oversized file -> 413
    const bigForm = new FormData();
    bigForm.set("file", new File([new Uint8Array(1024 * 1024 + 10)], "big.zip", { type: "application/zip" }));
    const bigRes = await app.request("/api/data/import-chats/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: bigForm,
    });
    expect(bigRes.status).toBe(413);

    // Valid ZIP with attachments -> 200 dry-run preview with ZERO DB writes
    const zipBytes = zipSync({
      "conversations.json": strToU8(JSON.stringify(sampleClaudeChats)),
      "dalle-generations/img.webp": new Uint8Array([1, 2, 3]),
      "images/screenshot.png": new Uint8Array([4, 5, 6]),
    });
    const okForm = new FormData();
    okForm.set("file", new File([zipBytes], "claude-export.zip", { type: "application/zip" }));
    const okRes = await app.request("/api/data/import-chats/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: okForm,
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      detected_source: "claude_web",
      tool_id: "claude_desktop",
      total_conversations: 8,
      total_messages: 16,
      skipped_attachments: 2,
      sample_titles: [
        "Preview Conversation 1",
        "Preview Conversation 2",
        "Preview Conversation 3",
        "Preview Conversation 4",
        "Preview Conversation 5",
        "Preview Conversation 6",
      ],
      warnings: ["已自动跳过 2 个图片/音视频附件，仅提取文字对话记录"],
    });

    // Assert ZERO DB writes occurred during dry-run preview
    expect(store.machines).toHaveLength(0);
    expect(store.tools).toHaveLength(0);
    expect(store.documents).toHaveLength(0);
    expect(store.conversationMessages).toHaveLength(0);
    expect(store.documentSearch.size).toBe(0);
    expect(store.userMemories).toHaveLength(0);
    expect(store.counts).toEqual({
      docInserts: 0,
      docUpdates: 0,
      msgInserts: 0,
      msgDeletes: 0,
      searchUpserts: 0,
      memoryInserts: 0,
      memoryUpdates: 0,
    });

    // Rate limit check: 20 requests / 10 min allowed (already made 4 authed requests above), 21st returns 429
    for (let i = 0; i < 16; i++) {
      const f = new FormData();
      f.set("file", new File([zipBytes], "claude-export.zip", { type: "application/zip" }));
      const r = await app.request("/api/data/import-chats/preview", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: f,
      });
      expect(r.status).toBe(200);
    }
    const overLimitForm = new FormData();
    overLimitForm.set("file", new File([zipBytes], "claude-export.zip", { type: "application/zip" }));
    const throttled = await app.request("/api/data/import-chats/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: overLimitForm,
    });
    expect(throttled.status).toBe(429);
  });

  it("keeps chat-import.ts and every module under services/chat-import/ cleanly under 600 lines", () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const servicesDir = join(testDir, "..", "src", "services");
    const barrelPath = join(servicesDir, "chat-import.ts");
    const modularDir = join(servicesDir, "chat-import");

    const barrelLines = readFileSync(barrelPath, "utf8").split("\n").length;
    expect(barrelLines).toBeLessThan(600);

    const files = readdirSync(modularDir).filter((f) => f.endsWith(".ts")).sort();
    expect(files).toEqual(["parsers.ts", "store.ts", "types.ts", "zip-filter.ts"]);

    for (const file of files) {
      const lineCount = readFileSync(join(modularDir, file), "utf8").split("\n").length;
      expect(lineCount, `${file} must be < 600 lines (got ${lineCount})`).toBeLessThan(600);
    }
  });
});
