import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { logMcpDiagIfUnexpected } from "../diag-log.js";
import type { Json, RemoteClient } from "../remote.js";
import { isValidIsoDate } from "../toolsets.js";
import {
  arr,
  DEFAULT_CONTEXT_MAX_CHARS,
  DOC_OPENING_CHARS,
  findProject,
  isNoise,
  localToday,
  obj,
  opening,
  s,
} from "./shared.js";

export function localUserBlueprintPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  let home = platform === "win32" ? env.USERPROFILE || env.HOME || homedir() : env.HOME || homedir();
  if (platform === "darwin" && home.includes("/Library/Containers/")) home = home.split("/Library/Containers/")[0] || home;
  return join(home, ".memento", "USER_BLUEPRINT.md");
}

export function readLocalUserBlueprint(options?: { maxAgeMs?: number }): string | null {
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

/** The code blueprint is CODE_BLUEPRINT.md; clients before 1.0.134 wrote PROJECT_BLUEPRINT.md. */
export const CODE_BLUEPRINT_FILES = ["CODE_BLUEPRINT.md", "PROJECT_BLUEPRINT.md"];

export function isCodeBlueprintPath(path: string): boolean {
  return CODE_BLUEPRINT_FILES.some((name) => path === name || path.endsWith(`/${name}`));
}

/** The repo's own code blueprint on this machine, under either name (the new one first). */
export function localCodeBlueprint(root: string): string | null {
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

export async function coreMemory(remote: RemoteClient, category?: string): Promise<string> {
  // Pitfalls are most of it and memory_check_rule picks the ones that fit the work at hand
  if (!category) return s((await remote.get<Json>("/api/memory/core/markdown", { exclude: "pitfall" })).markdown);
  const memories = (await remote.get<Json[]>("/api/memory/core", { active_only: "true", recall: "true", category })).filter((m) => !m.is_folder);
  if (!memories.length) return `No core memories found for category '${category}'.`;
  return [`# Core Memories (${category})`, ...memories.map((m) => `- **[${s(m.key)}]** (${s(m.confidence ?? 1)}): ${s(m.content)}`)].join("\n");
}
