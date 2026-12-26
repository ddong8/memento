// Workspace path cleaning, project normalization & tool registration cache
// extracted from ingest-service.ts.
import { eq } from "drizzle-orm";

import type { Db } from "../../db/client";
import { projects, tools } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { TOOL_DISPLAY_NAMES } from "./title-category";

const WORKSPACE_PATTERNS = [
  /([a-zA-Z]:[/\\]dev[/\\]\d{4}[/\\]\d+[/\\][a-zA-Z0-9_.-]+)/g,
  /([a-zA-Z]:[/\\]dev[/\\]\d+[/\\][a-zA-Z0-9_.-]+)/g,
  /([a-zA-Z]:[/\\]Users[/\\][a-zA-Z0-9_.-]+[/\\]Desktop[/\\][a-zA-Z0-9_.-]+)/g,
  /([a-zA-Z]:[/\\](?:dev|projects|workspace)[/\\][a-zA-Z0-9_.-]+)/g,
  /(\/Users\/[a-zA-Z0-9_.-]+\/Desktop\/dev\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?)/g,
  /(\/Users\/[a-zA-Z0-9_.-]+\/Desktop\/[a-zA-Z0-9_.-]+)/g,
  /(\/Users\/[a-zA-Z0-9_.-]+\/(?:dev|projects|workspace)\/[a-zA-Z0-9_.-]+)/g,
  /(\/home\/[a-zA-Z0-9_.-]+\/(?:dev|projects|workspace)\/[a-zA-Z0-9_.-]+)/g,
  /([a-zA-Z]:[/\\]dev[/\\][a-zA-Z0-9_.-]+)/g,
];

const IGNORE_PATH_EXTS = new Set([".md", ".py", ".js", ".ts", ".jsx", ".tsx", ".json", ".jsonl", ".yml", ".yaml", ".sh", ".txt", ".html", ".css", ".png", ".jpg", ".jpeg", ".ico"]);
const IGNORE_PATH_DIRS = new Set(["docs", "doc", "src", "tests", "test", "bin", "dist", "build", "node_modules", "temp", "tmp", "scratch", "tools", "mcp", "import", "off", ".system_generated", "subagents", "workflows", "conversations", "logs"]);
export const IGNORE_PROJECT_NAMES = new Set(["-", "--", "...", "dev", "desktop", "tmp", "temp", "projects", "workspace", "file:", "file", "untitled", "unknown", "none", "null"]);
const FILE_LIKE_NAME = /\.(jsonl?|log|txt|md|py|tsx?|jsx?|mjs|cjs|ya?ml|toml|lock|csv|xml|html?|sh|ps1|bat|png|jpe?g|gif|pdf|zip|tar|gz)$/i;
const TOOL_STATE_MARKERS = ["/.gemini/antigravity/brain/", "/.system_generated/", "/.claude/projects/", "/.codex/sessions/", "/appdata/"];
const ROOT_LIKE_PATH = /^(?:[a-z]:)?\/?(?:users|home)?\/?$/i;

export const STRIP_EDGE_RE = /^[-"'` ]+|[-"'` ]+$/g;

export function isAgyScratch(path: string | null | undefined): boolean {
  return (path || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase().endsWith("/.gemini/antigravity/scratch");
}

export function isInvalidProjectName(name: string | null | undefined): boolean {
  if (!name) return true;
  const n = String(name).trim().toLowerCase();
  if (!n || IGNORE_PROJECT_NAMES.has(n)) return true;
  const stripped = n.replace(/^[-_./\\"'` \t\r\n]+|[-_./\\"'` \t\r\n]+$/g, "");
  if (!stripped || IGNORE_PROJECT_NAMES.has(stripped)) return true;
  if (n.startsWith("file:")) return true;
  if (/^\d+$/.test(n)) return true;
  if (/^[a-zA-Z]:?$/.test(n)) return true;
  if (["var", "folders", "tmp", "temp", "appdata", "local"].includes(n)) return true;
  return false;
}

export function isJunkProject(title: string | null | undefined, sourcePath: string | null | undefined): boolean {
  if (title && FILE_LIKE_NAME.test(title.trim())) return true;
  const sp = (sourcePath || "").replaceAll("\\", "/").trim();
  if (!sp) return false;
  const norm = `${sp.toLowerCase().replace(/\/+$/, "")}/`;
  if (TOOL_STATE_MARKERS.some((m) => norm.includes(m)) || isAgyScratch(sp)) return true;
  return ROOT_LIKE_PATH.test(sp.replace(/\/+$/, ""));
}

export function prettifyProjectName(raw: string): string {
  const name = raw.replace(STRIP_EDGE_RE, "");
  const cleaned = name
    .replace(
      /^(?:[A-Za-z]--?)?(?:Users-[^-]+-(?:Desktop-?|Documents-?)?)?(?:home-[^-]+-)?(?:dev-?)?(?:python-?)?(?:\d{4}-\d{2,4}-?)?(?:\d{2,4}-?)?/i,
      "",
    )
    .replace(STRIP_EDGE_RE, "");
  return cleaned || name;
}

export function hashToPath(projectHash: string): string {
  const raw = projectHash.replace(STRIP_EDGE_RE, "");
  const m = /^([A-Za-z])--?(.+)$/.exec(raw);
  if (m) return `${m[1]}:/${m[2]!.replaceAll("-", "/")}`;
  if (raw.startsWith("Users-") || raw.startsWith("home-")) return `/${raw.replaceAll("-", "/")}`;
  return projectHash;
}

export function cleanSourcePath(path: string | null | undefined): string | null {
  if (!path) return null;
  let s = String(path).trim().replace(/^["'\\` ]+|["'\\` ]+$/g, "");
  if (!s || IGNORE_PROJECT_NAMES.has(s.toLowerCase())) return null;
  if (/^file:\/*$/i.test(s)) return null;
  if (s.toLowerCase().startsWith("file:")) {
    s = s.replace(/^file:\/+/i, "");
    if (!/^[a-zA-Z]:/.test(s) && !s.startsWith("/")) s = `/${s}`;
  }
  s = s.replace(/^[a-zA-Z0-9_-]+:\/\//, "").replace(/^["'\\` ]+|["'\\` ]+$/g, "");
  try {
    s = decodeURIComponent(s);
  } catch (diagErr) {
    logServerDiagIfUnexpected("ingest-service.cleanSourcePath.L321", diagErr);
  }
  s = s.replaceAll("\\", "/").replace(/^\/\/\?\//, "").replace(/^\\\\?\?\\/, "");
  if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
  s = s.replace(/^["'\\` ]+|["'\\` ]+$/g, "");
  const m = /((?:[a-zA-Z]:\/|\/)[^"'`,\r\n<>|*?:]+(?:\/[^"'`,\r\n<>|*?:]+)*)/.exec(s);
  if (m) {
    const cand = m[1]!.replace(/\/+$/, "").replace(/^["'\\` ]+|["'\\` ]+$/g, "");
    const last = cand.split("/").pop()!.replace(STRIP_EDGE_RE, "");
    if (!isInvalidProjectName(last)) return cand;
  }
  const cleaned = s.split(/["',\r\n]/)[0]!.replace(/^["'\\` ]+|["'\\` ]+$/g, "").replace(/\/+$/, "");
  if (isInvalidProjectName(cleaned)) return null;
  return cleaned || null;
}

export function extractWorkspaceFromContent(content: string): [string | null, string | null] {
  const ui = /<user_information>([\s\S]*?)<\/user_information>/.exec(content);
  if (ui) {
    const uiText = ui[1]!;
    const wsM =
      /Active Workspaces:\s*\n\s*-\s*([^\r\n]+)/.exec(uiText) ??
      /Command Working Directory:\s*([^\r\n]+)/.exec(uiText) ??
      /((?:\/[a-zA-Z0-9_.-]+)+|[a-zA-Z]:[/\\][^\s\r\n->]+)\s*->/.exec(uiText);
    if (wsM) {
      const rawPath = wsM[1]!.trim();
      const wsPath = cleanSourcePath(rawPath) ?? rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
      const wsName = wsPath.split("/").pop() ?? "";
      if (wsName && !/^\d+$/.test(wsName) && !isInvalidProjectName(wsName) && !wsPath.includes("/antigravity/") && !wsPath.includes("/.gemini/")) {
        return [wsName, wsPath];
      }
    }
  }
  for (const m of content.matchAll(/"[Cc]wd"\s*:\s*"?\\?"?((?:[a-zA-Z]:|\/)[^",\r\n}]+)/g)) {
    const cleanCand = m[1]!.replace(/[\\"]+$/, "");
    let decoded: string;
    try {
      decoded = String(JSON.parse(`"${cleanCand}"`));
    } catch {
      decoded = cleanCand.replaceAll("\\\\", "/").replaceAll("\\", "/");
    }
    const wsPath = cleanSourcePath(decoded) ?? decoded.replaceAll("\\", "/").replace(/\/+$/, "");
    const wsName = wsPath.split("/").pop() ?? "";
    if (wsName && !/^\d+$/.test(wsName) && !isInvalidProjectName(wsName) && !wsPath.includes("/antigravity/") && !wsPath.includes("/.gemini/")) {
      return [wsName, wsPath];
    }
  }
  const roots = new Map<string, number>();
  for (const pat of WORKSPACE_PATTERNS) {
    for (const m of content.matchAll(pat)) {
      const root = m[1]!.replaceAll("\\", "/");
      if (root.includes("/antigravity/") || root.includes("/.gemini/")) continue;
      roots.set(root, (roots.get(root) ?? 0) + 1);
    }
  }
  const ranked = [...roots.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [candidate] of ranked) {
    const parts = candidate.replace(/\/+$/, "").split("/");
    while (parts.length) {
      const last = parts[parts.length - 1]!.toLowerCase();
      if (IGNORE_PATH_DIRS.has(last) || /^\d+$/.test(last) || IGNORE_PROJECT_NAMES.has(last) || [...IGNORE_PATH_EXTS].some((e) => last.endsWith(e))) {
        parts.pop();
      } else break;
    }
    const nonEmpty = parts.filter(Boolean);
    if (!nonEmpty.length) continue;
    if (nonEmpty.length <= 2 && nonEmpty.some((p) => ["users", "home", "dev"].includes(p.toLowerCase()))) continue;
    if (nonEmpty.length <= 3 && nonEmpty[0]!.endsWith(":") && nonEmpty.slice(1).some((p) => ["users", "home", "dev"].includes(p.toLowerCase()))) continue;
    if (nonEmpty.length >= 2) {
      const projectName = nonEmpty[nonEmpty.length - 1]!;
      if (!/^\d+$/.test(projectName) && !IGNORE_PROJECT_NAMES.has(projectName.toLowerCase())) {
        return [projectName, parts.join("/")];
      }
    }
  }
  return [null, null];
}

const KNOWN_TOOLS_CACHE_MAX = 512;
const knownToolsByDb = new WeakMap<object, Set<string>>();

export function markToolKnown(db: Db, toolId: string): void {
  const key = db as unknown as object;
  let set = knownToolsByDb.get(key);
  if (!set) {
    set = new Set();
    knownToolsByDb.set(key, set);
  }
  if (set.size >= KNOWN_TOOLS_CACHE_MAX && !set.has(toolId)) return;
  set.add(toolId);
}

export function clearKnownToolsCacheForTests(db?: Db): void {
  if (db) knownToolsByDb.delete(db as unknown as object);
}

export async function ensureTool(db: Db, toolId: string, cacheDb?: Db) {
  if (knownToolsByDb.get(db as unknown as object)?.has(toolId) || (cacheDb && knownToolsByDb.get(cacheDb as unknown as object)?.has(toolId))) {
    return {
      id: toolId,
      displayName: TOOL_DISPLAY_NAMES[toolId] ?? toolId,
      icon: null,
      description: null,
      totalFiles: 0,
      totalSizeBytes: 0,
      lastSyncAt: null,
    };
  }
  const [existing] = await db.select().from(tools).where(eq(tools.id, toolId)).limit(1);
  if (existing) {
    markToolKnown(db, toolId);
    if (cacheDb && cacheDb !== db) markToolKnown(cacheDb, toolId);
    return existing;
  }
  const [inserted] = await db
    .insert(tools)
    .values({ id: toolId, displayName: TOOL_DISPLAY_NAMES[toolId] ?? toolId, totalFiles: 0, totalSizeBytes: 0 })
    .onConflictDoNothing()
    .returning();
  if (inserted) {
    markToolKnown(db, toolId);
    if (!cacheDb || cacheDb === db) markToolKnown(db, toolId);
    return inserted;
  }
  const [refetched] = await db.select().from(tools).where(eq(tools.id, toolId)).limit(1);
  if (refetched) {
    markToolKnown(db, toolId);
    if (cacheDb && cacheDb !== db) markToolKnown(cacheDb, toolId);
  }
  return refetched!;
}

export async function hasRealProject(db: Db, projectId: string | null): Promise<boolean> {
  if (!projectId) return false;
  const [proj] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  return Boolean(proj && !isInvalidProjectName(proj.title) && !isJunkProject(proj.title, proj.sourcePath));
}

export function normalizeProjectSpec(rawHash: string, rawSourcePath?: string | null): { title: string; sourcePath: string | null } {
  let projectHash = (rawHash || "").replace(STRIP_EDGE_RE, "");
  let sourcePath: string | null = rawSourcePath ?? null;
  if (isAgyScratch(sourcePath)) {
    projectHash = "general";
    sourcePath = null;
  }
  if (isInvalidProjectName(projectHash)) {
    const spCand = (sourcePath || "").replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop()!.replace(STRIP_EDGE_RE, "");
    projectHash = !isInvalidProjectName(spCand) ? spCand : "general";
  }
  const cleanedHash = prettifyProjectName(projectHash).replace(STRIP_EDGE_RE, "");
  if (!isInvalidProjectName(cleanedHash)) {
    if (!sourcePath && cleanedHash !== projectHash) sourcePath = hashToPath(projectHash);
    projectHash = cleanedHash;
  }
  sourcePath = cleanSourcePath(sourcePath);
  return { title: projectHash, sourcePath };
}

export function inferProjectCandidate(opts: {
  toolId: string;
  category: string;
  content: string;
  relativePath: string;
  metadata: Record<string, unknown>;
}): { projectHash: string | null; projectPath: string | null; metaProjectPath: string | null } {
  const { toolId, category, content, relativePath, metadata } = opts;
  let projectHash = (metadata.project_hash || metadata.project_name) as string | null | undefined;
  let metaProjectPath = (typeof metadata.project_path === "string" ? metadata.project_path : null) as string | null;
  if (isJunkProject(projectHash, metaProjectPath)) {
    projectHash = null;
    metaProjectPath = null;
  }
  const looksLikeHash = Boolean(
    projectHash &&
      (/^[0-9a-f]{8}-/.test(projectHash) ||
        projectHash.includes("--") ||
        /^-?Users-/.test(projectHash) ||
        /^[A-Za-z]--?/.test(projectHash) ||
        /^-?home-/.test(projectHash) ||
        projectHash.length > 20),
  );
  let needsExtract = !projectHash || looksLikeHash || isInvalidProjectName(projectHash);
  let projectPath = metaProjectPath;

  if (needsExtract && content && category === "conversation") {
    const cwdMatch = /"[Cc][Ww][Dd]"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(content.slice(0, 50_000));
    if (cwdMatch) {
      let decodedCwd: string;
      try {
        decodedCwd = String(JSON.parse(`"${cwdMatch[1]}"`));
      } catch {
        decodedCwd = cwdMatch[1]!.replaceAll("\\\\", "/");
      }
      const rawCwd = decodedCwd.replace(/^\\\\?\?\\/, "").replace(/^["'\\` ]+|["'\\` ]+$/g, "");
      const cleanedCwd = cleanSourcePath(rawCwd);
      const cwd = (cleanedCwd || rawCwd).replaceAll("\\", "/").replace(/\/+$/, "").replace(/^["'\\` ]+|["'\\` ]+$/g, "");
      const candHash = cwd.split("/").pop()!.replace(STRIP_EDGE_RE, "");
      if (!isInvalidProjectName(candHash)) {
        projectPath = projectPath || cleanedCwd || rawCwd;
        projectHash = candHash;
        needsExtract = false;
      }
    } else if (looksLikeHash && projectHash) {
      const cand = prettifyProjectName(projectHash);
      if (!isInvalidProjectName(cand)) {
        projectHash = cand;
        needsExtract = false;
      }
    }
  }
  if ((needsExtract || !projectHash || isInvalidProjectName(projectHash)) && relativePath) {
    const parts = relativePath.split("/");
    if (parts.length >= 3 && parts[0] === "projects") {
      const dirH = parts[1]!;
      const cand = prettifyProjectName(dirH);
      if (!isInvalidProjectName(cand)) {
        projectHash = cand;
        if (!projectPath) projectPath = hashToPath(dirH);
        needsExtract = false;
      }
    }
  }
  if (needsExtract && content && toolId === "antigravity" && relativePath.includes("brain")) {
    const [eName, ePath] = extractWorkspaceFromContent(content);
    if (eName && !isInvalidProjectName(eName)) {
      projectHash = eName;
      if (ePath && !projectPath) projectPath = ePath;
    }
  }
  if (projectHash) projectHash = projectHash.replace(/[\x00-\x1f].*/, "").replace(STRIP_EDGE_RE, "");
  if (projectHash && isJunkProject(projectHash, projectPath)) projectHash = null;

  return { projectHash: projectHash || null, projectPath, metaProjectPath };
}
