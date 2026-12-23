// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuthFetch, mockQueueAskFollowUp, mockWithdrawAskFollowUp } = vi.hoisted(() => ({
  mockAuthFetch: vi.fn(),
  mockQueueAskFollowUp: vi.fn(),
  mockWithdrawAskFollowUp: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
  getApiBase: () => "http://localhost:8001",
  api: {
    queueAskFollowUp: (...args: unknown[]) => mockQueueAskFollowUp(...args),
    withdrawAskFollowUp: (...args: unknown[]) => mockWithdrawAskFollowUp(...args),
  },
}));

import { AskComposer } from "../src/components/ask/AskComposer";
import {
  BackgroundTasksBanner,
  formatBackgroundTaskSummary,
  type BackgroundTaskItem,
} from "../src/components/ask/AskInputBanners";
import { useAskFollowUpQueue } from "../src/hooks/ask/useAskFollowUpQueue";
import {
  deliveredFollowUpEntries,
  nextMessage,
  requeue,
  type FollowUp,
} from "../src/lib/ask/followups";
import type { ChatAttachment, Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const runningAgentTurns: Turn[] = [
  { role: "user", content: "请排查一下页面样式" },
  {
    role: "assistant",
    content: "正在检查…",
    toolCalls: [
      {
        id: "call-1",
        name: "run_on_device",
        args: { action: "agent", binary: "antigravity" },
        result: { task_id: "task-42", status: "running", action: "agent" },
      },
    ],
  },
];

const sampleAttachment: ChatAttachment = {
  id: "att-1",
  name: "error-trace.log",
  mime: "text/plain",
  size: 2048,
  kind: "text",
  url: "/api/media/file/error-trace.log",
};

describe("v1.0.242 background tasks dock & media mid-run follow-up", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockQueueAskFollowUp.mockReset().mockResolvedValue({ queued: true });
    mockWithdrawAskFollowUp.mockReset().mockResolvedValue({ removed: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  it("places BackgroundTasksBanner inside ask-content-column directly above AskDragDropSurface and removes duplicate from AskFooterBanners", () => {
    const pageSrc = readSrc("app/ask/page.tsx");
    const colIdx = pageSrc.indexOf('<div className="ask-content-column min-w-0 box-border">');
    const bannerIdx = pageSrc.indexOf("<BackgroundTasksBanner", colIdx);
    const surfaceIdx = pageSrc.indexOf("<AskDragDropSurface", colIdx);

    expect(colIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeGreaterThan(colIdx);
    expect(surfaceIdx).toBeGreaterThan(bannerIdx);

    const footerBannersSrc = readSrc("components/ask/AskFooterBanners.tsx");
    expect(footerBannersSrc).not.toContain("<BackgroundTasksBanner");
    expect(footerBannersSrc).toContain("backgroundTasks?:");
  });

  it("formats timer, cron, prefixed command, and long background task descriptions cleanly", () => {
    const longPrompt =
      "Check whether the remote benchmark job finished, inspect stderr logs for CUDA OOM, and summarize final top-1 accuracy across all shards.";
    expect(
      formatBackgroundTaskSummary(
        { id: "bg-1", description: `Timer: 7m 40s, Prompt: ${longPrompt}` },
        true,
      ),
    ).toEqual({
      title: "定时任务 (7m 40s)",
      detail: longPrompt,
    });

    expect(
      formatBackgroundTaskSummary(
        { id: "bg-1", description: `Timer: 7m 40s, Prompt: ${longPrompt}` },
        false,
      ),
    ).toEqual({
      title: "Timer (7m 40s)",
      detail: longPrompt,
    });

    expect(
      formatBackgroundTaskSummary(
        { id: "bg-2", description: "Cron: 0,30 * * * *, Prompt: 巡检集群节点健康状态" },
        true,
      ),
    ).toEqual({
      title: "周期任务 (0,30 * * * *)",
      detail: "巡检集群节点健康状态",
    });

    expect(
      formatBackgroundTaskSummary(
        { id: "bg-3", description: "Command: pnpm --filter web test" },
        true,
      ),
    ).toEqual({
      title: "pnpm --filter web test",
      detail: "Command: pnpm --filter web test",
    });

    const longDesc =
      "运行全量跨端构建回归验证并收集全部 7 个工作区子包的覆盖率与性能基准指标报告用于最终上线前质量门禁核验";
    const truncated = formatBackgroundTaskSummary({ id: "bg-4", description: longDesc }, true);
    expect(truncated.title.length).toBeLessThanOrEqual(42);
    expect(truncated.title.endsWith("…")).toBe(true);
    expect(truncated.detail).toBe(longDesc);

    expect(formatBackgroundTaskSummary({ id: "bg-5", description: "构建镜像" }, true)).toEqual({
      title: "构建镜像",
    });
  });

  it("renders BackgroundTasksBanner collapsed without leaking raw Prompt noise, shows follow-up hint, and expands full details on click", async () => {
    const secretInternalPrompt =
      "INTERNAL_POLL_PROMPT_DO_NOT_LEAK_WHEN_COLLAPSED: wait for worker-1 and worker-2 to finish all shards then synthesize";
    const tasks: BackgroundTaskItem[] = [
      { id: "t-timer", description: `Timer: 7m 40s, Prompt: ${secretInternalPrompt}` },
      { id: "t-cmd", description: "Command: npm run build --workspace=apps/web" },
    ];

    await act(async () => {
      root!.render(
        <BackgroundTasksBanner streaming={true} backgroundTasks={tasks} isZh={true} />,
      );
    });

    const bar = host.querySelector('[data-background-tasks-bar="true"]');
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("等待 2 个后台任务");
    expect(bar!.textContent).toContain("定时任务 (7m 40s)");
    expect(bar!.textContent).toContain("+1");
    expect(bar!.textContent).toContain("可直接追问 · 点停止一起结束");
    // Raw internal prompt must not leak while collapsed
    expect(bar!.textContent).not.toContain("Prompt:");
    expect(bar!.textContent).not.toContain(secretInternalPrompt);
    expect(host.querySelector('[data-background-tasks-details="true"]')).toBeNull();

    const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    expect(expandBtn).not.toBeNull();

    await act(async () => {
      expandBtn!.click();
    });

    const details = host.querySelector('[data-background-tasks-details="true"]');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain(secretInternalPrompt);
    expect(details!.textContent).toContain("Command: npm run build --workspace=apps/web");
    expect(host.querySelector('button[aria-expanded="true"]')).not.toBeNull();

    // Collapse again hides details
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!.click();
    });
    expect(host.querySelector('[data-background-tasks-details="true"]')).toBeNull();
  });

  it("renders refined streaming placeholder and readable follow-up button states in AskComposer", async () => {
    const noop = () => {};
    await act(async () => {
      root!.render(
        <AskComposer
          onSendText={noop}
          onStop={noop}
          onPaste={noop}
          onOpenFilePicker={noop}
          onToggleVoice={noop}
          onFocusMobileCollapse={noop}
          onWarmupAsk={noop}
          onDeviceSwitch={noop}
          turnsRef={{ current: [] }}
          bottomRef={{ current: null }}
          devices={[]}
          selectedDevice="auto"
          configLocked={false}
          executionMode="antigravity"
          streaming={true}
          isReconnecting={false}
          isRecordingVoice={false}
          attachedImageCount={0}
          placeholderText="默认提示"
          sendLabel="发送"
          stopLabel="停止"
          isZh={true}
        />,
      );
    });

    const textarea = host.querySelector("textarea");
    expect(textarea?.getAttribute("placeholder")).toBe("随时输入追问（支持文字或截图），实时送达…");

    const followBtnEmpty = host.querySelector<HTMLButtonElement>('button[aria-label="追问"]');
    expect(followBtnEmpty).not.toBeNull();
    expect(followBtnEmpty!.disabled).toBe(true);
    expect(followBtnEmpty!.className).toContain("border-[var(--aurora-border)]");
    expect(followBtnEmpty!.className).toContain("bg-[var(--aurora-surface-mute)]");
    expect(followBtnEmpty!.className).toContain("text-[var(--aurora-fg3)]");
    expect(followBtnEmpty!.className).toContain("opacity-85");

    // Re-render with an attached screenshot -> button becomes enabled & highlighted
    await act(async () => {
      root!.render(
        <AskComposer
          onSendText={noop}
          onStop={noop}
          onPaste={noop}
          onOpenFilePicker={noop}
          onToggleVoice={noop}
          onFocusMobileCollapse={noop}
          onWarmupAsk={noop}
          onDeviceSwitch={noop}
          turnsRef={{ current: [] }}
          bottomRef={{ current: null }}
          devices={[]}
          selectedDevice="auto"
          configLocked={false}
          executionMode="antigravity"
          streaming={true}
          isReconnecting={false}
          isRecordingVoice={false}
          attachedImageCount={1}
          placeholderText="默认提示"
          sendLabel="发送"
          stopLabel="停止"
          isZh={true}
        />,
      );
    });

    const followBtnWithImage = host.querySelector<HTMLButtonElement>('button[aria-label="追问"]');
    expect(followBtnWithImage!.disabled).toBe(false);
    expect(followBtnWithImage!.className).toContain("bg-[var(--aurora-send-bg)]");
    expect(followBtnWithImage!.className).toContain("text-[var(--aurora-send-fg)]");
  });

  it("steers image/attachment follow-ups directly to /api/tasks/:id/input and gracefully falls back to queued without losing media on { ok: false }", async () => {
    let latestState: ReturnType<typeof useAskFollowUpQueue> | null = null;

    function Harness({ turns }: { turns: Turn[] }) {
      const convIdRef = useRef<string | null>("conv-1");
      const turnsRef = useRef<Turn[]>(turns);
      useEffect(() => {
        turnsRef.current = turns;
      }, [turns]);
      const state = useAskFollowUpQueue({ activeConversationIdRef: convIdRef, turnsRef });
      latestState = state;
      return null;
    }

    await act(async () => {
      root!.render(<Harness turns={runningAgentTurns} />);
    });

    // Case 1: Image + attachment with text, server returns { ok: true } -> marked as sent
    mockAuthFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const img1 = "data:image/png;base64,AAA1";
    await act(async () => {
      latestState!.dispatchFollowUp("看下这张报错截图", [img1], [sampleAttachment]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(mockAuthFetch.mock.calls[0]![0]).toBe("http://localhost:8001/api/tasks/task-42/input");
    const req1Body = JSON.parse(String((mockAuthFetch.mock.calls[0]![1] as RequestInit).body));
    expect(req1Body).toEqual({
      input: "看下这张报错截图",
      images: [img1],
      attachments: [sampleAttachment],
    });
    expect(latestState!.followUps[0]?.status).toBe("sent");
    expect(latestState!.sentFollowUpTexts).toEqual(["看下这张报错截图"]);
    expect(latestState!.waitingFollowUps).toEqual([]);

    // Case 2: Pure image (empty text), server returns { ok: true } -> readable placeholder shown in sentFollowUpTexts
    mockAuthFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const img2 = "data:image/png;base64,BBB2";
    await act(async () => {
      latestState!.dispatchFollowUp("", [img2], []);
      await Promise.resolve();
      await Promise.resolve();
    });

    const req2Body = JSON.parse(String((mockAuthFetch.mock.calls[1]![1] as RequestInit).body));
    expect(req2Body).toEqual({ input: "", images: [img2] });
    expect(latestState!.followUps[1]?.status).toBe("sent");
    expect(latestState!.followUps[1]?.text).toBe("[图片]");
    expect(latestState!.sentFollowUpTexts).toEqual(["看下这张报错截图", "[图片]"]);

    // Case 3: Old daemon / server rejects media steer with { ok: false } -> falls back to queued with images & attachments intact
    mockAuthFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, queued: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const img3 = "data:image/png;base64,CCC3";
    await act(async () => {
      latestState!.dispatchFollowUp("", [img2, img3], [sampleAttachment]);
      await Promise.resolve();
      await Promise.resolve();
    });

    const fallbackItem = latestState!.followUps[2]!;
    expect(fallbackItem.status).toBe("queued");
    expect(fallbackItem.held).toBe(false);
    expect(fallbackItem.text).toBe("[图片 ×2] [附件: error-trace.log]");
    expect(fallbackItem.images).toEqual([img2, img3]);
    expect(fallbackItem.attachments).toEqual([sampleAttachment]);
    expect(latestState!.waitingFollowUps).toHaveLength(1);

    // Flushed nextMessage preserves all fallback media
    const next = nextMessage(latestState!.followUps, []);
    expect(next.images).toEqual([img2, img3]);
    expect(next.attachments).toEqual([sampleAttachment]);
    expect(next.text).toBe("[图片 ×2] [附件: error-trace.log]");
  });

  it("keeps pure-media follow-ups intact across nextMessage, requeue, and deliveredFollowUpEntries", () => {
    const pureImageQueued: FollowUp[] = [
      {
        id: "fu-img",
        text: "",
        at: 1000,
        images: ["data:image/png;base64,ONLY_IMG"],
        attachments: [sampleAttachment],
        status: "queued",
      },
    ];
    expect(nextMessage(pureImageQueued, [])).toEqual({
      text: "",
      images: ["data:image/png;base64,ONLY_IMG"],
      attachments: [sampleAttachment],
    });

    // requeue matches displayText AND retains images/attachments even when marked held
    const sentMedia: FollowUp[] = [
      {
        id: "fu-sent-img",
        text: "[图片]",
        at: 2000,
        images: ["data:image/png;base64,SENT_IMG"],
        attachments: [sampleAttachment],
        status: "sent",
      },
    ];
    const requeued = requeue(sentMedia, "[图片]");
    expect(requeued[0]?.status).toBe("queued");
    expect(requeued[0]?.held).toBe(true);
    expect(requeued[0]?.images).toEqual(["data:image/png;base64,SENT_IMG"]);
    // Server's HeldFollowUp has only text; nextMessage still retains the local queued images & attachments
    expect(nextMessage(requeued, [{ text: "[图片]", at: 2 }])).toEqual({
      text: "[图片]",
      images: ["data:image/png;base64,SENT_IMG"],
      attachments: [sampleAttachment],
    });

    // deliveredFollowUpEntries synthesizes placeholder when a steer event has media without text
    const turnWithMediaSteer = {
      role: "assistant",
      content: "收到截图。",
      toolCalls: [
        {
          id: "tc-1",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "t-1",
            status: "succeeded",
            events: [
              {
                kind: "steer",
                status: "sent",
                text: "",
                images: ["data:image/png;base64,IMG"],
                at: "2026-12-22T10:00:00Z",
              },
            ],
          },
        },
      ],
    } as unknown as Turn;
    // deliveredFollowUpEntries synthesizes placeholder AND preserves images when a steer event has media without text
    expect(deliveredFollowUpEntries(turnWithMediaSteer, ["[图片]"])).toEqual([
      {
        text: "[图片]",
        at: "2026-12-22T10:00:00Z",
        role: "followup",
        images: ["data:image/png;base64,IMG"],
      },
    ]);
  });
});
