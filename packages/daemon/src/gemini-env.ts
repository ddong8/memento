import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { homeDir, mementoDir } from "./config.js";

/** Path to the daemon-managed Gemini CLI API key env file (`~/.memento/gemini-cli.env`). */
export function geminiApiKeyFile(home = homeDir()): string {
  return join(mementoDir(home), "gemini-cli.env");
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseGeminiEnvText(raw: string): string | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  for (const line of lines) {
    const match = /^(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)$/.exec(line);
    if (match) {
      const value = stripOptionalQuotes(match[1] ?? "");
      return value || undefined;
    }
  }

  if (lines.length === 1) {
    const single = stripOptionalQuotes(lines[0]!);
    if (single && !single.includes("=")) return single;
  }

  return undefined;
}

/**
 * Reads the Memento-managed Gemini CLI API key synchronously from `~/.memento/gemini-cli.env`.
 * Supports `GEMINI_API_KEY=...` (optionally quoted / `export`) or a trimmed single-line key.
 * Never throws; returns `undefined` when missing, empty, or unreadable.
 */
export function readSavedGeminiApiKey(home = homeDir()): string | undefined {
  try {
    const raw = readFileSync(geminiApiKeyFile(home), "utf8");
    return parseGeminiEnvText(raw);
  } catch {
    return undefined;
  }
}

/**
 * Synchronizes the local `~/.memento/gemini-cli.env` file with the server-managed key.
 * Writes atomically with `0o600` permissions on POSIX; removes the file when cleared.
 */
export async function syncLocalGeminiApiKey(
  apiKey: string | null | undefined,
  home = homeDir(),
): Promise<"updated" | "removed" | "unchanged"> {
  const filePath = geminiApiKeyFile(home);
  const normalized = typeof apiKey === "string" ? apiKey.trim() : "";

  if (!normalized) {
    try {
      await unlink(filePath);
      return "removed";
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "unchanged";
      throw err;
    }
  }

  const current = readSavedGeminiApiKey(home);
  if (current === normalized) {
    if (process.platform !== "win32") {
      try {
        const st = statSync(filePath);
        if (st.isFile() && (st.mode & 0o777) !== 0o600) {
          chmodSync(filePath, 0o600);
        }
      } catch {
        // Best-effort mode check; key value already matches.
      }
    }
    return "unchanged";
  }

  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `GEMINI_API_KEY=${normalized}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tmp, 0o600);
    }
    await rename(tmp, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
    return "updated";
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
