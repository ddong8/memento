import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { completionProblem, splitThinking } from "../src/services/ai-provider";
import { parseConversationLine } from "../src/services/conversation-parser";
import { cleanStatement, looksLikePushback } from "../src/services/correction-service";
import { resolveCanonicalSlug } from "../src/services/dreaming-service";
import { cleanUserVoice } from "../src/services/dreaming-voice";
import { isGone, mergeClass, normName } from "../src/services/entity-canon";
import { cleanGuardrailOutput, DEFAULT_DOMAIN_SCENARIOS, detectScenario, pitfallTerms, termSpecificity } from "../src/services/mind-resonance-service";
import { pickProjectPath } from "../src/services/project-placement";
import { isJunkOrUuidTitle } from "../src/services/ingest-service";
import { classifyFileChange, classifyShellCommand } from "../src/services/risk-policy";
import {
  buildDigest,
  formatInjectedContext,
  isDialogue,
  pruneMessagePayloads,
  splitAtLatestSummary,
  splitSlidingWindow,
  type CompactMessage,
} from "../src/services/session-compactor";

// What the Python server's own unit tests fed these functions, and what it returned, recorded by running those
// tests (server/tests at 05e94ed6^, the commit before the Python server was removed) with each function wrapped.
// The TS port must answer the same: the migration dropped behaviour no test caught (2026-12-03). To refresh:
// see the recorder in the commit that added this file.
type Rec = { args: unknown[]; kwargs: Record<string, unknown>; result: unknown };
const PY = JSON.parse(readFileSync(new URL("./fixtures/python-parity.json", import.meta.url), "utf8")) as Record<string, Rec[]>;

const label = (r: Rec) => JSON.stringify(r.args).slice(0, 140);

describe("conversation parser matches Python", () => {
  it.each(PY.parse_conversation_line!.map((r) => [label(r), r] as const))("%s", (_l, r) => {
    const [raw, tool] = r.args as [string, string];
    const got = parseConversationLine(raw, tool);
    const want = r.result as null | { role: string; content: string; thinking: string; tool_name: string; raw_type: string };
    if (want === null) {
      expect(got).toBeNull();
      return;
    }
    expect(got).not.toBeNull();
    expect({ role: got!.role, content: got!.content, thinking: got!.thinking, tool_name: got!.toolName }).toEqual({
      role: want.role,
      content: want.content,
      thinking: want.thinking,
      tool_name: want.tool_name,
    });
  });
});

describe("junk/uuid titles match Python", () => {
  it.each(PY._is_junk_or_uuid_title!.map((r) => [label(r), r] as const))("%s", (_l, r) => {
    const [title, sid] = r.args as [string | null, string | undefined];
    expect(isJunkOrUuidTitle(title, sid ?? (r.kwargs.session_id as string | undefined))).toBe(r.result);
  });
});

describe("risk policy matches Python", () => {
  it.each(PY.classify_shell_command!.map((r) => [label(r), r] as const))("shell %s", (_l, r) => {
    const got = classifyShellCommand(r.args[0] as string);
    const want = r.result as null | { level: string; label: string };
    expect(got ? { level: got.level, label: got.label } : null).toEqual(want ? { level: want.level, label: want.label } : null);
  });
  it.each(PY.classify_file_change!.map((r) => [label(r), r] as const))("file %s", (_l, r) => {
    const [path, cwd] = r.args as [string, string | null];
    const got = classifyFileChange(path, cwd ?? null);
    const want = r.result as null | { level: string; label: string };
    expect(got ? { level: got.level, label: got.label } : null).toEqual(want ? { level: want.level, label: want.label } : null);
  });
});

describe("session compactor matches Python", () => {
  const msgs = (v: unknown) => v as CompactMessage[];
  it.each(PY.is_dialogue!.map((r) => [label(r), r] as const))("is_dialogue %s", (_l, r) => {
    expect(isDialogue(r.args[0] as CompactMessage)).toBe(r.result);
  });
  it.each(PY.split_sliding_window!.map((r) => [label(r), r] as const))("split_sliding_window %s", (_l, r) => {
    const recent = (r.args[1] ?? r.kwargs.recent_turns) as number | undefined;
    const [older, newer] = splitSlidingWindow(msgs(r.args[0]), recent);
    const [wantOlder, wantNewer] = r.result as [CompactMessage[], CompactMessage[]];
    expect([older.length, newer.length]).toEqual([wantOlder.length, wantNewer.length]);
  });
  it.each(PY.split_at_latest_summary!.map((r) => [label(r), r] as const))("split_at_latest_summary %s", (_l, r) => {
    const [summary, until, after] = splitAtLatestSummary(msgs(r.args[0]));
    const [wSummary, wUntil, wAfter] = r.result as [string, string, CompactMessage[]];
    expect([summary, until ?? "", after.length]).toEqual([wSummary, wUntil ?? "", wAfter.length]);
  });
  it.each(PY.build_digest!.map((r) => [label(r), r] as const))("build_digest %s", (_l, r) => {
    expect(buildDigest(msgs(r.args[0]))).toBe(r.result);
  });
  it.each(PY.format_injected_context!.map((r) => [label(r), r] as const))("format_injected_context %s", (_l, r) => {
    const [summary, recent, sid] = r.args as [string | undefined, CompactMessage[] | undefined, string | undefined];
    const k = r.kwargs as { checkpoint_summary?: string; recent_messages?: CompactMessage[]; original_session_id?: string };
    expect(formatInjectedContext(summary ?? k.checkpoint_summary ?? "", recent ?? k.recent_messages ?? [], sid ?? k.original_session_id ?? "")).toBe(r.result);
  });
  it.each(PY.prune_message_payloads!.map((r) => [label(r), r] as const))("prune_message_payloads %s", (_l, r) => {
    const max = (r.args[1] ?? r.kwargs.max_tool_output_chars) as number | undefined;
    const got = pruneMessagePayloads(msgs(r.args[0]), max);
    expect(got.map((m) => m.content)).toEqual((r.result as CompactMessage[]).map((m) => m.content));
  });
});

// Same inputs, same answers: one row per recorded call
const each = (name: string, check: (r: Rec) => void) => {
  const rows = PY[name] ?? [];
  it.each(rows.map((r) => [label(r), r] as const))(`${name} %s`, (_l, r) => check(r));
};

describe("corrections, entity canon, mind resonance, dreaming, AI provider match Python", () => {
  each("clean_statement", (r) => expect(cleanStatement(r.args[0] as string)).toBe(r.result));
  each("looks_like_pushback", (r) => expect(looksLikePushback(r.args[0] as string)).toBe(r.result));
  each("norm_name", (r) => expect(normName(r.args[0] as string)).toBe(r.result));
  each("merge_class", (r) => expect(mergeClass(r.args[0] as string)).toBe(r.result));
  each("is_gone", (r) => expect(isGone(r.args[0] as string)).toBe(r.result));
  each("term_specificity", (r) => expect(termSpecificity(r.args[0] as string)).toBeCloseTo(r.result as number, 6));
  each("pitfall_terms", (r) => expect(pitfallTerms(r.args[0] as string, (r.args[1] ?? r.kwargs.action) as string | undefined)).toEqual(r.result));
  // Intended difference: the Python server had the owner's own scenarios (chemistry, data harvest…) written
  // into the code; the TS server ships generic ones and loads each user's from the database. Rows whose
  // answer is one of those personal scenarios are not compared.
  const generic = new Set(DEFAULT_DOMAIN_SCENARIOS.map((d) => d.id));
  each("detect_scenario", (r) => {
    const want = r.result as { id: string } | null;
    if (want && !generic.has(want.id)) return;
    const got = detectScenario(r.args[0] as string[], (r.args[1] ?? r.kwargs.raw_text ?? "") as string);
    expect(got?.id ?? null).toBe(want?.id ?? null);
  });
  each("clean_guardrail_output", (r) => expect(cleanGuardrailOutput(r.args[0] as string)).toBe(r.result));
  each("split_thinking", (r) => expect(splitThinking(r.args[0] as string, (r.args[1] ?? r.kwargs.reasoning_content) as string | undefined)).toEqual(r.result));
  each("completion_problem", (r) => expect(completionProblem(r.args[0] as Record<string, unknown>)).toBe(r.result));
  each("clean_user_voice", (r) => expect(cleanUserVoice(r.args[0] as string)).toBe(r.result));
  // Intended difference: the Python server mapped the owner's project names through a hardcoded alias table
  // (易采购 → yicaigou…); the TS server keeps only the normalisation. Rows the table decided are not compared.
  each("resolve_canonical_slug", (r) => {
    const normalised = String(r.args[0]).toLowerCase().trim().replace(/[\s\-/.]+/g, "_").replace(/^_+|_+$/g, "");
    if (r.result !== normalised && !String(r.args[0]).includes("/")) return;
    expect(resolveCanonicalSlug(r.args[0] as string)).toBe(r.result);
  });
  each("pick_project_path", (r) => {
    const placements = (r.args[0] as { machine_id: string | null; path: string | null; documents: number; last_active: string | null }[]).map((p) => ({
      machineId: p.machine_id,
      path: p.path,
      documents: p.documents,
      lastActive: p.last_active ? Date.parse(p.last_active) : 0,
      lastActiveRaw: p.last_active,
    }));
    expect(pickProjectPath(placements, r.args[1] as string, (r.args[2] ?? r.kwargs.title) as string | null)).toBe(r.result);
  });
});
