import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { RemoteHttpError, type Json } from "../remote.js";
import { identifierSchema, nonEmptyString } from "../toolsets.js";
import {
  arr,
  MAX_WAIT_ALL_REPORT_CHARS,
  obj,
  opening,
  resolveDevice,
  s,
  tasksBatchSupport,
  type McpToolContext,
} from "./shared.js";

const AGENT_BINARIES: Record<string, string> = { antigravity: "agy", claude_code: "claude" };
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timeout", "still_running"]);
const maxDelegationDepth = () => Math.max(1, Number(process.env.MEMENTO_MAX_DELEGATION_DEPTH || "2") || 2);

export function extractWorktree(t: Json): { branch?: string; path?: string } | null {
  const wt = obj(t.worktree);
  if (s(wt.branch) || s(wt.path)) return { branch: s(wt.branch) || undefined, path: s(wt.path) || undefined };
  const ev = [...arr(t.events)].reverse().find((e) => e.kind === "worktree" && (s(e.branch) || s(e.path)));
  if (!ev) return null;
  return { branch: s(ev.branch) || undefined, path: s(ev.path) || undefined };
}

/** A task as a compact diagnostic report: status, waiting question, failure category, worktree, stderr & output tail. */
export function taskReport(t: Json): string {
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

/** Registers remote agent/shell task dispatch, polling, batch waiting, listing, replying, and cancellation tools. */
export function registerTaskTools(server: McpServer, ctx: McpToolContext): void {
  const { remote, text, failed } = ctx;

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

        const dev = await resolveDevice(remote, device);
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
          const dev = await resolveDevice(remote, device);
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
