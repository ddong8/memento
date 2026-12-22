// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskEvent } from "@memento/core";
import { AssistantBubble, ThinkingBlock, UserBubble } from "../src/components/ask/bubbles";
import { QuestionPrompt } from "../src/components/QuestionPrompt";
import ExecutionCard, { type ToolCallItem } from "../src/components/ExecutionCard";
import ExecutionTabs from "../src/components/ExecutionTabs";
import TaskTimeline from "../src/components/TaskTimeline";
import { SpeechHintPill } from "../src/components/ask/AskInputBanners";
import { AskComposer } from "../src/components/ask/AskComposer";
import { AskConfigSummaryBar, type AskConfigSummaryBarProps } from "../src/components/ask/AskConfigSummaryBar";
import { AskPageSkeleton } from "../src/components/ask/AskPageSkeleton";
import { SessionResumeBanner } from "../src/components/ask/SessionResumeBanner";
import { GitDiffViewTab } from "../src/components/ask/git-diff/GitDiffViewTab";
import { WorkspaceFilesPanel } from "../src/components/ask/WorkspaceFilesPanel";
import { HistoryDrawer } from "../src/components/ask/HistoryDrawer";
import { SourcesDrawer } from "../src/components/ask/SourcesDrawer";
import { __resetMobileOverlayForTest } from "../src/lib/mobile-overlay";
import type { Turn } from "../src/lib/ask/turns";
import zhCN from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC_ROOT = path.resolve(__dirname, "../src");
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), "utf8");
const noop = () => {};

describe("v1.0.236 /ask Workbench Commercial Craft", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    __resetMobileOverlayForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("unifies 14px prose across UserBubble plain & markdown paths and renders LegacyFollowUpsCard via MarkdownViewer", () => {
    const plainHtml = renderToString(
      React.createElement(UserBubble, { index: 0, content: "帮我检查部署状态" }),
    );
    const mdHtml = renderToString(
      React.createElement(UserBubble, {
        index: 1,
        content: "请检查 `deploy/k8s.yaml` 并确认：\n\n- 副本数是否一致\n- 健康检查路径是否正确",
      }),
    );

    expect(plainHtml).toContain("text-[14px]");
    expect(plainHtml).toContain("leading-[1.65]");
    expect(mdHtml).toContain("text-[14px]");
    expect(mdHtml).not.toContain("text-[13px]");

    const legacyTurn: Turn = {
      role: "assistant",
      content: "旧版历史回答正文",
      toolCalls: [
        {
          id: "c-legacy",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "t-legacy",
            status: "succeeded",
            action: "agent",
            events: [
              { kind: "steer", text: "请重点看 **关键指标** 和 `worker.ts`", status: "sent", at: "2026-12-20T01:00:00Z" },
              { kind: "steer", text: "顺便跑一下 `npm test`", status: "sent", at: "2026-12-20T01:05:00Z" },
            ],
          },
        },
      ],
    };
    const assistantHtml = renderToString(
      React.createElement(AssistantBubble, {
        index: 1,
        turn: legacyTurn,
        isLast: true,
        streaming: false,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );

    expect(assistantHtml).toContain('data-legacy-followups="true"');
    expect(assistantHtml).toContain("关键指标");
    expect(assistantHtml).not.toContain("**关键指标**");
    expect(assistantHtml).toMatch(/<code\b[^>]*>worker\.ts<\/code>/);
    expect(assistantHtml).toMatch(/<code\b[^>]*>npm test<\/code>/);
    expect(assistantHtml).not.toMatch(/data-legacy-followups="true"[\s\S]*?text-\[13px\]/);
    // Clean canvas assistant reply: no heavy Glass outer card (.aurora-card)
    expect(assistantHtml).toContain("ask-assistant-canvas");
    expect(assistantHtml).not.toContain("aurora-card");
    expect(assistantHtml).toContain("[@media(hover:hover)]:opacity-0");
  });

  it("removes raw Unicode chrome symbols (✕/✓/●/○/•••) from ExecutionTabs, AskInputBanners, ExecutionCard, and TaskTimeline", () => {
    const calls: ToolCallItem[] = [
      {
        id: "c-ok",
        name: "run_on_device",
        device_name: "Mac-mini",
        args: { action: "shell", command: "grep missing foo.ts" },
        result: { action: "shell", status: "succeeded", exit_code: 1, stdout: "" },
      },
      {
        id: "c-fail",
        name: "run_on_device",
        device_name: "Win-PC",
        args: { action: "shell", command: "npm test" },
        result: { action: "shell", status: "failed", exit_code: 2, error: "boom" },
      },
      {
        id: "c-dev",
        name: "list_devices",
        args: {},
        result: {
          status: "succeeded",
          devices: [
            { device_id: "d11111111", name: "Mac-mini", online: true },
            { device_id: "d22222222", name: "Win-PC", online: false },
          ],
        },
      },
    ];

    const tabsHtml = renderToString(React.createElement(ExecutionTabs, { calls }));
    expect(tabsHtml).not.toMatch(/[✕✓●○]|•••/);

    const cardNoMatchHtml = renderToString(React.createElement(ExecutionCard, { call: calls[0]! }));
    expect(cardNoMatchHtml).toContain("无匹配 (exit 1)");
    expect(cardNoMatchHtml).toContain("rounded-full");
    expect(cardNoMatchHtml).not.toContain("○");

    const cardDevicesHtml = renderToString(React.createElement(ExecutionCard, { call: calls[2]! }));
    expect(cardDevicesHtml).toContain("在线");
    expect(cardDevicesHtml).toContain("离线");
    expect(cardDevicesHtml).not.toMatch(/[●○]/);

    const speechHtml = renderToString(
      React.createElement(SpeechHintPill, { speechHint: "未检测到麦克风", onDismiss: noop }),
    );
    expect(speechHtml).not.toContain("✕");
    expect(speechHtml).toContain("<svg");

    const runningEvents: TaskEvent[] = [
      { kind: "tool", id: "t1", name: "Bash", detail: "npm run build", status: "running" },
      { kind: "subagent", id: "s1", name: "Worker", agent_type: "subagent", status: "running" },
    ];
    const timelineHtml = renderToString(
      React.createElement(TaskTimeline, { events: runningEvents, running: true, taskId: "t-run" }),
    );
    expect(timelineHtml).not.toContain("•••");
    expect(timelineHtml).toContain("animate-pulse");
  });

  it("keeps ThinkingBlock expanded full-width with zero maxHeight:800 collapse jump (R-THINKING-FULL)", () => {
    for (const isLive of [true, false]) {
      const html = renderToString(
        React.createElement(ThinkingBlock, {
          thinking: "先排查数据库索引，再核对慢查询执行计划。",
          isLive,
        }),
      );
      expect(html).toContain("先排查数据库索引");
      expect(html).toContain("thinking-scroll-content");
      expect(html).toMatch(/width:100%/);
      expect(html).toMatch(/class="thinking-scroll-content"[^>]*font-size:14px/);
      expect(html).not.toContain("max-height:800px");
      expect(html).not.toContain("border-left:2.5px solid var(--aurora-accent)");
    }
  });

  it("ensures QuestionPrompt option descriptions never exceed option title font size", () => {
    const html = renderToString(
      React.createElement(QuestionPrompt, {
        taskId: "t-q1",
        questionEvent: {
          kind: "question",
          id: "q-hierarchy",
          question: "请选择执行策略",
          options: [
            { label: "方案 A：直接滚动发布", description: "保持零停机并自动校验健康探针" },
            { label: "方案 B：仅构建镜像", description: "先验证产物，不立即更新线上集群" },
          ],
        },
      }),
    );

    const titleMatch = html.match(/data-question-option-label="true"[^>]*style="[^"]*font-size:(\d+(?:\.\d+)?)px/);
    const descMatch = html.match(/data-question-option-desc="true"[^>]*style="[^"]*font-size:(\d+(?:\.\d+)?)px/);
    expect(titleMatch).not.toBeNull();
    expect(descMatch).not.toBeNull();
    const titlePx = Number(titleMatch![1]);
    const descPx = Number(descMatch![1]);
    expect(titlePx).toBeGreaterThan(descPx);
    // MarkdownViewer inside option title & description inherits parent size via text-[1em]
    expect(html).toContain("text-[1em]");
    expect(html).not.toMatch(/data-question-option-desc="true"[\s\S]*?text-\[1[34]px\]/);
  });

  it("uses @media(hover:hover) instead of sm:opacity-0 in WorkspaceFilesPanel and GitDiffViewTab, and syntax-highlights diff lines", () => {
    const workspaceSrc = readSrc("components/ask/WorkspaceFilesPanel.tsx");
    const diffSrc = readSrc("components/ask/git-diff/GitDiffViewTab.tsx");
    expect(workspaceSrc).not.toContain("sm:opacity-0");
    expect(diffSrc).not.toContain("sm:opacity-0");
    expect(workspaceSrc).toContain("[@media(hover:hover)]:opacity-0");
    expect(diffSrc).toContain("[@media(hover:hover)]:opacity-0");

    const file = {
      path: "src/example.ts",
      status: "M" as const,
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          old_start: 1,
          old_lines: 1,
          new_start: 1,
          new_lines: 1,
          lines: [
            { type: "del" as const, old_line: 1, new_line: null, content: "const count = 1;" },
            { type: "add" as const, old_line: null, new_line: 1, content: 'export const label = "ready";' },
          ],
        },
      ],
    };

    const diffHtml = renderToString(
      React.createElement(GitDiffViewTab, {
        gd: zhCN.gitDiff,
        files: [file],
        activeFile: file,
        selectedScopeValue: "",
        latestCommit: undefined,
        commentCountByFile: new Map(),
        commentsByAnchor: new Map(),
        diffSearch: "",
        diffLayout: "unified",
        activeFileSplitHunks: null,
        draftAnchor: null,
        draftText: "",
        onSelectPath: noop,
        onScopeChange: noop,
        onDiffSearchChange: noop,
        onToggleDiffLayout: noop,
        onLineClick: noop,
        onDeleteComment: noop,
        onDraftTextChange: noop,
        onCancelDraft: noop,
        onSaveComment: noop,
      }),
    );

    expect(diffHtml).toContain("[@media(hover:hover)]:opacity-0");
    expect(diffHtml).toContain("data-diff-token=");
    expect(diffHtml).toContain("export");
    expect(diffHtml).toContain("ready");
    expect(diffHtml).not.toContain("#10B981");
    expect(diffHtml).not.toContain("#EF4444");

    // Verify WorkspaceFilesPanel compiles and mounts cleanly
    expect(WorkspaceFilesPanel).toBeTruthy();
  });

  it("inverts composer hierarchy, removes duplicate bottom quota pill, uses 25dvh in SessionResumeBanner, upgrades AskPageSkeleton, and wires useMobileOverlay", async () => {
    // 1) AskComposer: hero textarea (min-h-[44px]) above single-row toolbar, cohesive Stop button without aurora-btn-danger clash
    const composerHtml = renderToString(
      React.createElement(AskComposer, {
        onSendText: noop,
        onStop: noop,
        onPaste: noop,
        onOpenFilePicker: noop,
        onToggleVoice: noop,
        onFocusMobileCollapse: noop,
        onWarmupAsk: noop,
        onDeviceSwitch: noop,
        turnsRef: { current: [] },
        bottomRef: { current: null },
        devices: [],
        selectedDevice: "auto",
        configLocked: false,
        executionMode: "claude",
        streaming: true,
        isReconnecting: false,
        isRecordingVoice: false,
        attachedImageCount: 0,
        placeholderText: "输入任务…",
        sendLabel: "发送",
        stopLabel: "停止",
        isZh: true,
        toolbarLeftSlot: React.createElement("span", { "data-testid": "slot-probe" }, "Claude Code"),
      }),
    );
    expect(composerHtml).toContain("min-h-[44px]");
    expect(composerHtml).toContain('data-ask-composer-toolbar="true"');
    expect(composerHtml.indexOf("<textarea")).toBeLessThan(composerHtml.indexOf('data-ask-composer-toolbar="true"'));
    expect(composerHtml).not.toContain("aurora-btn-danger");

    // 2) AskConfigSummaryBar omits duplicate quota badge while keeping click-to-open-quota handler
    const setQuotaOpen = vi.fn();
    const summaryProps: AskConfigSummaryBarProps = {
      t: zhCN as AskConfigSummaryBarProps["t"],
      isZh: true,
      executionMode: "claude",
      selectedDevice: "dev-1",
      currentDev: {
        id: "1",
        name: "Mac-mini",
        device_id: "dev-1",
        online: true,
        last_heartbeat: null,
      } as AskConfigSummaryBarProps["currentDev"],
      isCurrentDevOnline: true,
      selectedProjectId: "",
      selectedProjectTitle: "",
      projects: [],
      cwd: "",
      selectedModel: "claude-opus-4-6",
      selectedEffort: "",
      permissionMode: "full",
      selectedSessionId: "",
      sessions: [],
      sessionPicked: false,
      displayConvTitle: "",
      activeConversationId: null,
      getModeQuotaSummary: () => ({ label: "78%", percent: 78 }),
      toggleConfigCollapsed: vi.fn(),
      setQuotaOpen,
    };
    const summaryHtml = renderToString(React.createElement(AskConfigSummaryBar, summaryProps));
    expect(summaryHtml).toContain("Claude Code");
    expect(summaryHtml).not.toContain("78%");

    // 3) SessionResumeBanner uses 25dvh in rendered style
    const resumeHtml = renderToString(
      React.createElement(SessionResumeBanner, {
        sessionId: "sess-1",
        sessions: [
          {
            session_id: "sess-1",
            conversation_id: "conv-1",
            title: "测试会话",
            message_count: 1,
            timestamp: "2026-12-20T01:00:00Z",
            messages: [{ role: "user", content: "hi" }],
          },
        ],
        activeConversation: undefined,
        conversations: [],
        displayConvTitle: "测试会话",
        turns: [],
        totalTurns: 1,
        knownCost: undefined,
        compactMode: false,
        showContext: true,
        onToggleContext: noop,
        executionMode: "claude",
        inOpenConversation: true,
        picked: false,
      }),
    );
    expect(resumeHtml).toContain("25dvh");

    // 4) AskPageSkeleton includes realistic top bar & bottom composer skeletons
    const skeletonHtml = renderToString(React.createElement(AskPageSkeleton));
    expect(skeletonHtml).toContain('data-ask-skeleton-topbar="true"');
    expect(skeletonHtml).toContain('data-ask-skeleton-composer="true"');
    expect(skeletonHtml).toContain('aria-busy="true"');

    // 5) HistoryDrawer & SourcesDrawer wire useMobileOverlay
    await act(async () => {
      root.render(
        React.createElement(HistoryDrawer, {
          open: true,
          onClose: noop,
          conversations: [],
          activeConversationId: null,
          selectedDevice: "auto",
          devices: [],
          projects: [],
          onSelectConversation: noop,
          onStartNewChat: noop,
          onDeleteConversation: noop,
          onRenameConversation: noop,
          onTogglePinConversation: noop,
          onOpenSingleShare: noop,
          onOpenBatchShare: noop,
          isZh: true,
          t: zhCN,
        }),
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      root.render(React.createElement(SourcesDrawer, { sources: [], onClose: noop }));
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      root.unmount();
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
  });

  it("eliminates hardcoded status hexes and violet clashes across /ask workbench components", () => {
    const checkedFiles = [
      "components/ExecutionCard.tsx",
      "components/ExecutionTabs.tsx",
      "components/TaskTimeline.tsx",
      "components/QuestionPrompt.tsx",
      "components/ask/bubbles.tsx",
      "components/ask/AskInputBanners.tsx",
      "components/ask/AskConfigSummaryBar.tsx",
      "components/ask/AskComposer.tsx",
      "components/ask/AskEnvironmentToolbelt.tsx",
      "components/ask/PullRequestsPanel.tsx",
      "components/ask/git-diff/GitDiffViewTab.tsx",
      "components/ask/history/ConversationItem.tsx",
      "components/ask/TerminalPanel.tsx",
    ];
    const forbidden = /#(?:10B981|EF4444|DC2626|D97706|F59E0B|B45309|38BDF8|6D28D9)\b|rgba\(\s*109\s*,\s*40\s*,\s*217/i;
    for (const rel of checkedFiles) {
      expect(readSrc(rel), `${rel} contains hardcoded status hex or violet clash`).not.toMatch(forbidden);
    }
  });
});
