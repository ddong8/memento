import { existsSync } from "node:fs";

import { LOGIN_AGENTS, type AgentLogins, type LoginAgent } from "../agent-login.js";
import { homeDir } from "../config.js";
import { assertPathAllowed, managedPolicy, pathAllowed, taskRefusal } from "../managed-policy.js";
import { exportClaudeSession, exportCodexSession, exportWorkbuddySession, renameLocalSession } from "../session-sync.js";
import type { TerminalManager } from "../terminal.js";
import type { WsHandlerContext } from "./protocol.js";

/** Another device is about to continue a Claude Code, Codex, or WorkBuddy session that is here: where its transcript is, for the server to fetch. */
export async function handleSessionExport(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  const sid = String(data.session_id ?? "");
  const tool = String(data.tool ?? "claude").toLowerCase();
  try {
    const r =
      tool === "codex"
        ? await exportCodexSession(sid)
        : tool === "workbuddy"
          ? await exportWorkbuddySession(sid)
          : await exportClaudeSession(sid);
    ctx.log(`Session export (${tool}) of ${sid}: ${r.size} bytes`);
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: "not_found" });
  }
}

/** Memento renamed a conversation: propagate the title back to the local CLI / Desktop session store. */
export async function handleSessionRename(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const tool = String(data.tool ?? "").trim().toLowerCase();
  const sid = String(data.session_id ?? "").trim();
  const title = String(data.title ?? "").trim();
  if (!tool || !sid || !title) return;
  try {
    const r = await renameLocalSession(tool, sid, title);
    if (r.updated) {
      ctx.log(`Renamed local ${tool} session ${sid.slice(0, 8)} -> ${title.slice(0, 40)} (${r.detail ?? "ok"})`);
    }
  } catch (e) {
    ctx.log(`Local session rename (${tool} ${sid.slice(0, 8)}) failed: ${e instanceof Error ? e.message : e}`);
  }
}

/** Sign an agent CLI in from the web page: status / start / submit / poll / cancel. Links and codes never go to the log. */
export async function handleAgentLogin(ctx: WsHandlerContext, logins: AgentLogins, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  const action = String(data.action ?? "status");
  const agent = String(data.agent ?? "") as LoginAgent;
  try {
    if (action === "status" && !agent) {
      ctx.sendJson({ type: "agent_login_resp", req_id: reqId, agents: await logins.statusAll() });
      return;
    }
    if (!LOGIN_AGENTS.includes(agent)) throw new Error(`不认识的智能体：${agent}`);
    let state;
    if (action === "start") state = await logins.start(agent);
    else if (action === "submit") state = await logins.submit(agent, String(data.code ?? ""));
    else if (action === "poll") state = await logins.poll(agent);
    else if (action === "cancel") {
      logins.stop(agent);
      state = await logins.status(agent);
    } else state = await logins.status(agent);
    ctx.log(`Agent login ${agent} ${action}: ${state.state}`);
    ctx.sendJson({ type: "agent_login_resp", req_id: reqId, ...state });
  } catch (e) {
    ctx.sendJson({ type: "agent_login_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Opens an interactive terminal on this device after enforcing managed-policy task and path rules. */
export function handleTermOpen(ctx: WsHandlerContext, terminals: TerminalManager, data: Record<string, unknown>): void {
  const reqId = String(data.req_id ?? "");
  const id = String(data.term_id ?? "");
  let error: string | null;
  const refusal = taskRefusal("shell");
  if (refusal) {
    error = refusal;
  } else {
    try {
      let cwd = "";
      if (data.cwd) {
        cwd = ctx.resolveAllowedPath(String(data.cwd));
      } else {
        const policy = managedPolicy();
        if (policy.allowedRoots.length > 0) {
          const defaultHome = homeDir();
          if (pathAllowed(defaultHome, policy)) {
            cwd = defaultHome;
          } else {
            const firstAllowed = policy.allowedRoots.find((r) => existsSync(r));
            cwd = assertPathAllowed(firstAllowed ?? defaultHome, policy);
          }
        }
      }
      error = terminals.open(id, cwd, Number(data.cols), Number(data.rows));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  if (!error) ctx.log(`Terminal ${id} open (${terminals.count} running)`);
  ctx.sendJson({ type: "term_open_resp", req_id: reqId, ok: !error, ...(error ? { error } : {}) });
}
