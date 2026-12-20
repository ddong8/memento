import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { cleanSessionId, reportedSessionId } from "../src/services/agent-ids";
import { usageLimitMessage } from "../src/services/agent-limits";
import { analyzeContinuation } from "../src/services/ask-prompt";
import { replyKey, rowKey } from "../src/services/conversation-parser";
import { addProfileLine, overLimit, profileCovers, topicHeading } from "../src/services/correction-service";
import { readableMemory } from "../src/services/dreaming-core";
import { sanitizeTransientText } from "../src/services/dreaming-voice";
import { summaryUpdate } from "../src/services/entity-canon";
import { guardTools } from "../src/services/guard-service";
import {
  cleanSourcePath,
  extractCustomTitle,
  extractLatestAiTitle,
  isInvalidProjectName,
  isJunkProject,
  parentSessionIdFromContent,
  prettifyProjectName,
  safeDecodePbtxtString,
  titleFromUserMessages,
} from "../src/services/ingest-service";
import { exclusionKey, memoryProject } from "../src/services/project-exclusion";
import { targetsOff } from "../src/services/profile-targets";
import { classifyToolUse } from "../src/services/risk-policy";
import { estimateTokens } from "../src/services/session-compactor";
import { compareSemver, matchGithubAsset } from "../src/routes/updates";

// Second batch of the Python server's behaviour, recorded the same way as python-parity.json (scripts/python-parity/
// record.py over the old tests: title healing, project names, subagent links, message keys, corrections, guard,
// updates, continuation, usage limits...): same inputs, same answers (2026-12-04).
type Rec = { args: unknown[]; kwargs: Record<string, unknown>; result: unknown };
const PY = JSON.parse(readFileSync(new URL("./fixtures/python-parity-2.json", import.meta.url), "utf8")) as Record<string, Rec[]>;
const label = (r: Rec) => JSON.stringify(r.args).slice(0, 120);
const arg = (r: Rec, i: number, name: string) => (r.args.length > i ? r.args[i] : r.kwargs[name]);
const each = (name: string, check: (r: Rec) => void) => {
  const rows = PY[name] ?? [];
  it(`${name} has recorded calls`, () => expect(rows.length).toBeGreaterThan(0));
  it.each(rows.map((r) => [label(r), r] as const))(`${name} %s`, (_l, r) => check(r));
};

describe("titles, projects and subagent links match Python (ingest_service, project_placement)", () => {
  each("_title_from_user_messages", (r) => expect(titleFromUserMessages(arg(r, 0, "contents") as string[], arg(r, 1, "session_id") as string | undefined)).toBe(r.result));
  each("_extract_custom_title", (r) => expect(extractCustomTitle(arg(r, 0, "content") as string, arg(r, 1, "session_id") as string | undefined)).toBe(r.result));
  each("_extract_latest_ai_title", (r) => expect(extractLatestAiTitle(arg(r, 0, "content") as string)).toBe(r.result));
  each("_parent_session_id_from_content", (r) => expect(parentSessionIdFromContent(arg(r, 0, "content") as string)).toBe(r.result));
  each("safe_decode_pbtxt_string", (r) => expect(safeDecodePbtxtString(r.args[0] as string)).toBe(r.result));
  each("_clean_source_path", (r) => expect(cleanSourcePath(r.args[0] as string)).toBe(r.result));
  each("_is_invalid_project_name", (r) => expect(isInvalidProjectName(r.args[0] as string)).toBe(r.result));
  each("_prettify_project_name", (r) => expect(prettifyProjectName(r.args[0] as string)).toBe(r.result));
  each("is_junk_project", (r) => expect(isJunkProject(arg(r, 0, "title") as string, arg(r, 1, "source_path") as string)).toBe(r.result));
});

describe("message keys, compaction estimate, risk match Python", () => {
  each("reply_key", (r) => expect(replyKey(r.args[0] as string)).toBe(r.result));
  each("row_key", (r) => {
    const ts = arg(r, 1, "ts") as string | null;
    expect(rowKey(arg(r, 0, "role") as string, ts ? new Date(ts) : null, arg(r, 2, "content") as string, (arg(r, 3, "tool_input") as string | undefined) ?? "")).toBe(r.result);
  });
  each("estimate_tokens", (r) => expect(estimateTokens(r.args[0] as string)).toBe(r.result));
  each("classify_tool_use", (r) => {
    const got = classifyToolUse(r.args[0] as string, r.args[1] as Record<string, unknown>, r.args[2] as string);
    const want = r.result as null | { level: string; label: string; detail: string };
    expect(got ? { level: got.level, label: got.label, detail: got.detail } : null).toEqual(want ? { level: want.level, label: want.label, detail: want.detail } : null);
  });
});

describe("corrections, entity summaries, dreaming text match Python", () => {
  each("profile_covers", (r) => expect(profileCovers(r.args[0] as string, r.args[1] as string, r.args[2] as string)).toBe(r.result));
  each("add_profile_line", (r) => expect(addProfileLine(r.args[0] as string, r.args[1] as string, r.args[2] as string)).toBe(r.result));
  each("over_limit", (r) => expect(overLimit(r.args[0] as string)).toBe(r.result));
  each("topic_heading", (r) => expect(topicHeading(r.args[0] as { scope: string; category: string })).toBe(r.result));
  each("summary_update", (r) => expect(summaryUpdate(r.args[0] as string, r.args[1] as string, (arg(r, 2, "old_stale") as boolean | undefined) ?? false)).toBe(r.result));
  each("sanitize_transient_text", (r) => expect(sanitizeTransientText(r.args[0] as string)).toBe(r.result));
  each("readable_memory", (r) => expect(readableMemory(r.args[0] as string)).toBe(r.result));
});

describe("agents, guard, exclusions, updates, continuation match Python", () => {
  each("clean_session_id", (r) => expect(cleanSessionId(r.args[0], arg(r, 1, "binary") as string | undefined)).toBe(r.result));
  each("reported_session_id", (r) => expect(reportedSessionId(r.args[0] as string, arg(r, 1, "binary") as string | undefined)).toBe(r.result));
  each("usage_limit_message", (r) => expect(usageLimitMessage(r.args[0] as Record<string, unknown>)).toBe(r.result));
  each("guard_tools", (r) => {
    const [user, machine] = r.args as [{ proactive_settings?: Record<string, unknown> | null }, { profile_targets_off?: unknown }];
    const settings = user.proactive_settings && typeof user.proactive_settings === "object" ? user.proactive_settings : {};
    // Completion guard is opt-in by default (off unless completion_guard === true):
    if (settings.completion_guard !== true) {
      expect(guardTools({ proactiveSettings: user.proactive_settings ?? null } as never, { profileTargetsOff: machine.profile_targets_off })).toEqual([]);
    }
    if (settings.completion_guard !== false) {
      expect(
        guardTools(
          { proactiveSettings: { ...settings, completion_guard: true } } as never,
          { profileTargetsOff: machine.profile_targets_off },
        ),
      ).toEqual(r.result);
    }
  });
  each("targets_off", (r) => expect(targetsOff(r.args[0] as string[])).toEqual(r.result));
  each("exclusion_key", (r) => expect(exclusionKey(r.args[0] as string)).toBe(r.result));
  each("memory_project", (r) => expect(memoryProject(r.args[0] as string | null, r.args[1] as string | null, r.args[2] as string | null, r.args[3] as string)).toBe(r.result));
  each("_compare_semver", (r) => expect(compareSemver(r.args[0] as string, r.args[1] as string)).toBe(r.result));
  each("_match_github_asset", (r) => {
    const got = matchGithubAsset(r.args[0] as never, r.args[1] as string);
    expect(got ? (got as { name: string }).name : null).toBe(r.result ? (r.result as { name: string }).name : null);
  });
  // The AI orchestrator's follow-up reading (ask_prompt.classify_continuation): continuation, action, and what about
  each("classify_continuation", (r) => {
    const history = (arg(r, 1, "history") as { role?: string; content?: string }[] | null) ?? [];
    expect(analyzeContinuation(r.args[0] as string, history)).toEqual(r.result);
  });
});
