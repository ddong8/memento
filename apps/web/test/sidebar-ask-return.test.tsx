// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LAST_ASK_CONV_KEY,
  buildAskHref,
  getLastAskHref,
  readLastAskConversationId,
  setLastAskConversationId,
} from "../src/lib/ask/last-conversation";
import { clearAllAskCaches, forgetConversation } from "../src/lib/ask/cache";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storageMap = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => void storageMap.set(k, String(v)),
  removeItem: (k: string) => void storageMap.delete(k),
  clear: () => storageMap.clear(),
  key: (i: number) => [...storageMap.keys()][i] ?? null,
  get length() {
    return storageMap.size;
  },
});

let currentPathname = "/ask";
const pushMock = vi.fn();
const prefetchMock = vi.fn();
const { getAskConversationMock, listAskConversationsMock, publishToChatMock, studioRouteShownSpy } = vi.hoisted(() => ({
  getAskConversationMock: vi.fn(),
  listAskConversationsMock: vi.fn(),
  publishToChatMock: vi.fn(),
  studioRouteShownSpy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => currentPathname,
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({
    push: pushMock,
    prefetch: prefetchMock,
    replace: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    onMouseEnter,
    onTouchStart,
    className,
    style,
    title,
    "aria-label": ariaLabel,
  }: {
    href: string;
    children: ReactNode;
    onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
    onMouseEnter?: () => void;
    onTouchStart?: () => void;
    className?: string;
    style?: React.CSSProperties;
    title?: string;
    "aria-label"?: string;
  }) => (
    <a
      href={href}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onTouchStart={onTouchStart}
      className={className}
      style={style}
      title={title}
      aria-label={ariaLabel}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/lib/i18n", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/i18n")>("../src/lib/i18n");
  const { locales } = await import("../src/lib/i18n/locales-sync");
  return {
    ...actual,
    useI18n: () => ({
      t: locales["zh-CN"].translations,
      locale: "zh-CN",
    }),
  };
});

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));

vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => true, getPlugin: () => null }),
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora" }),
}));

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: () => () => {},
  onLiveStatus: () => () => {},
  useLiveConnected: () => true,
  isLiveConnected: () => true,
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

vi.mock("@/lib/desktop", () => ({
  desktop: () => null,
}));

vi.mock("@/components/UserMenu", () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

vi.mock("@/components/layout/RouteKeepAlive", () => ({
  useRouteShown: (cb: () => void) => {
    studioRouteShownSpy(cb);
  },
}));

vi.mock("@/lib/studio-api", () => ({
  studioApi: {
    publishToChat: (...args: unknown[]) => publishToChatMock(...args),
    getEpisodeStreamStatus: vi.fn(async () => ({ ready: false })),
  },
  studioAssetUrl: (u: string) => u,
  studioEpisodeVideoUrl: (u: string) => u,
}));

vi.mock("@/components/studio/useStudioWorkspace", async () => {
  const { locales } = await import("../src/lib/i18n/locales-sync");
  return {
    useStudioWorkspace: () => ({
      st: locales["zh-CN"].translations.studio,
      health: { ok: true, online: true, mode: "local" },
      projects: [{ id: "sp1", name: "Demo" }],
      selectedProjectId: "sp1",
      setSelectedProjectId: vi.fn(),
      episodes: [{ id: "ep1", title: "Ep1" }],
      selectedEpisodeId: "ep1",
      setSelectedEpisodeId: vi.fn(),
      detail: { episode: { id: "ep1", title: "Ep1", last_task_id: "t1" }, shots: [] },
      voices: [],
      bgmList: [],
      conversations: [{ id: "conv-other", title: "Other" }],
      setConversations: vi.fn(),
      compute: null,
      setCompute: vi.fn(),
      colabAccount: null,
      setColabAccount: vi.fn(),
      activeTab: "screening",
      setActiveTab: vi.fn(),
      loading: false,
      busyAction: "",
      setBusyAction: vi.fn(),
      notice: null,
      setNotice: vi.fn(),
      presets: [],
      showNewProject: false,
      setShowNewProject: vi.fn(),
      newProjPreset: "",
      setNewProjPreset: vi.fn(),
      newProjName: "",
      setNewProjName: vi.fn(),
      newProjStyle: "",
      setNewProjStyle: vi.fn(),
      storyDraft: "",
      setStoryDraft: vi.fn(),
      breakdownCount: 4,
      setBreakdownCount: vi.fn(),
      batchState: null,
      chainFrames: false,
      setChainFrames: vi.fn(),
      bgmPrompt: "",
      setBgmPrompt: vi.fn(),
      targetConvId: "conv-other",
      setTargetConvId: vi.fn(),
      targetConvManuallyPickedRef: { current: false },
      publishNote: "发到聊天",
      setPublishNote: vi.fn(),
      publishedConvId: "",
      setPublishedConvId: vi.fn(),
      publishedVideoUrl: "",
      setPublishedVideoUrl: vi.fn(),
      renderVersionOverride: null,
      renderTask: null,
      notify: vi.fn(),
      loadEpisode: vi.fn(),
      loadProject: vi.fn(),
      bootstrap: vi.fn(),
    }),
  };
});

vi.mock("@/components/studio/StudioScreeningTab", () => ({
  StudioScreeningTab: ({ onPublishToChat }: { onPublishToChat: () => void }) => (
    <button type="button" data-testid="studio-publish-to-chat" onClick={onPublishToChat}>
      publish
    </button>
  ),
}));
vi.mock("@/components/studio/StudioControlBar", () => ({ StudioControlBar: () => null }));
vi.mock("@/components/studio/StudioStoryboardTab", () => ({ StudioStoryboardTab: () => null }));
vi.mock("@/components/studio/StudioCastAudioTab", () => ({ StudioCastAudioTab: () => null }));
vi.mock("@/components/studio/StudioStatusBanners", () => ({
  StudioLoadingSkeleton: () => null,
  StudioNoticeBar: () => null,
  StudioOfflineBanner: () => null,
  StudioPluginGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    getApiBase: () => "",
    authFetch: vi.fn(),
    api: {
      ...actual.api,
      getDevicesFresh: vi.fn().mockResolvedValue([]),
      getTodos: vi.fn().mockResolvedValue({ counts: { open: 0 } }),
      listProjects: vi.fn().mockResolvedValue([]),
      getDevices: vi.fn().mockResolvedValue([]),
      getAskConversation: (...args: unknown[]) => getAskConversationMock(...args),
      listAskConversations: (...args: unknown[]) => listAskConversationsMock(...args),
      listAskRuns: vi.fn().mockResolvedValue([]),
      getAskRunStatus: vi.fn().mockResolvedValue({ ok: true, run: null }),
      getRecentActiveConversation: vi.fn().mockResolvedValue(null),
      getMediaUploadConfig: vi.fn().mockResolvedValue({ max_attachment_mb: 500 }),
    },
  };
});

vi.mock("@/lib/ask/device-polling", () => ({
  subscribeDeviceWakeups: () => () => {},
  startDevicePolling: () => () => {},
  createDeviceWarmupGuard: () => () => false,
}));

import Sidebar from "../src/components/layout/Sidebar";
import StudioPage from "../src/app/studio/page";
import AskPage from "../src/app/ask/page";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  clearAllAskCaches();
  localStorage.clear();
  pushMock.mockReset();
  prefetchMock.mockReset();
  getAskConversationMock.mockReset();
  listAskConversationsMock.mockReset().mockResolvedValue([]);
  publishToChatMock.mockReset().mockResolvedValue({
    conversation_id: "conv-other",
    conversation_title: "Other",
    video_url: "/video.mp4",
  });
  studioRouteShownSpy.mockReset();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
  );
  currentPathname = "/ask";
  window.history.replaceState(null, "", "/ask");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearAllAskCaches();
});

function renderSidebar(pathname: string) {
  currentPathname = pathname;
  window.history.replaceState(null, "", pathname);
  act(() => {
    root.render(<Sidebar open={true} onClose={vi.fn()} />);
  });
}

function findAskNavLink(): HTMLAnchorElement {
  const links = [...host.querySelectorAll("a")];
  const navLink = links.find((a) => a.textContent?.includes("AI 执事"));
  if (!navLink) throw new Error("AI 执事 link not found");
  return navLink;
}

function findBrandLink(): HTMLAnchorElement {
  const links = [...host.querySelectorAll("a")];
  const brandLink = links.find((a) => a.textContent?.includes("Memento"));
  if (!brandLink) throw new Error("Brand link not found");
  return brandLink;
}

describe("returning from studio (or another menu) to the exact previous AI 执事 conversation", () => {
  it("tracks active conversation switches and new chats in Sidebar links without snapping back to initial boot conversation", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-old-boot");
    renderSidebar("/ask");

    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-old-boot");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-old-boot");

    // User switches to conv-current in HistoryDrawer (which calls setLastAskConversationId)
    act(() => {
      setLastAskConversationId("conv-current");
    });

    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-current");

    // User goes to 演播台 (/studio) and then clicks AI 执事
    renderSidebar("/studio");
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-current");

    act(() => {
      findAskNavLink().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-current");
    expect(localStorage.getItem("memento_last_menu_route")).toBe("/ask?id=conv-current");

    // Starting a blank new chat clears the conversation ID so returning from /studio keeps New Chat
    renderSidebar("/ask");
    act(() => {
      setLastAskConversationId(null);
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask");
    expect(findBrandLink().getAttribute("href")).toBe("/ask");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask");

    // Forgetting a deleted active conversation also resets Sidebar links to /ask
    act(() => {
      setLastAskConversationId("conv-deleted");
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-deleted");
    act(() => {
      forgetConversation("conv-deleted");
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask");
    expect(readLastAskConversationId()).toBeNull();
  });

  it("resolves live localStorage conversation ID at click time even if storage changed silently before clicking AI 执事 from /studio", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-stale");
    renderSidebar("/studio");
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-stale");

    // Simulate a raw localStorage mutation without dispatching any custom event
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-live");

    const evt = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      findAskNavLink().dispatchEvent(evt);
    });

    expect(evt.defaultPrevented).toBe(true);
    expect(pushMock).toHaveBeenCalledWith("/ask?id=conv-live");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-live");
    expect(localStorage.getItem("memento_last_menu_route")).toBe("/ask?id=conv-live");
  });

  it("prevents redundant navigation when clicking AI 执事 or Logo while already on /ask", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-active");
    renderSidebar("/ask");

    const navEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    const brandEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      findAskNavLink().dispatchEvent(navEvt);
      findBrandLink().dispatchEvent(brandEvt);
    });

    expect(navEvt.defaultPrevented).toBe(true);
    expect(brandEvt.defaultPrevented).toBe(true);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("keeps memento_last_route on /studio when background Ask conversation updates while away", () => {
    window.history.replaceState(null, "", "/studio");
    localStorage.setItem("memento_last_route", "/studio");
    setLastAskConversationId("conv-bg-new");

    expect(getLastAskHref()).toBe(buildAskHref("conv-bg-new"));
    expect(localStorage.getItem("memento_last_route")).toBe("/studio");
  });

  it("enforces Studio and Ask page contracts against stale conversation hijacking", async () => {
    // 1) StudioPage registers useRouteShown and publishing to chat NEVER hijacks memento_last_ask_conv_id or dispatches memento_switch_chat
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-active-user");
    const switchChatSpy = vi.fn();
    window.addEventListener("memento_switch_chat", switchChatSpy);

    try {
      await act(async () => {
        root.render(<StudioPage />);
      });
      expect(studioRouteShownSpy).toHaveBeenCalled();

      const publishBtn = host.querySelector<HTMLButtonElement>('[data-testid="studio-publish-to-chat"]');
      expect(publishBtn).not.toBeNull();
      await act(async () => {
        publishBtn!.click();
        await Promise.resolve();
      });

      expect(publishToChatMock).toHaveBeenCalledTimes(1);
      expect(readLastAskConversationId()).toBe("conv-active-user");
      expect(switchChatSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("memento_switch_chat", switchChatSpy);
    }

    // 2) AskPage updates lastAskConversationId BEFORE api.getAskConversation resolves so quick tab switches never snap back
    let releaseGetConv!: (v: unknown) => void;
    getAskConversationMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseGetConv = resolve;
        }),
    );

    currentPathname = "/ask";
    window.history.replaceState(null, "", "/ask");
    await act(async () => {
      root.render(<AskPage />);
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_switch_chat", { detail: { id: "conv-fresh-target", forceReload: true } }));
      await Promise.resolve();
    });

    expect(getAskConversationMock).toHaveBeenCalledWith("conv-fresh-target", expect.any(Number));
    expect(readLastAskConversationId()).toBe("conv-fresh-target");

    releaseGetConv({
      id: "conv-fresh-target",
      title: "新切换会话",
      active_run: null,
      turns: [],
      config: {},
    });
    await act(async () => {
      await Promise.resolve();
    });
  });
});
