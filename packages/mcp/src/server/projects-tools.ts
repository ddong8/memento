import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { logMcpDiagIfUnexpected } from "../diag-log.js";
import type { Json } from "../remote.js";
import { isoDateSchema, nonEmptyString } from "../toolsets.js";
import {
  blueprintSection,
  businessSection,
  dailySummary,
  isCodeBlueprintPath,
  localCodeBlueprint,
  projectContext,
  readLocalUserBlueprint,
} from "./formatters.js";
import {
  arr,
  cachedProjects,
  day,
  DEFAULT_BLUEPRINT_MAX_CHARS,
  DEFAULT_CONTEXT_MAX_CHARS,
  DOC_OPENING_CHARS,
  findProject,
  LOCAL_USER_BLUEPRINT_FRESH_MS,
  localToday,
  obj,
  opening,
  s,
  type McpToolContext,
} from "./shared.js";

/** Registers project context, code/business/user blueprint, daily summary, and workspace project map tools. */
export function registerProjectTools(server: McpServer, ctx: McpToolContext): void {
  const { remote, text, failed } = ctx;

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
