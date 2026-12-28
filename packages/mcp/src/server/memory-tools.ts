import { clampPagination } from "@memento/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Json } from "../remote.js";
import { identifierSchema, isoDateSchema, nonEmptyString } from "../toolsets.js";
import { coreMemory } from "./formatters.js";
import {
  arr,
  day,
  DEFAULT_CONVERSATION_MAX_CHARS,
  DEFAULT_OPEN_MAX_CHARS,
  DEFAULT_SEARCH_MAX_TOKENS,
  isNoise,
  MAX_SEARCH_SNIPPET_CHARS,
  obj,
  opening,
  RECALL_TOOL_CONCURRENCY,
  s,
  type McpToolContext,
} from "./shared.js";

/** Registers core memory search, recall, store, document/conversation readers, knowledge graph, and MEMORY.md tools. */
export function registerMemoryTools(server: McpServer, ctx: McpToolContext): void {
  const { remote, text, failed } = ctx;

  server.registerTool(
    "memory_search",
    {
      description: "Hybrid semantic + full-text search across past conversations, decisions, and knowledge.",
      inputSchema: {
        query: nonEmptyString(2000).describe("Search query"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 5)"),
        tool_filter: nonEmptyString(64).optional().describe("Tool filter (claude_code, codex, cursor, antigravity, workbuddy, obsidian)"),
        days: z.number().int().min(1).max(3650).optional().describe("Limit to last N days"),
        max_tokens: z.number().int().min(100).max(100_000).optional().describe("Token budget (default 4000)"),
      },
    },
    async ({ query, limit, tool_filter, days, max_tokens }) => {
      try {
        const results = await remote.search(query, limit ?? 5, tool_filter, days, max_tokens);
        if (!results.length) return text("No matching memories found.");
        const tokenBudget = max_tokens ?? DEFAULT_SEARCH_MAX_TOKENS;
        const charBudget = Math.max(400, tokenBudget * 4);
        const rendered: string[] = [];
        let usedChars = 0;
        let truncated = false;
        const sepLen = "\n---\n\n".length;

        for (let i = 0; i < results.length; i++) {
          const r = results[i]!;
          const header =
            `## Result ${i + 1}: ${s(r.title) || s(r.relative_path) || "Untitled"} (${s(r.tool_id)})\n` +
            `**Source**: ${s(r.relative_path)}\n**Date**: ${day(r.happened_at || r.synced_at)}\n` +
            (r.id ? `**Doc id**: \`${s(r.id)}\`\n` : "");
          const rawSnippet = s(r.snippet);
          const remainingBudget = charBudget - usedChars - (rendered.length > 0 ? sepLen : 0) - header.length - 4;
          if (rendered.length > 0 && remainingBudget < 80) {
            truncated = true;
            break;
          }
          const snippetCap = Math.min(MAX_SEARCH_SNIPPET_CHARS, Math.max(120, remainingBudget));
          const clipped = rawSnippet.length > snippetCap ? `${opening(rawSnippet, snippetCap)}…` : rawSnippet;
          if (rawSnippet.length > snippetCap) truncated = true;
          const block = `${header}\n${clipped}\n`;
          rendered.push(block);
          usedChars += (rendered.length > 1 ? sepLen : 0) + block.length;
          if (usedChars >= charBudget && i + 1 < results.length) {
            truncated = true;
            break;
          }
        }

        let out = rendered.join("\n---\n\n");
        if (truncated) {
          out += `\n\n_已按 max_tokens=${tokenBudget} 预算截断（显示 ${rendered.length}/${results.length} 条）；如需查看完整原文请调用 \`memory_open(doc_id)\`。_`;
        }
        return text(out);
      } catch (e) {
        return failed("Search failed", e);
      }
    },
  );

  server.registerTool(
    "memory_recall",
    {
      description: "List recent memories by category, project, or specific date.",
      inputSchema: {
        category: nonEmptyString(64).optional().describe("Category (conversation/memory/identity/plan/config/learning/skill/note; default conversation)"),
        project: nonEmptyString(200).optional().describe("Project name filter"),
        days: z.number().int().min(1).max(3650).optional().describe("Lookback days (default 7; ignored if date given)"),
        limit: z.number().int().min(1).max(100).optional().describe("Max items (default 10)"),
        date: isoDateSchema.optional().describe("Specific date YYYY-MM-DD (overrides days)"),
      },
    },
    async ({ category = "conversation", project, days = 7, limit = 10, date }) => {
      if (date) {
        try {
          const data = await remote.getDaily(date);
          const conversations = arr(obj(data.overview).conversations);
          if (!conversations.length) return text(`No conversations on ${date}.`);
          return text(
            [
              `# Conversations on ${date}\n`,
              ...conversations
                .slice(0, limit)
                .map((c) => `- [${s(c.tool_id)}] **${s(c.title) || s(c.id).slice(0, 8)}** (${Number(c.user_messages ?? 0)}↑ ${Number(c.assistant_messages ?? 0)}↓)`),
            ].join("\n"),
          );
        } catch (e) {
          return failed(`Could not load conversations for ${date}`, e);
        }
      }
      let tools: Json[];
      try {
        tools = await remote.get<Json[]>("/api/tools");
      } catch (e) {
        return failed("Failed to list tools", e);
      }
      // Skip tools known to have zero files overall or zero files in the requested category.
      const activeTools = tools.filter((tool) => {
        if (typeof tool.total_files === "number" && tool.total_files <= 0) return false;
        if (tool.categories && typeof tool.categories === "object" && !Array.isArray(tool.categories)) {
          const cats = tool.categories as Record<string, unknown>;
          const catCount = cats[category];
          return typeof catCount === "number" ? catCount > 0 : false;
        }
        return true;
      });
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      const files: Json[] = [];
      const errors: string[] = [];
      const perToolLimit = Math.min(200, Math.max(limit * 2, limit));
      const queryParams: Record<string, string | number | undefined> = {
        category,
        days,
        ...(project ? { project } : {}),
        limit: perToolLimit,
      };
      let cursor = 0;
      const worker = async () => {
        while (cursor < activeTools.length) {
          const tool = activeTools[cursor++]!;
          const toolId = s(tool.id);
          try {
            for (const f of await remote.get<Json[]>(`/api/tools/${encodeURIComponent(toolId)}/files`, queryParams)) {
              files.push({ ...f, _tool_id: toolId });
            }
          } catch (e) {
            errors.push(`${toolId || "unknown"}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      };
      if (activeTools.length > 0) {
        await Promise.all(Array.from({ length: Math.min(RECALL_TOOL_CONCURRENCY, activeTools.length) }, () => worker()));
      }
      if (activeTools.length > 0 && errors.length === activeTools.length) {
        return failed(
          `Failed to recall memories across all ${activeTools.length} tool(s)（请检查网络连接或在 Memento 桌面端重新登录）`,
          errors.slice(0, 3).join("; "),
        );
      }
      const eventTime = (f: Json) => s(f.happened_at) || s(f.synced_at);
      let filtered = files.filter((f) => eventTime(f) >= cutoff && !isNoise(f.relative_path));
      if (project) filtered = filtered.filter((f) => s(f.relative_path).toLowerCase().includes(project.toLowerCase()));
      filtered.sort((a, b) => eventTime(b).localeCompare(eventTime(a)));
      const partialNote =
        errors.length > 0 ? `\n\n_警告：部分工具拉取失败（${errors.length}/${activeTools.length}）：${errors.slice(0, 2).join("; ")}_` : "";
      if (!filtered.length) return text(`No ${category} memories in last ${days} days.${partialNote}`);
      return text(
        [
          `# Recent ${category} (last ${days} days)\n`,
          ...filtered.slice(0, limit).map((f) => `- [${s(f._tool_id)}] **${s(f.title) || s(f.relative_path)}** — ${day(f.happened_at || f.synced_at)}${f.id ? ` — \`${s(f.id)}\`` : ""}`),
        ].join("\n") + partialNote,
      );
    },
  );

  server.registerTool(
    "memory_store",
    {
      description: "Save an observation, decision, or fact to long-term memory.",
      inputSchema: {
        content: nonEmptyString(20_000).describe("Fact or observation to save"),
        entity_name: nonEmptyString(200).optional().describe("Related entity name"),
        entity_type: nonEmptyString(64).optional().describe("project/tool/concept/person/technology (default concept)"),
      },
    },
    async ({ content, entity_name, entity_type = "concept" }) => {
      try {
        const res = await remote.post<Json>("/api/memory/observations", { content, entity_name: entity_name ?? null, entity_type });
        return text(`Stored observation on entity **${s(res.entity_name) || entity_name || "Note"}** (${s(res.entity_id).slice(0, 8)}…)`);
      } catch (e) {
        return failed("Store failed", e);
      }
    },
  );

  server.registerTool(
    "memory_archive_chat",
    {
      description:
        "Archive a conversation summary or full transcript from a desktop/web/mobile AI client (Claude Desktop, Gemini, ChatGPT, etc.) into Memento's permanent conversation archive (idempotent via external_id) and optionally save key takeaways into long-term memory.",
      inputSchema: {
        title: nonEmptyString(200).describe("Conversation title"),
        source: z
          .enum(["claude_desktop", "claude_web", "gemini_app", "gemini", "chatgpt", "other"])
          .optional()
          .describe("Source client (claude_desktop, claude_web, gemini_app, gemini, chatgpt, other)"),
        summary: nonEmptyString(8000)
          .optional()
          .describe("Concise summary / key conclusions to archive and store in long-term memory"),
        messages: z
          .array(
            z.object({
              role: z.enum(["user", "assistant", "system"]),
              content: nonEmptyString(40_000),
              timestamp: nonEmptyString(64).optional(),
            }),
          )
          .max(500)
          .optional()
          .describe("Optional ordered conversation messages to archive"),
        external_id: nonEmptyString(200)
          .optional()
          .describe("Optional external conversation ID for idempotent updates without duplicates"),
        project: nonEmptyString(200).optional().describe("Optional related project name"),
        happened_at: nonEmptyString(64)
          .optional()
          .describe("Optional ISO date or timestamp when the conversation took place"),
      },
    },
    async ({ title, source, summary, messages, external_id, project, happened_at }) => {
      const hasSummary = Boolean(summary);
      const hasMessages = Array.isArray(messages) && messages.length > 0;
      if (!hasSummary && !hasMessages) {
        return failed("Archive failed", "Provide at least summary or non-empty messages");
      }
      try {
        const body: Record<string, unknown> = {
          title,
          ...(source ? { source } : {}),
          ...(summary ? { summary } : {}),
          ...(hasMessages ? { messages } : {}),
          ...(external_id ? { external_id } : {}),
          ...(project ? { project } : {}),
          ...(happened_at ? { happened_at } : {}),
        };
        const res = await remote.post<Json>("/api/data/archive-chat", body);
        const isUpdated =
          res.updated === true ||
          res.deduplicated === true ||
          res.created === false ||
          s(res.status).toLowerCase() === "updated" ||
          s(res.action).toLowerCase() === "updated";
        const docId = s(res.doc_id || res.document_id || res.id);
        const sourceTool = s(res.tool_id || res.source || res.source_tool) || source || "other";
        const rawMsgCount = res.message_count ?? res.messages_count ?? res.messages_saved;
        const messageCount =
          typeof rawMsgCount === "number" && Number.isFinite(rawMsgCount)
            ? rawMsgCount
            : hasMessages
              ? messages.length
              : 0;
        const memorySaved =
          res.memory_saved === true ||
          res.observation_saved === true ||
          Boolean(res.memory_id) ||
          Boolean(res.observation_id) ||
          (res.memory_saved !== false && res.observation_saved !== false && Boolean(res.entity_id));
        const actionLabel = isUpdated ? "Updated archived conversation (deduplicated)" : "Archived conversation";
        const resolvedTitle = s(res.title) || title;
        const details: string[] = [];
        if (docId) details.push(`Doc ID: \`${docId}\``);
        details.push(`Source: ${sourceTool}`);
        details.push(`Messages: ${messageCount}`);
        details.push(`Long-term memory: ${memorySaved ? "saved" : "not saved"}`);
        if (project) details.push(`Project: ${project}`);
        return text(`${actionLabel}: ${resolvedTitle}\n${details.join(" · ")}`);
      } catch (e) {
        return failed("Archive failed", e);
      }
    },
  );

  server.registerTool(
    "memory_open",
    {
      description: "Read a document by ID with optional character pagination.",
      inputSchema: {
        doc_id: identifierSchema(256).describe("Document ID"),
        offset_chars: z.number().int().min(0).max(10_000_000).optional().describe("Start offset (default 0)"),
        max_chars: z.number().int().min(100).max(200_000).optional().describe("Max chars (default 24000)"),
      },
    },
    async ({ doc_id, offset_chars = 0, max_chars = DEFAULT_OPEN_MAX_CHARS }) => {
      try {
        const requestedOffset = Math.max(0, Math.floor(offset_chars));
        const budget = Math.max(1, Math.floor(max_chars));
        const doc = await remote.get<Json>(`/api/documents/${encodeURIComponent(doc_id)}`, {
          offset_chars: requestedOffset,
          max_chars: budget,
        });
        let header =
          `# ${s(doc.title) || s(doc.relative_path) || "Untitled"}\n` +
          `**Tool**: ${s(doc.tool_id)}  ·  **Category**: ${s(doc.category)}  ·  **Date**: ${day(doc.happened_at || doc.synced_at)}\n` +
          `**Path**: \`${s(doc.relative_path)}\`\n`;
        if (doc.ai_summary) header += `\n**AI summary**: ${s(doc.ai_summary)}\n`;
        const content = s(doc.content);
        const rawTotal =
          typeof doc.total_chars === "number" && Number.isFinite(doc.total_chars) && doc.total_chars >= 0
            ? Math.floor(doc.total_chars)
            : undefined;
        const serverTruncated = doc.truncated === true;

        if (!content && (rawTotal === undefined || rawTotal === 0)) {
          return text(`${header}\n---\n(empty)`);
        }

        // Server-sliced response: server returned total_chars (or truncated=true) and bounded content <= max_chars.
        if ((rawTotal !== undefined || serverTruncated) && content.length <= budget) {
          const total = rawTotal;
          const rawStart =
            typeof doc.offset_chars === "number" && Number.isFinite(doc.offset_chars) && doc.offset_chars >= 0
              ? Math.floor(doc.offset_chars)
              : requestedOffset;
          const start = total !== undefined ? Math.max(0, Math.min(rawStart, total)) : rawStart;
          let slice = content;
          const hasMoreRaw = total !== undefined ? start + slice.length < total : serverTruncated;
          if (hasMoreRaw && slice.length === budget) {
            const minPreferred = Math.floor(budget * 0.8);
            const nl = slice.lastIndexOf("\n", budget);
            if (nl > minPreferred) slice = slice.slice(0, nl + 1);
          }
          const end = start + slice.length;
          if (total !== undefined) {
            if (start === 0 && end >= total && !serverTruncated) {
              return text(`${header}\n---\n${slice}`);
            }
            const remaining = Math.max(0, total - end);
            const hint =
              remaining > 0
                ? `\n\n---\n_已读区间：${start}-${end} / 共 ${total} 字符（剩余 ${remaining} 字符）。继续阅读请调用：\`memory_open(doc_id="${doc_id}", offset_chars=${end}, max_chars=${budget})\`_`
                : `\n\n---\n_已读区间：${start}-${end} / 共 ${total} 字符（已到文档末尾）。_`;
            return text(`${header}\n---\n${slice}${hint}`);
          }
          const hint = `\n\n---\n_已读区间：${start}-${end}（文档已截断）。继续阅读请调用：\`memory_open(doc_id="${doc_id}", offset_chars=${end}, max_chars=${budget})\`_`;
          return text(`${header}\n---\n${slice}${hint}`);
        }

        // Older server fallback (total_chars absent or content.length > max_chars): slice client-side.
        const total = content.length;
        const start = Math.max(0, Math.min(requestedOffset, total));
        let end = Math.min(total, start + budget);
        if (end < total) {
          const minPreferred = start + Math.floor(budget * 0.8);
          const nl = content.lastIndexOf("\n", end);
          if (nl > minPreferred) end = nl + 1;
        }
        const slice = content.slice(start, end);
        if (start === 0 && end >= total) {
          return text(`${header}\n---\n${slice}`);
        }
        const remaining = total - end;
        const hint =
          remaining > 0
            ? `\n\n---\n_已读区间：${start}-${end} / 共 ${total} 字符（剩余 ${remaining} 字符）。继续阅读请调用：\`memory_open(doc_id="${doc_id}", offset_chars=${end}, max_chars=${budget})\`_`
            : `\n\n---\n_已读区间：${start}-${end} / 共 ${total} 字符（已到文档末尾）。_`;
        return text(`${header}\n---\n${slice}${hint}`);
      } catch (e) {
        return failed("Failed to fetch document", e);
      }
    },
  );

  server.registerTool(
    "memory_conversation",
    {
      description: "Read conversation messages by doc ID with pagination and optional thinking blocks.",
      inputSchema: {
        doc_id: identifierSchema(256).describe("Conversation doc ID"),
        limit: z.number().int().min(1).max(200).optional().describe("Max messages (default 50, max 200)"),
        offset: z.number().int().min(0).max(100_000).optional().describe("Message offset (default 0)"),
        max_chars: z.number().int().min(200).max(200_000).optional().describe("Char budget (default 32000)"),
        include_thinking: z.boolean().optional().describe("Include thinking blocks (default false)"),
      },
    },
    async ({ doc_id, limit = 50, offset = 0, max_chars = DEFAULT_CONVERSATION_MAX_CHARS, include_thinking = false }) => {
      const { limit: safeLimit, offset: safeOffset } = clampPagination(
        { limit, offset },
        { defaultLimit: 50, minLimit: 1, maxLimit: 200, maxOffset: 100_000 },
      );
      try {
        const data = await remote.get<Json>(`/api/conversations/${encodeURIComponent(doc_id)}/messages`, {
          limit: safeLimit,
          offset: safeOffset,
        });
        const msgs = arr(data.messages);
        const total = Number(data.total ?? msgs.length);
        if (!msgs.length) return text(`No messages in document ${doc_id}.`);
        const budget = Math.max(200, max_chars);
        const bodyParts: string[] = [];
        let usedChars = 0;
        let rendered = 0;
        let truncatedByBudget = false;
        const headerOverhead = 140;
        const footerReserve = 180;
        const bodyBudget = Math.max(100, budget - headerOverhead - footerReserve);

        for (const m of msgs) {
          const ts = s(m.timestamp).slice(0, 19).replace("T", " ");
          let head = `## ${s(m.role) || "?"}${ts ? ` (${ts})` : ""}`;
          if (m.tool_name) head += ` — tool: \`${s(m.tool_name)}\``;
          const chunks = [head];
          if (include_thinking && m.thinking) chunks.push(`> _thinking_: ${s(m.thinking)}`);
          chunks.push(s(m.content) || "(no text)");
          const block = chunks.join("\n\n");
          const sep = rendered > 0 ? 2 : 0;

          if (rendered > 0 && usedChars + sep + block.length > bodyBudget) {
            truncatedByBudget = true;
            break;
          }
          if (rendered === 0 && block.length > bodyBudget) {
            bodyParts.push(`${block.slice(0, bodyBudget)}…`);
            usedChars = bodyBudget + 1;
            rendered = 1;
            truncatedByBudget = true;
            break;
          }
          bodyParts.push(block);
          usedChars += sep + block.length;
          rendered++;
        }

        const nextOffset = safeOffset + rendered;
        const header = `# Conversation ${doc_id}\n*Messages ${safeOffset + 1}-${nextOffset} of ${total}*\n`;
        const parts = [header, ...bodyParts];
        if (truncatedByBudget) {
          parts.push(
            `---\n_输出已达到 ${budget} 字符预算上限（本页返回 ${rendered}/${msgs.length} 条消息）。续读下一段请传入 \`offset=${nextOffset}\`（\`memory_conversation(doc_id="${doc_id}", offset=${nextOffset})\`）。_`,
          );
        } else if (nextOffset < total) {
          parts.push(
            `---\n_还有 ${total - nextOffset} 条后续消息，续读请传入 \`offset=${nextOffset}\`（\`memory_conversation(doc_id="${doc_id}", offset=${nextOffset})\`）。_`,
          );
        }
        return text(parts.join("\n\n"));
      } catch (e) {
        return failed("Failed to fetch conversation", e);
      }
    },
  );

  server.registerTool(
    "memory_graph",
    {
      description: "Inspect a knowledge-graph entity: summary, observations, and relations.",
      inputSchema: {
        entity_name: nonEmptyString(200).describe("Entity name (fuzzy match)"),
        limit: z.number().int().min(1).max(50).optional().describe("Max candidates (default 5)"),
      },
    },
    async ({ entity_name, limit = 5 }) => {
      let hits: Json[];
      try {
        hits = await remote.get<Json[]>("/api/memory/search", { q: entity_name, limit });
      } catch (e) {
        return failed("Graph search failed", e);
      }
      const entities = hits.filter((h) => h.type === "entity");
      if (!entities.length) {
        const obs = hits.filter((h) => h.type === "observation");
        if (!obs.length) return text(`No entity matching '${entity_name}'.`);
        return text([`# Observations mentioning '${entity_name}'\n`, ...obs.slice(0, limit).map((o) => `- **${s(o.name)}**: ${s(o.content)}`)].join("\n"));
      }
      const primary = entities[0]!;
      let detail: Json;
      try {
        detail = await remote.get<Json>(`/api/memory/entities/${encodeURIComponent(s(primary.id))}`);
      } catch (e) {
        return failed(`Found entity '${s(primary.name)}' but detail fetch failed`, e);
      }
      const parts = [`# ${s(detail.name) || s(primary.name)} (${s(detail.type) || s(detail.entity_type)})`];
      if (detail.summary) parts.push(`\n${s(detail.summary)}`);
      const outgoing = arr(detail.outgoing_relations ?? detail.outgoing);
      const incoming = arr(detail.incoming_relations ?? detail.incoming);
      if (outgoing.length) parts.push("\n## Relations (outgoing)", ...outgoing.slice(0, 20).map((r) => `- ${s(r.relation)} → **${s(r.target_name)}** (${s(r.target_type)})`));
      if (incoming.length)
        parts.push("\n## Relations (incoming)", ...incoming.slice(0, 20).map((r) => `- **${s(r.source_name)}** (${s(r.source_type)}) → ${s(r.relation)} → here`));
      const observations = arr(detail.observations);
      if (observations.length) parts.push("\n## Observations", ...observations.slice(0, 20).map((o) => `- ${o.observed_at ? `[${day(o.observed_at)}] ` : ""}${s(o.content)}`));
      if (entities.length > 1) parts.push("\n## Other candidates", ...entities.slice(1, limit).map((e) => `- ${s(e.name)} (${s(e.entity_type)})`));
      return text(parts.join("\n"));
    },
  );

  server.registerTool(
    "memory_core",
    {
      description: "Get consolidated core memory (MEMORY.md); omits pitfalls unless category='pitfall'.",
      inputSchema: { category: nonEmptyString(64).optional().describe("rule/architecture/preference/project/general/pitfall") },
    },
    async ({ category }) => {
      try {
        return text(await coreMemory(remote, category));
      } catch (e) {
        return failed("Core memory fetch failed", e);
      }
    },
  );
}
