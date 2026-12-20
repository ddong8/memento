// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskRunSummary } from "@/lib/api-client";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const readSource = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("listAskRuns coalescing & short-TTL dedup", () => {
  let sent: string[] = [];
  let reply: (url: string) => Response | Promise<Response>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    sent = [];
    reply = () => new Response("[]", { status: 200 });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "dr_token" ? "tok" : null),
      removeItem: () => {},
    });
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
    });
    vi.stubGlobal("fetch", async (url: string) => {
      sent.push(url.replace("https://mem.ihasy.com", ""));
      return reply(url);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("coalesces concurrent recent=20 and recent=0 calls into one request and filters done runs for recent=0", async () => {
    const sampleRuns: AskRunSummary[] = [
      { conversation_id: "active-1", title: "Active", question: "Active", started_at: 100, elapsed_seconds: 5, done: false, cancelled: false, failed: false, events: 1 },
      { conversation_id: "done-1", title: "Done", question: "Done", started_at: 80, elapsed_seconds: 12, done: true, cancelled: false, failed: false, events: 2, finished_at: 92 },
    ];
    let resolveHttp!: (r: Response) => void;
    reply = () =>
      new Promise<Response>((resolve) => {
        resolveHttp = resolve;
      });

    const { api } = await import("../src/lib/api-client");
    const p20 = api.listAskRuns(20);
    const p0 = api.listAskRuns(0);
    expect(sent).toEqual(["/api/ask/runs?recent=20"]);

    resolveHttp(new Response(JSON.stringify(sampleRuns), { status: 200 }));
    const [res20, res0] = await Promise.all([p20, p0]);
    expect(res20.map((r) => r.conversation_id)).toEqual(["active-1", "done-1"]);
    expect(res0.map((r) => r.conversation_id)).toEqual(["active-1"]);

    // Subsequent recent=0 and recent=20 calls within the 2s TTL reuse the cached response without extra HTTP calls
    vi.advanceTimersByTime(1500);
    const cached0 = await api.listAskRuns(0);
    const cached20 = await api.listAskRuns(20);
    expect(sent).toEqual(["/api/ask/runs?recent=20"]);
    expect(cached0.map((r) => r.conversation_id)).toEqual(["active-1"]);
    expect(cached20.map((r) => r.conversation_id)).toEqual(["active-1", "done-1"]);

    // After the 2s TTL expires, a new request hits the server
    vi.advanceTimersByTime(600);
    reply = () => new Response(JSON.stringify([{ conversation_id: "active-2", started_at: 110, elapsed_seconds: 1, done: false }]), { status: 200 });
    const refreshed = await api.listAskRuns(0);
    expect(sent).toEqual(["/api/ask/runs?recent=20", "/api/ask/runs"]);
    expect(refreshed.map((r) => r.conversation_id)).toEqual(["active-2"]);
  });

  it("force: true bypasses cached and in-flight entries and ignores late stale resolution", async () => {
    let resolveSlow!: (r: Response) => void;
    let callIdx = 0;
    reply = () => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return new Response(
        JSON.stringify([{ conversation_id: "fresh-1", started_at: 200, elapsed_seconds: 2, done: false }]),
        { status: 200 },
      );
    };

    const { api } = await import("../src/lib/api-client");
    const stalePromise = api.listAskRuns(20);
    const forced = await api.listAskRuns(20, { force: true });
    expect(sent).toEqual(["/api/ask/runs?recent=20", "/api/ask/runs?recent=20"]);
    expect(forced.map((r) => r.conversation_id)).toEqual(["fresh-1"]);

    // Stale request finishes later; it must NOT clobber the newer forced cache
    resolveSlow(new Response(JSON.stringify([{ conversation_id: "stale-1", started_at: 50, elapsed_seconds: 1, done: false }]), { status: 200 }));
    await stalePromise;

    const afterStale = await api.listAskRuns(0);
    expect(sent).toHaveLength(2);
    expect(afterStale.map((r) => r.conversation_id)).toEqual(["fresh-1"]);
  });
});

describe("useHistoryLiveRuns broadcast sync & visibility-aware polling", () => {
  const originalVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => {
    if (originalVisDesc) {
      Object.defineProperty(document, "visibilityState", originalVisDesc);
    } else {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    }
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("stays in sync via memento_active_runs_update with zero duplicate polls when SSE is live, and pauses while hidden", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const listAskRunsMock = vi.fn<(...args: unknown[]) => Promise<AskRunSummary[]>>(async () => [
      { conversation_id: "polled-conv", title: "Polled", question: "Polled", started_at: 1, elapsed_seconds: 1, done: false, cancelled: false, failed: false, events: 1 },
    ]);
    let liveConnected = true;

    vi.doMock("@/lib/api-client", () => ({
      api: { listAskRuns: (...args: unknown[]) => listAskRunsMock(...args) },
    }));
    vi.doMock("@/lib/live-events", () => ({
      isLiveConnected: () => liveConnected,
      onLiveEvent: () => () => {},
    }));

    const syncMod = await import("../src/lib/ask/active-runs-sync");
    syncMod.resetActiveRunsBroadcastForTests();
    const { useHistoryLiveRuns } = await import("../src/components/ask/history/useHistoryLiveRuns");

    // Simulate ActiveRunsMonitor having just broadcast active runs before HistoryDrawer opened
    syncMod.broadcastActiveRunsUpdate(["conv-from-monitor"]);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    window.history.replaceState(null, "", "/ask");

    const latestIds: string[][] = [];
    function Harness({ open }: { open: boolean }) {
      const ids = useHistoryLiveRuns({ open });
      latestIds.push(Array.from(ids));
      return React.createElement("div", { "data-testid": "ids" }, Array.from(ids).join(","));
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    try {
      await act(async () => {
        root.render(React.createElement(Harness, { open: true }));
        await vi.advanceTimersByTimeAsync(10);
      });

      // Hydrated immediately from broadcast with 0 duplicate /api/ask/runs calls
      expect(host.textContent).toBe("conv-from-monitor");
      expect(listAskRunsMock).not.toHaveBeenCalled();

      // Advance 60s while SSE is live and receiving another broadcast -> still 0 direct polls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        syncMod.broadcastActiveRunsUpdate(["conv-updated"]);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(host.textContent).toBe("conv-updated");
      expect(listAskRunsMock).not.toHaveBeenCalled();

      // Hide document while SSE drops -> polling intervals stay completely paused
      liveConnected = false;
      await act(async () => {
        setVisibility("hidden");
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(listAskRunsMock).not.toHaveBeenCalled();

      // Become visible again while SSE is disconnected -> resumes fallback polling immediately
      await act(async () => {
        setVisibility("visible");
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listAskRunsMock).toHaveBeenCalledTimes(1);
      expect(host.textContent).toBe("polled-conv");
    } finally {
      act(() => root.unmount());
      host.remove();
      syncMod.resetActiveRunsBroadcastForTests();
    }
  });
});

describe("ActiveRunsMonitor live 45s fallback & hidden ticker pause", () => {
  const originalVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const originalHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");

  afterEach(() => {
    if (originalVisDesc) Object.defineProperty(document, "visibilityState", originalVisDesc);
    if (originalHiddenDesc) Object.defineProperty(document, "hidden", originalHiddenDesc);
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("uses 45s fallback poll when SSE is live with an active run, and pauses 1s timer when hidden", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const activeRun: AskRunSummary = {
      conversation_id: "conv-live-45",
      title: "Live Run",
      question: "Live Run",
      started_at: Math.floor(Date.now() / 1000) - 5,
      elapsed_seconds: 5,
      done: false,
      cancelled: false,
      failed: false,
      events: 1,
    };
    const listAskRunsMock = vi.fn<(...args: unknown[]) => Promise<AskRunSummary[]>>(async () => [activeRun]);

    vi.doMock("next/navigation", () => ({
      usePathname: () => "/memory",
      useRouter: () => ({ push: vi.fn() }),
      useSearchParams: () => new URLSearchParams(),
    }));
    vi.doMock("@/lib/api-client", () => ({
      api: { listAskRuns: (...args: unknown[]) => listAskRunsMock(...args), cancelAskRun: vi.fn() },
      forgetRunStatus: vi.fn(),
    }));
    vi.doMock("@/lib/sidebar-context", () => ({ useSidebar: () => ({ collapsed: false }) }));
    vi.doMock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u" }, token: "tok" }) }));
    vi.doMock("@/lib/native-notify", () => ({ sendLocalNotification: vi.fn() }));
    vi.doMock("@/lib/live-events", () => ({
      onLiveEvent: () => () => {},
      onLiveStatus: () => () => {},
      useLiveConnected: () => true,
      isLiveConnected: () => true,
    }));

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    Object.defineProperty(document, "hidden", { configurable: true, value: false });

    const { default: ActiveRunsMonitor } = await import("../src/components/agent/ActiveRunsMonitor");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    try {
      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(listAskRunsMock).toHaveBeenCalledTimes(1);

      // At 15s and 30s, SSE is live so NO fallback poll fires (widened from 15s -> 45s)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      expect(listAskRunsMock).toHaveBeenCalledTimes(1);

      // At 45s, the single fallback poll fires
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      expect(listAskRunsMock).toHaveBeenCalledTimes(2);

      // Hiding the tab pauses the 1s elapsed-time ticker (displayed duration freezes while hidden)
      const beforeHide = host.textContent;
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(host.textContent).toBe(beforeHide);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("idle animation pause CSS, visibility sync & lazy overlay loading", () => {
  const originalVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");

  afterEach(() => {
    document.documentElement.removeAttribute("data-page-hidden");
    if (originalVisDesc) {
      Object.defineProperty(document, "visibilityState", originalVisDesc);
    } else {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    }
  });

  it("toggles data-page-hidden on <html> via bindPageVisibilityAttribute and pauses animations in globals.css", async () => {
    const { bindPageVisibilityAttribute } = await import("../src/lib/page-visibility");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const unbind = bindPageVisibilityAttribute(document);
    expect(document.documentElement.getAttribute("data-page-hidden")).toBeNull();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.getAttribute("data-page-hidden")).toBe("1");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.getAttribute("data-page-hidden")).toBeNull();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.getAttribute("data-page-hidden")).toBe("1");
    unbind();
    expect(document.documentElement.getAttribute("data-page-hidden")).toBeNull();

    // Verify globals.css pauses all animations on both hidden tabs and inactive desktop windows
    const css = readSource("apps/web/src/app/globals.css");
    expect(css).toContain('html[data-page-hidden="1"] *');
    expect(css).toContain('html[data-desktop-inactive="1"] *');
    expect(css).toContain("animation-play-state: paused !important;");
    expect(css).toContain(".ask-assistant-bubble-card {\n  background: var(--aurora-surface-solid);\n  backdrop-filter: none;");
  });

  it("StatusStepItem only pulses when streaming, never on completed idle messages", async () => {
    const { StatusStepItem } = await import("../src/components/viewers/markdown/StatusStepItem");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(StatusStepItem, { icon: "\u23F3", text: "历史步骤", isStreaming: false }));
      });
      expect(host.innerHTML).not.toContain("animate-pulse");

      await act(async () => {
        root.render(React.createElement(StatusStepItem, { icon: "\u23F3", text: "实时步骤", isStreaming: true }));
      });
      expect(host.innerHTML).toContain("animate-pulse");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("AskOverlays, PreBlock, AskEnvironmentToolbelt, ImagePreview, and bubbles keep closed/heavy modules dynamically split", () => {
    const overlaysSrc = readSource("apps/web/src/components/ask/AskOverlays.tsx");
    expect(overlaysSrc).not.toMatch(/import\s*\{[^}]*ShortcutsDialog/);
    expect(overlaysSrc).not.toMatch(/import\s*\{[^}]*SourcesDrawer/);
    expect(overlaysSrc).toContain('import("@/components/ask/ShortcutsDialog")');
    expect(overlaysSrc).toContain('import("@/components/ask/SourcesDrawer")');
    expect(overlaysSrc).toContain("{shortcutsOpen && <ShortcutsDialog");
    expect(overlaysSrc).toContain("{sourcesOpen && <SourcesDrawer");

    const preBlockSrc = readSource("apps/web/src/components/viewers/markdown/PreBlock.tsx");
    expect(preBlockSrc).not.toMatch(/import\s*\{[^}]*MermaidBlock/);
    expect(preBlockSrc).toContain('import("../MermaidBlock")');

    const toolbeltSrc = readSource("apps/web/src/components/ask/AskEnvironmentToolbelt.tsx");
    expect(toolbeltSrc).not.toMatch(/import\s*\{[^}]*RemoteDirectoryPickerModal/);
    expect(toolbeltSrc).toContain('import("@/components/ask/RemoteDirectoryPickerModal")');
    expect(toolbeltSrc).toContain("remotePickerOpen && (");

    const imagePreviewSrc = readSource("apps/web/src/components/viewers/ImagePreview.tsx");
    expect(imagePreviewSrc).not.toMatch(/import\s*\{[^}]*ImageViewerModal/);
    expect(imagePreviewSrc).toContain("{isOpen && (");

    const bubblesSrc = readSource("apps/web/src/components/ask/bubbles.tsx");
    expect(bubblesSrc).not.toMatch(/import\s*\{[^}]*ExecutionTabs/);
    expect(bubblesSrc).not.toMatch(/import\s*\{[^}]*ImageViewerModal/);
    expect(bubblesSrc).not.toMatch(/import\s*\{[^}]*shareMediaFile/);
    expect(bubblesSrc).toContain('import("@/components/ExecutionCard")');
    expect(bubblesSrc).toContain('isCurrentlyStreaming ? "pulse 1s infinite" : "none"');
  });

  it("AskOverlays mounts nothing when closed and lazy-loads ShortcutsDialog & SourcesDrawer only when opened", async () => {
    const { AskOverlays } = await import("../src/components/ask/AskOverlays");
    const zh = (await import("../src/lib/i18n/zh-CN")).default;

    const baseProps = {
      shareModalOpen: false,
      shareTargetId: "",
      shareTitle: "",
      shareContent: "",
      shareInitialTab: "link" as const,
      onCloseShareModal: vi.fn(),
      shortcutsOpen: false,
      onCloseShortcuts: vi.fn(),
      gitDiffOpen: false,
      onCloseGitDiff: vi.fn(),
      effectiveGitDevice: "",
      effectiveGitDeviceName: "",
      effectiveGitCwd: "",
      gitDiffInit: null,
      onSendGitReviewComments: vi.fn(),
      handoffOpen: false,
      onCloseHandoff: vi.fn(),
      displayConvTitle: "",
      executionMode: "ai" as const,
      onHandoffCreated: vi.fn(async () => {}),
      onInThreadSwitch: vi.fn(async () => {}),
      historyOpen: false,
      onCloseHistory: vi.fn(),
      conversations: [],
      activeConversationId: null,
      selectedDevice: "auto",
      devices: [],
      projects: [],
      turns: [],
      runningConversationIds: new Set<string>(),
      onOpenFromHistory: vi.fn(),
      onStartNewChat: vi.fn(),
      onDeleteConversation: vi.fn(async () => {}),
      onRenameConversation: vi.fn(async () => {}),
      onTogglePinConversation: vi.fn(async () => {}),
      onOpenSingleShare: vi.fn(),
      onOpenBatchShare: vi.fn(),
      onPrefetchTurns: vi.fn(),
      onFilterDeviceChange: vi.fn(),
      onRefreshConversations: vi.fn(),
      setTurns: vi.fn(),
      setSelectedSessionId: vi.fn(),
      setWorktreeMode: vi.fn(),
      loadConversation: vi.fn(async () => {}),
      loadConversations: vi.fn(async () => {}),
      sourcesOpen: false,
      selectedSources: [],
      onCloseSources: vi.fn(),
      isZh: true,
      t: zh,
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    try {
      await act(async () => {
        root.render(React.createElement(AskOverlays, baseProps));
      });
      expect(document.body.querySelector('[data-testid="shortcuts-dialog"]')).toBeNull();
      expect(host.querySelector('[role="dialog"]')).toBeNull();

      await act(async () => {
        root.render(React.createElement(AskOverlays, { ...baseProps, shortcutsOpen: true }));
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
          await Promise.resolve();
        });
        expect(document.body.querySelector('[data-testid="shortcuts-dialog"]')).not.toBeNull();
      });

      await act(async () => {
        root.render(React.createElement(AskOverlays, { ...baseProps, shortcutsOpen: false, sourcesOpen: true }));
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
          await Promise.resolve();
        });
        expect(document.body.querySelector('[data-testid="shortcuts-dialog"]')).toBeNull();
        expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
