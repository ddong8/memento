import { describe, expect, it } from "vitest";

import { buildSplitRows } from "../src/components/ask/GitDiffDrawer";
import { acpModesFor, isCliAgentMode } from "../src/lib/ask/agent-modes";
import {
  formatCiFailurePrompt,
  formatPickedElementPrompt,
  formatPrCommentsPrompt,
  formatWorkspaceFileCommentPrompt,
} from "../src/lib/ask/git-review";

describe("Catch-up workspace features (Split Diff, CI/PR Autofix, Design Picker, Custom ACP)", () => {
  it("pairs deletions and additions into aligned side-by-side Split Diff rows", () => {
    const rows = buildSplitRows([
      { type: "context", old_line: 1, new_line: 1, content: "const a = 1;" },
      { type: "del", old_line: 2, new_line: null, content: "const b = 2;" },
      { type: "del", old_line: 3, new_line: null, content: "const c = 3;" },
      { type: "add", old_line: null, new_line: 2, content: "const b = 20;" },
      { type: "context", old_line: 4, new_line: 3, content: "export { a, b };" },
    ]);
    expect(rows).toHaveLength(4);
    expect(rows[0]!.left?.content).toBe("const a = 1;");
    expect(rows[0]!.right?.content).toBe("const a = 1;");
    expect(rows[1]!.left?.content).toBe("const b = 2;");
    expect(rows[1]!.right?.content).toBe("const b = 20;");
    expect(rows[2]!.left?.content).toBe("const c = 3;");
    expect(rows[2]!.right).toBeNull();
    expect(rows[3]!.left?.content).toBe("export { a, b };");
  });

  it("formats CI failure logs, PR review comments, Design Mode elements and workspace line comments", () => {
    const ciPrompt = formatCiFailurePrompt({ number: 42, title: "Fix auth", headRefName: "fix/auth" }, "ts · web", "AssertionError: boom", true);
    expect(ciPrompt).toContain("PR #42");
    expect(ciPrompt).toContain("ts · web");
    expect(ciPrompt).toContain("AssertionError: boom");

    const prPrompt = formatPrCommentsPrompt(
      { number: 42, title: "Fix auth" },
      [{ author: "alice", path: "src/auth.ts", line: 18, body: "Handle null token" }],
      true,
    );
    expect(prPrompt).toContain("src/auth.ts:18");
    expect(prPrompt).toContain("@alice");
    expect(prPrompt).toContain("Handle null token");

    const elPrompt = formatPickedElementPrompt(
      {
        selector: "header > button.primary",
        tag: "button",
        text: "Submit",
        html: '<button class="primary">Submit</button>',
        styles: { fontSize: "14px", padding: "8px 12px", margin: "0px" },
        rect: { x: 10, y: 20, width: 120, height: 36 },
        pathname: "/ask",
      },
      "改成圆角 12px",
      true,
    );
    expect(elPrompt).toContain("header > button.primary");
    expect(elPrompt).toContain("120×36px");
    expect(elPrompt).toContain("改成圆角 12px");

    const filePrompt = formatWorkspaceFileCommentPrompt("src/app.ts", 12, "const x = 1;", "改为常量", true);
    expect(filePrompt).toContain("src/app.ts:12");
    expect(filePrompt).toContain("改为常量");
  });

  it("surfaces custom ACP agents dynamically alongside built-in ACP modes", () => {
    const modes = acpModesFor(["opencode", "grok-build"], "claude");
    expect(modes.map((m) => m.id)).toEqual(["opencode", "grok-build"]);
    expect(modes[1]?.custom).toBe(true);
    expect(modes[1]?.label).toBe("Grok Build");
    expect(isCliAgentMode("grok-build")).toBe(true);
    expect(isCliAgentMode("ai")).toBe(false);
    expect(isCliAgentMode("shell")).toBe(false);
    expect(isCliAgentMode("unknown-nonexistent")).toBe(false);
  });
});
