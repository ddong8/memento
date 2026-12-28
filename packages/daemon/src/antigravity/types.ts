import { existsSync } from "node:fs";
import { join } from "node:path";

import { homeDir } from "../config.js";

export type AntigravityAppDataDir = "antigravity" | "antigravity-cli";

export interface AntigravitySessionInfo {
  title?: string;
  workspacePath?: string;
  projectName?: string;
  parentConversationId?: string;
  agentName?: string;
  nestingDepth?: number;
}

/** The running Antigravity app's language server, as `agentapi` and the quota probe reach it. */
export interface AntigravityLanguageServer {
  /** Plain-HTTP port serving the app page and the Connect RPC API on 127.0.0.1. */
  port: number;
  csrf?: string;
  /** The language_server executable, when the OS reports it. */
  binary?: string;
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function antigravityTranscriptFile(sessionId: string, home = homeDir(), allowFull = false): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  for (const subdir of ["antigravity", "antigravity-cli"] as const) {
    const dir = join(home, ".gemini", subdir, "brain", sessionId, ".system_generated", "logs");
    const p = join(dir, "transcript.jsonl");
    if (existsSync(p)) return p;
    if (allowFull && existsSync(join(dir, "transcript_full.jsonl"))) return join(dir, "transcript_full.jsonl");
  }
  return undefined;
}
