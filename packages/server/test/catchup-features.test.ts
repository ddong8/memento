import { describe, expect, it } from "vitest";

import { buildPortableHandoffContext } from "../src/routes/ask";
import { parseCheckUrlRunIds, validateRelativeWorkspacePath } from "../src/routes/git-review";
import { injectDesignPicker } from "../src/routes/preview";

describe("T3 Code / Orca catch-up server helpers", () => {
  it("builds token-budgeted portable handoff context for in-thread provider switches & post-rewind", () => {
    const turns = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 0 ? "Build a persistent worktree manager" : `Turn ${i} detail ${"x".repeat(400)}`,
    }));

    const switched = buildPortableHandoffContext(turns, {
      fromMode: "claude",
      toMode: "codex",
      maxChars: 5000,
    });
    expect(switched).toContain("claude -> codex");
    expect(switched).toContain("Build a persistent worktree manager");
    expect(switched.length).toBeLessThanOrEqual(5200);

    const rewound = buildPortableHandoffContext(turns.slice(0, 4), {
      toMode: "claude",
      rewound: true,
    });
    expect(rewound).toContain("对话已回退并从此处继续");
  });

  it("extracts GitHub Actions runId and jobId from check URLs", () => {
    expect(parseCheckUrlRunIds("https://github.com/ddong8/memento/actions/runs/46158592125/job/141020610347")).toEqual({
      runId: "46158592125",
      jobId: "141020610347",
    });
    expect(parseCheckUrlRunIds("https://github.com/ddong8/memento/actions/runs/998877")).toEqual({
      runId: "998877",
    });
    expect(parseCheckUrlRunIds("https://example.com/custom-ci")).toEqual({});
  });

  it("validates relative workspace file paths and rejects traversal or .git access", () => {
    expect(validateRelativeWorkspacePath("apps/web/src/app/ask/page.tsx")).toBe("apps/web/src/app/ask/page.tsx");
    expect(validateRelativeWorkspacePath("/packages/server/package.json")).toBe("packages/server/package.json");
    expect(() => validateRelativeWorkspacePath("../etc/passwd")).toThrow();
    expect(() => validateRelativeWorkspacePath(".git/config")).toThrow();
    expect(() => validateRelativeWorkspacePath("src/../../secret")).toThrow();
  });

  it("injects Design Mode element picker bridge into full HTML documents idempotently and skips fragments", () => {
    const html = "<html><body><h1>Hello</h1></body></html>";
    const once = injectDesignPicker(html);
    expect(once).toContain("data-memento-design-bridge");
    expect(once.indexOf("data-memento-design-bridge")).toBeLessThan(once.indexOf("</body>"));
    expect(injectDesignPicker(once)).toBe(once);

    const doctypeOnly = "<!doctype html><div>app</div>";
    expect(injectDesignPicker(doctypeOnly)).toContain("data-memento-design-bridge");

    const fragment = `<a href="/api/preview/t/tok/about">hi</a>`;
    expect(injectDesignPicker(fragment)).toBe(fragment);
  });
});
