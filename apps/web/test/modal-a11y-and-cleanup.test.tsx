// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WeChatPublishModal } from "../src/components/viewers/WeChatPublishModal";
import { SourcesDrawer } from "../src/components/ask/SourcesDrawer";
import { useLandscapeFullscreen } from "../src/hooks/useLandscapeFullscreen";
import { stripTransientStatusPrefix } from "../src/lib/text-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { preloadAvatarModelSpy } = vi.hoisted(() => ({
  preloadAvatarModelSpy: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/persona/DigitalTwinAvatar3D", () => ({
  preloadAvatarModel: (...args: unknown[]) => preloadAvatarModelSpy(...args),
}));

vi.mock("@/lib/i18n", () => ({
  useI18n: () => ({
    locale: "zh-CN",
    t: {
      ask: { sources: "参考来源" },
      share: { title: "分享", targetTimeline: "时间线", targetDaily: "日报", targetConversation: "对话分享", targetMemory: "记忆" },
    },
  }),
}));

import CognitiveCompass from "../src/components/memory/CognitiveCompass";

describe("Modal a11y, Blob URL cleanup, landscape hook, and bundle isolation guards", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    preloadAvatarModelSpy.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it("WeChatPublishModal revokes replaced/unmounted cover Blob URLs, has dialog semantics, and closes on Escape", async () => {
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createMock = vi.fn(() => `blob:cover-${++seq}`);
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, thumb_media_id: `media_${seq}` }),
    })) as unknown as typeof fetch;

    const onClose = vi.fn();
    try {
      await act(async () => {
        root.render(
          <WeChatPublishModal
            isOpen={true}
            onClose={onClose}
            markdown="# 标题\n\n测试正文内容"
            pluginConfig={{ api_base_url: "https://wx.example.com" }}
          />,
        );
      });

      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute("aria-modal")).toBe("true");

      const fileInput = document.body.querySelector('input[type="file"]') as HTMLInputElement;
      const fireUpload = async (name: string) => {
        const file = new File(["img"], name, { type: "image/png" });
        Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
        await act(async () => {
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
          await Promise.resolve();
        });
      };

      await fireUpload("cover1.png");
      expect(createMock).toHaveBeenCalledTimes(1);
      await fireUpload("cover2.png");
      expect(createMock).toHaveBeenCalledTimes(2);
      expect(revokeMock).toHaveBeenCalledWith("blob:cover-1");

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
      expect(revokeMock).toHaveBeenCalledWith("blob:cover-2");
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.fetch = origFetch;
    }
  });

  it("SourcesDrawer exposes dialog ARIA attributes and closes on Escape", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<SourcesDrawer sources={[]} onClose={onClose} />);
    });
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("useLandscapeFullscreen locks orientation on toggle and unlocks on unmount", async () => {
    const lock = vi.fn(async () => {});
    const unlock = vi.fn();
    Object.defineProperty(screen, "orientation", {
      configurable: true,
      value: { lock, unlock },
    });

    function Harness() {
      const { isLandscape, toggleLandscape, landscapeStyle } = useLandscapeFullscreen({ zIndex: 12345, haptic: false });
      return (
        <div data-testid="stage" data-landscape={String(isLandscape)} style={landscapeStyle}>
          <button type="button" data-testid="toggle-landscape" onClick={toggleLandscape}>
            toggle
          </button>
        </div>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });
    const stage = host.querySelector('[data-testid="stage"]') as HTMLDivElement;
    const btn = host.querySelector('[data-testid="toggle-landscape"]') as HTMLButtonElement;
    expect(stage.dataset.landscape).toBe("false");
    expect(stage.style.transform).toBe("");

    await act(async () => {
      btn.click();
    });
    expect(stage.dataset.landscape).toBe("true");
    expect(stage.style.transform).toContain("rotate(90deg)");
    expect(stage.style.zIndex).toBe("12345");
    expect(lock).toHaveBeenCalledWith("landscape");

    await act(async () => {
      root.unmount();
    });
    expect(unlock).toHaveBeenCalled();
  });

  it("keeps heavy viewers and drawers out of lightweight utility / topbar / turns import graphs", async () => {
    expect(stripTransientStatusPrefix("⏳ [模型思考推理中] 真正回答")).toBe("真正回答");

    // Runtime import-graph isolation: poison each forbidden heavy module independently
    const poison = (name: string) => () => {
      throw new Error(`Forbidden eager import of heavy module: ${name}`);
    };

    // 1) turns.ts must not eagerly import MarkdownViewer
    vi.resetModules();
    vi.doMock("@/components/viewers/MarkdownViewer", poison("MarkdownViewer"));
    try {
      const turnsMod = await import("@/lib/ask/turns");
      expect(typeof turnsMod.stripHallucinatedSystemMessages).toBe("function");
    } finally {
      vi.doUnmock("@/components/viewers/MarkdownViewer");
    }

    // 2) AskTopBar.tsx must not eagerly import HistoryDrawer
    vi.resetModules();
    vi.doMock("@/components/ask/HistoryDrawer", poison("HistoryDrawer"));
    try {
      const topBarMod = await import("@/components/ask/AskTopBar");
      expect(topBarMod.AskTopBar).toBeTruthy();
    } finally {
      vi.doUnmock("@/components/ask/HistoryDrawer");
    }

    // 3) TaskTimeline, MediaInspectorContext, ImageViewerModal, and OfficePreview must not eagerly import MediaPreview
    vi.resetModules();
    vi.doMock("@/components/viewers/MediaPreview", poison("MediaPreview"));
    try {
      const timelineMod = await import("@/components/TaskTimeline");
      expect(timelineMod.default).toBeTruthy();
      const inspectorCtxMod = await import("@/components/viewers/MediaInspectorContext");
      expect(typeof inspectorCtxMod.MediaInspectorProvider).toBe("function");
      const imageViewerMod = await import("@/components/viewers/ImageViewerModal");
      expect(typeof imageViewerMod.ImageViewerModal).toBe("function");
      const officePreviewMod = await import("@/components/viewers/OfficePreview");
      expect(typeof officePreviewMod.OfficePreview).toBe("function");
    } finally {
      vi.doUnmock("@/components/viewers/MediaPreview");
    }

    // CognitiveCompass never preloads legacy "male" GLB avatar model on persona hover
    await act(async () => {
      root.render(<CognitiveCompass currentTab="memory" avatarGender="male" />);
    });
    const personaLink = host.querySelector<HTMLAnchorElement>('a[href="/memory/persona"]');
    expect(personaLink).not.toBeNull();
    await act(async () => {
      personaLink!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(preloadAvatarModelSpy).not.toHaveBeenCalledWith("male");
  });
});
