// Tool steps of older turns, cut to what the page shows of them. The ask page only ever gets the last few turns'
// steps in full (sanitizeTurnsForResponse slims the rest); storing every step's full output anyway made one
// synced conversation 70 MB of JSON (60 MB of it tool output), read whole on every open (2026-12-03). The full
// outputs stay where they came from: the session's messages (conversation_messages) and the task (device_tasks).
import type { TimelineTurn } from "./session-timeline";

const OLDER_TURN_MAX_EVENTS = 60;
const OLDER_EVENT_DETAIL_CHARS = 400;
const OLDER_EVENT_OUTPUT_CHARS = 600;
const OLDER_STDOUT_CHARS = 8_000;

export function slimHistoricalToolCall(tc: Record<string, unknown>, turnContent: string): Record<string, unknown> {
  const res = tc.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return tc;
  const r = res as Record<string, unknown>;
  let changed = false;
  const nextRes: Record<string, unknown> = { ...r };

  if (Array.isArray(r.events) && r.events.length > 0) {
    const compacted: unknown[] = [];
    for (const ev of r.events) {
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) continue;
      const rec = ev as Record<string, unknown>;
      // Historical turns already carry full `turn.thinking`: skip redundant thinking events inside toolCalls
      if (rec.kind === "thinking") {
        changed = true;
        continue;
      }
      const nextEv: Record<string, unknown> = { ...rec };
      if (typeof nextEv.detail === "string" && nextEv.detail.length > OLDER_EVENT_DETAIL_CHARS) {
        nextEv.detail = `${nextEv.detail.slice(0, OLDER_EVENT_DETAIL_CHARS)}…`;
        changed = true;
      }
      if (typeof nextEv.output === "string" && nextEv.output.length > OLDER_EVENT_OUTPUT_CHARS) {
        nextEv.output = `${nextEv.output.slice(-OLDER_EVENT_OUTPUT_CHARS)}`;
        changed = true;
      }
      if (typeof nextEv.text === "string" && nextEv.text.length > OLDER_EVENT_OUTPUT_CHARS) {
        nextEv.text = `${nextEv.text.slice(0, OLDER_EVENT_OUTPUT_CHARS)}…`;
        changed = true;
      }
      compacted.push(nextEv);
    }
    if (compacted.length > OLDER_TURN_MAX_EVENTS) {
      changed = true;
      nextRes.events = compacted.slice(-OLDER_TURN_MAX_EVENTS);
    } else if (changed) {
      nextRes.events = compacted;
    }
  }

  if (typeof r.stdout === "string" && r.stdout.length > 0) {
    if (turnContent && r.stdout.trim() === turnContent.trim()) {
      nextRes.stdout = "";
      changed = true;
    } else if (r.stdout.length > OLDER_STDOUT_CHARS) {
      nextRes.stdout = r.stdout.slice(-OLDER_STDOUT_CHARS);
      changed = true;
    }
  }
  if (typeof r.stderr === "string" && r.stderr.length > OLDER_STDOUT_CHARS) {
    nextRes.stderr = r.stderr.slice(-OLDER_STDOUT_CHARS);
    changed = true;
  }

  return changed ? { ...tc, result: nextRes } : tc;
}

function stepCount(t: TimelineTurn): number {
  let n = 0;
  for (const tc of t.toolCalls ?? []) {
    const res = tc && typeof tc === "object" ? ((tc as Record<string, unknown>).result as Record<string, unknown> | undefined) : undefined;
    n += Array.isArray(res?.events) && res.events.length ? res.events.length : 1;
  }
  return n;
}

/** Turns as stored: the latest `keepRecent` untouched, older ones' tool steps cut like the page shows them. */
export function slimOlderTurnsForStorage(turns: TimelineTurn[], keepRecent = 40): { turns: TimelineTurn[]; changed: boolean } {
  const from = Math.max(0, turns.length - keepRecent);
  let changed = false;
  const out = turns.map((t, idx) => {
    if (idx >= from || !Array.isArray(t.toolCalls) || !t.toolCalls.length) return t;
    let turnChanged = false;
    const toolCalls = t.toolCalls.map((tc) => {
      if (!tc || typeof tc !== "object") return tc;
      const next = slimHistoricalToolCall(tc as Record<string, unknown>, typeof t.content === "string" ? t.content : "");
      if (next !== tc) turnChanged = true;
      return next;
    });
    if (!turnChanged) return t;
    changed = true;
    // How many steps it had: merging compares step counts, and the session's full copy must not look "better"
    return { ...t, toolCalls, steps_total: Math.max(Number(t.steps_total ?? 0), stepCount(t)) };
  });
  return { turns: changed ? out : turns, changed };
}
