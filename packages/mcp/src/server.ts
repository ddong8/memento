import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Json, RemoteClient } from "./remote.js";

const PACKAGE_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

function localUserBlueprintPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  let home = platform === "win32" ? env.USERPROFILE || env.HOME || homedir() : env.HOME || homedir();
  if (platform === "darwin" && home.includes("/Library/Containers/")) home = home.split("/Library/Containers/")[0] || home;
  return join(home, ".memento", "USER_BLUEPRINT.md");
}

function readLocalUserBlueprint(): string | null {
  try {
    const p = localUserBlueprintPath();
    if (existsSync(p)) {
      const content = readFileSync(p, "utf8").trim();
      if (content) return content;
    }
  } catch {
    // unreadable local user blueprint
  }
  return null;
}

export const INSTRUCTIONS =
  "Personal AI memory — search conversations, recall knowledge, explore project context from your Memento data. " +
  "At the start of a session or before architectural changes, read the opening section \"0. 速览与章节索引\" of CODE_BLUEPRINT.md (the code blueprint; PROJECT_BLUEPRINT.md from older clients) in the project root and then only the sections you need by its line numbers (or call memory_blueprint, which returns that summary; pass section for more); pass project_name='me' (or read ~/.memento/USER_BLUEPRINT.md) for the user's cross-project, technical, business, and disciplinary blueprint. " +
  "For instant mental alignment (心领神会) with the user's implicit intent, domain mindset, scenario iron rules, active graph entities, and pitfalls, call mind_resonance. " +
  "Before deploying, releasing, migrating a database, deleting or changing data, pushing, or changing config, " +
  "call memory_check_rule: it returns the user's iron rules, pitfalls hit before on similar work, and skills to follow. " +
  "After a failure whose cause you found and fixed, call memory_pitfall. When the user says to do something later, " +
  "call todo_add; when asked what's left, call todo_list. " +
  "To have work done on one of the user's other machines (a coding agent in a project folder there, or a shell command), " +
  "use device_list, task_start, then task_status with wait_seconds; answer its questions or approvals with task_reply.";

const s = (v: unknown): string => (v == null ? "" : String(v));
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Json[]) : []);
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const day = (v: unknown) => s(v).slice(0, 10);
/** Subagent sidecars and transient files that only clutter lists. */
const isNoise = (path: unknown) => s(path).endsWith(".meta.json") || s(path).includes(".resolved");
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string): Text => ({ content: [{ type: "text", text: t }] });
const failed = (what: string, e: unknown): Text => ({
  content: [{ type: "text", text: `${what}: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});

const LIST_CACHE_TTL_MS = 15_000;
const projectsCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const devicesCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();

async function cachedProjects(remote: RemoteClient): Promise<Json[]> {
  const now = Date.now();
  const hit = projectsCache.get(remote);
  if (hit && hit.baseUrl === remote.baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const items = await remote.get<Json[]>("/api/projects");
  projectsCache.set(remote, { baseUrl: remote.baseUrl, at: now, items });
  return items;
}

async function cachedDevices(remote: RemoteClient, force = false): Promise<Json[]> {
  const now = Date.now();
  const hit = devicesCache.get(remote);
  if (!force && hit && hit.baseUrl === remote.baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const items = await remote.get<Json[]>("/api/devices");
  devicesCache.set(remote, { baseUrl: remote.baseUrl, at: now, items });
  return items;
}

async function findProject(remote: RemoteClient, name: string): Promise<Json | undefined> {
  const projects = await cachedProjects(remote);
  const q = name.toLowerCase();
  return projects.find((p) => s(p.title).toLowerCase().includes(q));
}

/** The code blueprint is CODE_BLUEPRINT.md; clients before 1.0.134 wrote PROJECT_BLUEPRINT.md. */
const CODE_BLUEPRINT_FILES = ["CODE_BLUEPRINT.md", "PROJECT_BLUEPRINT.md"];

export function isCodeBlueprintPath(path: string): boolean {
  return CODE_BLUEPRINT_FILES.some((name) => path === name || path.endsWith(`/${name}`));
}

/** The repo's own code blueprint on this machine, under either name (the new one first). */
function localCodeBlueprint(root: string): string | null {
  for (const name of CODE_BLUEPRINT_FILES) {
    const file = join(root, name);
    if (existsSync(file)) return file;
  }
  return null;
}

const sectionNumber = (heading: string) => heading.match(/^##\s+(\d+(?:\.\d+)?)\./)?.[1];

/**
 * Part of a blueprint (CODE_BLUEPRINT.md / USER_BLUEPRINT.md): "summary" is everything through
 * the "## 0." quick summary and section index; "all" the whole file; or section numbers ("3", "4,6.5").
 * A blueprint from before the summary section gets its opening lines and the list of sections.
 */
export function blueprintSection(md: string, section = "summary"): string {
  const want = section.trim().toLowerCase() || "summary";
  if (want === "all" || want === "full") return md;
  const lines = md.split("\n");
  const heads = lines.flatMap((l, i) => (l.startsWith("## ") ? [{ l, i }] : []));
  const sectionList = heads.map((h) => `- ${h.l.slice(3)} (line ${h.i + 1})`);
  if (want === "summary") {
    const zero = heads.findIndex((h) => sectionNumber(h.l) === "0");
    if (zero >= 0) {
      const end = heads[zero + 1]?.i ?? lines.length;
      return `${lines.slice(0, end).join("\n").trimEnd()}\n\n_Quick summary only: pass section="<number>" (e.g. "3" or "4,6.5") or "all" for more._`;
    }
    const head = lines.slice(0, 80).join("\n").trimEnd();
    const later = heads.filter((h) => h.i >= 80).map((h) => `- ${h.l.slice(3)} (line ${h.i + 1})`);
    return `${head}${later.length ? `\n\n## More sections\n${later.join("\n")}` : ""}\n\n_Opening only: pass section="<number>" or "all" for more._`;
  }
  const wanted = new Set(want.split(/[\s,，、]+/).filter(Boolean).map((w) => w.replace(/\.$/, "")));
  const parts = heads.flatMap((h, k) => {
    const n = sectionNumber(h.l);
    return n && wanted.has(n) ? [lines.slice(h.i, heads[k + 1]?.i ?? lines.length).join("\n").trimEnd()] : [];
  });
  return parts.length ? parts.join("\n\n") : `No section "${section}" in this blueprint. Sections:\n${sectionList.join("\n")}`;
}

/**
 * Part of a BUSINESS_BLUEPRINT.md for section="business[:…]": "business" is the generated index (summary,
 * check result, section lines) with the rules the user set for the project that no entry carries yet;
 * "business:all" the whole file; "business:3" a section by number.
 */
export function businessSection(md: string, section: string, uncovered: string[] = []): string {
  const sub = section.trim().toLowerCase().replace(/^business[:：]?/, "").trim() || "summary";
  if (sub === "all" || sub === "full") return md;
  if (sub !== "summary") return blueprintSection(md, sub);
  const lines = md.split("\n");
  const a = lines.findIndex((l) => l.startsWith("<!-- memento:business-index:start"));
  const b = lines.findIndex((l) => l.startsWith("<!-- memento:business-index:end"));
  const head = a >= 0 && b > a ? [...lines.slice(0, a), ...lines.slice(a + 1, b)] : lines.slice(0, 40);
  const out = [head.join("\n").trimEnd()];
  if (uncovered.length) out.push("", "### 用户给这个项目定的规则里，业务蓝图还没写的", ...uncovered.map((r) => `- ${r}`));
  out.push("", '_Index only: pass section="business:<number>" (e.g. "business:3" for the rules) or "business:all"._');
  return out.join("\n");
}

const DOC_OPENING_CHARS = 400;
const DEFAULT_OPEN_MAX_CHARS = 24_000;
const DEFAULT_CONVERSATION_MAX_CHARS = 32_000;
const DEFAULT_CONTEXT_MAX_CHARS = 24_000;

/** The whole lines of `md` that fit in `max` characters (at least the first line, cut). */
function opening(md: string, max: number): string {
  if (md.length <= max) return md;
  let end = md.lastIndexOf("\n", max);
  if (end <= 0) end = max;
  return md.slice(0, end).trimEnd();
}

export function todoLine(t: Json): string {
  const extra = [t.due ? `due ${s(t.due)}` : "", s(t.project)].filter(Boolean);
  return `- [${s(t.id).slice(0, 8)}] ${s(t.title)}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

/** The best matching published skill for `query`, by slug and word overlap. */
export function bestSkill(skills: Json[], query: string): Json | undefined {
  const q = query.toLowerCase();
  const words = q.replaceAll("-", " ").split(/\s+/).filter((w) => w.length > 1);
  const terms = words.length ? words : [q];
  const score = (sk: Json) => {
    const hay = `${s(sk.slug)} ${s(sk.title)} ${s(sk.description)} ${s(sk.project)}`.toLowerCase();
    return (s(sk.slug) === q ? 10 : 0) + terms.filter((w) => hay.includes(w)).length;
  };
  let best: Json | undefined;
  let bestScore = 0;
  for (const sk of skills) {
    const sc = score(sk);
    if (sc > bestScore) {
      best = sk;
      bestScore = sc;
    }
  }
  return best;
}

export async function dailySummary(remote: RemoteClient, date?: string): Promise<string> {
  const target = date || localToday();
  const data = await remote.getDaily(target);
  const total = Number(data.total_messages ?? 0);
  if (!total) return `No activity recorded on ${target}.`;
  const overview = obj(data.overview);
  const toolStats = obj(overview.tool_stats) as Record<string, number>;
  const conversations = arr(overview.conversations);
  const summaries = arr(data.summaries);
  const parts = [`# Activity Summary — ${target}`, `\n**Total messages**: ${total}\n`, "## Tools"];
  for (const [tool, count] of Object.entries(toolStats).sort((a, b) => b[1] - a[1])) parts.push(`- **${tool}**: ${count} messages`);
  if (conversations.length) {
    parts.push("\n## Top Conversations");
    for (const c of conversations.slice(0, 10)) {
      parts.push(`- [${s(c.tool_id)}] **${s(c.title) || s(c.id).slice(0, 8)}** (${Number(c.user_messages ?? 0)}↑ ${Number(c.assistant_messages ?? 0)}↓)`);
    }
  }
  if (summaries.length) for (const sm of summaries) parts.push(`\n## ${s(sm.title) || "AI Summary"}\n${s(sm.summary)}`);
  else parts.push(`\n*No AI summary yet. Generate one at ${remote.baseUrl}/daily/${target}*`);
  return parts.join("\n");
}

export async function projectContext(remote: RemoteClient, projectName: string, maxChars = DEFAULT_CONTEXT_MAX_CHARS): Promise<string> {
  const budget = Math.max(200, Math.floor(maxChars));
  const match = await findProject(remote, projectName);
  if (!match) return `No project found matching '${projectName}'.`;
  const project = await remote.get<Json>(`/api/projects/${encodeURIComponent(s(match.id))}`, { include_content: "true" });
  const headerParts = [`# Project: ${s(project.title) || projectName}`, `**Tool**: ${s(project.tool_id)}`];
  const localSourcePath = s(project.source_path);
  if (localSourcePath) headerParts.push(`**Path**: \`${localSourcePath}\``);

  let codebaseBp = s(project.codebase_blueprint);
  if (localSourcePath) {
    try {
      const localBpFile = localCodeBlueprint(localSourcePath);
      if (localBpFile) codebaseBp = readFileSync(localBpFile, "utf8");
    } catch {
      // fallback to remote codebase_blueprint
    }
  }
  if (codebaseBp) {
    headerParts.push(
      "\n## Living Codebase Architecture Blueprint\n",
      blueprintSection(codebaseBp, "summary"),
      `\n_Other sections: memory_blueprint(project_name="${s(project.title) || projectName}", section="<number>")._`,
    );
  }

  const docs = arr(project.documents).filter((d) => !isNoise(d.relative_path) && !(codebaseBp && isCodeBlueprintPath(s(d.relative_path))));
  const inlined = docs.filter((d) => d.content);
  const listed = docs.filter((d) => !d.content);

  const footerParts: string[] = [];
  if (listed.length) {
    footerParts.push(`\n## Other documents (${listed.length})`);
    for (const d of listed.slice(0, 20)) footerParts.push(`- [${s(d.category)}] ${s(d.title) || s(d.relative_path)} — \`${s(d.id)}\``);
  }

  const headerText = headerParts.join("\n");
  const footerText = footerParts.join("\n");
  const parts: string[] = [headerText];

  if (inlined.length) {
    const docBlocks = inlined.map((d) => {
      const idNote = d.id ? `  ·  doc id \`${s(d.id)}\`` : "";
      const metaLines = [
        `\n### [${s(d.category)}] ${s(d.title) || s(d.relative_path)}`,
        `*${s(d.relative_path)}*${idNote}`,
      ];
      if (d.ai_summary) metaLines.push(`\n**AI summary**: ${s(d.ai_summary)}`);
      return {
        id: s(d.id),
        meta: metaLines.join("\n"),
        content: s(d.content),
      };
    });

    const fullCurated = [
      `\n## Curated documents (${inlined.length})`,
      ...docBlocks.map((b) => `${b.meta}\n\n${b.content}`),
    ].join("\n");

    const baseOverhead = headerText.length + footerText.length + 4;
    if (baseOverhead + fullCurated.length <= budget) {
      parts.push(fullCurated);
    } else {
      // Over character budget: summarize/truncate curated docs cleanly and guide caller to memory_open(doc_id)
      const curatedParts = [`\n## Curated documents (${inlined.length})`];
      const reserveForNotice = 220;
      let remaining = Math.max(0, budget - baseOverhead - curatedParts[0]!.length - reserveForNotice);
      let truncatedCount = 0;

      for (let i = 0; i < docBlocks.length; i++) {
        const b = docBlocks[i]!;
        const docsLeft = docBlocks.length - i;
        if (remaining <= b.meta.length + 20) {
          // Even metadata alone is tight: emit compact one-liner with doc id so the caller can drill in
          const compact = `\n- ${b.meta.split("\n")[1] ?? b.meta.trim()}${b.id ? ` — call \`memory_open("${b.id}")\`` : ""}`;
          curatedParts.push(compact);
          remaining = Math.max(0, remaining - compact.length - 1);
          truncatedCount++;
          continue;
        }
        const availForBody = Math.max(0, remaining - b.meta.length - 4);
        const fairShare = Math.max(DOC_OPENING_CHARS, Math.floor(availForBody / docsLeft));
        const cap = Math.min(availForBody, fairShare);
        if (b.content.length <= cap) {
          const block = `${b.meta}\n\n${b.content}`;
          curatedParts.push(block);
          remaining = Math.max(0, remaining - block.length - 1);
        } else {
          const snippet = cap >= 60 ? opening(b.content, cap) : "";
          const more = b.id
            ? `\n… _(已按预算截断，原文共 ${b.content.length} 字符；调用 \`memory_open(doc_id="${b.id}")\` 查看全文)_`
            : `\n… _(已按预算截断，原文共 ${b.content.length} 字符)_`;
          const block = snippet ? `${b.meta}\n\n${snippet}${more}` : `${b.meta}${more}`;
          curatedParts.push(block);
          remaining = Math.max(0, remaining - block.length - 1);
          truncatedCount++;
        }
      }
      if (truncatedCount > 0) {
        curatedParts.push(
          `\n_以上 ${truncatedCount} 篇精选文档已按 ${budget} 字符总预算摘要截断；如需完整原文，请使用 \`memory_open(doc_id)\` 钻取，或传更大 \`max_chars\`。_`,
        );
      }
      parts.push(curatedParts.join("\n"));
    }
  }

  if (footerText) parts.push(footerText);
  const combined = parts.join("\n");
  if (combined.length <= budget + 400) return combined;
  const trimmed = opening(combined, Math.max(100, budget - 160));
  return `${trimmed}\n\n_输出已按 ${budget} 字符预算截断（原文共 ${combined.length} 字符）；请使用 \`memory_open(doc_id)\` 或 \`memory_blueprint\` 按需钻取全文。_`;
}

async function coreMemory(remote: RemoteClient, category?: string): Promise<string> {
  // Pitfalls are most of it and memory_check_rule picks the ones that fit the work at hand
  if (!category) return s((await remote.get<Json>("/api/memory/core/markdown", { exclude: "pitfall" })).markdown);
  const memories = (await remote.get<Json[]>("/api/memory/core", { active_only: "true", recall: "true", category })).filter((m) => !m.is_folder);
  if (!memories.length) return `No core memories found for category '${category}'.`;
  return [`# Core Memories (${category})`, ...memories.map((m) => `- **[${s(m.key)}]** (${s(m.confidence ?? 1)}): ${s(m.content)}`)].join("\n");
}

/** The Memento MCP server: tools and resources over the remote API. */
export function createServer(remote: RemoteClient, version = PACKAGE_VERSION): McpServer {
  const server = new McpServer({ name: "Memento", version }, { instructions: INSTRUCTIONS });

  // ---- find ----------------------------------------------------------------

  server.registerTool(
    "memory_search",
    {
      description:
        "Search your personal AI memory using semantic + full-text hybrid search. Use this to find past conversations, decisions, solutions, and knowledge from all your AI tools (Claude Code, Cursor, Codex, Windsurf, etc.).",
      inputSchema: {
        query: z.string().describe("Natural language search query"),
        limit: z.number().int().optional().describe("Max results to return (default 5)"),
        tool_filter: z.string().optional().describe("Optional tool filter (claude_code, codex, cursor, antigravity, workbuddy, openclaw, obsidian)"),
        days: z.number().int().optional().describe("Optional time filter — only search last N days"),
        max_tokens: z.number().int().optional().describe("Optional total token budget for returned passages (default 4000)"),
      },
    },
    async ({ query, limit, tool_filter, days, max_tokens }) => {
      try {
        const results = await remote.search(query, limit ?? 5, tool_filter, days, max_tokens);
        if (!results.length) return text("No matching memories found.");
        return text(
          results
            .map(
              (r, i) =>
                `## Result ${i + 1}: ${s(r.title) || s(r.relative_path) || "Untitled"} (${s(r.tool_id)})\n` +
                `**Source**: ${s(r.relative_path)}\n**Date**: ${day(r.happened_at || r.synced_at)}\n` +
                (r.id ? `**Doc id**: \`${s(r.id)}\`\n` : "") +
                `\n${s(r.snippet)}\n`,
            )
            .join("\n---\n\n"),
        );
      } catch (e) {
        return failed("Search failed", e);
      }
    },
  );

  server.registerTool(
    "memory_recall",
    {
      description: "Recall recent memories by category, project, and optional date.",
      inputSchema: {
        category: z.string().optional().describe("Memory category (conversation, memory, identity, plan, config, learning, skill, note); default conversation"),
        project: z.string().optional().describe("Optional project name filter"),
        days: z.number().int().optional().describe("How far back to look (default 7 days, ignored if date given)"),
        limit: z.number().int().optional().describe("Max items to return (default 10)"),
        date: z.string().optional().describe("Optional specific date (YYYY-MM-DD), overrides days"),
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
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      const files: Json[] = [];
      const errors: string[] = [];
      await Promise.all(
        tools.map(async (tool) => {
          const toolId = s(tool.id);
          try {
            for (const f of await remote.get<Json[]>(`/api/tools/${encodeURIComponent(toolId)}/files`, { category })) files.push({ ...f, _tool_id: toolId });
          } catch (e) {
            errors.push(`${toolId || "unknown"}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }),
      );
      if (tools.length > 0 && errors.length === tools.length) {
        return failed(
          `Failed to recall memories across all ${tools.length} tool(s)（请检查网络连接或在 Memento 桌面端重新登录）`,
          errors.slice(0, 3).join("; "),
        );
      }
      const eventTime = (f: Json) => s(f.happened_at) || s(f.synced_at);
      let filtered = files.filter((f) => eventTime(f) >= cutoff && !isNoise(f.relative_path));
      if (project) filtered = filtered.filter((f) => s(f.relative_path).toLowerCase().includes(project.toLowerCase()));
      filtered.sort((a, b) => eventTime(b).localeCompare(eventTime(a)));
      const partialNote =
        errors.length > 0 ? `\n\n_警告：部分工具拉取失败（${errors.length}/${tools.length}）：${errors.slice(0, 2).join("; ")}_` : "";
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
    "memory_context",
    {
      description:
        "Get project context — meta + curated docs (identity / memory / plan / learning / note, summarized when exceeding the character budget), plus a list of recent conversations. Conversation bodies are not inlined — use memory_conversation(doc_id) to drill into one, memory_open(doc_id) for full doc text, or memory_blueprint(project_name) for everything including knowledge-graph context.",
      inputSchema: {
        project_name: z.string().describe("Project name to look up (fuzzy match)"),
        max_chars: z.number().int().positive().optional().describe("Total character budget for the returned context (default 24000)"),
      },
    },
    async ({ project_name, max_chars }) => {
      try {
        return text(await projectContext(remote, project_name, max_chars ?? DEFAULT_CONTEXT_MAX_CHARS));
      } catch (e) {
        return failed("Project lookup failed", e);
      }
    },
  );

  server.registerTool(
    "memory_blueprint",
    {
      description:
        "One-shot project or user blueprint — pass a project name for project meta + living codebase architecture blueprint + curated docs + recent conversations + knowledge-graph entities, or pass 'me' / 'user' for the user's cross-project, technical, business domain, and academic discipline blueprint (USER_BLUEPRINT.md).",
      inputSchema: {
        project_name: z.string().describe("Project name (fuzzy match), or 'me' / 'user' for the User Blueprint"),
        recent_conversations: z.number().int().optional().describe("How many recent conversation summaries to include (default 10; 0 to omit)"),
        section: z
          .string()
          .optional()
          .describe('Which part of the blueprint: "summary" (default: quick summary + line-numbered section index), "all", or section numbers like "3" or "4,6.5". "business" for the business blueprint (BUSINESS_BLUEPRINT.md: the user\'s rules, terms, flows and state ownership tied to code, with its check result), "business:3" for one of its sections, "business:all" for all of it'),
      },
    },
    async ({ project_name, recent_conversations = 10, section = "summary" }) => {
      const wantBusiness = /^business/i.test(section.trim());
      const onlySections = !wantBusiness && !["summary", "all", "full", ""].includes(section.trim().toLowerCase());
      if (["me", "user", "global", "个人", "用户", "user_blueprint"].includes(project_name.trim().toLowerCase())) {
        try {
          const ubp = await remote.get<Json>("/api/profile/blueprint");
          const md = s(ubp.markdown);
          if (md) return text(blueprintSection(md, section));
          const localMd = readLocalUserBlueprint();
          if (localMd) return text(blueprintSection(localMd, section));
          return text("No user blueprint found yet (neither on the server nor at ~/.memento/USER_BLUEPRINT.md).");
        } catch (e) {
          const localMd = readLocalUserBlueprint();
          if (localMd) return text(blueprintSection(localMd, section));
          return failed("User blueprint fetch failed", e);
        }
      }
      let match: Json | undefined;
      try {
        match = await findProject(remote, project_name);
      } catch (e) {
        return failed("Failed to list projects", e);
      }
      if (!match) return text(`No project found matching '${project_name}'.`);
      let bp: Json;
      try {
        bp = await remote.get<Json>(`/api/projects/${encodeURIComponent(s(match.id))}/blueprint`, { recent_convs: recent_conversations });
      } catch (e) {
        return failed("Blueprint fetch failed", e);
      }
      const proj = obj(bp.project);
      const counts = obj(bp.counts);
      const out = [
        `# Blueprint — ${s(proj.title) || project_name}`,
        `**Tool**: \`${s(proj.tool_id)}\`  ·  **Path**: \`${s(proj.source_path) || "?"}\``,
        `_curated=${s(counts.curated_docs ?? 0)} · recent_convs=${s(counts.recent_conversations ?? 0)} · entities=${s(counts.entities ?? 0)} · observations=${s(counts.total_observations ?? 0)}_`,
        "",
      ];
      let codebaseBp = s(bp.codebase_blueprint);
      const localSourcePath = s(proj.source_path);
      if (localSourcePath) {
        try {
          const localBpFile = localCodeBlueprint(localSourcePath);
          if (localBpFile) codebaseBp = readFileSync(localBpFile, "utf8");
        } catch {
          // fallback to remote codebase_blueprint
        }
      }
      let businessBp = s(bp.business_blueprint);
      if (localSourcePath) {
        try {
          const localBiz = join(localSourcePath, "BUSINESS_BLUEPRINT.md");
          if (existsSync(localBiz)) businessBp = readFileSync(localBiz, "utf8");
        } catch {
          // fallback to the uploaded copy
        }
      }
      const uncovered = arr(bp.business_uncovered_rules).map((r) => s(r));
      if (wantBusiness) {
        if (businessBp) return text(`${out[0]}\n\n${businessSection(businessBp, section, uncovered)}`);
        const rules = uncovered.length ? `\n\n用户给这个项目定的规则（${uncovered.length} 条）：\n${uncovered.map((r) => `- ${r}`).join("\n")}` : "";
        return text(`${out[0]}\n\nNo BUSINESS_BLUEPRINT.md for this project yet (the project page can send an agent to write one; or run \`project_blueprint.mjs --business-init\` in the repo).${rules}`);
      }
      if (onlySections) {
        // Asked for particular sections: just those, without docs, graph and conversations
        return text(codebaseBp ? `${out[0]}\n\n${blueprintSection(codebaseBp, section)}` : `${out[0]}\n\nNo codebase blueprint for this project yet.`);
      }
      if (codebaseBp) {
        out.push("## Living Codebase Architecture Blueprint", "", blueprintSection(codebaseBp, section), "");
      }
      const check = obj(bp.business_check);
      if (businessBp || uncovered.length) {
        out.push("## Business Blueprint (BUSINESS_BLUEPRINT.md)", "");
        if (businessBp && check.rules !== undefined) {
          out.push(`规则 ${s(check.rules)}（✅ ${s(check.ok)} · ⚠️ ${s(check.warn)} · ❌ ${s(check.fail)}）· 流程 ${s(check.flows)} · 术语 ${s(check.terms)} · 状态 ${s(check.states)}`);
        } else if (!businessBp) out.push("这个项目还没有业务蓝图。");
        if (uncovered.length) out.push(`用户给这个项目定的规则里，有 ${uncovered.length} 条业务蓝图还没写。`);
        out.push('_section="business" for its index and the missing rules, "business:3" for the rules._', "");
      }
      // The summary keeps within a tool result: whole documents only with section="all"
      const brief = !["all", "full"].includes(section.trim().toLowerCase());
      // Not each device's copy of the code blueprint: the newest one is above (three copies were 135K characters)
      const curated = arr(bp.curated_docs).filter(
        (d) => !(codebaseBp && isCodeBlueprintPath(s(d.relative_path))) && !s(d.relative_path).endsWith("/BUSINESS_BLUEPRINT.md"),
      );
      if (curated.length) {
        out.push("## Curated documents");
        let cut = 0;
        for (const d of curated) {
          out.push(`\n### [${s(d.category)}] ${s(d.title) || s(d.relative_path)}`, `*${s(d.relative_path)}*  ·  *${day(d.happened_at || d.synced_at)}*${d.id ? `  ·  doc id \`${s(d.id)}\`` : ""}`);
          if (d.ai_summary) out.push(`\n**AI summary**: ${s(d.ai_summary)}`);
          const body = s(d.content);
          const head = brief ? opening(body, DOC_OPENING_CHARS) : body;
          const more = head.length < body.length;
          if (more) cut++;
          out.push("", body ? `${head}${more ? "\n…" : ""}` : "*(empty)*");
        }
        if (cut) out.push("", `_${cut} documents show their opening only: memory_open(doc_id) for one, or section="all" for all of them._`);
        out.push("");
      }
      const entities = arr(obj(bp.knowledge_graph).entities);
      if (entities.length) {
        out.push("## Knowledge graph");
        for (const e of entities) {
          out.push(`\n### ${s(e.name)} (${s(e.entity_type)})`);
          if (e.summary) out.push(s(e.summary));
          const rels = arr(e.relations);
          if (rels.length) out.push("\n**Relations:**", ...rels.map((r) => `- ${s(r.relation)} → **${s(r.target_name)}** (${s(r.target_type)})`));
          const obs = arr(e.observations);
          const shown = brief ? obs.slice(0, 5) : obs;
          if (shown.length) out.push("\n**Observations:**", ...shown.map((o) => `- ${o.observed_at ? `[${day(o.observed_at)}] ` : ""}${s(o.content)}`));
          if (shown.length < obs.length) out.push(`- _(${obs.length - shown.length} more: section="all")_`);
        }
        out.push("");
      }
      const convs = arr(bp.recent_conversations);
      if (convs.length) {
        out.push("## Recent conversations");
        for (const c of convs) {
          out.push(`\n### ${s(c.title) || "Untitled"} (${day(c.happened_at || c.synced_at)}, ${s(c.tool_id)})`, `_doc id: \`${s(c.id)}\`  ·  call \`memory_conversation(doc_id)\` for full text_`);
          if (c.ai_summary) out.push("", s(c.ai_summary));
        }
      }
      return text(out.join("\n"));
    },
  );

  // ---- write ---------------------------------------------------------------

  server.registerTool(
    "memory_store",
    {
      description: "Store a new observation or fact in your personal memory. Use this to save important decisions, learnings, or context for later recall.",
      inputSchema: {
        content: z.string().describe("The fact or observation to remember"),
        entity_name: z.string().optional().describe("Optional entity this relates to (e.g. project name, technology)"),
        entity_type: z.string().optional().describe("Entity type (project/tool/concept/person/technology); default concept"),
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

  // ---- overview & drill-in ---------------------------------------------------

  server.registerTool(
    "daily_summary",
    {
      description: "Get daily activity summary for a specific date.",
      inputSchema: { date_str: z.string().optional().describe("Date in YYYY-MM-DD format (default: today)") },
    },
    async ({ date_str }) => {
      try {
        return text(await dailySummary(remote, date_str));
      } catch (e) {
        return failed(`Could not load daily summary for ${date_str || localToday()}`, e);
      }
    },
  );

  server.registerTool(
    "memory_open",
    {
      description:
        "Fetch the content of a document by its ID with optional character-range pagination (offset_chars / max_chars). Pair this with memory_search / memory_recall / memory_context.",
      inputSchema: {
        doc_id: z.string().describe("Document UUID (from a search result)"),
        offset_chars: z.number().int().min(0).optional().describe("Character offset to start reading from (default 0)"),
        max_chars: z.number().int().positive().optional().describe("Maximum content characters to return (default 24000)"),
      },
    },
    async ({ doc_id, offset_chars = 0, max_chars = DEFAULT_OPEN_MAX_CHARS }) => {
      try {
        const doc = await remote.get<Json>(`/api/documents/${encodeURIComponent(doc_id)}`);
        let header =
          `# ${s(doc.title) || s(doc.relative_path) || "Untitled"}\n` +
          `**Tool**: ${s(doc.tool_id)}  ·  **Category**: ${s(doc.category)}  ·  **Date**: ${day(doc.happened_at || doc.synced_at)}\n` +
          `**Path**: \`${s(doc.relative_path)}\`\n`;
        if (doc.ai_summary) header += `\n**AI summary**: ${s(doc.ai_summary)}\n`;
        const content = s(doc.content);
        if (!content) return text(`${header}\n---\n(empty)`);
        const total = content.length;
        const start = Math.max(0, Math.min(offset_chars, total));
        const budget = Math.max(1, max_chars);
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
      description:
        "Read the message-by-message contents of a conversation document, with character-budget truncation and optional thinking blocks (off by default).",
      inputSchema: {
        doc_id: z.string().describe("Conversation document UUID"),
        limit: z.number().int().optional().describe("Max messages to return (default 50, server caps at 200)"),
        offset: z.number().int().optional().describe("Pagination offset (default 0)"),
        max_chars: z.number().int().positive().optional().describe("Maximum total characters to return (default 32000)"),
        include_thinking: z.boolean().optional().describe("Include model thinking blocks (default false)"),
      },
    },
    async ({ doc_id, limit = 50, offset = 0, max_chars = DEFAULT_CONVERSATION_MAX_CHARS, include_thinking = false }) => {
      try {
        const data = await remote.get<Json>(`/api/conversations/${encodeURIComponent(doc_id)}/messages`, { limit, offset });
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

        const nextOffset = offset + rendered;
        const header = `# Conversation ${doc_id}\n*Messages ${offset + 1}-${nextOffset} of ${total}*\n`;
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
      description:
        "Explore the knowledge graph around an entity by name: its summary, recent observations, and incoming/outgoing relations. Use after memory_search for structured \"what do I know about X\".",
      inputSchema: {
        entity_name: z.string().describe("Entity name to look up (fuzzy match)"),
        limit: z.number().int().optional().describe("Max candidate entities when the name is ambiguous (default 5)"),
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
      description:
        "Get the user's permanent core memory (MEMORY.md) consolidated by dreaming: distilled engineering rules, architecture decisions, project knowledge, and personal preferences. " +
        "Past pitfalls are left out (memory_check_rule returns the ones relevant to a task; category 'pitfall' lists them all).",
      inputSchema: { category: z.string().optional().describe("Optional filter ('rule', 'architecture', 'preference', 'project', 'general', 'pitfall')") },
    },
    async ({ category }) => {
      try {
        return text(await coreMemory(remote, category));
      } catch (e) {
        return failed("Core memory fetch failed", e);
      }
    },
  );

  server.registerTool(
    "memory_project_map",
    {
      description:
        "Get a global map of all projects tracked in Memento: title, primary tool and document counts. Use for a high-level overview of the user's workspace before drilling into a project.",
      inputSchema: {},
    },
    async () => {
      try {
        const projects = await remote.get<Json[]>("/api/projects");
        if (!projects.length) return text("No projects currently tracked in Memento.");
        return text(
          [
            `# Memento Workspace Project Map (${projects.length} projects)\n`,
            ...projects.map((p) => {
              const summary = s(p.summary);
              return `- **${s(p.title) || s(p.slug)}**${p.slug ? ` (\`${s(p.slug)}\`)` : ""} [${s(p.tool_id) || "universal"}] - ${s(p.document_count ?? p.doc_count ?? 0)} docs${summary ? `: ${summary}` : ""}`;
            }),
          ].join("\n"),
        );
      } catch (e) {
        return failed("Project map failed", e);
      }
    },
  );

  // ---- learning loop ---------------------------------------------------------

  server.registerTool(
    "mind_resonance",
    {
      description:
        "心领神会 (Mind Resonance): Achieve instant mental alignment and heart-to-heart understanding with the user before acting or answering. " +
        "Pre-activates the user's implicit mental model, scenario-specific iron rules, active knowledge graph entities/decisions, and past pitfall defenses. " +
        "Call this when the user gives concise requests or before embarking on complex engineering, chemistry, data, or release tasks.",
      inputSchema: {
        query: z.string().optional().describe("User instruction, prompt, or task summary"),
        project: z.string().optional().describe("Project name or workspace context"),
        action: z.string().optional().describe("Planned action type (e.g. 'coding', 'release', 'deploy', 'ui', 'chemistry')"),
      },
    },
    async ({ query, project, action }) => {
      try {
        const data = await remote.get<Json>("/api/memory/resonance", {
          action,
          format: "markdown",
          project,
          query,
        });
        return text(s(data.markdown));
      } catch (e) {
        return failed("Mind resonance failed", e);
      }
    },
  );

  server.registerTool(
    "memory_check_rule",
    {
      description:
        "Pre-flight check against the user's rules, past pitfalls, and learned skills. Call this BEFORE critical operations (release, deploy, build, db migration, deleting or changing data, git push, config change, restarting services).",
      inputSchema: {
        action_type: z.string().describe("What you are about to do (e.g. 'release', 'deploy', 'db_migration', '删除数据')"),
        project_name: z.string().optional().describe("Target project name, to include that project's pitfalls"),
        details: z.string().optional().describe("Optional specifics (commands, services, error text) to match more pitfalls"),
      },
    },
    async ({ action_type, project_name, details }) => {
      try {
        const data = await remote.get<Json>("/api/learning/check", { action: action_type, format: "markdown", project: project_name, query: details });
        return text(s(data.markdown));
      } catch (e) {
        return failed("Rule check failed", e);
      }
    },
  );

  server.registerTool(
    "memory_pitfall",
    {
      description:
        "Record a pitfall after you hit a failure, found its cause, and fixed it. Memento warns about it next time similar work comes up. Only for problems in the user's project / machines / services — not your own tool-usage mistakes, and not failures whose cause you didn't find.",
      inputSchema: {
        title: z.string().describe("One line summary"),
        symptom: z.string().describe("The error or behaviour you saw (keep the key error text)"),
        fix: z.string().describe("What fixed it"),
        cause: z.string().optional().describe("The root cause"),
        project: z.string().optional().describe("Project name"),
      },
    },
    async (args) => {
      try {
        const body = Object.fromEntries(Object.entries(args).filter(([, v]) => v));
        const res = await remote.post<Json>("/api/learning/pitfalls", body);
        return text(res.saved ? "Saved." : `Not saved: ${s(res.note)}`);
      } catch (e) {
        return failed("Save failed", e);
      }
    },
  );

  server.registerTool(
    "memory_skill",
    {
      description:
        "Skills the user approved: procedures that worked in their own environment. With a query (e.g. 'deploy memento'), returns the best matching skill's full steps; without one, lists all skills. Prefer following a skill over working it out again.",
      inputSchema: { query: z.string().optional().describe("What you want to do, or a skill name") },
    },
    async ({ query }) => {
      try {
        const skills = arr((await remote.get<Json>("/api/skills")).published);
        if (!skills.length) return text("No published skills yet.");
        if (!query) return text(skills.map((sk) => `- \`${s(sk.slug)}\` ${s(sk.title)}: ${s(sk.description)}`).join("\n"));
        const best = bestSkill(skills, query);
        if (!best) return text(`No matching skill. Available:\n${skills.map((sk) => `- \`${s(sk.slug)}\` ${s(sk.title)}`).join("\n")}`);
        return text(s(best.skill_md) || s(best.body));
      } catch (e) {
        return failed("Skill lookup failed", e);
      }
    },
  );

  server.registerTool(
    "todo_list",
    {
      description: "The user's open todos (things they said they'd do later), soonest due first.",
      inputSchema: { project: z.string().optional().describe("Only this project's todos") },
    },
    async ({ project }) => {
      try {
        const items = arr((await remote.get<Json>("/api/todos", { project })).open);
        if (!items.length) return text("No open todos.");
        return text(`# Open todos (${items.length})\n${items.map(todoLine).join("\n")}`);
      } catch (e) {
        return failed("Todo list failed", e);
      }
    },
  );

  server.registerTool(
    "todo_add",
    {
      description:
        "Record something the user wants done later (\"do this tomorrow\", \"note this down\"). Not for work you are about to do right now. The user gets a push when it falls due.",
      inputSchema: {
        title: z.string().describe("What to do, as a short verb phrase"),
        detail: z.string().optional().describe("Extra context"),
        due: z.string().optional().describe("Due date YYYY-MM-DD"),
        project: z.string().optional().describe("Project name"),
      },
    },
    async ({ title, detail, due, project }) => {
      try {
        const res = await remote.post<Json>("/api/todos", { title, detail: detail ?? null, due: due ?? null, project: project ?? null, source: "mcp" });
        return text(`${res.created ? "Added: " : "Already on the list: "}${todoLine(obj(res.todo))}`);
      } catch (e) {
        return failed("Todo add failed", e);
      }
    },
  );

  server.registerTool(
    "todo_update",
    {
      description: "Close or edit a todo. status: done | dropped | open. todo_id: the id (or its first 8 chars) from todo_list.",
      inputSchema: {
        todo_id: z.string().describe("Todo id or its 8-char prefix"),
        status: z.enum(["done", "dropped", "open"]).optional().describe("done, dropped, or open"),
        title: z.string().optional().describe("New title"),
        due: z.string().optional().describe("New due date YYYY-MM-DD ('' clears it)"),
      },
    },
    async ({ todo_id, status, title, due }) => {
      try {
        let id = todo_id;
        if (todo_id.length < 32) {
          const data = await remote.get<Json>("/api/todos");
          const matches = [...arr(data.open), ...arr(data.closed)].filter((t) => s(t.id).startsWith(todo_id));
          if (matches.length !== 1) return text(`No single todo matches '${todo_id}'.`);
          id = s(matches[0]!.id);
        }
        const fields = Object.fromEntries(Object.entries({ status, title, due }).filter(([, v]) => v !== undefined));
        const res = await remote.put<Json>(`/api/todos/${encodeURIComponent(id)}`, fields);
        const todo = obj(res.todo);
        return text(`Updated: ${todoLine(todo)} [${s(todo.status)}]`);
      } catch (e) {
        return failed("Todo update failed", e);
      }
    },
  );

  // ---- running & orchestrating agents on the user's devices (for outside agents: Claude Code, Codex, Antigravity, ACP) ----

  const AGENT_BINARIES: Record<string, string> = { antigravity: "agy", claude_code: "claude" };
  const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timeout", "still_running"]);
  const maxDelegationDepth = () => Math.max(1, Number(process.env.MEMENTO_MAX_DELEGATION_DEPTH || "2") || 2);

  async function resolveDevice(name: string): Promise<Json> {
    const list = await cachedDevices(remote);
    const q = name.trim().toLowerCase();
    const hits = list.filter((d) => !d.is_archived && [s(d.name), s(d.device_id), s(d.id)].some((v) => v.toLowerCase() === q || v.toLowerCase().startsWith(q)));
    if (hits.length === 0) throw new Error(`No device matches '${name}'. Use device_list.`);
    if (hits.length > 1 && !hits.some((d) => s(d.name).toLowerCase() === q)) throw new Error(`'${name}' matches ${hits.map((d) => s(d.name)).join(", ")}: be more specific.`);
    return hits.find((d) => s(d.name).toLowerCase() === q) ?? hits[0]!;
  }

  function extractWorktree(t: Json): { branch?: string; path?: string } | null {
    const wt = obj(t.worktree);
    if (s(wt.branch) || s(wt.path)) return { branch: s(wt.branch) || undefined, path: s(wt.path) || undefined };
    const ev = [...arr(t.events)].reverse().find((e) => e.kind === "worktree" && (s(e.branch) || s(e.path)));
    if (!ev) return null;
    return { branch: s(ev.branch) || undefined, path: s(ev.path) || undefined };
  }

  /** A task as a compact diagnostic report: status, waiting question, failure category, worktree, stderr & output tail. */
  function taskReport(t: Json): string {
    const events = arr(t.events);
    const waitingQ = [...events].reverse().find((e) => e.kind === "question" && (e.status === "waiting" || !e.status));
    const pl = obj(t.payload);
    const out = s(t.stdout).trim();
    const errOut = s(t.stderr).trim();
    const wt = extractWorktree(t);
    const failed = s(t.status) === "failed" || s(t.status) === "timeout" || Boolean(t.error);
    const failureTag = [s(t.failure_category), s(t.error_type)].filter(Boolean).join(" / ");
    return [
      `Task ${s(t.id)} on ${s(pl.binary) || s(t.action)}${s(pl.model) ? ` (${s(pl.model)})` : ""}: ${s(t.status)}${t.exit_code != null ? ` (exit ${s(t.exit_code)})` : ""}`,
      t.session_id ? `Session: ${s(t.session_id)}` : "",
      wt ? `Worktree: ${wt.branch || "-"} (${wt.path || "-"})` : "",
      waitingQ ? `WAITING FOR AN ANSWER (question_id ${s(waitingQ.id)}): ${s(waitingQ.question)}${arr(waitingQ.options).length ? `\nOptions: ${arr(waitingQ.options).map((o) => s(o.label)).join(" | ")}` : ""}\nReply with task_reply.` : "",
      failureTag ? `Failure category: ${failureTag}` : "",
      t.error ? `Error: ${s(t.error)}` : "",
      failed && errOut ? `Stderr (last part):\n${errOut.length > 2000 ? `…${errOut.slice(-2000)}` : errOut}` : "",
      out ? `Output (last part):\n${out.length > 4000 ? `…${out.slice(-4000)}` : out}` : "",
    ].filter(Boolean).join("\n");
  }

  server.registerTool(
    "device_list",
    {
      description: "The user's devices Memento can run agents on: name, online status, installed built-in & custom ACP agents, plus live subscription quotas and available/limited models when available. Use a device's name with task_start or plan_create.",
      inputSchema: {},
    },
    async () => {
      try {
        const [rawList, capSnap] = await Promise.all([
          cachedDevices(remote, true),
          remote.get<Json>("/api/plans/capabilities").catch(() => null),
        ]);
        const list = rawList.filter((d) => !d.is_archived);
        if (!list.length) return text("No devices.");
        const capByDev = new Map<string, Json>();
        for (const cd of arr(capSnap?.devices)) {
          if (s(cd.device_id)) capByDev.set(s(cd.device_id), cd);
          if (s(cd.name)) capByDev.set(s(cd.name).toLowerCase(), cd);
        }
        return text(
          list
            .map((d) => {
              const base = `- ${s(d.name)} — ${d.online ? "online" : "offline"} — Memento ${s(d.collector_version) || "?"}${Array.isArray(d.acp_agents) && d.acp_agents.length ? ` — ACP: ${(d.acp_agents as string[]).join(", ")}` : ""}`;
              const cap = capByDev.get(s(d.device_id)) ?? capByDev.get(s(d.name).toLowerCase());
              const agentsObj = cap ? obj(cap.agents) : {};
              const agentEntries = Object.entries(agentsObj);
              if (!agentEntries.length) return base;
              const details = agentEntries.map(([name, rawInfo]) => {
                const info = obj(rawInfo);
                const usable = info.usable !== false;
                const rem = typeof info.remaining_percent === "number" ? `${info.remaining_percent}%` : "";
                const model = s(info.model);
                const limited = Array.isArray(info.limited) && info.limited.length ? `limited: ${(info.limited as string[]).slice(0, 4).join(",")}` : "";
                const bits = [usable ? "ready" : "exhausted", rem, model, limited].filter(Boolean);
                return `${name}(${bits.join(" · ")})`;
              });
              return `${base}\n  Agents & Quotas: ${details.join(" | ")}`;
            })
            .join("\n"),
        );
      } catch (e) {
        return failed("Device list failed", e);
      }
    },
  );

  server.registerTool(
    "device_logs",
    {
      description:
        "A device's own log (the Memento daemon's lines and the desktop app's decisions about it: starts, stops, server switches, refusals). Asks the device to upload it and waits up to 30 s; a device that can't reach this server returns the last log it uploaded. Use it when a device shows offline or tasks on it don't run.",
      inputSchema: {
        device: z.string().describe("Device name (from device_list), or a unique prefix"),
        lines: z.number().int().min(20).max(600).optional().describe("How many of the latest lines to show (default 150)"),
      },
    },
    async ({ device, lines }) => {
      try {
        const d = await resolveDevice(device);
        const devPath = encodeURIComponent(s(d.id));
        const before = await remote.get<Json>(`/api/devices/${devPath}/logs`).catch(() => ({}) as Json);
        let log = before;
        // Skip the 30s live-upload polling wait when the device is already offline; show the last cached log immediately.
        if (d.online) {
          await remote.post<Json>(`/api/devices/${devPath}/command?action=upload_logs`, {});
          for (let i = 0; i < 15; i++) {
            await new Promise((r) => setTimeout(r, 2000));
            log = await remote.get<Json>(`/api/devices/${devPath}/logs`).catch(() => log);
            if (s(log.uploaded_at) && s(log.uploaded_at) !== s(before.uploaded_at)) break;
          }
        }
        const all = Array.isArray(log.lines) ? (log.lines as unknown[]).filter((l): l is string => typeof l === "string") : [];
        if (!all.length) return text(`${s(d.name)}: no log uploaded yet (the device ${d.online ? "didn't answer in 30 s" : "is offline"}).`);
        const fresh = Boolean(d.online) && s(log.uploaded_at) !== s(before.uploaded_at);
        const note = !d.online
          ? " (device is offline; showing last cached log)"
          : fresh
            ? ""
            : " (the device didn't send a new one; this is the last it sent)";
        const head = `${s(d.name)} — log uploaded ${s(log.uploaded_at)}${note}`;
        return text(`${head}\n${all.slice(-(lines ?? 150)).join("\n")}`);
      } catch (e) {
        return failed("Device log failed", e);
      }
    },
  );

  server.registerTool(
    "task_start",
    {
      description:
        "Run any coding agent (claude, codex, antigravity, workbuddy, opencode, gemini, cursor, kiro, copilot, custom ACP agent id, or shell) on one of the user's devices. Returns the task id immediately so you can launch multiple agents in parallel and wait with task_status or task_wait_all. Pass use_worktree=true when running multiple agents on the same repository in parallel; pass recover_from_task_id to automatically hand off a failed task's error & worktree context to a replacement agent/model.",
      inputSchema: {
        device: z.string().describe("Device name (from device_list), or a unique prefix"),
        agent: z
          .string()
          .min(1)
          .describe("Which agent runs it: claude, codex, antigravity, workbuddy, opencode, gemini, cursor, kiro, copilot, any custom ACP agent id, or shell"),
        prompt: z.string().describe("The task for the agent, or the shell command"),
        cwd: z.string().optional().describe("Project folder on that device (absolute path); inherits failed task's worktree/cwd if recover_from_task_id is set"),
        model: z.string().optional().describe("Specific model id (see device_list quotas/models)"),
        use_worktree: z.boolean().optional().describe("Run inside an isolated Git Worktree so parallel agents on the same repo never overwrite each other"),
        permission_mode: z.enum(["full", "auto_edits", "supervised", "auto"]).optional().describe("When the agent must ask before acting (default full: never). Questions show up in task_status."),
        session_id: z.string().optional().describe("Continue this agent session (from an earlier task_status)"),
        recover_from_task_id: z.string().optional().describe("Optional failed/timed-out task_id to inherit error diagnostics, output tail & worktree context from"),
        timeout_seconds: z.number().int().positive().optional().describe("Give up after this long (default 2 hours for agents, 60 s for shell)"),
      },
    },
    async ({ device, agent, prompt, cwd, model, use_worktree, permission_mode, session_id, recover_from_task_id, timeout_seconds }) => {
      try {
        const parentTaskId = (process.env.MEMENTO_TASK_ID || "").trim();
        const curDepth = Number.isFinite(Number(process.env.MEMENTO_DELEGATION_DEPTH)) ? Math.max(0, Math.floor(Number(process.env.MEMENTO_DELEGATION_DEPTH))) : 0;
        const nextDepth = parentTaskId ? curDepth + 1 : curDepth;
        if (parentTaskId && nextDepth > maxDelegationDepth()) {
          return text(`Blocked: cross-agent delegation depth (${nextDepth}) exceeds limit (${maxDelegationDepth()}). Finish the work directly or report back to the parent task instead of nesting deeper.`);
        }

        const dev = await resolveDevice(device);
        const normAgent = agent.trim().toLowerCase();
        const isShell = normAgent === "shell";
        let effectivePrompt = prompt;
        let effectiveCwd = cwd;

        if (recover_from_task_id && !isShell) {
          const prev = await remote.get<Json>(`/api/tasks/${encodeURIComponent(recover_from_task_id)}`).catch(() => null);
          if (prev) {
            const prevPl = obj(prev.payload);
            const prevWt = extractWorktree(prev);
            if (!effectiveCwd) effectiveCwd = prevWt?.path || s(prevPl.cwd) || undefined;
            const handoffLines = [
              `【前任 Agent 异常接力上下文】前任任务 ${s(prev.id)} (${s(prevPl.binary) || s(prev.action)}${s(prevPl.model) ? ` / ${s(prevPl.model)}` : ""}) 状态 ${s(prev.status)}${s(prev.failure_category) ? ` [${s(prev.failure_category)}]` : ""}`,
              prevWt ? `前任 Worktree：分支 ${prevWt.branch || "-"} · 路径 ${prevWt.path || "-"}` : "",
              s(prev.error) ? `前任报错：${s(prev.error).slice(0, 600)}` : "",
              s(prev.stderr) ? `前任 stderr 尾部：${s(prev.stderr).slice(-1000)}` : "",
              s(prev.stdout) ? `前任已有产出尾部：${s(prev.stdout).slice(-1500)}` : "",
              `接续任务指令：\n${prompt}`,
            ].filter(Boolean);
            effectivePrompt = handoffLines.join("\n\n");
          }
        }

        const payload: Json = isShell
          ? {
              command: effectivePrompt,
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              ...(parentTaskId ? { parent_task_id: parentTaskId, delegation_depth: nextDepth } : {}),
            }
          : {
              binary: AGENT_BINARIES[normAgent] ?? normAgent,
              prompt: effectivePrompt,
              user_question: prompt,
              title: prompt.split("\n")[0]!.slice(0, 60),
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              ...(model ? { model } : {}),
              ...(use_worktree ? { worktree: true, isolated_worktree: true } : {}),
              ...(permission_mode && permission_mode !== "full" ? { permission_mode } : {}),
              ...(session_id ? { session_id } : {}),
              ...(recover_from_task_id ? { recovered_from_task_id: recover_from_task_id } : {}),
              ...(parentTaskId ? { parent_task_id: parentTaskId, delegation_depth: nextDepth } : {}),
            };
        const t = await remote.post<Json>(`/api/tasks/dispatch/${encodeURIComponent(s(dev.device_id) || s(dev.name))}`, {
          action: isShell ? "shell" : "agent",
          payload,
          timeout_seconds: timeout_seconds ?? (isShell ? 60 : 7200),
        });
        return text(`Started on ${s(dev.name)}.\n${taskReport(t)}`);
      } catch (e) {
        return failed("Task start failed", e);
      }
    },
  );

  server.registerTool(
    "task_status",
    {
      description: "A task's status, waiting question (answer with task_reply), failure category, worktree branch/path, stderr and output tail. wait_seconds blocks until it finishes, asks something, or that many seconds pass (max 600).",
      inputSchema: {
        task_id: z.string().describe("Task id from task_start"),
        wait_seconds: z.number().int().min(0).max(600).optional().describe("Wait up to this long for it to end or ask"),
      },
    },
    async ({ task_id, wait_seconds }) => {
      try {
        const deadline = Date.now() + (wait_seconds ?? 0) * 1000;
        for (;;) {
          const t = await remote.get<Json>(`/api/tasks/${encodeURIComponent(task_id)}`);
          const asking = arr(t.events).some((e) => e.kind === "question" && (e.status === "waiting" || !e.status));
          if (TERMINAL.has(s(t.status)) || asking || Date.now() >= deadline) return text(taskReport(t));
          await new Promise((r) => setTimeout(r, Math.min(3000, Math.max(250, deadline - Date.now()))));
        }
      } catch (e) {
        return failed("Task status failed", e);
      }
    },
  );

  server.registerTool(
    "task_wait_all",
    {
      description: "Wait for multiple parallel tasks started via task_start. Returns as soon as any task waits for an answer, or mode='all' (all finish) / mode='any' (first finishes) is satisfied, or wait_seconds expires.",
      inputSchema: {
        task_ids: z.array(z.string().min(1)).min(1).max(20).describe("Task ids to monitor together"),
        mode: z.enum(["all", "any"]).optional().describe("'all' waits for every task to reach terminal state (default); 'any' returns on the first completion"),
        wait_seconds: z.number().int().min(0).max(600).optional().describe("Max seconds to wait (default 120)"),
      },
    },
    async ({ task_ids, mode, wait_seconds }) => {
      try {
        const ids = [...new Set(task_ids)];
        const waitMode = mode ?? "all";
        const deadline = Date.now() + (wait_seconds ?? 120) * 1000;
        const latest = new Map<string, Json>();
        let consecutiveErrors = 0;
        for (;;) {
          const settled = await Promise.allSettled(ids.map((id) => remote.get<Json>(`/api/tasks/${encodeURIComponent(id)}`)));
          let anyError: unknown = null;
          let okCount = 0;
          settled.forEach((res, i) => {
            if (res.status === "fulfilled") {
              latest.set(ids[i]!, res.value);
              okCount++;
            } else {
              anyError = res.reason;
            }
          });
          if (okCount === 0 && anyError) {
            consecutiveErrors++;
            if (consecutiveErrors >= 3 || Date.now() >= deadline) throw anyError;
            await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(200, deadline - Date.now()))));
            continue;
          }
          consecutiveErrors = 0;
          if (latest.size < ids.length) {
            if (Date.now() >= deadline) {
              if (anyError) throw anyError;
            } else {
              await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(200, deadline - Date.now()))));
              continue;
            }
          }
          const rows = ids.map((id) => latest.get(id)).filter((r): r is Json => Boolean(r));
          const done = rows.filter((t) => TERMINAL.has(s(t.status))).length;
          const asking = rows.some((t) => !TERMINAL.has(s(t.status)) && arr(t.events).some((e) => e.kind === "question" && (e.status === "waiting" || !e.status)));
          const ready = asking || (waitMode === "any" && done > 0) || (waitMode === "all" && done >= ids.length) || Date.now() >= deadline;
          if (ready) {
            return text(`# Tasks (${done}/${rows.length} finished${asking ? ", waiting for reply" : ""})\n\n${rows.map(taskReport).join("\n\n---\n\n")}`);
          }
          await new Promise((r) => setTimeout(r, Math.min(3000, Math.max(250, deadline - Date.now()))));
        }
      } catch (e) {
        return failed("Task wait failed", e);
      }
    },
  );

  server.registerTool(
    "task_list",
    {
      description: "List recent or currently running agent/shell tasks across the user's devices to inspect progress, detect stuck/failed agents, or locate child tasks.",
      inputSchema: {
        device: z.string().optional().describe("Optional device name filter"),
        status: z.string().optional().describe("Optional status filter: running, queued, failed, timeout, succeeded, cancelled"),
        parent_task_id: z.string().optional().describe("Optional parent task id to list its child tasks"),
        running_only: z.boolean().optional().describe("Only list queued/running tasks"),
        limit: z.number().int().min(1).max(50).optional().describe("Max tasks to return (default 15)"),
      },
    },
    async ({ device, status, parent_task_id, running_only, limit }) => {
      try {
        let deviceId: string | undefined;
        if (device) {
          const dev = await resolveDevice(device);
          deviceId = s(dev.device_id) || s(dev.name);
        }
        const rows = await remote.get<Json[]>("/api/tasks", {
          device_id: deviceId,
          status: running_only ? undefined : status,
          parent_task_id,
          running_only: running_only ? "1" : undefined,
          limit: limit ?? 15,
        });
        if (!rows.length) return text("No matching tasks.");
        const lines = rows.map((t) => {
          const pl = obj(t.payload);
          const bin = s(pl.binary) || s(t.action);
          const model = s(pl.model) ? ` (${s(pl.model)})` : "";
          const title = s(pl.title) || s(pl.command) || s(pl.prompt);
          const fail = s(t.failure_category) ? ` [${s(t.failure_category)}]` : "";
          return `- ${s(t.id)} · ${bin}${model} · ${s(t.status)}${fail} · ${title.slice(0, 80)}${s(t.error) ? ` — ${s(t.error).slice(0, 120)}` : ""}`;
        });
        return text(`# Tasks (${rows.length})\n${lines.join("\n")}`);
      } catch (e) {
        return failed("Task list failed", e);
      }
    },
  );

  server.registerTool(
    "task_reply",
    {
      description: "Answer the question a running task is waiting on (an approval: 允许 / 本次都允许 / 拒绝, or one of its options), or send a follow-up to a running agent.",
      inputSchema: {
        task_id: z.string().describe("Task id"),
        text: z.string().describe("The answer or follow-up"),
        question_id: z.string().optional().describe("The question being answered (from task_status); the waiting one if omitted"),
      },
    },
    async ({ task_id, text: reply, question_id }) => {
      try {
        await remote.post<Json>(`/api/tasks/${encodeURIComponent(task_id)}/input`, { input: reply, ...(question_id ? { question_id } : {}) });
        return text("Sent.");
      } catch (e) {
        return failed("Task reply failed", e);
      }
    },
  );

  server.registerTool(
    "task_stop",
    {
      description: "Stop a running task (and its agent process tree + any delegated child tasks on the user's devices).",
      inputSchema: { task_id: z.string().describe("Task id") },
    },
    async ({ task_id }) => {
      try {
        const res = await remote.post<Json>(`/api/tasks/${encodeURIComponent(task_id)}/cancel`, {});
        const kids = Array.isArray(res.cancelled_children) ? (res.cancelled_children as string[]) : [];
        return text(kids.length ? `Stopping (also cancelled ${kids.length} child task(s): ${kids.join(", ")}).` : "Stopping.");
      } catch (e) {
        return failed("Task stop failed", e);
      }
    },
  );

  server.registerTool(
    "plan_create",
    {
      description: "Create a managed multi-agent collaborative plan (DAG) on Memento: automatically splits a large goal across devices & agents with quota-aware scheduling, model-fallback & cross-agent retry, and optional final review.",
      inputSchema: {
        goal: z.string().min(1).describe("Detailed goal and acceptance criteria"),
        cwd: z.string().optional().describe("Project directory absolute path on source_device"),
        source_device: z.string().optional().describe("Device name holding the repository"),
        title: z.string().optional().describe("Short title for the plan"),
        max_parallel: z.number().int().min(1).max(8).optional().describe("Max concurrent steps (default 4)"),
        review: z.boolean().optional().describe("Add an automatic final cross-review step (default true)"),
        auto_start: z.boolean().optional().describe("Start running immediately after planning (default true)"),
      },
    },
    async ({ goal, cwd, source_device, title, max_parallel, review, auto_start }) => {
      try {
        let sourceDeviceId: string | undefined;
        if (source_device) {
          const dev = await resolveDevice(source_device);
          sourceDeviceId = s(dev.device_id) || s(dev.name);
        }
        const plan = await remote.post<Json>("/api/plans", {
          goal,
          ...(cwd ? { cwd } : {}),
          ...(sourceDeviceId ? { source_device_id: sourceDeviceId } : {}),
          ...(title ? { title } : {}),
          ...(max_parallel ? { max_parallel } : {}),
          review: review !== false,
          auto_start: auto_start !== false,
        });
        return text(`Created plan ${s(plan.id)} (${s(plan.status)}): ${s(plan.title) || goal.slice(0, 80)}\nTrack with plan_status(plan_id="${s(plan.id)}").`);
      } catch (e) {
        return failed("Plan create failed", e);
      }
    },
  );

  server.registerTool(
    "plan_status",
    {
      description: "Check a collaborative plan's steps, assigned devices/agents/models, retry history and summary; omit plan_id to list recent plans.",
      inputSchema: {
        plan_id: z.string().optional().describe("Specific plan UUID; omit to list recent plans"),
        limit: z.number().int().min(1).max(30).optional().describe("Max plans when listing (default 10)"),
      },
    },
    async ({ plan_id, limit }) => {
      try {
        if (!plan_id) {
          const plans = await remote.get<Json[]>("/api/plans", { limit: limit ?? 10 });
          if (!plans.length) return text("No plans.");
          return text(
            `# Plans (${plans.length})\n` +
              plans.map((p) => `- ${s(p.id)} · ${s(p.status)} · ${s(p.title) || s(p.goal).slice(0, 60)}`).join("\n"),
          );
        }
        const p = await remote.get<Json>(`/api/plans/${encodeURIComponent(plan_id)}`);
        const steps = arr(p.steps).map((st) => {
          const tries = arr(st.history).length;
          return `- [${s(st.id)}] ${s(st.title)} — ${s(st.status)} — ${s(st.agent) || "?"}${s(st.model) ? ` (${s(st.model)})` : ""} @ ${s(st.device_name) || "?"}${tries ? ` (retries: ${tries})` : ""}${s(st.error) ? ` — Error: ${s(st.error).slice(0, 160)}` : ""}`;
        });
        return text(
          [
            `# Plan ${s(p.id)}: ${s(p.title) || s(p.goal).slice(0, 60)}`,
            `Status: ${s(p.status)}`,
            p.error ? `Error: ${s(p.error)}` : "",
            steps.length ? `Steps:\n${steps.join("\n")}` : "",
            p.summary ? `Summary:\n${s(p.summary)}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        );
      } catch (e) {
        return failed("Plan status failed", e);
      }
    },
  );

  // ---- resources -----------------------------------------------------------

  const resourceText = (uri: URL, body: string) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: body }] });

  server.registerResource("projects", "memory://projects", { description: "All projects with document counts", mimeType: "text/markdown" }, async (uri) => {
    const projects = await remote.get<Json[]>("/api/projects");
    const lines = projects.length
      ? ["# Projects\n", ...projects.slice(0, 50).map((p) => `- **${s(p.title)}** (${s(p.tool_id)}) — ${s(p.document_count ?? 0)} files`)]
      : ["No projects found."];
    return resourceText(uri, lines.join("\n"));
  });

  server.registerResource(
    "project",
    new ResourceTemplate("memory://projects/{name}", { list: undefined }),
    { description: "One project's context", mimeType: "text/markdown" },
    async (uri, { name }) => resourceText(uri, await projectContext(remote, decodeURIComponent(String(name)))),
  );

  server.registerResource(
    "identity",
    new ResourceTemplate("memory://identity/{tool}", { list: undefined }),
    { description: "A tool's identity files (AGENTS.md, SOUL.md, ...)", mimeType: "text/markdown" },
    async (uri, { tool }) => {
      let toolName = String(tool);
      try {
        toolName = decodeURIComponent(toolName);
      } catch {
        // leave as-is if already unencoded with stray %
      }
      const files = await remote.get<Json[]>(`/api/tools/${encodeURIComponent(toolName)}/files`, { category: "identity" });
      if (!files.length) return resourceText(uri, `No identity files found for ${toolName}.`);
      const docs = await Promise.all(
        files.map((f) => remote.get<Json>(`/api/documents/${encodeURIComponent(s(f.id))}`)),
      );
      const parts = docs.map((doc) => `## ${s(doc.title)}\n\n${s(doc.content) || "(empty)"}`);
      return resourceText(uri, parts.join("\n\n---\n\n"));
    },
  );

  server.registerResource(
    "daily",
    new ResourceTemplate("memory://daily/{date}", { list: undefined }),
    { description: "The daily report for a date (YYYY-MM-DD)", mimeType: "text/markdown" },
    async (uri, { date }) => resourceText(uri, await dailySummary(remote, String(date))),
  );

  server.registerResource("core", "memory://core", { description: "The user's consolidated MEMORY.md", mimeType: "text/markdown" }, async (uri) =>
    resourceText(uri, await coreMemory(remote)),
  );

  server.registerResource(
    "resonance",
    "memory://resonance",
    { description: "Current mind resonance context (user intent, scenario iron rules, active graph entities, defensive pitfalls)", mimeType: "text/markdown" },
    async (uri) => {
      const data = await remote.get<Json>("/api/memory/resonance", { format: "markdown" });
      return resourceText(uri, s(data.markdown));
    },
  );

  return server;
}
