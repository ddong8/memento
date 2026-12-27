import { isAbsolute, resolve } from "node:path";

import { deviceFilePath } from "../file-path.js";
import { assertNotSensitivePath, assertPathAllowed, taskRefusal } from "../managed-policy.js";
import { commitOnSource, execOnSource, noteExecState, readOnSource, writeOnSource } from "../source-exec.js";
import { applyWorkspaceRequest, exportWorkspace, WorkspaceError } from "../workspace.js";
import type { WsHandlerContext } from "./protocol.js";

/** The answer, kept for the server's status check too (in case this one is lost on a dropping connection). */
function answerExec(ctx: WsHandlerContext, execId: string, reply: Record<string, unknown>): void {
  const { type: _t, req_id: _r, ...result } = reply;
  noteExecState(execId, "done", result);
  ctx.sendJson(reply);
}

/** Another device is about to work on code in a directory here: pack it up for the server to fetch. */
export async function handleWorkspaceExport(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    const have = Array.isArray(data.have) ? data.have.map(String) : [];
    const r = await exportWorkspace(ctx.resolveAllowedPath(String(data.path ?? "")), have);
    ctx.log(`Workspace export of ${r.root}: ${r.upToDate ? "up to date" : `${r.size} bytes`}`);
    ctx.sendJson({
      type: "workspace_resp",
      req_id: reqId,
      bundle_path: r.bundle,
      size: r.size,
      head: r.head,
      branch: r.branch,
      snapshot: r.snapshot,
      tree: r.tree,
      root: r.root,
      rel: r.rel,
      up_to_date: r.upToDate,
      upstream: r.upstream ?? "",
      user_name: r.userName ?? "",
      user_email: r.userEmail ?? "",
      left_behind: (r.leftBehind ?? []).slice(0, 20),
    });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}

/** An agent on another device runs a command here, on its changes to code in a directory here (in a checkout of its own). */
export async function handleWorkspaceExec(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  const path = String(data.path ?? "");
  const execId = String(data.exec_id ?? "");
  try {
    const refusal = taskRefusal("shell");
    if (refusal) {
      answerExec(ctx, execId, { type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    const allowedPath = ctx.resolveAllowedPath(path);
    const rel = String(data.rel ?? "").replaceAll("\\", "/");
    if (rel) {
      if (rel.split("/").includes("..") || isAbsolute(rel)) {
        throw new WorkspaceError(`工作目录不对：${rel}`);
      }
      assertPathAllowed(resolve(allowedPath, rel));
    }
    ctx.log(`Running a command for an agent on another device in ${path}: ${String(data.command ?? "").slice(0, 200)}`);
    const r = await execOnSource(allowedPath, data);
    ctx.log(`Command for the agent on another device exited ${r.exit_code} after ${r.seconds}s`);
    answerExec(ctx, execId, { type: "workspace_resp", req_id: reqId, ...r });
  } catch (e) {
    answerExec(ctx, execId, { type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}

/** An agent on another device commits its changes to code here: a real `git commit` here, hooks and all (in a checkout of its own). */
export async function handleWorkspaceCommit(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  const path = String(data.path ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    ctx.log(`Committing for an agent on another device in ${path}: ${String(data.message ?? "").split("\n")[0]!.slice(0, 120)}`);
    const r = await commitOnSource(ctx.resolveAllowedPath(path), data);
    ctx.log(r.sha ? `Committed ${r.sha.slice(0, 8)} for the agent on another device` : `Commit for the agent on another device failed (exit ${r.exit_code})`);
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}

/** An agent on another device fetches a file its commands made here (a screenshot, a log). */
export async function handleWorkspaceGet(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    const allowedPath = ctx.resolveAllowedPath(String(data.path ?? ""));
    const rel = String(data.rel ?? "").replaceAll("\\", "/");
    if (rel) {
      if (rel.split("/").includes("..") || isAbsolute(rel)) {
        throw new WorkspaceError(`工作目录不对：${rel}`);
      }
      assertPathAllowed(resolve(allowedPath, rel));
    }
    const rawFile = String(data.file ?? "").trim();
    if (!rawFile) throw new WorkspaceError("没有给要取回的文件");
    const filePath = deviceFilePath(rawFile);
    const fileIsAbsolute = isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath);
    if (fileIsAbsolute) {
      assertPathAllowed(filePath);
      assertNotSensitivePath(filePath);
    } else {
      const candidate = resolve(allowedPath, rel, filePath);
      assertPathAllowed(candidate);
      assertNotSensitivePath(candidate);
    }
    const r = await readOnSource(allowedPath, { ...data, file: filePath });
    ctx.log(`Sent ${r.path} (${r.size} bytes) to an agent on another device`);
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}

/** An agent on another device writes a file here, outside its project (the old one backed up first). */
export async function handleWorkspacePut(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    const allowedPath = ctx.resolveAllowedPath(String(data.path ?? ""));
    const rawDest = String(data.dest ?? "").trim();
    const destPath = deviceFilePath(rawDest);
    if (!(isAbsolute(destPath) || /^[A-Za-z]:[\\/]/.test(destPath))) {
      throw new WorkspaceError(`要写到的位置必须是绝对路径：${rawDest}`);
    }
    assertPathAllowed(destPath);
    assertNotSensitivePath(destPath);
    const r = await writeOnSource(allowedPath, { ...data, dest: destPath });
    ctx.log(`Wrote ${r.path} (${r.size} bytes) for an agent on another device${r.backup ? `, backup ${r.backup}` : ""}`);
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}

/** What an agent on another device changed in a directory here, and the commits it made. */
export async function handleWorkspaceApply(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
      return;
    }
    const { result: r, reply } = await applyWorkspaceRequest(ctx.resolveAllowedPath(String(data.path ?? "")), data);
    const commits = r.commits?.length ? `, ${r.commits.length} commit(s) ${r.committed === "branch" ? "on the branch" : `kept on ${r.commitBranch}`}` : "";
    const push = r.push ? `, push ${r.push.status}` : "";
    ctx.log(`Workspace patch of task ${String(data.task_id ?? "")}: ${r.applied ? "applied" : r.conflict ? `conflict, kept on ${r.branch ?? "patch file"}` : "saved"}${commits}${push}`);
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, ...reply });
  } catch (e) {
    ctx.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
  }
}
