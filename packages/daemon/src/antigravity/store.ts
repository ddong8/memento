import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { sqliteRows, sqliteRun } from "../sqlite.js";
import { invalidateSummariesCache } from "./titles.js";
import type { AntigravityAppDataDir } from "./types.js";

/** Whether Google's official agy CLI (~/.gemini/antigravity-cli) owns the trajectory for sessionId. */
export function antigravityCliHasConversation(sessionId: string, home = homeDir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const db = join(home, ".gemini", "antigravity-cli", "conversations", `${sessionId}.db`);
  try {
    return statSync(db).size > 0;
  } catch {
    return false;
  }
}

/** Whether the Antigravity desktop app (~/.gemini/antigravity) owns sessionId on this machine. */
export function antigravityDesktopHasConversation(sessionId: string, home = homeDir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const db = join(home, ".gemini", "antigravity", "conversations", `${sessionId}.db`);
  if (existsSync(db)) return true;
  return existsSync(join(home, ".gemini", "antigravity", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"));
}

/**
 * Whether this machine has an active Antigravity Desktop App store (~/.gemini/antigravity).
 * Note: Memento's own `ensureAgyCliInstalled` creates `~/.gemini/antigravity/bin/` even on headless
 * servers, so we check for genuine Desktop app store files instead of bare directory existence.
 */
export function antigravityDesktopStorePresent(home = homeDir()): boolean {
  const agDir = join(home, ".gemini", "antigravity");
  return (
    existsSync(join(agDir, "conversation_summaries.db")) ||
    existsSync(join(agDir, "conversations")) ||
    existsSync(join(agDir, "antigravity_state.pbtxt")) ||
    existsSync(join(agDir, "jetski_state.pbtxt"))
  );
}

/**
 * Picks which Antigravity app-data-dir (`~/.gemini/<dir>`) `agy acp --stdio --app-data-dir` should use:
 * 1) Resuming a Desktop session -> `"antigravity"` (in-place bidirectional resume, never forks!).
 * 2) Resuming an existing CLI session -> `"antigravity-cli"` (preserves CLI continuity).
 * 3) New / cross-device session -> `"antigravity"` when Desktop store exists here, else `"antigravity-cli"`.
 */
export function selectAntigravityAppDataDir(sessionId?: string, home = homeDir()): AntigravityAppDataDir {
  const sid = sessionId?.trim();
  if (sid) {
    if (antigravityDesktopHasConversation(sid, home)) return "antigravity";
    if (antigravityCliHasConversation(sid, home)) return "antigravity-cli";
  }
  return antigravityDesktopStorePresent(home) ? "antigravity" : "antigravity-cli";
}

function normalizeFolderForCompare(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("file://")) {
    s = s.slice("file://".length);
    try {
      s = decodeURIComponent(s);
    } catch (err) {
      if (!(err instanceof URIError)) logDaemonDiagIfUnexpected("antigravity.decodeFolderUri", err);
    }
    if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
  }
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-zA-Z]:/.test(s)) {
    return s.toLowerCase();
  }
  return s;
}

function folderCandidates(dir: string): Set<string> {
  const out = new Set<string>();
  const resolved = resolve(dir);
  out.add(normalizeFolderForCompare(resolved));
  try {
    out.add(normalizeFolderForCompare(realpathSync(resolved)));
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.realpathFolder", err, { path: resolved });
  }
  return out;
}

function extractProjectFolderUris(project: Record<string, unknown>): string[] {
  const uris: string[] = [];
  const pr = project.projectResources;
  const resources = pr && typeof pr === "object" && !Array.isArray(pr) ? (pr as Record<string, unknown>).resources : undefined;
  if (Array.isArray(resources)) {
    for (const item of resources) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      for (const nestedKey of ["gitFolder", "localFolder", "folder", "workspace"]) {
        const sub = obj[nestedKey];
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          const u = (sub as Record<string, unknown>).folderUri ?? (sub as Record<string, unknown>).uri;
          if (typeof u === "string" && u.trim()) uris.push(u.trim());
        }
      }
      for (const directKey of ["folderUri", "workspaceUri", "uri"]) {
        const u = obj[directKey];
        if (typeof u === "string" && u.trim()) uris.push(u.trim());
      }
    }
  }
  return uris;
}

/**
 * Finds the Antigravity Desktop project ID (`~/.gemini/config/projects/*.json`, falling back to
 * `~/.gemini/antigravity/conversation_summaries.db`) matching `workDir`, so brand-new sessions
 * created via `agy acp --app-data-dir antigravity` appear under the matching Desktop project
 * instead of `default-cli-project`. Returns undefined for home directory or drive roots.
 */
export function resolveAntigravityDesktopProjectId(workDir: string, home = homeDir()): string | undefined {
  if (!workDir?.trim()) return undefined;
  const full = resolve(workDir);
  if (normalizeFolderForCompare(full) === normalizeFolderForCompare(home) || dirname(full) === full) {
    return undefined;
  }
  const targets = folderCandidates(full);

  // 1. Authoritative project configs in ~/.gemini/config/projects/*.json
  const projectsDir = join(home, ".gemini", "config", "projects");
  const validProjectIds = new Set<string>();
  if (existsSync(projectsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(projectsDir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      entries = [];
    }
    for (const file of entries) {
      try {
        const parsed = JSON.parse(readFileSync(join(projectsDir, file), "utf8")) as Record<string, unknown>;
        const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
        if (!id || id === "default-cli-project" || id === "outside-of-project") continue;
        validProjectIds.add(id);
        for (const uri of extractProjectFolderUris(parsed)) {
          if (targets.has(normalizeFolderForCompare(uri))) return id;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("antigravity.readProjectJson", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }

  // 2. Fallback: most recent Desktop conversation summary for this exact workspace
  const dbPath = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (existsSync(dbPath)) {
    const rows =
      sqliteRows(
        dbPath,
        "SELECT project_id, workspace_uris FROM conversation_summaries WHERE project_id NOT IN ('', 'outside-of-project', 'default-cli-project') ORDER BY last_modified_time DESC LIMIT 2000",
      ) ?? [];
    for (const [pidRaw, wsRaw] of rows) {
      const pid = String(pidRaw ?? "").trim();
      if (!pid || (validProjectIds.size > 0 && !validProjectIds.has(pid))) continue;
      let uris: unknown[] = [];
      try {
        uris = JSON.parse(String(wsRaw ?? "[]")) as unknown[];
      } catch {
        continue;
      }
      if (!Array.isArray(uris) || uris.length !== 1) continue;
      if (typeof uris[0] === "string" && targets.has(normalizeFolderForCompare(uris[0]))) {
        return pid;
      }
    }
  }
  return undefined;
}

/**
 * Replaces protobuf field 18 (`\x92\x01<varint><default-cli-project>`) in a trajectory_metadata_blob
 * with the matching Desktop project ID. Returns null when the blob does not hold `default-cli-project`.
 */
export function patchTrajectoryMetadataProjectId(blob: Buffer, projectId: string): Buffer | null {
  const pid = projectId.trim();
  if (!pid || pid === "default-cli-project") return null;
  const pidBytes = Buffer.from(pid, "utf8");
  if (pidBytes.length > 127) return null; // single-byte protobuf varint length
  const needle = Buffer.concat([Buffer.from([0x92, 0x01, 0x13]), Buffer.from("default-cli-project", "utf8")]);
  const idx = blob.indexOf(needle);
  if (idx === -1) return null;
  const replacement = Buffer.concat([Buffer.from([0x92, 0x01, pidBytes.length]), pidBytes]);
  return Buffer.concat([blob.subarray(0, idx), replacement, blob.subarray(idx + needle.length)]);
}

/**
 * Rebinds a newly created `default-cli-project` Antigravity session to its Desktop workspace project
 * in both `conversation_summaries.db` and `conversations/<id>.db` (`trajectory_metadata_blob`).
 * Never overwrites a conversation that already belongs to a real Desktop project.
 */
export function bindAntigravitySessionProject(
  sessionId: string,
  projectId: string,
  appDataDir: AntigravityAppDataDir = "antigravity",
  home = homeDir(),
): boolean {
  if (!/^[\w-]+$/.test(sessionId) || !projectId?.trim() || projectId === "default-cli-project") return false;
  const pid = projectId.trim();
  const base = join(home, ".gemini", appDataDir);
  let changed = false;

  const summaryDb = join(base, "conversation_summaries.db");
  if (existsSync(summaryDb)) {
    const existing = sqliteRows(summaryDb, "SELECT project_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1", [sessionId]);
    const currentPid = String(existing?.[0]?.[0] ?? "").trim();
    if (!currentPid || currentPid === "default-cli-project" || currentPid === "outside-of-project") {
      if (
        sqliteRun(
          summaryDb,
          "UPDATE conversation_summaries SET project_id = ? WHERE conversation_id = ? AND project_id IN ('', 'default-cli-project', 'outside-of-project')",
          [pid, sessionId],
        )
      ) {
        changed = true;
      }
    } else {
      // Already belongs to a real project; leave both DBs untouched.
      return false;
    }
  }

  const convDb = join(base, "conversations", `${sessionId}.db`);
  if (existsSync(convDb)) {
    try {
      const sqlite = (process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => {
            prepare: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined; run: (...args: unknown[]) => void };
            exec: (sql: string) => void;
            close: () => void;
          };
        };
      }).getBuiltinModule?.("node:sqlite");
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(convDb);
        try {
          db.exec("PRAGMA busy_timeout = 1500");
          const row = db.prepare("SELECT id, data FROM trajectory_metadata_blob LIMIT 1").get();
          const raw = row?.data;
          if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
            const patched = patchTrajectoryMetadataProjectId(Buffer.from(raw), pid);
            if (patched) {
              db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?").run(patched, row?.id ?? 1);
              changed = true;
            }
          }
        } finally {
          db.close();
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("antigravity.bindProject.extraDb", err);
    }
  }

  if (changed) invalidateSummariesCache();
  return changed;
}

function cleanTranscriptTurnText(raw: string): string {
  let s = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<system>[\s\S]*?<\/system>/gi, "")
    .trim();
  const req = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (req?.[1]) s = req[1].trim();
  return s;
}

/**
 * Recent user/assistant exchanges from an Antigravity desktop conversation's local transcript,
 * formatted as a compact preamble so Google's official agy CLI can continue a desktop conversation
 * without failing with `trajectory not found`.
 */
export function antigravityDesktopTranscriptContext(
  sessionId: string,
  home = homeDir(),
  maxMessages = 8,
): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const transcriptPath = join(home, ".gemini", "antigravity", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (!existsSync(transcriptPath)) return undefined;
  let raw: string;
  try {
    // Bound memory on huge transcripts by reading the trailing 1.5 MB at most
    const size = statSync(transcriptPath).size;
    const maxBytes = 1_500_000;
    if (size <= maxBytes) {
      raw = readFileSync(transcriptPath, "utf8");
    } else {
      const fd = openSync(transcriptPath, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        const read = readSync(fd, buf, 0, maxBytes, size - maxBytes);
        const slice = buf.toString("utf8", 0, read);
        const nl = slice.indexOf("\n");
        raw = nl >= 0 ? slice.slice(nl + 1) : slice;
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return undefined;
  }

  const turns: Array<{ role: "用户" | "助手"; text: string }> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step: { type?: string; source?: string; content?: unknown } | null = null;
    try {
      step = JSON.parse(trimmed) as { type?: string; source?: string; content?: unknown };
    } catch {
      continue;
    }
    if (!step || typeof step.content !== "string" || !step.content.trim()) continue;
    if (step.type === "USER_INPUT" || step.source === "USER_EXPLICIT") {
      if (
        step.content.includes("<SYSTEM_MESSAGE>") ||
        step.content.includes("[BROWSER_HOST_FACTS") ||
        /^The subagent\b/i.test(step.content.trim())
      ) {
        continue;
      }
      const cleaned = cleanTranscriptTurnText(step.content);
      if (cleaned) turns.push({ role: "用户", text: cleaned });
    } else if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") {
      const cleaned = step.content.trim();
      if (cleaned) turns.push({ role: "助手", text: cleaned });
    }
  }
  if (!turns.length) return undefined;
  const tailStart = Math.max(0, turns.length - maxMessages);
  const firstUserIdx = turns.findIndex((t) => t.role === "用户");
  const picked =
    firstUserIdx >= 0 && firstUserIdx < tailStart
      ? [{ role: "初始提问" as const, text: turns[firstUserIdx]!.text }, ...turns.slice(tailStart)]
      : turns.slice(tailStart);
  const recent = picked.map((t) => {
    const body = t.text.length > 1200 ? `${t.text.slice(0, 1150)}\n...[已节略]` : t.text;
    return `${t.role}: ${body}`;
  });
  return `【前文对话历史（续接自 Antigravity 桌面会话 ${sessionId.slice(0, 8)}）】\n${recent.join("\n\n")}\n\n--------------------`;
}
