// Starting ACP agents (OpenCode, Gemini CLI, Cursor, Kiro, Copilot CLI) through memento's generic runner
// (src/acp-runner, shipped as assets/acp_runner.mjs and copied to ~/.memento/runners like the other runners).
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AcpAgent, AcpDiscoveredModel, PermissionMode } from "./acp-runner/protocol.js";
import { homeDir, mementoDir } from "./config.js";

const runnerAsset = () => process.env.MEMENTO_ACP_RUNNER || fileURLToPath(new URL("../assets/acp_runner.mjs", import.meta.url));

/** The runner script on disk (a copy outside the app bundle, so it runs the same from any install). */
export async function acpRunnerScript(home = homeDir()): Promise<string> {
  const target = join(mementoDir(home), "runners", "acp_runner.mjs");
  const source = await readFile(runnerAsset(), "utf8");
  if ((await readFile(target, "utf8").catch(() => "")) !== source) {
    await mkdir(join(mementoDir(home), "runners"), { recursive: true });
    // A task starting meanwhile must not run half a file
    await writeFile(`${target}.tmp`, source, "utf8");
    if (process.platform !== "win32") await chmod(`${target}.tmp`, 0o755);
    await rename(`${target}.tmp`, target);
  }
  return target;
}

export function acpModelsCachePath(agentId: string, home = homeDir()): string {
  const safe = agentId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(mementoDir(home), "acp-models", `${safe}.json`);
}

/** Reads models previously discovered by `acp_runner.mjs` from this ACP agent's real session responses. */
export function readCachedAcpModels(agentId: string, home = homeDir()): { models: AcpDiscoveredModel[]; defaultModel: string } | null {
  const path = acpModelsCachePath(agentId, home);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { models?: unknown; defaultModel?: unknown };
    if (!Array.isArray(parsed?.models)) return null;
    const models: AcpDiscoveredModel[] = [];
    for (const m of parsed.models) {
      if (!m || typeof m !== "object") continue;
      const rec = m as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id) continue;
      models.push({
        id,
        name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
        desc: typeof rec.desc === "string" ? rec.desc.trim() : "",
      });
    }
    if (!models.length) return null;
    const defaultModel = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
    return { models, defaultModel };
  } catch {
    return null;
  }
}

export function acpRunnerArgs(o: {
  runner: string;
  agent: AcpAgent;
  agentExe: string;
  workDir?: string;
  sessionId?: string;
  model?: string;
  permissionMode: PermissionMode;
  prompt: string;
}): string[] {
  return [
    o.runner,
    "--cmd",
    o.agentExe,
    ...o.agent.args.flatMap((a) => ["--arg", a]),
    ...(o.workDir ? ["-C", o.workDir] : []),
    ...(o.sessionId ? ["--session", o.sessionId] : []),
    ...(o.model ? ["--model", o.model] : []),
    "--permission",
    o.permissionMode,
    "--label",
    o.agent.label,
    "--",
    o.prompt,
  ];
}
