import { existsSync, type Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { homeDir } from "../config.js";
import type { DiscoveredTool } from "../discovery.js";
import { hasWorkbuddyDesktopSession, workbuddyCliDir } from "../workbuddy.js";

export const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", "build", ".dart_tool", "__pycache__"]);

/** Which directory of each tool holds its sessions. */
export function watchTargets(tools: Record<string, DiscoveredTool>, extraDirs: string[], home = homeDir()): Map<string, string> {
  const targets = new Map<string, string>(); // dir -> tool id
  const add = (dir: string, tool: string) => existsSync(dir) && targets.set(dir, tool);
  for (const tool of Object.values(tools)) {
    switch (tool.id) {
      case "claude_code":
        add(join(tool.root, "projects"), "claude_code");
        add(join(tool.root, "plans"), "claude_code");
        break;
      case "codex":
        add(join(tool.root, "sessions"), "codex");
        break;
      case "antigravity":
        add(join(tool.root, "brain"), "antigravity");
        add(join(home, ".gemini", "antigravity", "brain"), "antigravity");
        add(join(home, ".gemini", "antigravity-cli", "brain"), "antigravity");
        break;
      case "workbuddy": {
        add(join(tool.root, "projects"), "workbuddy");
        const altRoot = tool.root.includes(".codebuddy")
          ? tool.root.replace(/\.codebuddy$/, ".workbuddy")
          : tool.root.replace(/\.workbuddy$/, ".codebuddy");
        add(join(altRoot, "projects"), "workbuddy");
        add(join(workbuddyCliDir(home), "projects"), "workbuddy");
        break;
      }
      case "cursor":
        add(join(tool.root, "projects"), "cursor");
        break;
      case "gemini":
        add(tool.root, "gemini");
        break;
      case "copilot":
        add(join(tool.root, "session-state"), "copilot");
        break;
      case "windsurf":
        add(join(tool.root, "cascade"), "windsurf");
        break;
      case "cline":
        add(join(tool.root, "tasks"), "cline");
        break;
    }
  }
  // Always pick up newly created native ACP/WorkBuddy session roots even if discovery ran earlier.
  add(join(workbuddyCliDir(home), "projects"), "workbuddy");
  add(join(home, ".gemini", "tmp"), "gemini");
  add(join(home, ".copilot", "session-state"), "copilot");
  for (const dir of extraDirs) add(dir, "obsidian");
  return targets;
}

/** Whether a file under a watched directory is something to upload. */
export function isWatchedFile(filePath: string, toolId: string, home = homeDir()): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const name = basename(normalized);
  const isManagedWorkbuddy = toolId === "workbuddy" && normalized.includes("/.memento/workbuddy-cli/projects/");
  if (
    ["/.git/", "/node_modules/", "/build/", "/.dart_tool/", "/__pycache__/", "/.system_generated/steps/", "/.system_generated/tasks/"].some(
      (seg) => normalized.includes(seg),
    ) ||
    (!isManagedWorkbuddy && normalized.includes("/.memento/")) ||
    name.startsWith(".") ||
    name.endsWith(".tmp") ||
    name.endsWith(".lock") ||
    name.startsWith("polling-lease-") ||
    name === "output.txt" ||
    name === "read.json"
  ) {
    return false;
  }
  switch (toolId) {
    case "antigravity":
      // transcript_full.jsonl repeats the conversation with raw base64 images.
      return name === "transcript.jsonl";
    case "claude_code":
      if (!name.endsWith(".jsonl") && !name.endsWith(".meta.json") && !name.endsWith(".md")) return false;
      return !name.includes("lease") && !name.includes("storage") && !name.includes("prefs");
    case "workbuddy": {
      if (!name.endsWith(".jsonl") || name.includes("lease") || name.includes("storage") || name.includes("prefs")) return false;
      // Avoid uploading a managed-gateway copy when WorkBuddy Desktop already holds the canonical synced copy.
      if (isManagedWorkbuddy) {
        const sid = basename(name, ".jsonl");
        if (hasWorkbuddyDesktopSession(sid, home)) return false;
      }
      return true;
    }
    case "codex":
      return name.endsWith(".jsonl") || name.endsWith(".jsonl.zst") || name.endsWith(".json");
    case "cursor":
      return normalized.includes("/agent-transcripts/") && name.endsWith(".jsonl");
    case "gemini":
      return normalized.includes("/chats/") && name.startsWith("session-") && (name.endsWith(".jsonl") || name.endsWith(".json"));
    case "copilot":
      return name.endsWith(".jsonl") && (name === "events.jsonl" || normalized.includes("/session-state/"));
    case "obsidian":
      return name.endsWith(".md");
    default:
      return [".md", ".json", ".jsonl", ".txt"].includes(extname(name).toLowerCase());
  }
}

/** The path the server files a document under. */
export function relativePathFor(filePath: string, toolId: string, extraDirs: string[] = []): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (toolId === "antigravity") {
    const m = /\/brain\/([^/]+)\//.exec(normalized);
    if (m) return `antigravity/brain/${m[1]}/transcript.jsonl`;
  } else if (toolId === "claude_code" || toolId === "workbuddy" || toolId === "cursor") {
    for (const seg of ["/projects/", "/plans/"]) {
      const i = normalized.indexOf(seg);
      if (i !== -1) return normalized.slice(i + 1);
    }
  } else if (toolId === "codex") {
    const i = normalized.indexOf("/sessions/");
    if (i !== -1) return normalized.slice(i + 1).replace(/\.zst$/i, "");
    return basename(filePath).replace(/\.zst$/i, "");
  } else if (toolId === "gemini") {
    const marker = "/.gemini/tmp/";
    const gi = normalized.lastIndexOf(marker);
    if (gi !== -1) return normalized.slice(gi + "/.gemini/".length);
    const i = normalized.lastIndexOf("/tmp/");
    if (i !== -1) return normalized.slice(i + 1);
  } else if (toolId === "copilot") {
    const i = normalized.indexOf("/session-state/");
    if (i !== -1) return normalized.slice(i + 1);
  } else if (toolId === "obsidian") {
    for (const dir of extraDirs) {
      const d = dir.replace(/\\/g, "/");
      if (normalized.startsWith(d)) return normalized.slice(d.length).replace(/^\//, "");
    }
  }
  return basename(filePath);
}

/**
 * Recursively collects watched files under `rootDir`, pruning ignored directories (`.git`, `node_modules`,
 * `.system_generated/steps`, `.system_generated/tasks`, etc.) and applying `isWatchedFile` BEFORE any `stat()`.
 */
export async function walkWatchedFiles(
  rootDir: string,
  toolId: string,
  home: string,
  isDisposed: () => boolean,
): Promise<string[]> {
  const out: string[] = [];
  const isManagedWorkbuddyRoot = toolId === "workbuddy" && rootDir.replace(/\\/g, "/").includes("/.memento/workbuddy-cli/projects");
  const rootEntries = await readdir(rootDir, { withFileTypes: true });
  const stack: Array<{ dir: string; entries: Dirent[] }> = [{ dir: rootDir, entries: rootEntries }];
  while (stack.length) {
    if (isDisposed()) return out;
    const { dir: cur, entries } = stack.pop()!;
    const curNorm = cur.replace(/\\/g, "/");
    const inSysGen = curNorm.endsWith("/.system_generated") || curNorm.includes("/.system_generated/");
    for (const e of entries) {
      if (isDisposed()) return out;
      const name = e.name;
      const full = join(cur, name);
      if (e.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(name)) continue;
        if (name === ".memento" && !isManagedWorkbuddyRoot) continue;
        if (inSysGen && (name === "steps" || name === "tasks")) continue;
        let subEntries: Dirent[];
        try {
          subEntries = await readdir(full, { withFileTypes: true });
        } catch {
          continue;
        }
        stack.push({ dir: full, entries: subEntries });
      } else if (e.isFile()) {
        if (isWatchedFile(full, toolId, home)) out.push(full);
      }
    }
  }
  return out;
}
