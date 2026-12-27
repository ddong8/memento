import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { Json, RemoteClient } from "../remote.js";
import { isValidIsoDate } from "../toolsets.js";
import { coreMemory, dailySummary, projectContext } from "./formatters.js";
import { cachedProjects, DEFAULT_IDENTITY_MAX_CHARS, opening, s, safeDecode } from "./shared.js";

/** Registers all 6 fault-tolerant `memory://*` MCP resources. */
export function registerResources(server: McpServer, remote: RemoteClient): void {
  // All 6 guarded with try/catch so backend failures never break the MCP session.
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
}
