import { readFileSync } from "node:fs";
import { extractApiErrorMessage } from "@memento/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Json, RemoteClient } from "./remote.js";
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
import {
  bestSkill,
  blueprintSection,
  businessSection,
  dailySummary,
  isCodeBlueprintPath,
  projectContext,
  todoLine,
} from "./server/formatters.js";
import { registerMemoryTools } from "./server/memory-tools.js";
import { registerProjectTools } from "./server/projects-tools.js";
import { registerResources } from "./server/resources.js";
import {
  arr,
  cachedDevices,
  cachedSkills,
  obj,
  resolveDevice,
  s,
  type McpToolContext,
  type ToolTextResult,
} from "./server/shared.js";
import { registerTaskTools } from "./server/tasks-tools.js";

export {
  ALL_TOOLSETS,
  bestSkill,
  blueprintSection,
  buildInstructions,
  businessSection,
  dailySummary,
  isCodeBlueprintPath,
  isValidIsoDate,
  projectContext,
  resolveEnabledToolsets,
  todoLine,
  TOOL_GROUPS,
  type ToolsetName,
};
export type CreateServerOptions = ResolveToolsetsOptions;

const PACKAGE_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

export const INSTRUCTIONS = buildInstructions(new Set(ALL_TOOLSETS));

const text = (t: string): ToolTextResult => ({ content: [{ type: "text", text: t }] });
const failed = (what: string, e: unknown): ToolTextResult => ({
  content: [{ type: "text", text: `${what}: ${extractApiErrorMessage(e, String(e))}` }],
  isError: true,
});

/** The Memento MCP server: toolset-gated tools and fault-tolerant resources over the remote API. */
export function createServer(remote: RemoteClient, version = PACKAGE_VERSION, options?: CreateServerOptions): McpServer {
  const enabledToolsets = resolveEnabledToolsets(options);
  const server = new McpServer({ name: "Memento", version }, { instructions: buildInstructions(enabledToolsets) });
  const ctx: McpToolContext = { remote, text, failed };

  // ---- toolset: memory -----------------------------------------------------

  if (enabledToolsets.has("memory")) {
    registerMemoryTools(server, ctx);
    registerProjectTools(server, ctx);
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
          const d = await resolveDevice(remote, device);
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
    registerTaskTools(server, ctx);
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
            const dev = await resolveDevice(remote, source_device);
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

  // ---- resources -----------------------------------------------------------

  registerResources(server, remote);

  return server;
}
