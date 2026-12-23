import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clampPagination, extractApiErrorMessage } from "@memento/core";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { logMcpDiagIfUnexpected } from "./diag-log.js";
import { RemoteHttpError, type Json, type RemoteClient } from "./remote.js";
import {
  ALL_TOOLSETS,
  buildInstructions,
  identifierSchema,
  isValidIsoDate,
  isoDateOrEmptySchema,
  isoDateSchema,
  nonEmptyString,
  resolveEnabledToolsets,
  TOOL_GROUPS,
  type ResolveToolsetsOptions,
  type ToolsetName,
} from "./toolsets.js";

export { ALL_TOOLSETS, buildInstructions, isValidIsoDate, resolveEnabledToolsets, TOOL_GROUPS, type ToolsetName };
export type CreateServerOptions = ResolveToolsetsOptions;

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

const LOCAL_USER_BLUEPRINT_FRESH_MS = 15 * 60_000;

function readLocalUserBlueprint(options?: { maxAgeMs?: number }): string | null {
  const p = localUserBlueprintPath();
  try {
    if (!existsSync(p)) return null;
    if (options?.maxAgeMs !== undefined) {
      const st = statSync(p);
      if (Date.now() - st.mtimeMs >= options.maxAgeMs) return null;
    }
    const content = readFileSync(p, "utf8").trim();
    if (content) return content;
  } catch (err) {
    logMcpDiagIfUnexpected("mcp.server.readLocalUserBlueprint", err, { path: p });
  }
  return null;
}

export const INSTRUCTIONS = buildInstructions(new Set(ALL_TOOLSETS));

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
  content: [{ type: "text", text: `${what}: ${extractApiErrorMessage(e, String(e))}` }],
  isError: true,
});

const LIST_CACHE_TTL_MS = 15_000;
const SKILL_CACHE_TTL_MS = 30_000;
const RECALL_TOOL_CONCURRENCY = 4;
const projectsCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const devicesCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const skillsCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const projectsInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
const devicesInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
const skillsInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
const tasksBatchSupport = new WeakMap<RemoteClient, { baseUrl: string; supported: boolean }>();

async function cachedProjects(remote: RemoteClient): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = projectsCache.get(remote);
  if (hit && hit.baseUrl === baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const inflight = projectsInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json[]>("/api/projects")
    .then((items) => {
      projectsCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (projectsInFlight.get(remote)?.promise === promise) projectsInFlight.delete(remote);
    });
  projectsInFlight.set(remote, { baseUrl, promise });
  return promise;
}

async function cachedDevices(remote: RemoteClient, force = false): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = devicesCache.get(remote);
  if (!force && hit && hit.baseUrl === baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const inflight = devicesInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json[]>("/api/devices")
    .then((items) => {
      devicesCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (devicesInFlight.get(remote)?.promise === promise) devicesInFlight.delete(remote);
    });
  devicesInFlight.set(remote, { baseUrl, promise });
  return promise;
}

async function cachedSkills(remote: RemoteClient): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = skillsCache.get(remote);
  if (hit && hit.baseUrl === baseUrl && now - hit.at < SKILL_CACHE_TTL_MS) return hit.items;
  const inflight = skillsInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json>("/api/skills")
    .then((res) => {
      const items = arr(res.published);
      skillsCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (skillsInFlight.get(remote)?.promise === promise) skillsInFlight.delete(remote);
    });
  skillsInFlight.set(remote, { baseUrl, promise });
  return promise;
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
const DEFAULT_BLUEPRINT_MAX_CHARS = 24_000;
const DEFAULT_SEARCH_MAX_TOKENS = 4_000;
const MAX_SEARCH_SNIPPET_CHARS = 3_000;
const MAX_WAIT_ALL_REPORT_CHARS = 32_000;
const DEFAULT_IDENTITY_MAX_CHARS = 32_000;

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
  if (date && !isValidIsoDate(date)) {
    throw new Error(`Invalid date '${date}': expected YYYY-MM-DD`);
  }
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
    } catch (err) {
      logMcpDiagIfUnexpected("mcp.server.readProjectContextBlueprint", err, { path: localSourcePath });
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

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The Memento MCP server: toolset-gated tools and fault-tolerant resources over the remote API. */
export function createServer(remote: RemoteClient, version = PACKAGE_VERSION, options?: CreateServerOptions): McpServer {
  const enabledToolsets = resolveEnabledToolsets(options);
  const server = new McpServer({ name: "Memento", version }, { instructions: buildInstructions(enabledToolsets) });

  // ---- toolset: memory -----------------------------------------------------

  if (enabledToolsets.has("memory")) {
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
            if (typeof catCount === "number") return catCount > 0;
            if (Object.keys(cats).length > 0 && !(category in cats)) return false;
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
      "memory_context",
      {
        description: "Get project meta, code blueprint summary, curated docs, and doc IDs (use memory_open/memory_conversation to drill in).",
        inputSchema: {
          project_name: nonEmptyString(200).describe("Project name (fuzzy match)"),
          max_chars: z.number().int().min(200).max(200_000).optional().describe("Character budget (default 24000)"),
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
        description: "Fetch a project blueprint (code + business + curated docs + graph) or 'me' for USER_BLUEPRINT.md.",
        inputSchema: {
          project_name: nonEmptyString(200).describe("Project name (fuzzy) or 'me'/'user'"),
          recent_conversations: z.number().int().min(0).max(50).optional().describe("Recent conversations count (default 10)"),
          section: nonEmptyString(100)
            .optional()
            .describe('"summary" (default), "all", section numbers ("3","4,6.5"), or "business"/"business:3"/"business:all"'),
          max_chars: z.number().int().min(200).max(200_000).optional().describe("Char budget (default 24000)"),
          refresh: z.boolean().optional().describe("Bypass local cache and fetch fresh from server"),
        },
      },
      async ({ project_name, recent_conversations = 10, section = "summary", max_chars = DEFAULT_BLUEPRINT_MAX_CHARS, refresh = false }) => {
        const budget = Math.max(200, Math.floor(max_chars));
        const capOutput = (raw: string): string => {
          if (raw.length <= budget) return raw;
          const trimmed = opening(raw, Math.max(100, budget - 180));
          return `${trimmed}\n\n_蓝图输出已按 ${budget} 字符预算截断（原文共 ${raw.length} 字符）；请传更精确的 \`section\`（如 "3" / "business:3"）或增大 \`max_chars\` 查看更多。_`;
        };
        const wantBusiness = /^business/i.test(section.trim());
        const onlySections = !wantBusiness && !["summary", "all", "full", ""].includes(section.trim().toLowerCase());
        if (["me", "user", "global", "个人", "用户", "user_blueprint"].includes(project_name.trim().toLowerCase())) {
          if (!refresh) {
            const freshLocalMd = readLocalUserBlueprint({ maxAgeMs: LOCAL_USER_BLUEPRINT_FRESH_MS });
            if (freshLocalMd) return text(capOutput(blueprintSection(freshLocalMd, section)));
          }
          try {
            const ubp = await remote.get<Json>("/api/profile/blueprint");
            const md = s(ubp.markdown);
            if (md) return text(capOutput(blueprintSection(md, section)));
            const localMd = readLocalUserBlueprint();
            if (localMd) return text(capOutput(blueprintSection(localMd, section)));
            return text("No user blueprint found yet (neither on the server nor at ~/.memento/USER_BLUEPRINT.md).");
          } catch (e) {
            const localMd = readLocalUserBlueprint();
            if (localMd) return text(capOutput(blueprintSection(localMd, section)));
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
          const effectiveRecentConvs = wantBusiness || onlySections ? 0 : recent_conversations;
          bp = await remote.get<Json>(`/api/projects/${encodeURIComponent(s(match.id))}/blueprint`, {
            recent_convs: effectiveRecentConvs,
          });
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
          } catch (err) {
            logMcpDiagIfUnexpected("mcp.server.readCodeBlueprint", err, { path: localSourcePath });
          }
        }
        let businessBp = s(bp.business_blueprint);
        if (localSourcePath) {
          const localBiz = join(localSourcePath, "BUSINESS_BLUEPRINT.md");
          try {
            if (existsSync(localBiz)) businessBp = readFileSync(localBiz, "utf8");
          } catch (err) {
            logMcpDiagIfUnexpected("mcp.server.readBusinessBlueprint", err, { path: localBiz });
          }
        }
        const uncovered = arr(bp.business_uncovered_rules).map((r) => s(r));
        if (wantBusiness) {
          if (businessBp) return text(capOutput(`${out[0]}\n\n${businessSection(businessBp, section, uncovered)}`));
          const rules = uncovered.length ? `\n\n用户给这个项目定的规则（${uncovered.length} 条）：\n${uncovered.map((r) => `- ${r}`).join("\n")}` : "";
          return text(capOutput(`${out[0]}\n\nNo BUSINESS_BLUEPRINT.md for this project yet (the project page can send an agent to write one; or run \`project_blueprint.mjs --business-init\` in the repo).${rules}`));
        }
        if (onlySections) {
          return text(capOutput(codebaseBp ? `${out[0]}\n\n${blueprintSection(codebaseBp, section)}` : `${out[0]}\n\nNo codebase blueprint for this project yet.`));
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
        const brief = !["all", "full"].includes(section.trim().toLowerCase());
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
        return text(capOutput(out.join("\n")));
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
      "daily_summary",
      {
        description: "Get daily activity summary for a date (default today).",
        inputSchema: { date_str: isoDateSchema.optional().describe("Date YYYY-MM-DD (default today)") },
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

    server.registerTool(
      "memory_project_map",
      {
        description: "List all tracked projects with primary tool and document count.",
        inputSchema: {},
      },
      async () => {
        try {
          const projects = await cachedProjects(remote);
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
  }

  // ---- toolset: resonance (learning loop) ----------------------------------

  if (enabledToolsets.has("resonance")) {
    server.registerTool(
      "mind_resonance",
      {
        description: "心领神会: align with the user's implicit intent, scenario iron rules, active graph entities, and defensive pitfalls.",
        inputSchema: {
          query: nonEmptyString(4000).optional().describe("User prompt or task summary"),
          project: nonEmptyString(200).optional().describe("Project name"),
          action: nonEmptyString(64).optional().describe("Action type (coding/release/deploy/ui/chemistry)"),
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
        description: "Pre-flight check of user iron rules, past pitfalls, and skills before deploy/release/migration/data changes.",
        inputSchema: {
          action_type: nonEmptyString(120).describe("Planned action (release/deploy/db_migration/...)"),
          project_name: nonEmptyString(200).optional().describe("Target project"),
          details: nonEmptyString(4000).optional().describe("Commands, services, or error context"),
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
        description: "Record a root-caused and fixed project/service pitfall so Memento warns next time.",
        inputSchema: {
          title: nonEmptyString(200).describe("One-line summary"),
          symptom: nonEmptyString(4000).describe("Key error or symptom"),
          fix: nonEmptyString(4000).describe("What fixed it"),
          cause: nonEmptyString(2000).optional().describe("Root cause"),
          project: nonEmptyString(200).optional().describe("Project name"),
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
        description: "Fetch the best matching approved skill procedure, or list all skills when query is omitted.",
        inputSchema: { query: nonEmptyString(200).optional().describe("Goal or skill name") },
      },
      async ({ query }) => {
        try {
          const skills = await cachedSkills(remote);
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
  }

  // ---- toolset: todos ------------------------------------------------------

  if (enabledToolsets.has("todos")) {
    server.registerTool(
      "todo_list",
      {
        description: "List open todos ordered by soonest due date.",
        inputSchema: { project: nonEmptyString(200).optional().describe("Filter by project") },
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
        description: "Add a deferred follow-up todo (triggers push notification when due).",
        inputSchema: {
          title: nonEmptyString(300).describe("Short verb phrase"),
          detail: nonEmptyString(4000).optional().describe("Extra context"),
          due: isoDateSchema.optional().describe("Due date YYYY-MM-DD"),
          project: nonEmptyString(200).optional().describe("Project name"),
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
        description: "Close or edit a todo by full ID or 8-char prefix.",
        inputSchema: {
          todo_id: identifierSchema(128).describe("Todo ID or 8-char prefix"),
          status: z.enum(["done", "dropped", "open"]).optional().describe("done | dropped | open"),
          title: nonEmptyString(300).optional().describe("New title"),
          due: isoDateOrEmptySchema.optional().describe("YYYY-MM-DD or '' to clear"),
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
  }

  // ---- shared helpers for devices / tasks / plans --------------------------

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
    const isFailed = s(t.status) === "failed" || s(t.status) === "timeout" || Boolean(t.error);
    const failureTag = [s(t.failure_category), s(t.error_type)].filter(Boolean).join(" / ");
    return [
      `Task ${s(t.id)} on ${s(pl.binary) || s(t.action)}${s(pl.model) ? ` (${s(pl.model)})` : ""}: ${s(t.status)}${t.exit_code != null ? ` (exit ${s(t.exit_code)})` : ""}`,
      t.session_id ? `Session: ${s(t.session_id)}` : "",
      wt ? `Worktree: ${wt.branch || "-"} (${wt.path || "-"})` : "",
      waitingQ ? `WAITING FOR AN ANSWER (question_id ${s(waitingQ.id)}): ${s(waitingQ.question)}${arr(waitingQ.options).length ? `\nOptions: ${arr(waitingQ.options).map((o) => s(o.label)).join(" | ")}` : ""}\nReply with task_reply.` : "",
      failureTag ? `Failure category: ${failureTag}` : "",
      t.error ? `Error: ${s(t.error)}` : "",
      isFailed && errOut ? `Stderr (last part):\n${errOut.length > 2000 ? `…${errOut.slice(-2000)}` : errOut}` : "",
      out ? `Output (last part):\n${out.length > 4000 ? `…${out.slice(-4000)}` : out}` : "",
    ].filter(Boolean).join("\n");
  }

  // ---- toolset: devices ----------------------------------------------------

  if (enabledToolsets.has("devices")) {
    server.registerTool(
      "device_list",
      {
        description: "List user devices with online status, ACP agents, and live model quotas.",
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
        description: "Fetch a device's daemon/app log (requests live upload if online; returns cached log if offline).",
        inputSchema: {
          device: nonEmptyString(128).describe("Device name or unique prefix"),
          lines: z.number().int().min(20).max(600).optional().describe("Latest lines (20-600, default 150)"),
        },
      },
      async ({ device, lines }) => {
        try {
          const d = await resolveDevice(device);
          const devPath = encodeURIComponent(s(d.id));
          const before = await remote.get<Json>(`/api/devices/${devPath}/logs`).catch(() => ({}) as Json);
          let log = before;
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
  }

  // ---- toolset: tasks ------------------------------------------------------

  if (enabledToolsets.has("tasks")) {
    server.registerTool(
      "task_start",
      {
        description: "Launch a coding agent or shell command on a device; returns task ID immediately for task_status/task_wait_all.",
        inputSchema: {
          device: nonEmptyString(128).describe("Device name or unique prefix"),
          agent: nonEmptyString(64).describe("claude/codex/antigravity/workbuddy/opencode/gemini/cursor/kiro/copilot/ACP id/shell"),
          prompt: nonEmptyString(100_000).describe("Agent prompt or shell command"),
          cwd: nonEmptyString(1024).optional().describe("Absolute project path on device"),
          model: nonEmptyString(128).optional().describe("Model ID"),
          use_worktree: z.boolean().optional().describe("Isolate in a Git worktree"),
          permission_mode: z.enum(["full", "auto_edits", "supervised", "auto"]).optional().describe("Approval policy (default full)"),
          session_id: identifierSchema(256).optional().describe("Resume session ID"),
          recover_from_task_id: identifierSchema(128).optional().describe("Failed task ID to inherit diagnostics/worktree"),
          timeout_seconds: z.number().int().min(10).max(28_800).optional().describe("Timeout seconds (10-28800; default 7200 agent, 60 shell)"),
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
        description: "Check a task's status, pending question (answer via task_reply), worktree, and output tail.",
        inputSchema: {
          task_id: identifierSchema(128).describe("Task ID"),
          wait_seconds: z.number().int().min(0).max(600).optional().describe("Block up to N seconds (0-600)"),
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
        description: "Wait for parallel tasks until any asks a question, mode ('all'|'any') is met, or timeout expires.",
        inputSchema: {
          task_ids: z.array(identifierSchema(128)).min(1).max(20).describe("Task IDs (1-20)"),
          mode: z.enum(["all", "any"]).optional().describe("all (default) | any"),
          wait_seconds: z.number().int().min(0).max(600).optional().describe("Max wait seconds (0-600, default 120)"),
        },
      },
      async ({ task_ids, mode, wait_seconds }) => {
        const isTerminalTaskHttpError = (err: unknown): err is RemoteHttpError =>
          err instanceof RemoteHttpError && (err.status === 400 || err.status === 403 || err.status === 404 || err.status === 422);
        const terminalTaskErrorEntry = (id: string, statusCode: number, message: string): Json => ({
          id,
          action: "task",
          status: "failed",
          error: message,
          error_type: statusCode === 404 ? "not_found" : statusCode === 403 ? "forbidden" : "bad_request",
          failure_category: `http_${statusCode}`,
          events: [],
        });

        try {
          const ids = [...new Set(task_ids)];
          const waitMode = mode ?? "all";
          const deadline = Date.now() + (wait_seconds ?? 120) * 1000;
          const latest = new Map<string, Json>();
          let consecutiveErrors = 0;
          for (;;) {
            const pendingIds = ids.filter((id) => {
              const cur = latest.get(id);
              return !cur || !TERMINAL.has(s(cur.status));
            });
            let transientError: unknown = null;
            if (pendingIds.length > 0) {
              let progressed = 0;
              let needPerId = true;
              const batchCap = tasksBatchSupport.get(remote);
              const canTryBatch =
                pendingIds.length > 1 && !(batchCap && batchCap.baseUrl === remote.baseUrl && !batchCap.supported);

              if (canTryBatch) {
                try {
                  const res = await remote.get<Json>("/api/tasks/batch", { ids: pendingIds.join(",") });
                  tasksBatchSupport.set(remote, { baseUrl: remote.baseUrl, supported: true });
                  const tasksById = new Map<string, Json>();
                  if (Array.isArray(res.tasks)) {
                    for (const item of arr(res.tasks)) {
                      if (s(item.id)) tasksById.set(s(item.id), item);
                    }
                  } else {
                    for (const [k, v] of Object.entries(obj(res.tasks))) {
                      if (v && typeof v === "object" && !Array.isArray(v)) tasksById.set(k, v as Json);
                    }
                  }
                  for (const id of pendingIds) {
                    const found = tasksById.get(id);
                    if (found) {
                      latest.set(id, found);
                    } else {
                      latest.set(id, terminalTaskErrorEntry(id, 404, `HTTP 404: Task ${id} not found`));
                    }
                    progressed++;
                  }
                  needPerId = false;
                } catch (err) {
                  if (err instanceof RemoteHttpError && (err.status === 404 || err.status === 405)) {
                    tasksBatchSupport.set(remote, { baseUrl: remote.baseUrl, supported: false });
                  } else if (
                    err instanceof RemoteHttpError &&
                    (err.status === 422 || err.status === 400) &&
                    /uuid_parsing|task_id|"batch"|'batch'/i.test(err.message)
                  ) {
                    // Older servers route /api/tasks/batch into GET /api/tasks/:task_id and reject "batch" as a non-UUID.
                    tasksBatchSupport.set(remote, { baseUrl: remote.baseUrl, supported: false });
                  } else if (err instanceof RemoteHttpError && (err.status === 400 || err.status === 422)) {
                    // Fall back to per-ID for this poll so valid IDs succeed while invalid IDs are marked terminal.
                  } else {
                    transientError = err;
                    needPerId = false;
                  }
                }
              }

              if (needPerId) {
                const settled = await Promise.allSettled(
                  pendingIds.map((id) => remote.get<Json>(`/api/tasks/${encodeURIComponent(id)}`)),
                );
                settled.forEach((res, i) => {
                  const id = pendingIds[i]!;
                  if (res.status === "fulfilled") {
                    latest.set(id, res.value);
                    progressed++;
                  } else if (isTerminalTaskHttpError(res.reason)) {
                    latest.set(id, terminalTaskErrorEntry(id, res.reason.status, res.reason.message));
                    progressed++;
                  } else {
                    transientError = res.reason;
                  }
                });
              }

              if (progressed === 0 && transientError) {
                consecutiveErrors++;
                if (consecutiveErrors >= 3 || Date.now() >= deadline) throw transientError;
                await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(200, deadline - Date.now()))));
                continue;
              }
              consecutiveErrors = 0;
            }
            const rows = ids.map((id) => latest.get(id)).filter((r): r is Json => Boolean(r));
            const done = rows.filter((t) => TERMINAL.has(s(t.status))).length;
            const asking = rows.some((t) => !TERMINAL.has(s(t.status)) && arr(t.events).some((e) => e.kind === "question" && (e.status === "waiting" || !e.status)));
            const immediateReady = asking || (waitMode === "any" && done > 0);
            if (!immediateReady && latest.size < ids.length) {
              if (Date.now() >= deadline) {
                if (rows.length === 0 && transientError) throw transientError;
              } else {
                await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(200, deadline - Date.now()))));
                continue;
              }
            }
            const ready = immediateReady || (waitMode === "all" && done >= ids.length) || Date.now() >= deadline;
            if (ready) {
              const header = `# Tasks (${done}/${rows.length} finished${asking ? ", waiting for reply" : ""})`;
              const reports = rows.map((t) => ({ id: s(t.id), body: taskReport(t) }));
              const joined = `${header}\n\n${reports.map((r) => r.body).join("\n\n---\n\n")}`;
              if (joined.length <= MAX_WAIT_ALL_REPORT_CHARS) return text(joined);
              const perCap = Math.max(400, Math.floor((MAX_WAIT_ALL_REPORT_CHARS - header.length - 260) / Math.max(1, reports.length)));
              const capped = reports.map((r) =>
                r.body.length <= perCap
                  ? r.body
                  : `${opening(r.body, Math.max(200, perCap - 100))}\n… _(已截断；调用 \`task_status(task_id="${r.id}")\` 查看完整输出)_`,
              );
              const combined = `${header}\n\n${capped.join("\n\n---\n\n")}`;
              if (combined.length <= MAX_WAIT_ALL_REPORT_CHARS) return text(combined);
              return text(
                `${opening(combined, MAX_WAIT_ALL_REPORT_CHARS - 140)}\n\n_合并报告已按 ${MAX_WAIT_ALL_REPORT_CHARS} 字符上限截断；请使用 \`task_status(task_id)\` 查看单个任务完整输出。_`,
              );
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
        description: "List recent or running agent/shell tasks across devices.",
        inputSchema: {
          device: nonEmptyString(128).optional().describe("Device filter"),
          status: z
            .enum(["queued", "pending", "dispatched", "running", "still_running", "succeeded", "failed", "cancelled", "timeout"])
            .optional()
            .describe("Status filter"),
          parent_task_id: identifierSchema(128).optional().describe("Parent task ID"),
          running_only: z.boolean().optional().describe("Only queued/running"),
          limit: z.number().int().min(1).max(50).optional().describe("Max tasks (1-50, default 15)"),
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
        description: "Answer a task's waiting approval/question or send a follow-up.",
        inputSchema: {
          task_id: identifierSchema(128).describe("Task ID"),
          text: nonEmptyString(20_000).describe("Reply or follow-up text"),
          question_id: identifierSchema(128).optional().describe("Question ID (defaults to waiting one)"),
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
        description: "Stop a running task and its delegated child tasks.",
        inputSchema: { task_id: identifierSchema(128).describe("Task ID") },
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
  }

  // ---- toolset: plans ------------------------------------------------------

  if (enabledToolsets.has("plans")) {
    server.registerTool(
      "plan_create",
      {
        description: "Create a quota-aware multi-agent collaborative plan (DAG) across devices.",
        inputSchema: {
          goal: nonEmptyString(20_000).describe("Goal and acceptance criteria"),
          cwd: nonEmptyString(1024).optional().describe("Repo path on source_device"),
          source_device: nonEmptyString(128).optional().describe("Device holding the repo"),
          title: nonEmptyString(200).optional().describe("Short plan title"),
          max_parallel: z.number().int().min(1).max(8).optional().describe("Max concurrent steps (1-8, default 4)"),
          review: z.boolean().optional().describe("Add final cross-review (default true)"),
          auto_start: z.boolean().optional().describe("Start immediately (default true)"),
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
        description: "Inspect a collaborative plan's steps and status, or list recent plans when plan_id is omitted.",
        inputSchema: {
          plan_id: identifierSchema(128).optional().describe("Plan ID (omit to list recent)"),
          limit: z.number().int().min(1).max(30).optional().describe("Max plans when listing (1-30, default 10)"),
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
  }

  // ---- resources (all 6 guarded with try/catch so backend failures never break the MCP session) ----

  const resourceText = (uri: URL, body: string) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: body }] });
  const safeResource = async (label: string, uri: URL, loader: () => Promise<string>) => {
    try {
      return resourceText(uri, await loader());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return resourceText(uri, `Failed to load ${label}: ${msg}`);
    }
  };

  server.registerResource("projects", "memory://projects", { description: "All projects with document counts", mimeType: "text/markdown" }, (uri) =>
    safeResource("projects", uri, async () => {
      const projects = await cachedProjects(remote);
      const lines = projects.length
        ? ["# Projects\n", ...projects.slice(0, 50).map((p) => `- **${s(p.title)}** (${s(p.tool_id)}) — ${s(p.document_count ?? 0)} files`)]
        : ["No projects found."];
      return lines.join("\n");
    }),
  );

  server.registerResource(
    "project",
    new ResourceTemplate("memory://projects/{name}", { list: undefined }),
    { description: "One project's context", mimeType: "text/markdown" },
    (uri, { name }) =>
      safeResource("project context", uri, async () => {
        const projectName = safeDecode(String(name)).trim();
        if (!projectName) return "Invalid project name.";
        return projectContext(remote, projectName);
      }),
  );

  server.registerResource(
    "identity",
    new ResourceTemplate("memory://identity/{tool}", { list: undefined }),
    { description: "A tool's identity files (AGENTS.md, SOUL.md, ...)", mimeType: "text/markdown" },
    (uri, { tool }) =>
      safeResource("identity files", uri, async () => {
        const toolName = safeDecode(String(tool)).trim();
        if (!toolName) return "Invalid tool name.";
        const files = await remote.get<Json[]>(`/api/tools/${encodeURIComponent(toolName)}/files`, { category: "identity" });
        if (!files.length) return `No identity files found for ${toolName}.`;
        const settled = await Promise.allSettled(files.map((f) => remote.get<Json>(`/api/documents/${encodeURIComponent(s(f.id))}`)));
        const docs: Array<{ id: string; title: string; content: string }> = [];
        const errors: string[] = [];
        settled.forEach((r, idx) => {
          if (r.status === "fulfilled") {
            docs.push({
              id: s(r.value.id) || s(files[idx]?.id),
              title: s(r.value.title),
              content: s(r.value.content) || "(empty)",
            });
          } else {
            errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
          }
        });
        if (!docs.length && errors.length) {
          throw new Error(errors.slice(0, 3).join("; "));
        }
        const rawParts = docs.map((d) => `## ${d.title}\n\n${d.content}`);
        if (errors.length) {
          rawParts.push(`_Warning: failed to load ${errors.length} identity file(s): ${errors.slice(0, 2).join("; ")}_`);
        }
        const joined = rawParts.join("\n\n---\n\n");
        if (joined.length <= DEFAULT_IDENTITY_MAX_CHARS) return joined;
        const perDocCap = Math.max(400, Math.floor((DEFAULT_IDENTITY_MAX_CHARS - 300) / Math.max(1, docs.length)));
        const boundedParts = docs.map((d) => {
          const head = `## ${d.title}\n\n`;
          const bodyCap = Math.max(200, perDocCap - head.length - 80);
          if (d.content.length <= bodyCap) return `${head}${d.content}`;
          const hint = d.id ? `调用 \`memory_open(doc_id="${d.id}")\` 查看全文` : "原文已截断";
          return `${head}${opening(d.content, bodyCap)}\n… _(${hint}，原文共 ${d.content.length} 字符)_`;
        });
        if (errors.length) {
          boundedParts.push(`_Warning: failed to load ${errors.length} identity file(s): ${errors.slice(0, 2).join("; ")}_`);
        }
        const bounded = boundedParts.join("\n\n---\n\n");
        if (bounded.length <= DEFAULT_IDENTITY_MAX_CHARS) return bounded;
        return `${opening(bounded, DEFAULT_IDENTITY_MAX_CHARS - 120)}\n\n_输出已按 ${DEFAULT_IDENTITY_MAX_CHARS} 字符上限截断；请调用 \`memory_open(doc_id)\` 读取单个文件全文。_`;
      }),
  );

  server.registerResource(
    "daily",
    new ResourceTemplate("memory://daily/{date}", { list: undefined }),
    { description: "Daily report (YYYY-MM-DD)", mimeType: "text/markdown" },
    (uri, { date }) =>
      safeResource("daily summary", uri, async () => {
        const d = safeDecode(String(date)).trim();
        if (!isValidIsoDate(d)) return `Invalid date '${d}': expected YYYY-MM-DD.`;
        return dailySummary(remote, d);
      }),
  );

  server.registerResource("core", "memory://core", { description: "Consolidated MEMORY.md", mimeType: "text/markdown" }, (uri) =>
    safeResource("core memory", uri, () => coreMemory(remote)),
  );

  server.registerResource("resonance", "memory://resonance", { description: "Mind resonance snapshot", mimeType: "text/markdown" }, (uri) =>
    safeResource("mind resonance", uri, async () => {
      const data = await remote.get<Json>("/api/memory/resonance", { format: "markdown" });
      return s(data.markdown);
    }),
  );

  return server;
}
