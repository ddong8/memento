// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAskRuntimeRefs } from "@/hooks/ask/useAskRuntimeRefs";
import { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import { startDevicePolling } from "@/lib/ask/device-polling";
import {
  buildMobileConversationsSnapshot,
  postMobileConversationsSnapshot,
  resetMobileSnapshotBridgeForTests,
} from "@/lib/ask/mobile-snapshot";
import { officeKind } from "@/lib/office-kind";
import { DIFF_PROGRESSIVE_LINE_LIMIT, GitDiffViewTab } from "@/components/ask/git-diff/GitDiffViewTab";
import { resetThemeSyncStateForTests, ThemeProvider, useTheme } from "@/lib/theme-context";
import zhCN from "@/lib/i18n/zh-CN";
import type { AskConversationSummary, DeviceSummary, GitDiffFile } from "@/lib/api-client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(__dirname, "../../..");
const readSource = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

describe("P0: AskPage runtime refs, selection handles & device polling stability", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns a referentially stable useAskRuntimeRefs object across unrelated re-renders", async () => {
    const capturedRefs: unknown[] = [];
    let bumpTick!: () => void;

    function Harness() {
      const [tick, setTick] = useState(0);
      bumpTick = () => setTick((v) => v + 1);
      const rt = useAskRuntimeRefs(null);
      capturedRefs.push(rt);
      return <div data-tick={tick} />;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      bumpTick();
    });
    await act(async () => {
      bumpTick();
    });

    expect(capturedRefs.length).toBeGreaterThanOrEqual(3);
    expect(new Set(capturedRefs).size).toBe(1);
  });

  it("keeps selection.handles referentially stable so startDevicePolling never tears down or restarts on unrelated renders", async () => {
    vi.useFakeTimers();
    const startCount = vi.fn();
    const stopCount = vi.fn();
    let triggerUnrelatedState!: () => void;
    const handlesRefs: unknown[] = [];

    function Harness() {
      const [unrelated, setUnrelated] = useState(0);
      const selection = useAskSelectionState({
        askCache: null,
        initSnap: null,
        idParam: null,
        deviceParam: null,
        modeParam: null,
      });
      const selectionHandles = selection.handles;
      handlesRefs.push(selectionHandles);

      triggerUnrelatedState = () => {
        setUnrelated((n) => n + 1);
        selection.setCwd(`/workspace/${unrelated + 1}`);
        selection.setHistoryOpen((v) => !v);
      };

      useEffect(() => {
        startCount();
        const stop = startDevicePolling<DeviceSummary>({
          fetch: async () => [
            {
              id: "d-mac-1",
              device_id: "mac-1",
              name: "Mac",
              collector_version: "1.0.0",
              last_heartbeat: null,
              document_count: 0,
              online: true,
            },
          ],
          current: () => selectionHandles.devicesRef.current,
          apply: (list) => selectionHandles.applyPolledDevices(list),
          visible: () => true,
          onVisibilityChange: () => () => {},
        });
        return () => {
          stopCount();
          stop();
        };
      }, [selectionHandles]);

      return <div data-unrelated={unrelated} data-cwd={selection.cwd} />;
    }

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      expect(startCount).toHaveBeenCalledTimes(1);
      expect(stopCount).toHaveBeenCalledTimes(0);

      for (let i = 0; i < 4; i++) {
        await act(async () => {
          triggerUnrelatedState();
        });
      }

      // handles stayed identical across all state transitions and polling was never torn down
      expect(new Set(handlesRefs).size).toBe(1);
      expect(startCount).toHaveBeenCalledTimes(1);
      expect(stopCount).toHaveBeenCalledTimes(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("P0: Web <-> Mobile WebView bridge protocols", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    resetMobileSnapshotBridgeForTests();
  });

  afterEach(() => {
    resetMobileSnapshotBridgeForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("posts sse_status on connection transitions and immediately reconnects SSE on memento_api_base_changed", async () => {
    const enc = new TextEncoder();
    const store = new Map<string, string>([
      ["dr_token", "tok-bridge"],
      ["memento_custom_server", "http://192.168.1.50:8770"],
    ]);
    const winListeners = new Map<string, Set<() => void>>();
    const posted: Array<Record<string, unknown>> = [];
    const fetchCalls: Array<{ url: string; ctrl?: ReadableStreamDefaultController<Uint8Array> }> = [];

    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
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
      ReactNativeWebView: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const entry: { url: string; ctrl?: ReadableStreamDefaultController<Uint8Array> } = { url };
      fetchCalls.push(entry);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
          try {
            entry.ctrl?.error(new DOMException("aborted", "AbortError"));
          } catch {
            // closed
          }
        });
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (entry.ctrl = c) });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");
    live.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("http://192.168.1.50:8770/api/events/stream");

    // Keepalive marks connected -> posts { type: "sse_status", connected: true }
    fetchCalls[0]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual([{ type: "sse_status", connected: true }]);

    // Mobile switches route from LAN to Relay and dispatches memento_api_base_changed
    store.set("memento_custom_server", "https://relay.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv");
    for (const fn of winListeners.get("memento_api_base_changed") ?? []) fn();
    await vi.advanceTimersByTimeAsync(10);

    // Old connection aborted (notifying connected: false), new SSE opened against new API base immediately
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.url).toBe("https://relay.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv/api/events/stream");
    expect(posted).toEqual([
      { type: "sse_status", connected: true },
      { type: "sse_status", connected: false },
    ]);

    fetchCalls[1]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":2}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual([
      { type: "sse_status", connected: true },
      { type: "sse_status", connected: false },
      { type: "sse_status", connected: true },
    ]);
    live.resetLiveEvents();
  });

  it("clears api-client response cache, ETags, and shared run status on memento_api_base_changed", async () => {
    const store = new Map<string, string>([
      ["dr_token", "tok-cache"],
      ["memento_custom_server", "http://192.168.1.50:8770"],
    ]);
    const winListeners = new Map<string, Set<() => void>>();
    const requested: Array<{ url: string; ifNoneMatch: string | null }> = [];

    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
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
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requested.push({ url, ifNoneMatch: headers["If-None-Match"] ?? null });
      if (url.includes("/api/ask/runs")) {
        return new Response(JSON.stringify([{ conversation_id: url.includes("relay") ? "new-run" : "old-run", started_at: 1, elapsed_seconds: 1, done: false }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([{ id: url.includes("relay") ? "relay-proj" : "lan-proj", title: "P" }]), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"etag-lan-1"' },
      });
    });

    const { api } = await import("../src/lib/api-client");

    // Populate both GET cache and shared listAskRuns cache against LAN base
    const p1 = await api.listProjects("claude_code");
    const r1 = await api.listAskRuns(0);
    expect(p1[0]?.id).toBe("lan-proj");
    expect(r1[0]?.conversation_id).toBe("old-run");
    expect(requested).toHaveLength(2);

    // Switch base to Relay and dispatch memento_api_base_changed
    store.set("memento_custom_server", "https://relay.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv");
    for (const fn of winListeners.get("memento_api_base_changed") ?? []) fn();

    // Immediately hits the new base with no stale cached response or stale ETag
    const p2 = await api.listProjects("claude_code");
    const r2 = await api.listAskRuns(0);
    expect(p2[0]?.id).toBe("relay-proj");
    expect(r2[0]?.conversation_id).toBe("new-run");
    expect(requested).toHaveLength(4);
    expect(requested[2]!.url).toContain("https://relay.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv/api/projects");
    expect(requested[2]!.ifNoneMatch).toBeNull();
    expect(requested[3]!.url).toContain("https://relay.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv/api/ask/runs");
  });

  it("throttled-posts top-10 conversation snapshots to ReactNativeWebView matching mobile schema", () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal("window", {
      ReactNativeWebView: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
    });

    const makeConv = (i: number, title = `会话 ${i}`): AskConversationSummary => ({
      id: `conv-${i}`,
      title,
      created_at: "2026-12-21T08:00:00Z",
      updated_at: "2026-12-21T10:30:00Z",
      device_id: "mac-1",
      message_count: 4,
    });

    const twelve = Array.from({ length: 12 }, (_, i) => makeConv(i + 1));
    const built = buildMobileConversationsSnapshot(twelve);
    expect(built).toHaveLength(10);
    expect(built[0]).toMatchObject({ id: "conv-1", title: "会话 1" });
    expect(typeof built[0]!.time).toBe("string");

    // 1) First call posts immediately with type: "snapshot" and top 10 conversations
    expect(postMobileConversationsSnapshot(twelve, { throttleMs: 5_000 })).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "snapshot" });
    expect((posted[0]!.conversations as unknown[]).length).toBe(10);

    // 2) Identical payload is deduplicated (no extra post)
    expect(postMobileConversationsSnapshot(twelve, { throttleMs: 5_000 })).toBe(false);
    expect(posted).toHaveLength(1);

    // 3) Changed payload within throttle window is deferred until throttle window expires
    const updated = [makeConv(1, "会话 1（已更新）"), ...twelve.slice(1)];
    expect(postMobileConversationsSnapshot(updated, { throttleMs: 5_000 })).toBe(false);
    expect(posted).toHaveLength(1);

    vi.advanceTimersByTime(5_000);
    expect(posted).toHaveLength(2);
    expect((posted[1]!.conversations as Array<{ title: string }>)[0]!.title).toBe("会话 1（已更新）");
  });
});

describe("P1: Service Worker video cache protection, bundle guards & progressive GitDiffViewTab", () => {
  it("Service Worker activate event deletes outdated memento-static-* caches while preserving memento-video-cache-v1", async () => {
    const swSrc = readSource("apps/web/public/sw.js");
    const listeners = new Map<string, (ev: unknown) => void>();
    const deleted: string[] = [];
    const existingKeys = ["memento-static-v4", "memento-static-v5", "memento-video-cache-v1", "other-cache"];

    const fakeSelf = {
      location: { origin: "https://mem.ihasy.com" },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(async () => {}) },
      addEventListener: (ev: string, fn: (e: unknown) => void) => listeners.set(ev, fn),
    };
    const fakeCaches = {
      keys: vi.fn(async () => existingKeys),
      delete: vi.fn(async (k: string) => {
        deleted.push(k);
        return true;
      }),
    };

    new Function("self", "caches", swSrc)(fakeSelf, fakeCaches);
    const activateHandler = listeners.get("activate");
    expect(activateHandler).toBeDefined();

    let waitPromise: Promise<unknown> | undefined;
    activateHandler!({
      waitUntil: (p: Promise<unknown>) => {
        waitPromise = p;
      },
    });
    await waitPromise;

    expect(deleted).toEqual(["memento-static-v4"]);
    expect(deleted).not.toContain("memento-video-cache-v1");
    expect(deleted).not.toContain("memento-static-v5");
  });

  it("enforces lazy splits for MediaInspectorPanel, OfficeDocViewer, AdminClient, and named Three.js imports", () => {
    expect(officeKind("docx")).toBe("docx");
    expect(officeKind("pptx")).toBe("pptx");
    expect(officeKind("xlsx")).toBe("xlsx");
    expect(officeKind("pdf")).toBeNull();

    const askPage = readSource("apps/web/src/app/ask/page.tsx");
    expect(askPage).toContain("!inspector || !inspector.isOpen || !inspector.activeMedia");

    const convViewer = readSource("apps/web/src/components/viewers/ConversationViewer.tsx");
    expect(convViewer).toContain("inspector?.isOpen && inspector.activeMedia && <MediaInspectorPanel />");

    const panelSrc = readSource("apps/web/src/components/viewers/MediaInspectorPanel.tsx");
    expect(panelSrc).toContain('import("./VideoPlayer")');
    expect(panelSrc).toContain('import("./AudioPlayer")');
    expect(panelSrc).toContain('import("./MarkdownDocViewer")');
    expect(panelSrc).toContain('from "./ImagePreview"');
    expect(panelSrc).not.toMatch(/import\s*\{[^}]*VideoPlayer[^}]*\}\s*from/);

    const officeDocSrc = readSource("apps/web/src/components/viewers/OfficeDocViewer.tsx");
    expect(officeDocSrc).toContain('from "@/lib/office-kind"');
    expect(officeDocSrc).not.toContain('from "@/lib/office-preview"');

    const officePreviewSrc = readSource("apps/web/src/lib/office-preview.ts");
    expect(officePreviewSrc).toContain('import { unzip } from "fflate"');
    expect(officePreviewSrc).not.toContain("unzipSync");

    const adminClientSrc = readSource("apps/web/src/app/admin/AdminClient.tsx");
    expect(adminClientSrc).toContain('import("@/components/admin/AdminMetricsPanel")');
    expect(adminClientSrc).not.toMatch(/import\s*\{\s*AdminMetricsPanel\s*\}\s*from/);

    for (const threeFile of [
      "apps/web/src/components/memory/MemoryGalaxy3D.tsx",
      "apps/web/src/components/skills/SkillMatrix3D.tsx",
      "apps/web/src/components/persona/CartoonAvatar3D.ts",
      "apps/web/src/components/persona/avatar3d/scene-builder.ts",
      "apps/web/src/components/persona/avatar3d/stage-runtime.ts",
    ]) {
      const src = readSource(threeFile);
      expect(src, `${threeFile} must not use namespace import * as THREE`).not.toContain('import * as THREE from "three"');
    }
  });

  it("progressively collapses GitDiffViewTab diffs exceeding 400 lines and expands remaining lines on click", async () => {
    const bigLines = Array.from({ length: 520 }, (_, i) => ({
      type: "add" as const,
      old_line: null,
      new_line: i + 1,
      content: `const line_${i + 1} = ${i + 1};`,
    }));
    const bigFile: GitDiffFile = {
      path: "package-lock.json",
      status: "M",
      binary: false,
      additions: 520,
      deletions: 0,
      hunks: [
        { header: "@@ -1,0 +1,260 @@", old_start: 1, old_lines: 0, new_start: 1, new_lines: 260, lines: bigLines.slice(0, 260) },
        { header: "@@ -261,0 +261,260 @@", old_start: 261, old_lines: 0, new_start: 261, new_lines: 260, lines: bigLines.slice(260) },
      ],
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <GitDiffViewTab
            gd={zhCN.gitDiff}
            files={[bigFile]}
            activeFile={bigFile}
            selectedScopeValue=""
            latestCommit={undefined}
            commentCountByFile={new Map()}
            commentsByAnchor={new Map()}
            diffSearch=""
            diffLayout="unified"
            activeFileSplitHunks={null}
            draftAnchor={null}
            draftText=""
            onSelectPath={() => {}}
            onScopeChange={() => {}}
            onDiffSearchChange={() => {}}
            onToggleDiffLayout={() => {}}
            onLineClick={() => {}}
            onDeleteComment={() => {}}
            onDraftTextChange={() => {}}
            onCancelDraft={() => {}}
            onSaveComment={() => {}}
          />,
        );
      });

      expect(DIFF_PROGRESSIVE_LINE_LIMIT).toBe(400);
      expect(host.textContent).toContain("const line_400 = 400;");
      expect(host.textContent).not.toContain("const line_401 = 401;");
      expect(host.textContent).toContain("展开其余 120 行");

      const expandBtn = host.querySelector<HTMLButtonElement>('[data-testid="diff-expand-all-remaining"]');
      expect(expandBtn).not.toBeNull();
      await act(async () => {
        expandBtn!.click();
      });

      expect(host.textContent).toContain("const line_520 = 520;");
      expect(host.querySelector('[data-testid="diff-expand-all-remaining"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("P2: Theme deduplication, shared ResizeObserver, and visibility-aware polling", () => {
  afterEach(() => {
    resetThemeSyncStateForTests();
    delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("skips redundant setAttribute / getComputedStyle on unchanged focus and deduplicates mobile theme bridge messages", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    });
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).ReactNativeWebView = { postMessage };
    resetThemeSyncStateForTests();

    const setAttrSpy = vi.spyOn(document.documentElement, "setAttribute");
    const computedSpy = vi.spyOn(window, "getComputedStyle");

    let switchTheme!: () => void;
    function Driver() {
      const { toggleTheme } = useTheme();
      switchTheme = toggleTheme;
      return <div />;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <ThemeProvider>
            <Driver />
          </ThemeProvider>,
        );
      });

      expect(postMessage).toHaveBeenCalledTimes(1);
      const attrsAfterMount = setAttrSpy.mock.calls.length;
      const computedAfterMount = computedSpy.mock.calls.length;

      // Repeated focus and app-active wakeups with unchanged theme/skin/glass perform 0 DOM writes,
      // 0 getComputedStyle reads, and 0 duplicate mobile postMessage calls.
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("memento_app_active"));
        window.dispatchEvent(new Event("focus"));
      });

      expect(setAttrSpy.mock.calls.length).toBe(attrsAfterMount);
      expect(computedSpy.mock.calls.length).toBe(computedAfterMount);
      expect(postMessage).toHaveBeenCalledTimes(1);

      // Actually toggling theme updates attributes, computes new tokens, and posts once to mobile bridge.
      await act(async () => {
        switchTheme();
      });
      expect(postMessage).toHaveBeenCalledTimes(2);
      const lastMsg = JSON.parse(postMessage.mock.calls[1]![0] as string) as { type: string; dark: boolean };
      expect(lastMsg.type).toBe("theme");
      expect(lastMsg.dark).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("uses single shared ResizeObserver in AskMessageList and visibility-aware polling in AdminMetricsPanel & CollectorView", () => {
    const turnRowSrc = readSource("apps/web/src/components/ask/AskTurnRow.tsx");
    expect(turnRowSrc).not.toContain("ResizeObserver");
    expect(turnRowSrc).toContain("!isNearEnd && !virtualized");

    const msgListSrc = readSource("apps/web/src/components/ask/AskMessageList.tsx");
    expect(msgListSrc).toContain("sharedRowObserverRef");

    const metricsSrc = readSource("apps/web/src/components/admin/AdminMetricsPanel.tsx");
    expect(metricsSrc).toContain("useVisibilityPoll");
    expect(metricsSrc).not.toContain("setInterval");

    const collectorSrc = readSource("apps/web/src/components/collector/CollectorView.tsx");
    expect(collectorSrc).toContain("useVisibilityPoll");
    expect(collectorSrc).not.toContain("setInterval");
  });
});
