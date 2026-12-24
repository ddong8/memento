// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext } from "@/lib/i18n";
import { locales } from "@/lib/i18n/locales-sync";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const {
  mockParams,
  mockRouterReplace,
  mockAuthState,
  mockApi,
  mockStudioApi,
} = vi.hoisted(() => ({
  mockParams: { id: "proj-1", date: "2026-12-20" },
  mockRouterReplace: vi.fn(),
  mockAuthState: {
    user: { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", status: "active" } as {
      id: string;
      email: string;
      name: string;
      role: string;
      status: string;
    } | null,
    token: "jwt-token" as string | null,
    loading: false,
    login: vi.fn(),
    setAccessToken: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
    setUser: vi.fn(),
  },
  mockApi: {
    getConversation: vi.fn(),
    getPlan: vi.fn(),
    getDeviceTask: vi.fn(),
    listProjects: vi.fn(),
    getDevices: vi.fn(),
    getDevicesFresh: vi.fn(),
    getProfile: vi.fn(),
    getCorrections: vi.fn(),
    getDailyDates: vi.fn(),
    getAvatarSettings: vi.fn(),
    getUserBlueprint: vi.fn(),
    getSkills: vi.fn(),
    getReviews: vi.fn(),
    getAgentRunSettings: vi.fn(),
    listAskConversations: vi.fn(),
  },
  mockStudioApi: {
    health: vi.fn(),
    listProjects: vi.fn(),
    listVoices: vi.fn(),
    listBgm: vi.fn(),
    listPresets: vi.fn(),
    computeAccount: vi.fn(),
    getProject: vi.fn(),
    getEpisode: vi.fn(),
    computeStatus: vi.fn(),
    getTask: vi.fn(),
    batchStatus: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useParams: () => mockParams,
  useRouter: () => ({ replace: mockRouterReplace, push: vi.fn(), back: vi.fn() }),
  usePathname: () => "/memory",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockAuthState,
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getConversation: mockApi.getConversation,
      getPlan: mockApi.getPlan,
      getDeviceTask: mockApi.getDeviceTask,
      listProjects: mockApi.listProjects,
      getDevices: mockApi.getDevices,
      getDevicesFresh: mockApi.getDevicesFresh,
      getProfile: mockApi.getProfile,
      getCorrections: mockApi.getCorrections,
      getDailyDates: mockApi.getDailyDates,
      getAvatarSettings: mockApi.getAvatarSettings,
      getUserBlueprint: mockApi.getUserBlueprint,
      getSkills: mockApi.getSkills,
      getReviews: mockApi.getReviews,
      getAgentRunSettings: mockApi.getAgentRunSettings,
      listAskConversations: mockApi.listAskConversations,
    },
  };
});

vi.mock("@/lib/studio-api", () => ({
  studioApi: mockStudioApi,
}));

vi.mock("@/lib/device-context", () => ({
  useDevice: () => ({ devices: [], loading: false, refresh: vi.fn() }),
}));

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: () => () => {},
  onLiveStatus: () => () => {},
  isLiveConnected: () => false,
  useLiveConnected: () => false,
}));

vi.mock("@/components/layout/RouteKeepAlive", () => ({
  useRouteShown: () => {},
}));

vi.mock("@/components/viewers/ConversationViewer", () => ({
  default: ({ documentId }: { documentId: string }) => <div data-testid="conv-viewer">{documentId}</div>,
  ChatBubble: ({ msg }: { msg: { content: string } }) => <div>{msg.content}</div>,
}));

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="md-viewer">{content}</div>,
}));

vi.mock("@/components/projects/BusinessBlueprintCard", () => ({
  BusinessBlueprintCard: () => null,
}));

vi.mock("@/components/collector/ProjectExclusion", () => ({
  ExcludeProjectDialog: () => null,
}));

vi.mock("@/components/devices/ExecutorGuide", () => ({
  ExecutorGuide: () => null,
}));

vi.mock("@/components/devices/AgentLogin", () => ({
  AgentLoginModal: () => null,
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  alertDialog: vi.fn(async () => {}),
  confirmDialog: vi.fn(async () => true),
}));

vi.mock("@/hooks/useVisibilityPoll", () => ({
  useVisibilityPoll: () => {},
}));

function wrap(node: React.ReactNode) {
  return (
    <I18nContext.Provider
      value={{
        locale: "zh-CN",
        t: locales["zh-CN"].translations,
        setLocale: () => {},
      }}
    >
      {node}
    </I18nContext.Provider>
  );
}

async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("Workstream 2A: Module-level cache cleanup on logout/account-switch & api_base_changed", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("registers cleanup for persona, skills, app dashboard, and agent run settings caches", async () => {
    const { clearRegisteredAskCaches } = await import("@/lib/ask/cache-reset");
    const personaMod = await import("@/components/persona-page/usePersonaData");
    const skillsMod = await import("@/app/skills/SkillsClient");
    const dashboardMod = await import("@/app/app/AppDashboardClient");
    const agentSettingsMod = await import("@/components/profile/AgentRunSettingsCard");

    expect(typeof personaMod.clearPersonaDataCache).toBe("function");
    expect(typeof skillsMod.clearSkillsClientCache).toBe("function");
    expect(typeof dashboardMod.clearAppDashboardCache).toBe("function");
    expect(typeof agentSettingsMod.clearAgentRunSettingsCache).toBe("function");

    // Verify AgentRunSettingsCard actually drops its cached value on clearRegisteredAskCaches() and memento_api_base_changed
    const { storage } = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    let call = 0;
    mockApi.getAgentRunSettings.mockImplementation(async () => {
      call += 1;
      return { claude_memento_client: call === 1 };
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    let root: Root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<agentSettingsMod.AgentRunSettingsCard />));
      });
      await flush();
      expect(host.querySelector('button[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
      act(() => root.unmount());

      // Logout / account switch clears module cache -> next mount starts uncached (disabled until fresh fetch resolves)
      clearRegisteredAskCaches();
      let resolveSecond!: (v: { claude_memento_client: boolean }) => void;
      mockApi.getAgentRunSettings.mockImplementationOnce(
        () => new Promise((r) => void (resolveSecond = r)),
      );
      root = createRoot(host);
      await act(async () => {
        root.render(wrap(<agentSettingsMod.AgentRunSettingsCard />));
      });
      expect(host.querySelector('button[role="switch"]')?.hasAttribute("disabled")).toBe(true);

      await act(async () => {
        resolveSecond({ claude_memento_client: false });
        await Promise.resolve();
      });
      expect(host.querySelector('button[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
      act(() => root.unmount());

      // API base switch event ALSO clears module cache
      window.dispatchEvent(new Event("memento_api_base_changed"));
      mockApi.getAgentRunSettings.mockImplementationOnce(() => new Promise(() => {}));
      root = createRoot(host);
      await act(async () => {
        root.render(wrap(<agentSettingsMod.AgentRunSettingsCard />));
      });
      expect(host.querySelector('button[role="switch"]')?.hasAttribute("disabled")).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Workstream 2B: Secondary detail pages error/retry, abort, route reset & progressive rendering", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    const { storage } = createMemoryStorage();
    storage.setItem("dr_token", "tok-detail");
    vi.stubGlobal("localStorage", storage);
    mockApi.getConversation.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("projects/[id]: handles 404/500 with retry UI, guards documents array, and progressively renders 60 items + load more", async () => {
    const ProjectDetailPage = (await import("@/app/projects/[id]/page")).default;
    mockParams.id = "proj-404";

    let attempt = 0;
    const docs = Array.from({ length: 130 }, (_, i) => ({
      id: `doc-${i}`,
      relative_path: `src/file-${i}.ts`,
      category: "code",
      title: `File ${i}`,
      file_size_bytes: 1024,
      synced_at: "2026-12-20T10:00:00Z",
    }));

    globalThis.fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: "proj-404",
          slug: "demo",
          title: "Large Project",
          tool_id: "claude_code",
          source_path: "/tmp/demo",
          visibility: "private",
          documents: docs,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<ProjectDetailPage />));
      });
      await flush();

      expect(host.textContent).toContain("未找到该项目");
      const retryBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("重新加载"),
      );
      expect(retryBtn).toBeTruthy();

      await act(async () => {
        retryBtn!.click();
      });
      await flush();

      expect(host.textContent).toContain("Large Project");
      // Progressive render: initially 60 items + "加载更多（已显示 60 / 130）"
      expect(host.querySelectorAll('a[href^="/documents/doc-"]')).toHaveLength(60);
      const loadMoreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("加载更多"),
      );
      expect(loadMoreBtn).toBeTruthy();
      expect(loadMoreBtn!.textContent).toContain("60 / 130");

      await act(async () => {
        loadMoreBtn!.click();
      });
      expect(host.querySelectorAll('a[href^="/documents/doc-"]')).toHaveLength(120);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("conversations/[id]: resets meta on docId change, aborts stale request, and shows error + retry UI", async () => {
    const ConversationPage = (await import("@/app/conversations/[id]/page")).default;
    const signals: AbortSignal[] = [];

    mockApi.getConversation.mockImplementation((id: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      if (id === "conv-err") {
        return Promise.reject(new Error("API 500: server down"));
      }
      if (id === "conv-slow") {
        return new Promise(() => {});
      }
      return Promise.resolve({
        id,
        tool_id: "claude_code",
        title: `Title ${id}`,
        relative_path: "chat.jsonl",
        message_count: 5,
        synced_at: "2026-12-20T10:00:00Z",
      });
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      mockParams.id = "conv-err";
      await act(async () => {
        root.render(wrap(<ConversationPage />));
      });
      await flush();
      expect(host.textContent).toContain("会话加载失败");
      expect(host.textContent).toContain("重新加载");

      // Switch to conv-slow then immediately to conv-ok -> conv-slow aborted, meta reset cleanly
      mockParams.id = "conv-slow";
      await act(async () => {
        root.render(wrap(<ConversationPage />));
      });
      expect(signals[signals.length - 1]?.aborted).toBe(false);

      mockParams.id = "conv-ok";
      await act(async () => {
        root.render(wrap(<ConversationPage />));
      });
      await flush();
      expect(signals[signals.length - 2]?.aborted).toBe(true);
      expect(host.textContent).toContain("Title conv-ok");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("daily/[date]: resets stale aiSummary on dateStr change, checks res.ok, and renders retry UI on error", async () => {
    const DailyDetailPage = (await import("@/app/daily/[date]/page")).default;

    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("2026-12-19")) {
        return new Response(
          JSON.stringify({
            total_messages: 10,
            overview: { conversations: [], key_changes: [], tool_stats: {} },
            summaries: [{ title: "AI 日报", summary: "DAY19_UNIQUE_SUMMARY" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (s.includes("2026-12-20")) {
        return new Response(
          JSON.stringify({
            total_messages: 3,
            overview: { conversations: [], key_changes: [], tool_stats: {} },
            summaries: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      mockParams.date = "2026-12-19";
      await act(async () => {
        root.render(wrap(<DailyDetailPage />));
      });
      await flush();
      expect(host.textContent).toContain("DAY19_UNIQUE_SUMMARY");

      // Navigate to 2026-12-20 (no AI summary) -> DAY19_UNIQUE_SUMMARY must NOT persist!
      mockParams.date = "2026-12-20";
      await act(async () => {
        root.render(wrap(<DailyDetailPage />));
      });
      await flush();
      expect(host.textContent).not.toContain("DAY19_UNIQUE_SUMMARY");

      // Navigate to failing date -> friendly error + retry button
      mockParams.date = "2026-12-21";
      await act(async () => {
        root.render(wrap(<DailyDetailPage />));
      });
      await flush();
      expect(host.textContent).toContain("日报详情加载失败");
      expect(host.textContent).toContain("重新加载");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Workstream 4: AuditTab debounce/abort, seqRef race guards, useAuth wait, lazy MarkdownViewer & clipboard safety", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    const { storage } = createMemoryStorage();
    storage.setItem("dr_token", "tok-w4");
    vi.stubGlobal("localStorage", storage);
    mockRouterReplace.mockReset();
    mockApi.getPlan.mockReset();
    mockApi.getDeviceTask.mockReset();
    mockApi.listProjects.mockReset();
    mockApi.getDevices.mockReset();
    mockApi.getDevicesFresh.mockReset();
    mockApi.listAskConversations.mockReset();
    mockAuthState.user = { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", status: "active" };
    mockAuthState.token = "jwt-token";
    mockAuthState.loading = false;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Admin AuditTab debounces text filters (250ms) and aborts superseded requests", async () => {
    vi.useFakeTimers();
    const AdminClient = (await import("@/app/admin/AdminClient")).default;
    const auditCalls: Array<{ url: string; signal?: AbortSignal | null }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/admin/audit-log")) {
        auditCalls.push({ url, signal: init?.signal });
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<AdminClient />));
        await vi.advanceTimersByTimeAsync(20);
      });

      const auditTabBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(locales["zh-CN"].translations.admin.tabAudit),
      );
      expect(auditTabBtn).toBeTruthy();

      await act(async () => {
        auditTabBtn!.click();
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(auditCalls).toHaveLength(1);

      const userInput = host.querySelector<HTMLInputElement>(
        `input[placeholder="${locales["zh-CN"].translations.admin.auditFilterUser}"]`,
      )!;
      expect(userInput).toBeTruthy();

      const setInputVal = (el: HTMLInputElement, val: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };

      // Type 3 characters within 100ms -> zero intermediate fetches before 250ms!
      await act(async () => {
        setInputVal(userInput, "u");
        await vi.advanceTimersByTimeAsync(50);
        setInputVal(userInput, "us");
        await vi.advanceTimersByTimeAsync(50);
        setInputVal(userInput, "usr");
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(auditCalls).toHaveLength(1);

      // After full 250ms debounce settles -> exactly ONE fetch with user_id=usr
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(auditCalls).toHaveLength(2);
      expect(auditCalls[1]!.url).toContain("user_id=usr");

      // Typing again while an audit fetch is in-flight aborts the superseded request's AbortSignal
      let neverResolve = true;
      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/admin/audit-log")) {
          auditCalls.push({ url, signal: init?.signal });
          if (neverResolve) {
            return new Promise<Response>(() => {});
          }
          return Promise.resolve(
            new Response(JSON.stringify({ items: [] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      }) as typeof fetch;

      await act(async () => {
        setInputVal(userInput, "alice");
        await vi.advanceTimersByTimeAsync(260);
      });
      const hangingCall = auditCalls[auditCalls.length - 1]!;
      expect(hangingCall.url).toContain("user_id=alice");
      expect(hangingCall.signal?.aborted).toBe(false);

      neverResolve = false;
      await act(async () => {
        setInputVal(userInput, "bob");
        await vi.advanceTimersByTimeAsync(260);
      });
      expect(hangingCall.signal?.aborted).toBe(true);
      expect(auditCalls[auditCalls.length - 1]!.url).toContain("user_id=bob");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("useStudioWorkspace discards stale out-of-order loadProject / loadEpisode responses", async () => {
    const { useStudioWorkspace } = await import("@/components/studio/useStudioWorkspace");

    mockStudioApi.health.mockResolvedValue({ online: false, compute: null });
    mockApi.listAskConversations.mockResolvedValue([]);

    let resolveEp1!: (v: unknown) => void;
    let resolveEp2!: (v: unknown) => void;
    mockStudioApi.getEpisode.mockImplementation((eid: string) => {
      if (eid === "ep-1") return new Promise((r) => void (resolveEp1 = r));
      return new Promise((r) => void (resolveEp2 = r));
    });

    let hookApi!: ReturnType<typeof useStudioWorkspace>;
    function Harness() {
      hookApi = useStudioWorkspace();
      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<Harness />));
      });
      await flush();

      // Start ep-1 (slow), then ep-2 (fast) -> ep-2 resolves first, ep-1 resolves late -> ep-2 MUST win!
      let p1!: Promise<void>;
      let p2!: Promise<void>;
      await act(async () => {
        p1 = hookApi.loadEpisode("ep-1");
        p2 = hookApi.loadEpisode("ep-2");
      });

      await act(async () => {
        resolveEp2({ episode: { id: "ep-2", story_text: "STORY_EP2" }, shots: [], project: { slug: "p" } });
        await p2;
      });
      expect(hookApi.storyDraft).toBe("STORY_EP2");

      await act(async () => {
        resolveEp1({ episode: { id: "ep-1", story_text: "STALE_EP1" }, shots: [], project: { slug: "p" } });
        await p1;
      });
      expect(hookApi.storyDraft).toBe("STORY_EP2");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("DevicesView discards out-of-order responses when toggling showArchived rapidly", async () => {
    const { DevicesView } = await import("@/components/devices/DevicesView");
    let resolveInitial!: (v: unknown) => void;
    let resolveArch!: (v: Response) => void;

    mockApi.getDevices.mockImplementation(() => new Promise((r) => void (resolveInitial = r)));
    mockApi.getDevicesFresh.mockResolvedValue([]);

    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (String(url).includes("include_archived=true")) {
        return new Promise<Response>((r) => void (resolveArch = r));
      }
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<DevicesView hideTopBar />));
      });

      // Click "show archived" before initial fetch resolves
      const toggleBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(locales["zh-CN"].translations.devices.showArchived),
      );
      expect(toggleBtn).toBeTruthy();
      await act(async () => {
        toggleBtn!.click();
      });

      // Resolve archived list first
      await act(async () => {
        resolveArch(
          new Response(
            JSON.stringify([
              {
                id: "d-arch",
                device_id: "arch-1234",
                name: "Archived Mac",
                last_heartbeat: null,
                created_at: "2026-12-01T00:00:00Z",
                document_count: 1,
                tools: [],
                is_archived: true,
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      });
      await flush();
      expect(host.textContent).toContain("Archived Mac");

      // Now stale initial non-archived fetch resolves late -> MUST be discarded!
      await act(async () => {
        resolveInitial([
          {
            id: "d-stale",
            device_id: "stale-999",
            name: "Stale Only Device",
            last_heartbeat: null,
            created_at: "2026-12-01T00:00:00Z",
            document_count: 1,
            tools: [],
            is_archived: false,
          },
        ]);
      });
      await flush();
      expect(host.textContent).toContain("Archived Mac");
      expect(host.textContent).not.toContain("Stale Only Device");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("plans/[id] and tasks/[id] wait for useAuth() loading before redirecting so dr_refresh_token recovery succeeds", async () => {
    const PlanPage = (await import("@/app/plans/[id]/page")).default;
    const TaskPage = (await import("@/app/tasks/[id]/page")).default;
    const { storage } = createMemoryStorage(); // Note: dr_token is ABSENT!
    vi.stubGlobal("localStorage", storage);

    mockApi.getPlan.mockResolvedValue({
      id: "plan-1",
      title: "Recovered Plan",
      goal: "Test goal",
      status: "ready",
      steps: [],
    });
    mockApi.getDeviceTask.mockResolvedValue({
      id: "task-1",
      status: "succeeded",
      action: "agent",
      payload: { prompt: "Recovered Task Prompt" },
      created_at: "2026-12-20T10:00:00Z",
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // Auth is still loading (recovering via dr_refresh_token), dr_token is null -> MUST NOT redirect!
      mockParams.id = "plan-1";
      mockAuthState.loading = true;
      mockAuthState.token = null;
      await act(async () => {
        root.render(wrap(<PlanPage />));
      });
      await flush();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      // Once auth recovery finishes with a valid token -> loads plan without redirecting
      mockAuthState.loading = false;
      mockAuthState.token = "recovered-jwt";
      await act(async () => {
        root.render(wrap(<PlanPage />));
      });
      await flush();
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(host.textContent).toContain("Recovered Plan");

      // Same for tasks/[id]: loading=true -> no redirect; then loading=false & token=null -> redirects cleanly
      mockParams.id = "task-1";
      mockAuthState.loading = true;
      mockAuthState.token = null;
      await act(async () => {
        root.render(wrap(<TaskPage />));
      });
      await flush();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      mockAuthState.loading = false;
      mockAuthState.token = null;
      await act(async () => {
        root.render(wrap(<TaskPage />));
      });
      await flush();
      expect(mockRouterReplace).toHaveBeenCalledWith("/auth/login?next=%2Ftasks%2Ftask-1");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("lazy-loads MarkdownViewer in plans/[id], tasks/[id], projects/[id], and daily/[date], and guards clipboard writes & seqRef", () => {
    const lazyPages = [
      "../src/app/plans/[id]/page.tsx",
      "../src/app/tasks/[id]/page.tsx",
      "../src/app/projects/[id]/page.tsx",
      "../src/app/daily/[date]/page.tsx",
    ];
    for (const rel of lazyPages) {
      const src = readFileSync(resolve(__dirname, rel), "utf8");
      expect(src, `${rel} must not statically import MarkdownViewer`).not.toMatch(
        /^import\s+MarkdownViewer\s+from\s+["']@\/components\/viewers\/MarkdownViewer["']/m,
      );
      expect(src, `${rel} must dynamically import MarkdownViewer with ssr: false`).toMatch(
        /dynamic\(\s*\(\)\s*=>\s*import\(["']@\/components\/viewers\/MarkdownViewer["']\)[\s\S]*ssr:\s*false/,
      );
    }

    // Verify zero bare unhandled navigator.clipboard.writeText(...) statements remain in MemoryClient & SkillsClient
    for (const rel of ["../src/app/memory/MemoryClient.tsx", "../src/app/skills/SkillsClient.tsx"]) {
      const src = readFileSync(resolve(__dirname, rel), "utf8");
      const lines = src.split("\n");
      for (const line of lines) {
        if (line.includes("navigator.clipboard.writeText(")) {
          expect(line, `clipboard call in ${rel} must be wrapped with Promise/catch`).toContain("Promise.resolve(");
        }
      }
    }

    // Verify monotonic sequence guards in MemoryClient & ProjectsClient and flashTimerRef in AdminClient
    const memSrc = readFileSync(resolve(__dirname, "../src/app/memory/MemoryClient.tsx"), "utf8");
    expect(memSrc).toContain("entitySelectSeqRef");
    const projSrc = readFileSync(resolve(__dirname, "../src/app/projects/ProjectsClient.tsx"), "utf8");
    expect(projSrc).toContain("projectsReqSeqRef");
    const adminSrc = readFileSync(resolve(__dirname, "../src/app/admin/AdminClient.tsx"), "utf8");
    expect(adminSrc).toContain("flashTimerRef");
  });

  it("ProjectsClient discards out-of-order fetchProjectsList responses when filters change", async () => {
    const ProjectsClient = (await import("@/app/projects/ProjectsClient")).default;
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    let callIdx = 0;

    mockApi.listProjects.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return new Promise((r) => void (resolveFirst = r));
      return new Promise((r) => void (resolveSecond = r));
    });
    mockApi.getDevices.mockResolvedValue([]);
    mockApi.getDevicesFresh.mockResolvedValue([]);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(wrap(<ProjectsClient />));
      });
      expect(callIdx).toBe(1);

      // Open tool filter CustomSelect and choose "Claude Code" while initial fetch is still pending
      const toolBtn = host.querySelector<HTMLButtonElement>('button[aria-label="按工具筛选"]');
      expect(toolBtn).toBeTruthy();
      await act(async () => {
        toolBtn!.click();
      });
      const claudeOption = Array.from(document.body.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Claude Code",
      );
      expect(claudeOption).toBeTruthy();
      await act(async () => {
        claudeOption!.click();
      });
      expect(callIdx).toBe(2);

      // Second (newer) response resolves first
      await act(async () => {
        resolveSecond([
          {
            id: "p-fresh",
            slug: "fresh",
            title: "Fresh Claude Project",
            tool_id: "claude_code",
            source_path: "/tmp/fresh",
            document_count: 5,
            created_at: "2026-12-20T10:00:00Z",
            updated_at: "2026-12-20T10:00:00Z",
          },
        ]);
      });
      await flush();
      expect(host.textContent).toContain("Fresh Claude Project");

      // First (stale) response resolves late -> MUST be discarded!
      await act(async () => {
        resolveFirst([
          {
            id: "p-stale",
            slug: "stale",
            title: "Stale All Project",
            tool_id: "codex",
            source_path: "/tmp/stale",
            document_count: 2,
            created_at: "2026-12-19T10:00:00Z",
            updated_at: "2026-12-19T10:00:00Z",
          },
        ]);
      });
      await flush();
      expect(host.textContent).toContain("Fresh Claude Project");
      expect(host.textContent).not.toContain("Stale All Project");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
