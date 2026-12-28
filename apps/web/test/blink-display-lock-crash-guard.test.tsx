// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import zhCN from "@/lib/i18n/zh-CN";

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="md-body">{content}</div>,
}));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));
vi.mock("@/components/viewers/MediaInspectorContext", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMediaInspectorOpen: () => () => {},
  useMediaInspector: () => null,
}));

import { AskTurnRow } from "@/components/ask/AskTurnRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function readWebSrc(relPath: string): string {
  return readFileSync(resolve(__dirname, "../src", relPath), "utf8");
}

describe("Blink DisplayLock + @container crash guard (document.cc SkippedContainerRecalc)", () => {
  it("never sets content-visibility: auto on AskTurnRow even when off-screen and non-virtualized", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <AskTurnRow
          turn={{
            id: "turn-0",
            role: "assistant",
            content: "早期历史回复内容",
            created_at: "2026-12-28T01:00:00Z",
          }}
          index={0}
          isLast={false}
          isNearEnd={false}
          virtualized={false}
          streaming={false}
          isReconnecting={false}
          selectMode={false}
          selected={false}
          onToggleSelect={() => {}}
          onSourcesClick={() => {}}
          onSmartCompactAndRetry={() => {}}
          t={zhCN}
        />,
      );
    });

    const outer = host.firstElementChild as HTMLElement | null;
    expect(outer).not.toBeNull();
    expect(outer?.style.contentVisibility || "").toBe("");
    expect(host.innerHTML).not.toContain("content-visibility");

    act(() => root.unmount());
    host.remove();
  });

  it("eliminates content-visibility: auto in message lists and nested per-bubble size containers", () => {
    const guardedMessageFiles = [
      "components/ask/AskTurnRow.tsx",
      "components/viewers/ConversationViewer.tsx",
      "components/share/SharedConversationView.tsx",
      "app/daily/[date]/page.tsx",
    ];
    for (const rel of guardedMessageFiles) {
      const src = readWebSrc(rel);
      expect(src, `${rel} must not use contentVisibility: "auto"`).not.toMatch(
        /contentVisibility\s*:\s*["']auto["']|content-visibility\s*:\s*auto/i,
      );
    }

    const css = readWebSrc("app/globals.css");
    expect(css).not.toContain("container-name: askbubble");
    expect(css).toContain("@container askpane (max-width: 672px)");

    const keepAlive = readWebSrc("components/layout/RouteKeepAlive.tsx");
    expect(keepAlive).toContain('contain: "style"');
    expect(keepAlive).not.toContain('contain: isCurrent ? "style" : "strict"');
  });
});
