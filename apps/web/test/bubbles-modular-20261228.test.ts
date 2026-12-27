import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AssistantBubble,
  cleanUserMessage,
  FollowUpBubble,
  formatThinkingElapsed,
  LegacyFollowUpsCard,
  OriginChip,
  ThinkingBlock,
  UserBubble,
} from "../src/components/ask/bubbles";
import {
  computeTurnDurationSec,
  downloadAttachmentHref,
  extractLiveAgentStdout,
  formatModelBadgeName,
  formatReplySpeedLabel,
  resolveAttachmentHref,
  userAttachmentStyle,
} from "../src/components/ask/bubbles/helpers";
import type { ChatAttachment, Turn } from "../src/lib/ask/turns";

const WEB_SRC = resolve(__dirname, "../src");

function readSrc(rel: string): string {
  return readFileSync(resolve(WEB_SRC, rel), "utf8");
}

function countLines(rel: string): number {
  return readSrc(rel).split("\n").length;
}

describe("Round 13 modularization guards: ask/bubbles.tsx", () => {
  const extractedModules = [
    "components/ask/bubbles/helpers.ts",
    "components/ask/bubbles/OriginChip.tsx",
    "components/ask/bubbles/BubbleMedia.tsx",
    "components/ask/bubbles/ThinkingBlock.tsx",
    "components/ask/bubbles/UserBubble.tsx",
    "components/ask/bubbles/LegacyFollowUpsCard.tsx",
    "components/ask/bubbles/AssistantSections.tsx",
  ] as const;

  it("keeps apps/web/src/components/ask/bubbles.tsx strictly under 950 lines", () => {
    const lines = countLines("components/ask/bubbles.tsx");
    expect(lines).toBeLessThan(950);
    expect(lines).toBeGreaterThan(200);
  });

  it("extracts cohesive submodules under components/ask/bubbles/ with zero circular imports back to bubbles.tsx", () => {
    for (const rel of extractedModules) {
      const abs = resolve(WEB_SRC, rel);
      expect(existsSync(abs), `missing extracted module ${rel}`).toBe(true);
      expect(countLines(rel), `extracted module ${rel} is unexpectedly empty`).toBeGreaterThan(10);

      const src = readSrc(rel);
      expect(src, `${rel} must not import parent bubbles.tsx`).not.toMatch(/from\s+["'](?:\.\.\/bubbles|@\/components\/ask\/bubbles)["']/);
    }

    const mediaSrc = readSrc("components/ask/bubbles/BubbleMedia.tsx");
    expect(mediaSrc).toContain('import("@/components/viewers/ImageViewerModal")');
    expect(mediaSrc).toContain('import("@/lib/media-share")');
    expect(mediaSrc).not.toMatch(/import\s*\{[^}]*ImageViewerModal/);
    expect(mediaSrc).not.toMatch(/import\s*\{[^}]*shareMediaFile/);
  });

  it("preserves all legacy exports, React.memo wrappers, blueprint anchors, and dynamic splitting", () => {
    const memoSymbol = Symbol.for("react.memo");

    expect(typeof cleanUserMessage).toBe("function");
    expect(typeof formatThinkingElapsed).toBe("function");
    expect(typeof OriginChip).toBe("function");
    expect((ThinkingBlock as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((UserBubble as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((FollowUpBubble as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((LegacyFollowUpsCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((AssistantBubble as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);

    const bubblesSrc = readSrc("components/ask/bubbles.tsx");
    expect(bubblesSrc).toContain("deliveredFollowUpEntries(");
    expect(bubblesSrc).toContain("splitReplyWithFollowUps(");
    expect(bubblesSrc).toContain("const replyTime =");
    expect(bubblesSrc).toContain("const startTime =");
    expect(bubblesSrc).toContain('import("@/components/ExecutionCard")');
    expect(bubblesSrc).toContain('isCurrentlyStreaming ? "animate-pulse" : undefined');
    expect(bubblesSrc).not.toContain("userToggled ? manualExpanded : Boolean(isLive)");
    expect(bubblesSrc).not.toContain('borderLeft: "2.5px solid var(--aurora-accent)"');
  });

  it("keeps extracted pure helper semantics and FollowUpBubble rendering intact", () => {
    expect(formatThinkingElapsed(12.34)).toBe("12.3s");
    expect(formatThinkingElapsed(125)).toBe("2m 5s");
    expect(formatThinkingElapsed(3665)).toBe("1h 1m 5s");
    expect(formatThinkingElapsed(0)).toBe("");

    expect(formatModelBadgeName("antigravity")).toBe("Antigravity");
    expect(formatModelBadgeName("claude_code")).toBe("Claude Code");
    expect(formatModelBadgeName("codex")).toBe("Codex");
    expect(formatModelBadgeName("workbuddy")).toBe("WorkBuddy");
    expect(formatModelBadgeName("claude-opus-4-6")).toBe("claude-opus-4-6");

    const agentTurn: Turn = {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tc-1",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: { action: "agent", stdout: "实时输出片段" },
        },
      ],
    };
    expect(extractLiveAgentStdout(agentTurn)).toBe("实时输出片段");
    expect(extractLiveAgentStdout({ role: "assistant", content: "已有正文", toolCalls: agentTurn.toolCalls })).toBe("");

    const timedTurn: Turn = {
      role: "assistant",
      content: "回答正文",
      duration_ms: 4000,
    };
    expect(computeTurnDurationSec(timedTurn)).toBe(4);
    expect(formatReplySpeedLabel(120, 4, false, true)).toBe("约\u00A030\u00A0字/秒");
    expect(formatReplySpeedLabel(120, 4, false, false)).toBe("~30\u00A0char/s");
    expect(formatReplySpeedLabel(120, 4, true, true)).toBe("");

    expect(userAttachmentStyle("audio").icon).toBe("music");
    expect(userAttachmentStyle("document").icon).toBe("file_text");
    const sampleAtt: ChatAttachment = {
      id: "a1",
      name: "会议纪要.pdf",
      mime: "application/pdf",
      size: 1024,
      kind: "document",
      url: "/api/media/file/doc.pdf?exp=999",
    };
    expect(resolveAttachmentHref(sampleAtt.url)).toContain("/api/media/file/doc.pdf?exp=999");
    expect(downloadAttachmentHref(sampleAtt)).toContain("&download=1&name=");

    const html = renderToString(
      createElement(FollowUpBubble, {
        text: "请再确认一下部署状态",
        at: "2026-12-27T10:00:00Z",
        awaitingReply: true,
        isZh: true,
      }),
    );
    expect(html).toContain('data-followup-bubble="followup"');
    expect(html).toContain("请再确认一下部署状态");
    expect(html).toContain("追问 · 等待回应");
    expect(html).toContain("var(--aurora-user-bubble)");
  });
});
