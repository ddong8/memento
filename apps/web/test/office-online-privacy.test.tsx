// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetApiBase } = vi.hoisted(() => ({
  mockGetApiBase: vi.fn(() => "https://mem.ihasy.com"),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    getApiBase: mockGetApiBase,
    isOwnUrl: (url: string) => {
      try {
        const origin = new URL(url, window.location.href).origin;
        return origin === window.location.origin || origin === new URL(mockGetApiBase()).origin;
      } catch {
        return false;
      }
    },
  };
});

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/components/viewers/OfficePreview", () => ({
  OfficePreview: ({ ext }: { ext: string }) => (
    <div data-testid="mock-office-preview">mock office preview: {ext}</div>
  ),
}));

import { canUseOfficeOnlineViewer, OfficeDocViewer } from "../src/components/viewers/OfficeDocViewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("OfficeDocViewer third-party Microsoft Office Online privacy boundary", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    mockGetApiBase.mockReturnValue("https://mem.ihasy.com");
    window.history.replaceState({}, "", "/ask");
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    vi.clearAllMocks();
  });

  function renderViewer(url: string, title = "report.docx") {
    if (!root) root = createRoot(host);
    act(() => {
      root!.render(
        <OfficeDocViewer
          item={{
            id: "doc-1",
            url,
            type: "document",
            title,
          }}
        />,
      );
    });
  }

  function findTabButton(label: string): HTMLButtonElement | undefined {
    return Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === label);
  }

  it("blocks Windows local paths, file:// URLs, POSIX paths, and own/relay/ticket/LAN URLs in canUseOfficeOnlineViewer", () => {
    const relayWithTicket =
      "https://mem.ihasy.com/api/devices/dev-1/files/stream?path=C%3A%5CUsers%5Calice%5Csecret.docx&ticket=eyJhbGciOiJIUzI1NiJ9.secret";

    // Windows path resolved to own server relay with media_ticket
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "C:\\Users\\alice\\secret.docx",
        safePlayHref: relayWithTicket,
        isLocal: true,
        localPath: "C:\\Users\\alice\\secret.docx",
        relayUrl: relayWithTicket,
      }),
    ).toBe(false);

    // file:/// URL even if isLocal were somehow false
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "file:///Users/alice/secret.docx",
        safePlayHref: relayWithTicket,
        isLocal: false,
      }),
    ).toBe(false);

    // Same-origin / own API URL
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "https://mem.ihasy.com/api/media/file/abc.docx",
        safePlayHref: "https://mem.ihasy.com/api/media/file/abc.docx",
        isLocal: false,
      }),
    ).toBe(false);

    // External host carrying Memento media relay path or ticket/token/credentials
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "https://proxy.example.com/api/devices/dev-1/files/stream?path=a.docx",
        safePlayHref: "https://proxy.example.com/api/devices/dev-1/files/stream?path=a.docx",
        isLocal: false,
      }),
    ).toBe(false);
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "https://files.example.com/report.docx?ticket=abc123",
        safePlayHref: "https://files.example.com/report.docx?ticket=abc123",
        isLocal: false,
      }),
    ).toBe(false);
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "https://user:pass@files.example.com/report.docx",
        safePlayHref: "https://user:pass@files.example.com/report.docx",
        isLocal: false,
      }),
    ).toBe(false);

    // Loopback, LAN, and .local hosts
    for (const privateUrl of [
      "http://localhost:8770/report.docx",
      "http://127.0.0.1:8001/report.docx",
      "http://192.168.1.50/report.docx",
      "http://10.0.0.5/report.docx",
      "http://172.16.4.12/report.docx",
      "https://nas.local/report.docx",
    ]) {
      expect(
        canUseOfficeOnlineViewer({
          rawUrl: privateUrl,
          safePlayHref: privateUrl,
          isLocal: false,
        }),
      ).toBe(false);
    }

    // Legitimate public external Office document IS allowed
    expect(
      canUseOfficeOnlineViewer({
        rawUrl: "https://example.com/public/spec.docx",
        safePlayHref: "https://example.com/public/spec.docx",
        isLocal: false,
      }),
    ).toBe(true);
  });

  it("never renders the Microsoft Office Online button or iframe for Windows C:\\, file:///, POSIX, or /api/ device documents", () => {
    for (const localUrl of [
      "C:\\Users\\alice\\Documents\\chemistry-report.docx",
      "D:/lab/2026/spectra.xlsx",
      "file:///Users/alice/Documents/chemistry-report.docx",
      "/Users/alice/Documents/slides.pptx",
      "/api/devices/dev-1/files/stream?path=report.docx&ticket=secret-ticket",
      "https://mem.ihasy.com/api/devices/dev-1/files/stream?path=report.docx&ticket=secret-ticket",
    ]) {
      renderViewer(localUrl);
      expect(findTabButton("微软引擎"), `unexpected 微软引擎 tab for ${localUrl}`).toBeUndefined();
      const iframes = Array.from(document.querySelectorAll("iframe"));
      expect(
        iframes.some((el) => (el.getAttribute("src") || "").includes("view.officeapps.live.com")),
        `unexpected officeapps iframe for ${localUrl}`,
      ).toBe(false);
    }
  });

  it("allows Microsoft Office Online viewer for a public external URL and immediately resets & unmounts iframe when switching to a local device file", () => {
    // 1. Open a public external Office document and activate 微软引擎
    renderViewer("https://example.com/public/manual.docx", "manual.docx");
    const msTab = findTabButton("微软引擎");
    expect(msTab).toBeDefined();

    act(() => {
      msTab!.click();
    });

    const externalIframe = host.querySelector("iframe");
    expect(externalIframe).not.toBeNull();
    expect(externalIframe?.getAttribute("src")).toBe(
      `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent("https://example.com/public/manual.docx")}`,
    );

    // 2. Switch the same mounted viewer instance to a private local Windows file
    renderViewer("C:\\Users\\alice\\private-batch.docx", "private-batch.docx");

    // 微软引擎 tab disappears, viewEngine resets to 原生视窗, and ZERO officeapps iframe remains
    expect(findTabButton("微软引擎")).toBeUndefined();
    expect(findTabButton("原生视窗")?.getAttribute("aria-selected")).toBe("true");
    const allIframes = Array.from(document.querySelectorAll("iframe"));
    expect(allIframes.some((el) => (el.getAttribute("src") || "").includes("view.officeapps.live.com"))).toBe(false);
  });

  it("never shows the Microsoft Office button in fullscreen portal for local device files", () => {
    renderViewer("C:\\Users\\alice\\deck.pptx", "deck.pptx");
    const fullscreenBtn = host.querySelector('button[aria-label="全屏沉浸放映"]') as HTMLButtonElement | null;
    expect(fullscreenBtn).not.toBeNull();

    act(() => {
      fullscreenBtn!.click();
    });

    const portalButtons = Array.from(document.body.querySelectorAll("button")).map((b) => b.textContent?.trim());
    expect(portalButtons).not.toContain("微软");
    expect(portalButtons).not.toContain("微软引擎");
    const allIframes = Array.from(document.body.querySelectorAll("iframe"));
    expect(allIframes.some((el) => (el.getAttribute("src") || "").includes("view.officeapps.live.com"))).toBe(false);
  });
});
