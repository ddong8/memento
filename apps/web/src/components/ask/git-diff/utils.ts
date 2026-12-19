import type { GitDiffLine } from "@/lib/api-client";
import type { GitDiffDrawerProps, SplitRow } from "./types";

/** Pairs consecutive deletions and additions in a hunk into aligned left/right rows for Split diff view. */
export function buildSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i]!;
    if (cur.type === "context") {
      rows.push({ left: cur, right: cur });
      i += 1;
      continue;
    }
    const dels: GitDiffLine[] = [];
    const adds: GitDiffLine[] = [];
    while (i < lines.length && lines[i]!.type === "del") {
      dels.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.type === "add") {
      adds.push(lines[i]!);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

/** Matches a checkpoint ref to the originating conversation turn index for optional rewind. */
export function findRewindKeepTurns(
  isCheckpointScope: boolean,
  baseRef: string,
  turns: GitDiffDrawerProps["turns"],
): number | null {
  if (!isCheckpointScope || !baseRef || !Array.isArray(turns) || !turns.length) return null;
  const m = /^refs\/memento\/checkpoints\/([^/]+)\//.exec(baseRef);
  const cpPrefix = m?.[1]?.replaceAll("-", "").toLowerCase();
  if (!cpPrefix) return null;
  for (let idx = turns.length - 1; idx >= 0; idx--) {
    const turn = turns[idx];
    if (!turn || turn.role !== "assistant") continue;
    const tids: string[] = [];
    if (typeof turn.task_id === "string") tids.push(turn.task_id);
    if (Array.isArray(turn.toolCalls)) {
      for (const tc of turn.toolCalls) {
        if (typeof tc?.result?.task_id === "string") tids.push(tc.result.task_id);
      }
    }
    if (tids.some((id) => id.replaceAll("-", "").toLowerCase().startsWith(cpPrefix))) {
      return idx > 0 && turns[idx - 1]?.role === "user" ? idx - 1 : idx;
    }
  }
  return null;
}
