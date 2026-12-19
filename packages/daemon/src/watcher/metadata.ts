import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { readCopilotWorkspaceCwd, readGeminiProjectRoot } from "../acp-sync.js";
import { getAntigravitySessionInfo, healAntigravitySession, isJunkAntigravityTitle } from "../antigravity.js";
import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { cleanPath, decodeClaudeDir, isInvalidProjectName } from "../discovery.js";
import { readCodexNativeTitle, readWorkbuddyNativeTitle } from "../native-titles.js";
import { sqliteRows } from "../sqlite.js";
import { CONVERSATION_DB_HEAD_BYTES } from "./constants.js";
import { extractSliceTitle } from "./jsonl-lines.js";

/**
 * Files of the agents themselves (Antigravity's brain, step outputs, logs): a path in there is
 * never a project, though sessions mention them all the time.
 */
export function isAgentInternalPath(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  return /\/\.(gemini|antigravity|claude|codex|codebuddy|workbuddy|memento|cursor|copilot|kiro)(\/|$)/.test(p) || p.includes("/.system_generated/");
}

/** A workspace path quoted in a transcript, cut where the quoting ends (a JSON string keeps going). */
function quotedPath(raw: string): string {
  return raw
    .split(/(?<!\\)\\[nrt]|["\r\n]/)[0]!
    .replace(/\\\\/g, "\\")
    .trim()
    .replace(/[\\/]+$/, "");
}

/**
 * Session id, title and project a slice of a session log belongs to. The title comes from the slice
 * (the latest one wins); the project from `head`, the start of the whole log, so the session stays in
 * the folder it was started in: the agent changing directory later (cd server) used to move it.
 */
export function sessionMetadata(
  filePath: string,
  toolId: string,
  relPath: string,
  lines: string[],
  home = homeDir(),
  head: string[] = lines,
): Record<string, unknown> {
  let sessionId = basename(filePath, extname(filePath));
  let title: string | undefined;
  let cwd: string | undefined;
  let project: string | undefined;
  let parentSessionId: string | undefined;
  let subagentName: string | undefined;
  const setProject = (candidate: string) => {
    if (!candidate || /["\r\n]/.test(candidate) || isAgentInternalPath(candidate)) return false;
    const name = basename(candidate);
    if (!isInvalidProjectName(name)) {
      cwd = candidate;
      project = name;
      return true;
    }
    return false;
  };

  if (toolId === "antigravity") {
    const brain = /[/\\]brain[/\\]([^/\\]+)[/\\]/.exec(filePath);
    if (brain) sessionId = brain[1]!;

    // 1. Direct from official SQLite conversation_summaries.db
    const summary = getAntigravitySessionInfo(sessionId, home);
    if (summary) {
      if (summary.title && !isJunkAntigravityTitle(summary.title, sessionId)) {
        title = summary.title;
      }
      if (summary.workspacePath) setProject(cleanPath(summary.workspacePath));
      if (summary.parentConversationId && summary.parentConversationId !== sessionId) {
        parentSessionId = summary.parentConversationId;
      }
      if (summary.agentName) subagentName = summary.agentName;
    }

    // 2. Legacy fallbacks
    if (!title) {
      try {
        const ann = readFileSync(join(home, ".gemini", "antigravity", "annotations", `${sessionId}.pbtxt`), "utf8");
        const t = /title:\s*"([^"]+)"/.exec(ann)?.[1]?.trim();
        if (t && !t.endsWith(".pbtxt") && !isJunkAntigravityTitle(t, sessionId)) {
          title = t;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.readAntigravityAnnotation", err, { sessionId });
      }
    }

    // 3. Auto-heal: If title is still missing or junk, extract from transcript and auto write back to Antigravity
    if (!title && sessionId) {
      const healed = healAntigravitySession(sessionId, lines.length ? lines : filePath, undefined, home);
      if (healed) title = healed;
    }

    if (!cwd) {
      for (const subdir of ["antigravity", "antigravity-cli"] as const) {
        const dbPath = join(home, ".gemini", subdir, "conversations", `${sessionId}.db`);
        if (!existsSync(dbPath)) continue;
        // Read trajectory_metadata_blob via SQLite first instead of slurping an entire multi-MB .db file into UTF-8.
        let haystack = "";
        const metaRows = sqliteRows(dbPath, "SELECT data FROM trajectory_metadata_blob LIMIT 4");
        if (metaRows && metaRows.length > 0) {
          haystack = metaRows
            .map((r) => {
              const v = r[0];
              if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
              return typeof v === "string" ? v : "";
            })
            .join("\n");
        }
        if (!haystack) {
          let fd: number | undefined;
          try {
            fd = openSync(dbPath, "r");
            const buf = Buffer.alloc(CONVERSATION_DB_HEAD_BYTES);
            const n = readSync(fd, buf, 0, CONVERSATION_DB_HEAD_BYTES, 0);
            if (n > 0) haystack = buf.subarray(0, n).toString("utf8");
          } catch (err) {
            logDaemonDiagIfUnexpected("watcher.readConversationPbHead", err, { file: filePath });
          } finally {
            if (fd !== undefined) {
              try {
                closeSync(fd);
              } catch (closeErr) {
                logDaemonDiagIfUnexpected("watcher.closeConversationPbFd", closeErr);
              }
            }
          }
        }
        if (haystack) {
          // The first folder it mentions outside Antigravity's own files: the db also names files the agent
          // wrote (brain/<id>/.system_generated/steps/2/output.txt became a project "output.txt")
          for (const ws of haystack.matchAll(/file:\/\/(\/[a-zA-Z]:\/[a-zA-Z0-9_.~%-]+(?:\/[a-zA-Z0-9_.~%-]+)*|\/[a-zA-Z0-9_.~%-]+(?:\/[a-zA-Z0-9_.~%-]+)*)/g)) {
            let candidate = cleanPath(ws[0]);
            if (/^\/[a-zA-Z]:/.test(candidate)) candidate = candidate.slice(1);
            if (/\.[a-zA-Z0-9]{1,8}$/.test(basename(candidate))) continue; // a file, not a workspace
            if (setProject(candidate)) break;
          }
          if (cwd) break;
        }
      }
    }
  }

  if (toolId === "claude_code" || toolId === "workbuddy") {
    const parts = relPath.split("/");
    if (parts.length >= 2 && parts[0] === "projects") {
      const [name, realPath] = decodeClaudeDir(parts[1]!);
      cwd = cleanPath(realPath);
      if (!isInvalidProjectName(name)) project = name;
    }
    for (const line of head.slice(0, 10)) {
      if (!line.includes('"cwd"')) continue;
      try {
        const obj = JSON.parse(line) as { cwd?: unknown };
        if (typeof obj.cwd === "string" && obj.cwd.trim()) {
          setProject(cleanPath(obj.cwd));
          break;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseCwdLine", err, undefined, { ignoreSyntaxError: true });
      }
    }
    if (toolId === "workbuddy" && cwd && /[/\\]WorkBuddy[/\\]\d{4}[-_]?\d{2}/i.test(cwd)) {
      cwd = dirname(cwd);
      project = "WorkBuddy";
    }
    const extractedTitle = extractSliceTitle(lines);
    if (extractedTitle) title = extractedTitle;
    if (!title && toolId === "workbuddy") {
      for (const line of lines) {
        if (!line.includes("<user_query>")) continue;
        const m = /<user_query>([\s\S]*?)<\/user_query>/.exec(line);
        if (m?.[1]) {
          const firstLine = m[1].replace(/\\n/g, "\n").trim().split("\n")[0]?.trim();
          if (firstLine) {
            title = firstLine.slice(0, 60);
            break;
          }
        }
      }
    }
    if (toolId === "workbuddy" && sessionId) {
      const nativeTitle = readWorkbuddyNativeTitle(sessionId, home);
      if (nativeTitle) title = nativeTitle;
    }
  }

  if (toolId === "cursor") {
    const normalized = filePath.replace(/\\/g, "/");
    const mSid = /\/agent-transcripts\/([^/]+)\//.exec(normalized);
    if (mSid?.[1]) sessionId = mSid[1];
    const parts = relPath.split("/");
    if (parts.length >= 2 && parts[0] === "projects") {
      const [name, realPath] = decodeClaudeDir(parts[1]!);
      if (realPath) setProject(cleanPath(realPath));
      if (!project && !isInvalidProjectName(name)) project = name;
    }
    for (const line of lines) {
      if (!line.includes("<user_query>")) continue;
      const m = /<user_query>([\s\S]*?)<\/user_query>/.exec(line);
      if (m?.[1]) {
        const firstLine = m[1].replace(/\\n/g, "\n").trim().split("\n")[0]?.trim();
        if (firstLine) {
          title = firstLine.slice(0, 60);
          break;
        }
      }
    }
  }

  if (toolId === "gemini") {
    const rootPath = readGeminiProjectRoot(filePath);
    if (rootPath) setProject(cleanPath(rootPath));
    for (const line of head.slice(0, 5)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
          sessionId = obj.sessionId.trim();
        }
        const setObj = obj.$set && typeof obj.$set === "object" ? (obj.$set as Record<string, unknown>) : null;
        const msgList = Array.isArray(obj.messages) ? obj.messages : Array.isArray(setObj?.messages) ? setObj.messages : [];
        if (!title && msgList.length) {
          for (const m of msgList) {
            if (!m || typeof m !== "object") continue;
            const rec = m as Record<string, unknown>;
            if (rec.type !== "user" && rec.role !== "user") continue;
            const rawText = Array.isArray(rec.content)
              ? rec.content
                  .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? String((p as Record<string, unknown>).text) : ""))
                  .join("\n")
              : String(rec.content ?? "");
            const cleaned = rawText.replace(/<session_context>[\s\S]*?<\/session_context>/gi, "").trim();
            const firstLine = cleaned.split("\n")[0]?.trim();
            if (firstLine) {
              title = firstLine.slice(0, 60);
              break;
            }
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseGeminiHead", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }

  if (toolId === "copilot") {
    const normalized = filePath.replace(/\\/g, "/");
    const mSid = /\/session-state\/([^/]+)\/events\.jsonl$/i.exec(normalized);
    if (mSid?.[1]) sessionId = mSid[1];
    const wsCwd = readCopilotWorkspaceCwd(filePath);
    if (wsCwd) setProject(cleanPath(wsCwd));
    for (const line of head.slice(0, 20)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const data = obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : {};
        if (obj.type === "session.start") {
          const ctx = data.context && typeof data.context === "object" ? (data.context as Record<string, unknown>) : {};
          const rawSid = data.sessionId ?? data.session_id;
          if (typeof rawSid === "string" && rawSid.trim()) sessionId = rawSid.trim();
          const rawCwd = data.cwd ?? ctx.cwd ?? ctx.gitRoot;
          if (!cwd && typeof rawCwd === "string" && rawCwd.trim()) setProject(cleanPath(rawCwd));
        } else if (!title && obj.type === "user.message") {
          const text = String(data.content ?? data.message ?? "").trim().split("\n")[0]?.trim();
          if (text) title = text.slice(0, 60);
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseCopilotHead", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }

  if (head.length) {
    // Codex puts the working directory and subagent lineage in its session_meta line.
    try {
      const first = JSON.parse(head[0]!) as {
        type?: unknown;
        payload?: {
          id?: unknown;
          cwd?: unknown;
          parent_thread_id?: unknown;
          agent_nickname?: unknown;
          agent_role?: unknown;
          source?: { subagent?: { thread_spawn?: { parent_thread_id?: unknown; agent_nickname?: unknown; agent_role?: unknown } } };
        };
      };
      const payload = first?.payload;
      if (payload?.cwd != null) {
        const c = cleanPath(String(payload.cwd));
        if (c) {
          cwd = c;
          const name = basename(c);
          if (!isInvalidProjectName(name)) project = name;
        }
      }
      if (toolId === "codex" && first?.type === "session_meta" && payload) {
        const ownId = typeof payload.id === "string" ? payload.id.trim() : "";
        const spawn = payload.source && typeof payload.source === "object" ? payload.source.subagent?.thread_spawn : undefined;
        const parentCand =
          (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) ||
          (typeof spawn?.parent_thread_id === "string" && spawn.parent_thread_id.trim()) ||
          "";
        if (parentCand && parentCand !== ownId) {
          parentSessionId = parentCand;
        }
        const nick =
          (typeof payload.agent_nickname === "string" && payload.agent_nickname.trim()) ||
          (typeof spawn?.agent_nickname === "string" && spawn.agent_nickname.trim()) ||
          (typeof payload.agent_role === "string" && payload.agent_role.trim()) ||
          (typeof spawn?.agent_role === "string" && spawn.agent_role.trim()) ||
          "";
        if (nick) subagentName = nick;
        const codexSid = ownId || sessionId;
        if (codexSid) {
          const nativeTitle = readCodexNativeTitle(codexSid, home);
          if (nativeTitle) title = nativeTitle;
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.parseCodexSessionMeta", err, undefined, { ignoreSyntaxError: true });
    }
    if (cwd === undefined && toolId === "antigravity") {
      const top = head.slice(0, 50).join("\n");
      // Inside a JSON string the line breaks are "\\n": the path ends there, not at the end of the line
      const user = /Active Workspaces:\s*(?:\\n|\n)\s*-\s*((?:[a-zA-Z]:[/\\]|\/)[^\r\n]+)/.exec(top)
        ?? /Command Working Directory:\s*((?:[a-zA-Z]:[/\\]|\/)[^\r\n]+)/.exec(top)
        ?? /<user_information>[\s\S]*?((?:[a-zA-Z]:[/\\]|\/)[a-zA-Z0-9_.-]+(?:[/\\][a-zA-Z0-9_.-]+)*)\s*->/.exec(top);
      if (user) setProject(cleanPath(quotedPath(user[1]!)));
      if (cwd === undefined) {
        const m = /"(?:[Cc]wd|DirectoryPath|AbsolutePath)"\s*:\s*"?\\?"?((?:[a-zA-Z]:[/\\]|\/)[a-zA-Z0-9_.-]+(?:[/\\][a-zA-Z0-9_.-]+)*)/.exec(top);
        if (m) {
          let cand = cleanPath(m[1]!);
          if (/\.(md|json|py|ts|dart)$/.test(cand)) cand = dirname(cand);
          if (!cand.includes(".gemini")) setProject(cand);
        }
      }
    }
  }

  return {
    session_id: sessionId,
    ...(title ? { title } : {}),
    ...(cwd !== undefined ? { project_path: cwd } : {}),
    ...(project !== undefined ? { project_hash: project } : {}),
    ...(parentSessionId ? { parent_session_id: parentSessionId, is_subagent: true } : {}),
    ...(subagentName ? { subagent_name: subagentName } : {}),
  };
}
