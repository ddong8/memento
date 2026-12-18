// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as THREE from "three";

import { ErrorBoundary } from "../src/components/aurora/ErrorBoundary";
import { splitMarkdownBlocksForStreaming } from "../src/components/viewers/MarkdownViewer";
import { useVisibilityPoll } from "../src/hooks/useVisibilityPoll";
import { disposeThreeScene } from "../src/lib/three-dispose";
import { HistoryDrawer } from "../src/components/ask/HistoryDrawer";
import ConversationViewer from "../src/components/viewers/ConversationViewer";
import { api, type AskConversationSummary, type ConversationMessage } from "../src/lib/api-client";
import zhCN from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ErrorBoundary resilience & recovery", () => {
  it("catches render crashes, renders fallback without leaking crash upward, and recovers on retry", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldThrow = true;

    function FlakyChild() {
      if (shouldThrow) throw new Error("boom-component-crash");
      return <div data-testid="recovered-child">recovered-ok</div>;
    }

    await act(async () => {
      root.render(
        <ErrorBoundary label="TestCard" variant="card">
          <FlakyChild />
        </ErrorBoundary>,
      );
    });

    const fallback = host.querySelector('[data-testid="error-boundary-fallback"]');
    expect(fallback).toBeTruthy();
    expect(host.textContent).toContain("TestCard");

    shouldThrow = false;
    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      /重试|Retry/i.test(b.textContent || ""),
    );
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn!.click();
    });

    expect(host.querySelector('[data-testid="recovered-child"]')?.textContent).toBe("recovered-ok");
    expect(host.querySelector('[data-testid="error-boundary-fallback"]')).toBeNull();
    errSpy.mockRestore();
  });
});

describe("splitMarkdownBlocksForStreaming", () => {
  it("keeps closed paragraphs, fenced code blocks, and display math blocks intact while isolating trailing chunk", () => {
    const longIntro =
      "First paragraph line 1 with enough streaming content to exceed the short-message threshold so block memoization engages cleanly across multi-paragraph responses. " +
      "This ensures long assistant explanations only re-parse the trailing active block while earlier sections stay cached.\nFirst paragraph line 2 with additional explanation text.";
    const md = [
      longIntro,
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "Trailing active paragraph",
    ].join("\n");

    const blocks = splitMarkdownBlocksForStreaming(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toContain("First paragraph line 1");
    expect(blocks[1]).toContain("```ts");
    expect(blocks[1]).toContain("const b = 2;");
    expect(blocks[2]).toContain("E = mc^2");
    expect(blocks[3]).toBe("Trailing active paragraph");
  });

  it("does not prematurely split inside an unclosed fenced code block during streaming", () => {
    const intro =
      "Intro paragraph explaining the algorithm in detail so the markdown payload is long enough to trigger streaming block splitting without cutting an unfinished code fence in half. " +
      "Adding extra narrative context here describing edge cases, memory bounds, and complexity guarantees so the total document length comfortably exceeds the 400-character threshold.";
    const md = `${intro}\n\n\`\`\`python\ndef foo():\n\n    return 42\n\n    # still streaming more lines of code here`;
    const blocks = splitMarkdownBlocksForStreaming(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe(intro);
    expect(blocks[1]).toContain("def foo():");
    expect(blocks[1]).toContain("return 42");
  });
});

describe("useVisibilityPoll", () => {
  it("pauses when hidden, enforces inFlight mutex, respects routePrefix, and aborts on unmount", async () => {
    vi.useFakeTimers();

    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    window.history.replaceState({}, "", "/ask");

    const signals: AbortSignal[] = [];
    let releaseFirst: (() => void) | null = null;
    let callCount = 0;

    function PollHarness({ enabled }: { enabled: boolean }) {
      const [ticks, setTicks] = useState(0);
      useVisibilityPoll(
        async (signal) => {
          signals.push(signal);
          callCount += 1;
          if (callCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          setTicks((v) => v + 1);
        },
        { intervalMs: 1000, enabled, routePrefix: "/ask" },
      );
      return <span data-testid="ticks">{ticks}</span>;
    }

    await act(async () => {
      root.render(<PollHarness enabled={true} />);
    });

    // First tick fires at 1000ms and stays in-flight
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(callCount).toBe(1);

    // Next interval fires while #1 is still in-flight -> skipped by mutex
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(callCount).toBe(1);

    // Finish #1
    await act(async () => {
      releaseFirst?.();
      await Promise.resolve();
    });

    // Hide tab -> no ticks should run
    visibility = "hidden";
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(callCount).toBe(1);

    // Return visible -> catch-up tick runs immediately
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(callCount).toBe(2);

    // Navigate away from /ask -> routePrefix pauses polling
    window.history.replaceState({}, "", "/memory");
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(callCount).toBe(2);

    // Unmount triggers abort on active controller if in-flight
    window.history.replaceState({}, "", "/ask");
    callCount = 0;
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(signals.length).toBeGreaterThanOrEqual(3);
    const activeSignal = signals[signals.length - 1]!;
    expect(activeSignal.aborted).toBe(false);

    act(() => {
      root.unmount();
    });
    expect(activeSignal.aborted).toBe(true);
  });
});

describe("disposeThreeScene", () => {
  it("disposes geometries, materials, all 6 texture slots, renderer, and preserves skipTextures", () => {
    const texMap = { dispose: vi.fn() };
    const texEmissive = { dispose: vi.fn() };
    const texNormal = { dispose: vi.fn() };
    const texRough = { dispose: vi.fn() };
    const texMetal = { dispose: vi.fn() };
    const texAlpha = { dispose: vi.fn() };
    const sharedTex = { dispose: vi.fn() };

    const geo = { dispose: vi.fn() };
    const matA = {
      map: texMap,
      emissiveMap: texEmissive,
      normalMap: texNormal,
      roughnessMap: texRough,
      metalnessMap: texMetal,
      alphaMap: texAlpha,
      dispose: vi.fn(),
    };
    const matB = {
      map: sharedTex,
      dispose: vi.fn(),
    };

    const child = { geometry: geo, material: [matA, matB] };
    const fakeRoot = {
      traverse: (cb: (o: unknown) => void) => {
        cb(fakeRoot);
        cb(child);
      },
    } as unknown as THREE.Object3D;

    const fakeRenderer = {
      dispose: vi.fn(),
      forceContextLoss: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    disposeThreeScene(fakeRoot, fakeRenderer, {
      skipTextures: new Set([sharedTex as unknown as THREE.Texture]),
    });

    expect(geo.dispose).toHaveBeenCalledTimes(1);
    expect(matA.dispose).toHaveBeenCalledTimes(1);
    expect(matB.dispose).toHaveBeenCalledTimes(1);
    expect(texMap.dispose).toHaveBeenCalledTimes(1);
    expect(texEmissive.dispose).toHaveBeenCalledTimes(1);
    expect(texNormal.dispose).toHaveBeenCalledTimes(1);
    expect(texRough.dispose).toHaveBeenCalledTimes(1);
    expect(texMetal.dispose).toHaveBeenCalledTimes(1);
    expect(texAlpha.dispose).toHaveBeenCalledTimes(1);
    expect(sharedTex.dispose).not.toHaveBeenCalled();
    expect(fakeRenderer.dispose).toHaveBeenCalledTimes(1);
    expect(fakeRenderer.forceContextLoss).toHaveBeenCalledTimes(1);
  });
});

describe("long-list viewport windowing", () => {
  it("virtualizes HistoryDrawer when conversation count exceeds 120", async () => {
    const conversations: AskConversationSummary[] = Array.from({ length: 240 }, (_, i) => ({
      id: `conv-${i}`,
      title: `Session #${i}`,
      device_id: "mac-mini",
      message_count: 2,
      updated_at: new Date(Date.now() - i * 60_000).toISOString(),
      created_at: new Date(Date.now() - i * 60_000).toISOString(),
    }));

    await act(async () => {
      root.render(
        <HistoryDrawer
          open={true}
          onClose={() => {}}
          conversations={conversations}
          activeConversationId="conv-0"
          selectedDevice="auto"
          devices={[]}
          projects={[]}
          onSelectConversation={() => {}}
          onStartNewChat={() => {}}
          onDeleteConversation={() => {}}
          onRenameConversation={() => {}}
          onTogglePinConversation={() => {}}
          onOpenSingleShare={() => {}}
          onOpenBatchShare={() => {}}
          isZh={true}
          t={zhCN}
        />,
      );
    });

    const listEl = host.querySelector('[data-virtualized-history="true"]');
    expect(listEl).toBeTruthy();
    // Should render only the visible slice + overscan, far fewer than all 240 rows
    const renderedRows = host.querySelectorAll('[data-virtualized-history="true"] [data-history-item]');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(120);
  });

  it("virtualizes ConversationViewer when message count exceeds 60", async () => {
    const msgs: ConversationMessage[] = Array.from({ length: 90 }, (_, i) => ({
      id: i + 1,
      line_number: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      message_type: i % 2 === 0 ? "user" : "assistant",
      content: `Message body ${i}`,
      timestamp: new Date(Date.now() - (90 - i) * 1000).toISOString(),
      metadata: {},
    }));

    vi.spyOn(api, "getMessages").mockResolvedValue({
      messages: msgs,
      offset: 0,
      limit: msgs.length,
      total: msgs.length,
    });

    await act(async () => {
      root.render(<ConversationViewer documentId="doc-virtual-1" totalMessages={msgs.length} />);
    });

    const container = host.querySelector('[data-virtualized-messages="true"]');
    expect(container).toBeTruthy();
    // Only a bounded subset of the 90 messages should be mounted initially
    const bodyText = container?.textContent || "";
    expect(bodyText).toContain("Message body 0");
    expect(bodyText).not.toContain("Message body 89");
  });
});
