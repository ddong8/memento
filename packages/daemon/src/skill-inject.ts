import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { homeDir, mementoDir } from "./config.js";

/**
 * Skill injection: keeps each published Memento skill as <skills dir>/<name>/SKILL.md
 * in the tools' personal skills folders — ~/.claude/skills for Claude Code,
 * ~/.agents/skills for Codex and Gemini CLI, ~/.config/alma/skills for Alma (which also
 * reads the other two, and shows a skill found in several of them once, by name).
 *
 * It owns only what it wrote: a skill directory is ours while the state file
 * records it and its SKILL.md still hashes to what we wrote. A same-named skill
 * the user made is never touched; one we wrote that the user then edited is left
 * alone and handed over to them. State lives in ~/.memento/skill_inject.json, so
 * the desktop app's embedded daemon and the standalone daemon see the same ownership.
 *
 * An older copy of the same Memento skill (same memento-id, lower memento-version)
 * is not a user's edit: it was put back by a restore, a sync or an older install.
 * It would otherwise sit there for good with steps the server has since replaced,
 * so it is replaced, after saving it under ~/.memento/backups/skills. Copies handed
 * over to the user are recorded and stay theirs.
 */
export const SKILL_SYNC_MS = 5 * 60_000;

export interface SkillDirTarget {
  /** The folder is only used when at least one of these tool homes exists. */
  toolHomes: string[];
  dir: string;
}

export function defaultSkillDirs(home = homeDir(), env: NodeJS.ProcessEnv = process.env): Record<string, SkillDirTarget> {
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  return {
    claude: { toolHomes: [join(home, ".claude")], dir: join(home, ".claude", "skills") },
    agents: { toolHomes: [codexHome, join(home, ".gemini"), join(home, ".agents")], dir: join(home, ".agents", "skills") },
    workbuddy: { toolHomes: [join(home, ".workbuddy")], dir: join(home, ".workbuddy", "skills") },
    alma: { toolHomes: [join(home, ".config", "alma")], dir: join(home, ".config", "alma", "skills") },
  };
}

export const skillHash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isValidSkillName = (name: string) => name.length <= 64 && SLUG.test(name);

type Owned = Record<string, { hash: string; version?: unknown }>;

/** State key of the copies handed over to the user, "<folder>/<slug>" -> hash at hand-over. */
const RELEASED = "_released";

/** The memento-id and memento-version a Memento-rendered SKILL.md carries in its front matter. */
export function mementoStamp(text: string): { id: string; version: number } | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!fm || !/^\s*source:\s*["']?memento["']?\s*$/m.test(fm)) return null;
  const id = /^\s*memento-id:\s*["']?([^"'\s]+)["']?\s*$/m.exec(fm)?.[1];
  const version = Number(/^\s*memento-version:\s*["']?(\d+)["']?\s*$/m.exec(fm)?.[1]);
  return id && Number.isFinite(version) ? { id: id.toLowerCase(), version } : null;
}

/** The file's version when it is an older copy of this Memento skill than `than`, else null. */
function olderCopy(current: string, skill: Record<string, unknown>, than: unknown): number | null {
  const stamp = mementoStamp(current);
  const id = String(skill.id ?? "").toLowerCase();
  const limit = Number(than);
  return stamp && id && stamp.id === id && Number.isFinite(limit) && stamp.version < limit ? stamp.version : null;
}

async function loadState(path: string): Promise<Record<string, Owned>> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, Owned>;
  } catch {
    return {};
  }
}

/**
 * Converge the skills folders to what the server publishes. `skills`: each
 * {slug, version, content}; `targets`: folder keys ("claude", "agents") this
 * device carries them in. Returns "<folder>/<slug>" (or "<folder>") -> outcome.
 */
export async function applySkillInjection(options: {
  skills: Record<string, unknown>[];
  targets: string[];
  dirs?: Record<string, SkillDirTarget>;
  statePath?: string;
}): Promise<Record<string, string>> {
  const dirs = options.dirs ?? defaultSkillDirs();
  const statePath = options.statePath ?? join(mementoDir(), "skill_inject.json");
  const state = await loadState(statePath);
  const beforeState = JSON.stringify(state);
  const released: Owned = { ...(state[RELEASED] ?? {}) };
  let releasedChanged = false;
  const backupDir = join(dirname(statePath), "backups", "skills");
  const results: Record<string, string> = {};

  for (const [key, target] of Object.entries(dirs)) {
    const owned: Owned = { ...(state[key] ?? {}) };
    let ownedChanged = false;
    const wanted = options.targets.includes(key) ? options.skills : [];
    if (!wanted.length && !Object.keys(owned).length) continue;
    const installed = target.toolHomes.some((d) => existsSync(d));
    if (wanted.length && !installed) results[key] = "skipped: tool not installed";
    const wantedNames = new Set<string>();

    if (installed) {
      for (const skill of wanted) {
        const name = String(skill.slug ?? "");
        const content = String(skill.content ?? "");
        const label = `${key}/${name}`;
        if (!isValidSkillName(name) || !content) {
          results[label] = "error: invalid skill";
          continue;
        }
        wantedNames.add(name);
        try {
          const file = join(target.dir, name, "SKILL.md");
          const mine = owned[name];
          let replaced: number | null = null;
          if (existsSync(file)) {
            const current = await readFile(file, "utf8");
            if (!mine) {
              replaced = released[label] ? null : olderCopy(current, skill, skill.version);
              if (replaced === null) {
                results[label] = "skipped: a skill with this name already exists";
                continue;
              }
            } else if (skillHash(current) !== mine.hash) {
              replaced = olderCopy(current, skill, mine.version);
              if (replaced === null) {
                delete owned[name]; // edited by hand after we wrote it: the user's now
                ownedChanged = true;
                released[label] = { hash: skillHash(current), version: mine.version };
                releasedChanged = true;
                results[label] = "kept: edited locally";
                continue;
              }
            } else if (current === content) {
              results[label] = "unchanged";
              continue;
            }
            if (replaced !== null) {
              await mkdir(backupDir, { recursive: true });
              await writeFile(join(backupDir, `${key}-${name}-v${replaced}-${Date.now()}.md`), current);
            }
          } else if (released[label]) {
            delete released[label]; // gone from disk: no longer the user's copy
            releasedChanged = true;
          }
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, content);
          owned[name] = { hash: skillHash(content), version: skill.version };
          ownedChanged = true;
          results[label] = replaced !== null ? `replaced: older Memento copy v${replaced}` : mine ? "updated" : "written";
        } catch (e) {
          results[label] = `error: ${e instanceof Error ? e.message : e}`.slice(0, 200);
        }
      }
    }

    // Anything we wrote that is no longer wanted here comes back out.
    for (const name of Object.keys(owned)) {
      if (wantedNames.has(name)) continue;
      const label = `${key}/${name}`;
      try {
        const file = join(target.dir, name, "SKILL.md");
        if (existsSync(file)) {
          const current = await readFile(file, "utf8");
          if (skillHash(current) === owned[name]!.hash) {
            await rm(file);
            const dir = dirname(file);
            if (existsSync(dir) && !(await readdir(dir)).length) await rmdir(dir);
            results[label] = "removed";
          } else {
            results[label] = "kept: edited locally";
          }
        }
        delete owned[name];
        ownedChanged = true;
      } catch (e) {
        results[label] = `error: ${e instanceof Error ? e.message : e}`.slice(0, 200);
      }
    }

    // A handed-over copy stops being tracked once the skill is no longer published here.
    for (const label of Object.keys(released)) {
      if (label.startsWith(`${key}/`) && !wantedNames.has(label.slice(key.length + 1))) {
        delete released[label];
        releasedChanged = true;
      }
    }

    if (ownedChanged) {
      if (Object.keys(owned).length) state[key] = owned;
      else delete state[key];
    }
  }
  if (releasedChanged) {
    if (Object.keys(released).length) state[RELEASED] = released;
    else delete state[RELEASED];
  }

  const stateChanged = JSON.stringify(state) !== beforeState;
  if (stateChanged) {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify(state, null, 2));
  }
  return results;
}
