// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFileSyncRefreshScheduler,
  FILE_SYNC_COOLDOWN_MS,
  FILE_SYNC_DEBOUNCE_MS,
} from "../src/lib/ask/file-sync-throttle";
import { CustomSelect } from "../src/components/ui/CustomSelect";
import { useAskWorkspaceCascade } from "../src/components/ask/useAskWorkspaceCascade";
import {
  api,
  invalidateApiCache,
  seedApiEtagCache,
  type AgentCapabilities,
  type DeviceSummary,
  type ProjectSummary,
} from "../src/lib/api-client";
import { invalidateDedupeKey } from "../src/lib/request-dedupe";
import type { AgentSessionItem } from "../src/lib/ask/sessions";
import type { ExecutionMode, Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = resolve(__dirname, "..");

function readWebSource(relPath: string): string {
  return readFileSync(resolve(webRoot, relPath), "utf8");
}

function makeStorage() {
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

describe("getProjectConversations & getAskConversation caching / dedup / ETag", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    const { storage } = makeStorage();
    storage.setItem("dr_token", "test-jwt");
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    invalidateDedupeKey();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("coalesces overlapping getProjectConversations calls, caches within TTL, and isolates targeted invalidation", async () => {
    const requestedUrls: string[] = [];
    let reqSeq = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      reqSeq += 1;
      if (url.includes("/conversations")) {
        const projId = url.includes("/proj-a/") ? "proj-a" : "proj-b";
        return new Response(
          JSON.stringify({
            project: { id: projId, slug: projId, title: projId, source_path: `/repo/${projId}` },
            sessions: [{ session_id: `s-${projId}-${reqSeq}`, title: "T", conversation_id: `c-${reqSeq}`, timestamp: "", message_count: 2 }],
            total_sessions: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify([{ id: "proj-a", title: "A" }, { id: "proj-b", title: "B" }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    // 1) Overlapping calls for proj-a (even "auto" vs undefined deviceId) collapse into 1 HTTP request
    const [r1, r2] = await Promise.all([
      api.getProjectConversations("proj-a", 0, 50, "desc", "auto", { messagesPerSession: 5, artifacts: false }),
      api.getProjectConversations("proj-a", 0, 50, "desc", undefined, { messagesPerSession: 5, artifacts: false }),
    ]);
    expect(r1).toEqual(r2);
    expect(requestedUrls.length).toBe(1);

    // 2) Sequential call within 3s TTL reuses cached response (0 extra fetches)
    vi.advanceTimersByTime(1_500);
    const r3 = await api.getProjectConversations("proj-a", 0, 50, "desc", "auto", { messagesPerSession: 5, artifacts: false });
    expect(r3).toEqual(r1);
    expect(requestedUrls.length).toBe(1);

    // 3) Populate proj-b and listProjects caches
    await api.getProjectConversations("proj-b", 0, 50, "desc", "auto", { messagesPerSession: 5, artifacts: false });
    await api.listProjects("claude_code");
    expect(requestedUrls.length).toBe(3);

    // 4) Targeted invalidation for proj-a ONLY invalidates proj-a/conversations;
    //    proj-b/conversations and listProjects stay cached!
    invalidateApiCache("/api/projects/proj-a/conversations");

    const r4 = await api.getProjectConversations("proj-a", 0, 50, "desc", "auto", { messagesPerSession: 5, artifacts: false });
    expect(r4.sessions[0]?.session_id).not.toBe(r1.sessions[0]?.session_id);
    expect(requestedUrls.length).toBe(4);

    // proj-b and listProjects still hit cache (no additional network fetches)
    await api.getProjectConversations("proj-b", 0, 50, "desc", "auto", { messagesPerSession: 5, artifacts: false });
    await api.listProjects("claude_code");
    expect(requestedUrls.length).toBe(4);
  });

  it("bounds getAskConversation with default limit=40, coalesces inflight requests, and honors HTTP 304 ETag", async () => {
    const calls: Array<{ url: string; ifNoneMatch: string | null }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const ifNoneMatch = headers["If-None-Match"] ?? null;
      calls.push({ url, ifNoneMatch });

      if (calls.length === 1) {
        await firstGate;
        return new Response(
          JSON.stringify({ id: "conv-big", title: "Big", turns: [{ role: "user", content: "hi" }], total_turns: 7984, has_more: true }),
          { status: 200, headers: { "Content-Type": "application/json", ETag: '"etag-v1"' } },
        );
      }
      if (ifNoneMatch === '"etag-v1"') {
        return new Response(null, { status: 304, headers: { ETag: '"etag-v1"' } });
      }
      return new Response(
        JSON.stringify({ id: "conv-big", title: "Big v2", turns: [{ role: "user", content: "hi2" }], total_turns: 7985, has_more: true }),
        { status: 200, headers: { "Content-Type": "application/json", ETag: '"etag-v2"' } },
      );
    }) as typeof fetch;

    // 1) Calling getAskConversation without explicit limit defaults to limit=40 and coalesces overlapping requests
    const p1 = api.getAskConversation("conv-big");
    const p2 = api.getAskConversation("conv-big");
    releaseFirst();
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toContain("/api/ask/conversations/conv-big?limit=40");
    expect(d1.title).toBe("Big");
    expect(d2.title).toBe("Big");

    // 2) Next call validates with If-None-Match and reuses cached response on 304 (0 bytes)
    const d3 = await api.getAskConversation("conv-big");
    expect(calls.length).toBe(2);
    expect(calls[1]!.ifNoneMatch).toBe('"etag-v1"');
    expect(d3.title).toBe("Big");

    // 3) After targeted invalidation, If-None-Match is cleared and fresh 200 is returned
    invalidateApiCache("/api/ask/conversations/conv-big");
    const d4 = await api.getAskConversation("conv-big");
    expect(calls.length).toBe(3);
    expect(calls[2]!.ifNoneMatch).toBeNull();
    expect(d4.title).toBe("Big v2");

    // 4) Seeded ETag from local snapshot works on cold open too
    invalidateApiCache("/api/ask/conversations/conv-seeded");
    seedApiEtagCache("/api/ask/conversations/conv-seeded?limit=40", '"etag-v1"', {
      id: "conv-seeded",
      title: "Seeded",
      turns: [],
    });
    const seeded = await api.getAskConversation("conv-seeded");
    expect(calls[3]!.ifNoneMatch).toBe('"etag-v1"');
    expect(seeded.title).toBe("Seeded");
  });
});

describe("file-sync throttling & useAskWorkspaceCascade storm protection", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    const { storage } = makeStorage();
    storage.setItem("dr_token", "test-jwt");
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    invalidateDedupeKey();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rate-limits 1-per-second delta storms to <=1 refresh per 15s cooldown with trailing settle, defers when hidden, and flushes immediately on manual open", () => {
    let hidden = false;
    const fired: Array<{ toolId: string; reason: string; at: number }> = [];
    const start = Date.now();
    const scheduler = createFileSyncRefreshScheduler({
      isHidden: () => hidden,
      onRefresh: (toolId, reason) => fired.push({ toolId, reason, at: Date.now() - start }),
    });

    // Simulate 35 consecutive transcript delta events arriving every 1s (previously caused 35 req/min!)
    for (let sec = 0; sec < 35; sec++) {
      scheduler.notify("claude_code");
      vi.advanceTimersByTime(1_000);
    }
    // Let final trailing cooldown settle
    vi.advanceTimersByTime(FILE_SYNC_COOLDOWN_MS + FILE_SYNC_DEBOUNCE_MS);

    // At most 4 refreshes across the entire 35-second wave (each spaced >= 15s apart)
    expect(fired.length).toBeGreaterThanOrEqual(2);
    expect(fired.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < fired.length; i++) {
      expect(fired[i]!.at - fired[i - 1]!.at).toBeGreaterThanOrEqual(FILE_SYNC_COOLDOWN_MS);
    }

    // While hidden, rapid events trigger ZERO refreshes
    const beforeHiddenCount = fired.length;
    hidden = true;
    for (let i = 0; i < 20; i++) {
      scheduler.notify("claude_code");
      vi.advanceTimersByTime(1_000);
    }
    expect(fired.length).toBe(beforeHiddenCount);
    expect(scheduler.hasPending()).toBe(true);

    // Returning to visible flushes ONCE immediately (cooldown already elapsed while hidden)
    hidden = false;
    scheduler.onVisibilityVisible();
    expect(fired.length).toBe(beforeHiddenCount + 1);
    expect(fired[fired.length - 1]!.reason).toBe("visibility");

    // A new delta arrives inside the 15s cooldown -> deferred in background, but explicit manual open flushes immediately!
    vi.advanceTimersByTime(1_000);
    scheduler.notify("claude_code");
    expect(fired.length).toBe(beforeHiddenCount + 1);
    expect(scheduler.hasPending()).toBe(true);

    const flushed = scheduler.flushNow("claude_code");
    expect(flushed).toBe(true);
    expect(fired.length).toBe(beforeHiddenCount + 2);
    expect(fired[fired.length - 1]!.reason).toBe("manual");
    expect(scheduler.hasPending()).toBe(false);

    scheduler.dispose();
  });

  it("useAskWorkspaceCascade throttles file_synced bursts, defers when tab hidden, uses targeted cache invalidation, and refreshes on selector open", async () => {
    const projectConvFetches: string[] = [];
    const listProjectFetches: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/devices")) {
        return new Response(JSON.stringify([{ id: "d1", device_id: "mac-1", name: "Mac", online: true }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/ask/capabilities")) {
        return new Response(JSON.stringify({ tool: "claude", models: [], default_model: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/conversations")) {
        projectConvFetches.push(url);
        return new Response(
          JSON.stringify({
            project: { id: "proj-1", slug: "proj-1", title: "Memento", source_path: "/repo" },
            sessions: [
              {
                session_id: `sess-${projectConvFetches.length}`,
                title: `Session #${projectConvFetches.length}`,
                conversation_id: `doc-${projectConvFetches.length}`,
                timestamp: "2026-12-20T14:00:00Z",
                message_count: 3,
              },
            ],
            total_sessions: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/projects")) {
        listProjectFetches.push(url);
        return new Response(JSON.stringify([{ id: "proj-1", title: "Memento" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    // Seed listProjects and a second project's conversations to verify targeted invalidation does NOT nuke them
    await api.listProjects("claude_code", "mac-1");
    await api.getProjectConversations("proj-other", 0, 50, "desc", "mac-1", { messagesPerSession: 5, artifacts: false });
    expect(listProjectFetches.length).toBe(1);
    expect(projectConvFetches.length).toBe(1);

    const fileSyncedBridge: { current: ((toolId: string) => void) | null } = { current: null };
    let triggerManualOpen: (() => void) | null = null;

    function Harness() {
      const [devices, setDevices] = useState<DeviceSummary[]>([]);
      const devicesRef = useRef<DeviceSummary[]>(devices);
      const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
      const [selectedDevice, setSelectedDevice] = useState("mac-1");
      const selectedDeviceRef = useRef("mac-1");
      const codeDeviceRef = useRef("");
      const [, setCodeDevice] = useState("");
      const [executionMode, setExecutionMode] = useState<ExecutionMode>("claude");
      const executionModeRef = useRef<ExecutionMode>("claude");
      const [selectedModel, setSelectedModel] = useState("");
      const [isCustomModel, setIsCustomModel] = useState(false);
      const [, setCapabilities] = useState<AgentCapabilities | null>(null);
      const [projects, setProjects] = useState<ProjectSummary[]>([
        {
          id: "proj-1",
          slug: "memento",
          title: "Memento",
          tool_id: "claude_code",
          source_path: "/repo",
          visibility: "private",
          document_count: 1,
          created_at: "",
          updated_at: null,
        },
      ]);
      const projectsRef = useRef(projects);
      const selectedProjectIdRef = useRef("proj-1");
      const [, setSelectedProjectId] = useState("proj-1");
      const selectedProjectTitleRef = useRef("Memento");
      const [, setSelectedProjectTitle] = useState("Memento");
      const [sessions, setSessions] = useState<AgentSessionItem[]>([]);
      const [selectedSessionId, setSelectedSessionId] = useState("");
      const [, setLoadingSessions] = useState(false);
      const [, setCompactMode] = useState(false);
      const [, setSessionCosts] = useState({});
      const [sessionPreview, setSessionPreview] = useState<{ convId: string; sid: string; turns: Turn[] } | null>(null);
      const [emptyConvId, setEmptyConvId] = useState<string | null>(null);
      const cwdRef = useRef("/repo");
      const [, setCwd] = useState("/repo");
      const [, setShowCwd] = useState(true);
      const activeConversationIdRef = useRef<string | null>("conv-1");
      const [turns, setTurns] = useState<Turn[]>([]);
      const turnsRef = useRef<Turn[]>([]);
      const [, setHasMoreTurns] = useState(false);
      const [, setTotalTurns] = useState(0);
      const streamingRef = useRef(true);
      const isRestoringRef = useRef(false);
      const configLockedRef = useRef(false);
      const cascadeGenRef = useRef(0);
      const sessionsReqRef = useRef(0);
      const capsReqRef = useRef(0);
      const autoPinnedRef = useRef("");
      const pendingScrollToBottomRef = useRef(false);
      const loadProjectsRef = useRef(null);
      const attachRunRef = useRef(null);
      const refreshQuotasNowRef = useRef(null);

      const cascade = useAskWorkspaceCascade({
        devices,
        setDevices,
        devicesRef,
        devicesLoadedRef,
        selectedDevice,
        setSelectedDevice,
        selectedDeviceRef,
        codeDeviceRef,
        setCodeDevice,
        executionMode,
        setExecutionMode,
        executionModeRef,
        selectedModel,
        setSelectedModel,
        isCustomModel,
        setIsCustomModel,
        setCapabilities,
        projects,
        setProjects,
        projectsRef,
        selectedProjectIdRef,
        setSelectedProjectId,
        selectedProjectTitleRef,
        setSelectedProjectTitle,
        sessions,
        setSessions,
        selectedSessionId,
        setSelectedSessionId,
        setLoadingSessions,
        setCompactMode,
        sessionCostTick: 0,
        setSessionCosts,
        sessionPreview,
        setSessionPreview,
        emptyConvId,
        setEmptyConvId,
        cwdRef,
        setCwd,
        setShowCwd,
        conversations: [],
        activeConversationId: "conv-1",
        activeConversationIdRef,
        turns,
        setTurns,
        turnsRef,
        setHasMoreTurns,
        setTotalTurns,
        streaming: true,
        streamingRef,
        isRestoringRef,
        configLockedRef,
        cascadeGenRef,
        sessionsReqRef,
        capsReqRef,
        autoPinnedRef,
        pendingScrollToBottomRef,
        loadProjectsRef,
        attachRunRef,
        refreshQuotasNowRef,
        onConversationFileSyncedRef: fileSyncedBridge,
        folderDev: (d) => d,
        normalizeDeviceId: (d) => d || "auto",
        persistCurrentConfig: () => {},
        takeOverCascade: () => {},
        detachStream: () => {},
        startNewChat: () => {},
        loadConversation: async () => {},
        loadConversations: async () => {},
        upsertConversationSummary: () => {},
        scrollConversationToBottom: () => {},
        isZh: true,
      });

      triggerManualOpen = cascade.refreshSessionsOnOpen;
      return <div data-sessions={sessions.length} />;
    }

    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
      });

      const baseProjConvCount = projectConvFetches.length;

      // Rapid 20-second burst (1 delta/sec) for active tool "claude_code"
      for (let i = 0; i < 20; i++) {
        await act(async () => {
          fileSyncedBridge.current?.("claude_code");
          vi.advanceTimersByTime(1_000);
        });
      }
      // Only 2 background refreshes in 20 seconds (t=3s and t=18s), NOT 20!
      const afterBurst = projectConvFetches.length - baseProjConvCount;
      expect(afterBurst).toBe(2);

      // Verify targeted invalidation preserved listProjects & proj-other caches!
      await api.listProjects("claude_code", "mac-1");
      await api.getProjectConversations("proj-other", 0, 50, "desc", "mac-1", { messagesPerSession: 5, artifacts: false });
      expect(listProjectFetches.length).toBe(1);
      expect(projectConvFetches.length).toBe(baseProjConvCount + afterBurst);

      // While hidden, deltas cause 0 fetches until tab becomes visible again
      visibility = "hidden";
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          fileSyncedBridge.current?.("claude_code");
          vi.advanceTimersByTime(2_000);
        });
      }
      expect(projectConvFetches.length).toBe(baseProjConvCount + afterBurst);

      visibility = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(projectConvFetches.length).toBe(baseProjConvCount + afterBurst + 1);

      // Explicit session selector open immediately fetches when a new delta arrived during cooldown
      await act(async () => {
        vi.advanceTimersByTime(1_000);
        fileSyncedBridge.current?.("claude_code");
      });
      const beforeManual = projectConvFetches.length;
      await act(async () => {
        triggerManualOpen?.();
        await Promise.resolve();
      });
      expect(projectConvFetches.length).toBe(beforeManual + 1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("CustomSelect invokes onOpen when opening dropdown menu", async () => {
    const onOpen = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <CustomSelect
            value="a"
            onChange={() => {}}
            onOpen={onOpen}
            options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }]}
            ariaLabel="Session select"
          />,
        );
      });
      const btn = host.querySelector('button[aria-label="Session select"]') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      await act(async () => {
        btn.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(1);
      // Closing should not fire onOpen again
      await act(async () => {
        btn.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("web bundle splitting & layout hygiene guards", () => {
  it("keeps auth-context decoupled from ask/cache, UserMenu decoupled from MobileConnectModal, and heavy route views dynamically split", () => {
    const authCtx = readWebSource("src/lib/auth-context.tsx");
    expect(authCtx).not.toContain('from "./ask/cache"');
    expect(authCtx).toContain('from "./ask/cache-reset"');

    const userMenu = readWebSource("src/components/UserMenu.tsx");
    expect(userMenu).not.toContain("@/components/server/MobileConnectModal");
    expect(userMenu).toContain("@/components/server/mobile-connect-trigger");

    const clientLayout = readWebSource("src/app/client-layout.tsx");
    expect(clientLayout).toContain('import("@/components/layout/AuthenticatedAppShell")');
    expect(clientLayout).not.toContain('from "@/lib/plugins-context"');
    expect(clientLayout).not.toContain('from "@/lib/device-context"');
    expect(clientLayout).not.toContain('from "@/components/layout/RouteKeepAlive"');

    const authedShell = readWebSource("src/components/layout/AuthenticatedAppShell.tsx");
    expect(authedShell).toContain('import Sidebar from "@/components/layout/Sidebar"');
    expect(authedShell).toContain('import Header from "@/components/layout/Header"');
    expect(authedShell).toContain('import("@/components/agent/ActiveRunsMonitor")');
    expect(authedShell).toContain('import RouteKeepAlive from "@/components/layout/RouteKeepAlive"');

    const profilePage = readWebSource("src/app/profile/page.tsx");
    expect(profilePage).not.toContain('from "@/components/UserMenu"');
    expect(profilePage).not.toContain('from "@/components/server/MobileConnectModal"');
    expect(profilePage).toContain('import("@/components/profile/LLMSettingsView")');
    expect(profilePage).toContain('import("@/components/devices/DevicesView")');
    expect(profilePage).toContain('import("@/components/life/LifeRhythmView")');

    const memoryClient = readWebSource("src/app/memory/MemoryClient.tsx");
    expect(memoryClient).toContain('import("@/components/viewers/MarkdownViewer")');
    expect(memoryClient).toContain('import("@/components/memory/MemorySearch")');
    expect(memoryClient).toContain('import("@/components/memory/DreamingPanel")');
    expect(memoryClient).toContain("{shareOpen && (");

    const personaPage = readWebSource("src/app/memory/persona/page.tsx");
    expect(personaPage).toContain('import("@/components/persona/DigitalTwinAvatar3D")');
    expect(personaPage).toContain('import("@/components/persona/CartoonPersonaStage")');
    expect(personaPage).toContain('import("@/components/persona-page/PersonaBlueprintTab")');
    expect(personaPage).toContain('import("@/components/persona-page/PersonaSourceTab")');

    const skillsClient = readWebSource("src/app/skills/SkillsClient.tsx");
    expect(skillsClient).toContain('import("@/components/viewers/MarkdownViewer")');

    const tasksClient = readWebSource("src/app/tasks/TasksClient.tsx");
    expect(tasksClient).toContain('import("@/components/viewers/MarkdownViewer")');

    const docView = readWebSource("src/components/documents/DocumentViewClient.tsx");
    expect(docView).not.toMatch(/import\s+\{[^}]*VideoPlayer[^}]*\}\s+from\s+"@\/components\/viewers\/MediaPreview"/);
    expect(docView).toContain('import("@/components/viewers/MediaPreview")');
    expect(docView).toContain('import("@/components/viewers/MarkdownViewer")');

    const cascadeSrc = readWebSource("src/components/ask/useAskWorkspaceCascade.ts");
    expect(cascadeSrc).not.toContain('invalidateApiCache("/api/projects")');
    expect(cascadeSrc).toContain("invalidateApiCache(`/api/projects/${projId}/conversations`)");
  });
});
