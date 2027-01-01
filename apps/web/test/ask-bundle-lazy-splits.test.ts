// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskFooterBanners, type AskFooterBannersProps } from "../src/components/ask/AskFooterBanners";
import { ActiveStreamingTurnStore } from "../src/lib/ask/streaming-turn-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB_SRC = path.resolve(__dirname, "../src");
const readWebSrc = (rel: string) => fs.readFileSync(path.join(WEB_SRC, rel), "utf8");

function baseFooterBannerProps(over: Partial<AskFooterBannersProps> = {}): AskFooterBannersProps {
  return {
    streaming: false,
    waitingFollowUps: [],
    onRemoveFollowUp: vi.fn(),
    attachedImages: [],
    attachedFiles: [],
    onRemoveImage: vi.fn(),
    onRemoveFile: vi.fn(),
    onRetryFile: vi.fn(),
    executionMode: "claude",
    aiContext: null,
    turnCount: 0,
    activeConversationId: null,
    isCompactingAi: false,
    aiCompactSavedText: null,
    onCompactAiNow: vi.fn(),
    onResetAiCheckpoint: vi.fn(),
    isZh: true,
    ...over,
  };
}

describe("Ask route bundle lazy-split boundaries & conditional mounting", () => {
  const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const entry = roots.pop()!;
      act(() => entry.root.unmount());
      entry.host.remove();
    }
    vi.restoreAllMocks();
  });

  it("keeps AskInputBanners, AskFooterBanners, AskPageOverlaysSection, and on-demand overlays dynamically split in ask/page.tsx", () => {
    const pageSrc = readWebSrc("app/ask/page.tsx");

    // No static value imports of heavy rarely-visible banners or overlay sections
    expect(pageSrc).not.toMatch(/^import\s*\{[^}]*(?:ActiveWaitingQuestionBanner|BackgroundTasksBanner)[^}]*\}\s*from\s*["']@\/components\/ask\/AskInputBanners["']/m);
    expect(pageSrc).not.toMatch(/^import\s*\{[^}]*AskFooterBanners[^}]*\}\s*from\s*["']@\/components\/ask\/AskFooterBanners["']/m);
    expect(pageSrc).not.toMatch(/^import\s*\{[^}]*AskPageOverlaysSection[^}]*\}\s*from\s*["']@\/components\/ask\/AskPageOverlaysSection["']/m);
    expect(pageSrc).not.toMatch(/^import\s*\{[^}]*AskEnvironmentToolbelt[^}]*\}\s*from/m);

    // Every heavy rarely-visible banner, overlay section, and workbench panel is loaded via next/dynamic(..., { ssr: false })
    expect(pageSrc).toContain('import("@/components/ask/AskInputBanners").then((m) => m.BackgroundTasksBanner)');
    expect(pageSrc).toContain('import("@/components/ask/AskInputBanners").then((m) => m.ActiveWaitingQuestionBanner)');
    expect(pageSrc).toContain('import("@/components/ask/AskFooterBanners").then((m) => m.AskFooterBanners)');
    expect(pageSrc).toContain('import("@/components/ask/AskPageOverlaysSection").then((m) => m.AskPageOverlaysSection)');
    expect(pageSrc).toContain('import("@/components/ask/AskEnvironmentToolbelt").then((m) => m.AskEnvironmentToolbelt)');
    expect(pageSrc).toContain('import("@/components/ask/SessionResumeBanner").then((m) => m.SessionResumeBanner)');
    expect(pageSrc).toContain('import("@/components/quota/AgentQuotaPopover").then((m) => m.AgentQuotaPopover)');
    expect(pageSrc).toContain('import("@/components/viewers/MediaInspectorPanel").then((m) => m.MediaInspectorPanel)');

    // Conditional mount guards ensure idle cold starts never mount dynamic chunks
    expect(pageSrc).toContain("{streaming && backgroundTasks.length > 0 && (");
    expect(pageSrc).toContain("{hasFooterBanners && (");
    expect(pageSrc).toContain("if (!activeWaitingQuestion) return null;");
    expect(pageSrc).toContain("{hasOpenAskOverlay && (");
    expect(pageSrc).toContain("{quotaOpen && (");
    expect(pageSrc).toContain("{!isConfigCollapsed && (");
    expect(pageSrc).toContain("{selectedSessionId && (");
  });

  it("keeps AskEnvironmentToolbelt, AskFooterBanners, and AskFooterParts free of eager heavy modal/panel imports", () => {
    const toolbeltSrc = readWebSrc("components/ask/AskEnvironmentToolbelt.tsx");
    for (const heavyPanel of [
      "RemoteDirectoryPickerModal",
      "TerminalPanel",
      "WorkspaceFilesPanel",
      "PullRequestsPanel",
      "PreviewPanel",
    ]) {
      expect(toolbeltSrc).not.toMatch(new RegExp(`^import\\s+[^;]*\\b${heavyPanel}\\b`, "m"));
    }
    expect(toolbeltSrc).toContain('import("@/components/ask/RemoteDirectoryPickerModal")');
    expect(toolbeltSrc).toContain('pickerDecision.mode === "remote" && remotePickerOpen && (');

    const footerBannersSrc = readWebSrc("components/ask/AskFooterBanners.tsx");
    expect(footerBannersSrc).toContain('dynamic(() => import("@/components/ask/AiContextBar"), { ssr: false })');
    expect(footerBannersSrc).toContain("{(attachedImages.length > 0 || attachedFiles.length > 0) && (");

    const footerPartsSrc = readWebSrc("components/ask/AskFooterParts.tsx");
    expect(footerPartsSrc).not.toContain("RemoteDirectoryPickerModal");
    expect(footerPartsSrc).not.toContain("TerminalPanel");
    expect(footerPartsSrc).not.toContain("GitDiffDrawer");
  });

  it("matches AskFooterBanners exact empty/non-empty render contract so gating on hasFooterBanners has zero behavior change", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, host });

    // Idle non-AI mode: renders nothing
    await act(async () => {
      root.render(React.createElement(AskFooterBanners, baseFooterBannerProps()));
    });
    expect(host.innerHTML).toBe("");

    // Idle AI mode with 0 turns and no checkpoint: renders nothing
    await act(async () => {
      root.render(
        React.createElement(
          AskFooterBanners,
          baseFooterBannerProps({ executionMode: "ai", turnCount: 0, aiContext: null }),
        ),
      );
    });
    expect(host.innerHTML).toBe("");

    // Queued follow-up activates the tray
    await act(async () => {
      root.render(
        React.createElement(
          AskFooterBanners,
          baseFooterBannerProps({
            waitingFollowUps: [{ id: "fu-1", text: "补充一个检查", status: "queued", at: 1 }],
          }),
        ),
      );
    });
    expect(host.querySelector('[data-queued-followups-tray="true"]')).not.toBeNull();

    // Attached file activates the preview bar
    await act(async () => {
      root.render(
        React.createElement(
          AskFooterBanners,
          baseFooterBannerProps({
            attachedFiles: [
              {
                id: "f-1",
                name: "report.pdf",
                size: 2048,
                mime: "application/pdf",
                kind: "document",
                status: "ready",
              },
            ],
          }),
        ),
      );
    });
    expect(host.textContent).toContain("report.pdf");
  });

  it("tracks live waiting questions via ActiveStreamingTurnStore so conditional mounting activates immediately", () => {
    const store = new ActiveStreamingTurnStore();
    expect(store.getWaitingQuestion()).toBeNull();

    store.set({
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tc-1",
          name: "run_on_device",
          args: {},
          result: {
            task_id: "task-1",
            events: [{ kind: "question", id: "q-1", question: "确认继续执行？", status: "waiting" }],
          },
        },
      ],
    });
    expect(store.getWaitingQuestion()?.question.question).toBe("确认继续执行？");

    store.set(null);
    expect(store.getWaitingQuestion()).toBeNull();
  });
});
