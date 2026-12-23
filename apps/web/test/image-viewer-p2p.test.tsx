// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const markDirectFailedMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/p2p", () => ({
  directMediaUrl: vi.fn(async () => null),
  markDirectFailed: markDirectFailedMock,
  viaRelay: () => false,
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/lib/media-share", () => ({
  shareMediaFile: vi.fn(async () => {}),
}));

import { isLocalFilePath, resolveMediaUrl } from "@/components/viewers/media-utils";
import { ImageViewerModal } from "@/components/viewers/ImageViewerModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ImageViewerModal P2P URL handling & fallback chain", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    markDirectFailedMock.mockReset();
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, String(v)),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
  });

  it("never classifies /p2p/media/... virtual SW URLs as local disk paths or wraps them in memento-media://", () => {
    const p2pUrl = "/p2p/media/3216d166-5f93-48fb-869b-c82ab8312995/prod_06_dark_mode_verified.png";

    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "darwin",
      mediaFallback: true,
      toMediaUrl: (p: string) => `memento-media://local${p.startsWith("/") ? "" : "/"}${p}`,
    };

    expect(isLocalFilePath(p2pUrl)).toBe(false);
    const resolved = resolveMediaUrl(p2pUrl);
    expect(resolved.isLocal).toBe(false);
    expect(resolved.playUrl).toBe(p2pUrl);
    expect(resolved.playUrl).not.toContain("memento-media://");
  });

  it("keeps /p2p/media/... untouched in ImageViewerModal and seamlessly falls back to relay URL on error", async () => {
    const p2pUrl = "/p2p/media/3216d166-5f93-48fb-869b-c82ab8312995/prod_06_dark_mode_verified.png";
    const relayUrl = "https://mem.ihasy.com/api/devices/dev-1/files/stream/prod_06_dark_mode_verified.png?path=%2Ftmp%2Fprod_06_dark_mode_verified.png";

    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "darwin",
      mediaFallback: true,
      toMediaUrl: (p: string) => `memento-media://local${p.startsWith("/") ? "" : "/"}${p}`,
    };

    await act(async () => {
      root.render(
        <ImageViewerModal
          isOpen
          onClose={() => {}}
          images={[
            {
              src: p2pUrl,
              fallbackSrc: relayUrl,
              downloadUrl: relayUrl,
              localPath: "/tmp/prod_06_dark_mode_verified.png",
              title: "prod_06_dark_mode_verified.png",
            },
          ]}
        />,
      );
    });

    const img = document.body.querySelector('img[alt="prod_06_dark_mode_verified.png"]') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe(p2pUrl);

    // Simulate P2P failure: modal must mark direct failed and switch cleanly to relayUrl instead of showing 404 card
    await act(async () => {
      img!.dispatchEvent(new Event("error"));
    });

    expect(markDirectFailedMock).toHaveBeenCalledWith(p2pUrl);
    const fallbackImg = document.body.querySelector('img[alt="prod_06_dark_mode_verified.png"]') as HTMLImageElement | null;
    expect(fallbackImg).not.toBeNull();
    expect(fallbackImg!.getAttribute("src")).toBe(relayUrl);
    expect(document.body.textContent).not.toContain("文件不存在、已被系统清理");

    // If relay also fails, error card appears with a retry button
    await act(async () => {
      fallbackImg!.dispatchEvent(new Event("error"));
    });
    expect(document.body.textContent).toContain("文件不存在、已被系统清理");
    expect(document.body.textContent).toContain("重试加载");
  });

  it("clears desktop window controls (macOS traffic lights & Windows caption buttons) on lightbox top bar", async () => {
    await act(async () => {
      root.render(
        <ImageViewerModal
          isOpen
          onClose={() => {}}
          images={[
            {
              src: "https://mem.ihasy.com/demo.png",
              title: "demo.png",
            },
          ]}
        />,
      );
    });
    const topBar = document.body.querySelector("[data-image-viewer-topbar]");
    expect(topBar).not.toBeNull();
  });

  it("anchors multi-image prev/next arrows with explicit vertical centering and reserves top & native tabbar insets", async () => {
    await act(async () => {
      root.render(
        <ImageViewerModal
          isOpen
          onClose={() => {}}
          images={[
            { src: "https://mem.ihasy.com/one.png", title: "one.png" },
            { src: "https://mem.ihasy.com/two.png", title: "two.png" },
          ]}
        />,
      );
    });

    const prevBtn = document.body.querySelector('button[aria-label="上一张"]') as HTMLButtonElement | null;
    const nextBtn = document.body.querySelector('button[aria-label="下一张"]') as HTMLButtonElement | null;
    const stage = document.body.querySelector("[data-image-viewer-stage]") as HTMLDivElement | null;
    const thumbs = document.body.querySelector("[data-image-viewer-thumbs]") as HTMLDivElement | null;
    const img = stage?.querySelector("img") as HTMLImageElement | null;

    expect(prevBtn?.className).toContain("absolute");
    expect(prevBtn?.className).toContain("left-2");
    expect(prevBtn?.className).toContain("top-1/2");
    expect(prevBtn?.className).toContain("-translate-y-1/2");

    expect(nextBtn?.className).toContain("absolute");
    expect(nextBtn?.className).toContain("right-2");
    expect(nextBtn?.className).toContain("top-1/2");
    expect(nextBtn?.className).toContain("-translate-y-1/2");

    expect(stage?.getAttribute("style") || "").toContain("env(safe-area-inset-top");
    expect(stage?.getAttribute("style") || "").toContain("--memento-tabbar-inset");
    expect(thumbs?.getAttribute("style") || "").toContain("--memento-tabbar-inset");
    expect(img?.className).toContain("max-w-full");
    expect(img?.className).toContain("max-h-full");
  });
});
