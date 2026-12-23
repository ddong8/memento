// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueuedFollowUpsTray } from "../src/components/ask/AskInputBanners";
import { AssistantBubble } from "../src/components/ask/bubbles";
import {
  deliveredFollowUpEntries,
  isRedundantMediaFollowUpText,
  splitReplyWithFollowUps,
  type FollowUp,
} from "../src/lib/ask/followups";
import type { ChatAttachment, Turn } from "../src/lib/ask/turns";
import zhCN from "../src/lib/i18n/zh-CN";

vi.mock("next/dynamic", () => ({
  default: () =>
    function MockImageViewerModal(props: { isOpen?: boolean; images?: string[]; initialIndex?: number; onClose?: () => void }) {
      if (!props.isOpen) return null;
      return createElement("div", {
        "data-testid": "mock-image-viewer",
        "data-count": String(props.images?.length ?? 0),
        "data-index": String(props.initialIndex ?? 0),
      });
    },
}));

const noop = () => {};

const SAMPLE_ATT: ChatAttachment = {
  id: "att-fu-1",
  name: "报错堆栈.log",
  mime: "text/plain",
  size: 2048,
  kind: "text",
  url: "/api/media/file/files/u/u1/ab/att-fu-1.log?exp=9999999999&sig=ok",
};

describe("mid-run follow-up images & attachments display", () => {
  const containers: HTMLElement[] = [];

  afterEach(() => {
    while (containers.length) {
      containers.pop()?.remove();
    }
  });

  function mount(node: React.ReactElement) {
    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);
    const root = createRoot(el);
    act(() => {
      root.render(node);
    });
    return {
      el,
      unmount: () => {
        act(() => {
          root.unmount();
        });
      },
    };
  }

  it("preserves images and attachments in deliveredFollowUpEntries & splitReplyWithFollowUps and backfills optimistic media onto text-only steer events", () => {
    const turn: Turn = {
      role: "assistant",
      content: [
        "开始读取文献。",
        "[输入] 这个文献读取的中间过程能不能不要输出到对话中吗",
        "好的，我把中间过程收进步骤面板。",
      ].join("\n"),
      toolCalls: [
        {
          id: "tc-1",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "task-1",
            status: "running",
            events: [
              // Simulates a live steer event arriving from a legacy daemon before server enrichment
              {
                kind: "steer",
                status: "sent",
                text: "这个文献读取的中间过程能不能不要输出到对话中吗",
                at: "2026-12-23T07:18:55Z",
              },
            ],
          },
        },
      ],
    };

    const optimistic: FollowUp[] = [
      {
        id: "fu-1",
        text: "这个文献读取的中间过程能不能不要输出到对话中吗",
        at: Date.parse("2026-12-23T07:18:55Z"),
        images: ["/api/media/image/images/aa/screenshot.png?exp=999&sig=abc"],
        attachments: [SAMPLE_ATT],
        status: "sent",
      },
    ];

    const entries = deliveredFollowUpEntries(turn, optimistic);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      text: "这个文献读取的中间过程能不能不要输出到对话中吗",
      at: "2026-12-23T07:18:55Z",
      role: "followup",
      images: ["/api/media/image/images/aa/screenshot.png?exp=999&sig=abc"],
      attachments: [SAMPLE_ATT],
    });

    const { segments, trailingFollowUps } = splitReplyWithFollowUps(turn.content, entries);
    expect(trailingFollowUps).toEqual([]);
    const fuSeg = segments.find((s) => s.kind === "followup");
    expect(fuSeg).toEqual({
      kind: "followup",
      text: "这个文献读取的中间过程能不能不要输出到对话中吗",
      at: "2026-12-23T07:18:55Z",
      role: "followup",
      images: ["/api/media/image/images/aa/screenshot.png?exp=999&sig=abc"],
      attachments: [SAMPLE_ATT],
    });

    expect(isRedundantMediaFollowUpText("[图片]", ["/api/media/image/a.png"])).toBe(true);
    expect(isRedundantMediaFollowUpText("看下截图", ["/api/media/image/a.png"])).toBe(false);
    expect(isRedundantMediaFollowUpText("[图片]", [])).toBe(false);
  });

  it("renders follow-up images and attachment cards in FollowUpBubble and opens ImageViewerModal on click", () => {
    const imgUrl = "/api/media/image/images/aa/follow1.png?exp=999&sig=abc";
    const turn: Turn = {
      role: "assistant",
      content: "正在分析你的项目。\n[输入] 看下截图和日志\n收到，已经看到报错。",
      toolCalls: [
        {
          id: "tc-1",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "task-2",
            status: "succeeded",
            events: [
              {
                kind: "steer",
                status: "sent",
                text: "看下截图和日志",
                at: "2026-12-23T07:18:55Z",
                images: [imgUrl],
                attachments: [SAMPLE_ATT],
              },
            ],
          },
        },
      ],
    };

    const { el, unmount } = mount(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: false,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );

    const bubble = el.querySelector('[data-followup-bubble="followup"]');
    expect(bubble).not.toBeNull();
    const img = bubble!.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe(imgUrl);
    expect(bubble!.textContent).toContain("看下截图和日志");
    expect(bubble!.textContent).toContain("报错堆栈.log");

    // Clicking the follow-up image opens the fullscreen image viewer modal
    expect(el.querySelector('[data-testid="mock-image-viewer"]')).toBeNull();
    act(() => {
      img!.parentElement!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const modal = el.querySelector('[data-testid="mock-image-viewer"]');
    expect(modal).not.toBeNull();
    expect(modal!.getAttribute("data-count")).toBe("1");

    unmount();
  });

  it("hides redundant [图片] placeholder for pure-image optimistic follow-ups and renders thumbnails in queued banner", () => {
    const pureImg = "data:image/png;base64,PUREIMG";
    const turn: Turn = {
      role: "assistant",
      content: "正在执行检查。",
      toolCalls: [],
    };
    const pending: FollowUp[] = [
      {
        id: "fu-pure-img",
        text: "[图片]",
        at: Date.parse("2026-12-23T07:20:00Z"),
        images: [pureImg],
        status: "sent",
      },
    ];

    const { el, unmount } = mount(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: true,
        pendingFollowUps: pending,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );

    const bubble = el.querySelector('[data-followup-bubble="followup"]');
    expect(bubble).not.toBeNull();
    const img = bubble!.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe(pureImg);
    expect(bubble!.textContent).not.toContain("[图片]");
    expect(bubble!.textContent).toContain("追问 · 等待回应");
    unmount();

    // Queued banner shows thumbnail preview too
    const queuedItems: FollowUp[] = [
      {
        id: "fu-q1",
        text: "[图片]",
        at: 1000,
        images: [pureImg],
        status: "queued",
      },
    ];
    const banner = mount(
      createElement(QueuedFollowUpsTray, {
        items: queuedItems,
        onRemove: noop,
        isZh: true,
      }),
    );
    const thumb = banner.el.querySelector("img");
    expect(thumb).not.toBeNull();
    expect(thumb!.getAttribute("src")).toBe(pureImg);
    expect(banner.el.textContent).toContain("1 张图片");
    banner.unmount();
  });

  it("renders images and attachments inside LegacyFollowUpsCard for multiple unanchored follow-ups", () => {
    const turn: Turn = {
      role: "assistant",
      content: "历史汇总回复。",
      toolCalls: [
        {
          id: "tc-legacy",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "task-legacy",
            status: "succeeded",
            events: [
              {
                kind: "steer",
                status: "sent",
                text: "第一条带图追问",
                at: "2026-12-23T07:10:00Z",
                images: ["/api/media/image/images/aa/legacy1.png?exp=999&sig=s1"],
              },
              {
                kind: "steer",
                status: "sent",
                text: "第二条带附件追问",
                at: "2026-12-23T07:11:00Z",
                attachments: [SAMPLE_ATT],
              },
            ],
          },
        },
      ],
    };

    const { el, unmount } = mount(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: false,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );

    const card = el.querySelector('[data-legacy-followups="true"]');
    expect(card).not.toBeNull();
    expect(card!.querySelector("img")?.getAttribute("src")).toBe("/api/media/image/images/aa/legacy1.png?exp=999&sig=s1");
    expect(card!.textContent).toContain("报错堆栈.log");
    unmount();
  });
});
