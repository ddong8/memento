// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImagePreview } from "../src/components/viewers/MediaPreview";
import {
  CENTER_MIN_READABLE_WIDTH,
  clampInspectorWidth,
  defaultInspectorWidth,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  maxInspectorWidthForViewport,
  shouldAutoOpenInspector,
  shouldYieldSidebarForInspector,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_EXPANDED_WIDTH,
} from "../src/lib/ask/layout-budget";
import { SidebarProvider, useSidebar } from "../src/lib/sidebar-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("3-column layout width budget across screen sizes", () => {
  it("calibrates default inspector width cleanly from narrow desktop to 4K ultrawide", () => {
    expect(defaultInspectorWidth(1024)).toBe(360);
    expect(defaultInspectorWidth(1280)).toBe(400);
    expect(defaultInspectorWidth(1440)).toBe(440);
    expect(defaultInspectorWidth(1512)).toBe(440);
    expect(defaultInspectorWidth(1920)).toBe(500);
    expect(defaultInspectorWidth(2560)).toBe(560);
  });

  it("auto-opens docked inspector only at >= 1280px and yields left sidebar at 1024–1279px", () => {
    expect(shouldAutoOpenInspector(390)).toBe(false);
    expect(shouldAutoOpenInspector(768)).toBe(false);
    expect(shouldAutoOpenInspector(1024)).toBe(false);
    expect(shouldAutoOpenInspector(1279)).toBe(false);
    expect(shouldAutoOpenInspector(1280)).toBe(true);
    expect(shouldAutoOpenInspector(1920)).toBe(true);

    expect(shouldYieldSidebarForInspector(1023, true)).toBe(false);
    expect(shouldYieldSidebarForInspector(1024, true)).toBe(true);
    expect(shouldYieldSidebarForInspector(1200, true)).toBe(true);
    expect(shouldYieldSidebarForInspector(1279, true)).toBe(true);
    expect(shouldYieldSidebarForInspector(1279, false)).toBe(false);
    expect(shouldYieldSidebarForInspector(1280, true)).toBe(false);
  });

  it("clamps dragged inspector width so the center column always retains >= 480px readable space", () => {
    // 1024px with yielded 68px sidebar: max = 1024 - 68 - 480 = 476
    expect(maxInspectorWidthForViewport(1024, SIDEBAR_COLLAPSED_WIDTH)).toBe(476);
    expect(clampInspectorWidth(840, 1024, SIDEBAR_COLLAPSED_WIDTH)).toBe(476);
    expect(1024 - SIDEBAR_COLLAPSED_WIDTH - clampInspectorWidth(840, 1024, SIDEBAR_COLLAPSED_WIDTH)).toBeGreaterThanOrEqual(
      CENTER_MIN_READABLE_WIDTH,
    );

    // 1280px with 240px sidebar: max = 1280 - 240 - 480 = 560 (used to allow 840px, crushing center to 200px)
    expect(clampInspectorWidth(840, 1280, SIDEBAR_EXPANDED_WIDTH)).toBe(560);
    expect(1280 - SIDEBAR_EXPANDED_WIDTH - clampInspectorWidth(840, 1280, SIDEBAR_EXPANDED_WIDTH)).toBe(
      CENTER_MIN_READABLE_WIDTH,
    );

    // Lower & upper bounds
    expect(clampInspectorWidth(180, 1440, SIDEBAR_EXPANDED_WIDTH)).toBe(INSPECTOR_MIN_WIDTH);
    expect(clampInspectorWidth(1200, 2560, SIDEBAR_EXPANDED_WIDTH)).toBe(INSPECTOR_MAX_WIDTH);
  });
});

describe("SidebarProvider non-destructive auto-yield", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("yields and restores sidebar without overwriting saved user preference, and lets user override via toggle", async () => {
    function Probe() {
      const { collapsed, yielded, toggleCollapsed, setYielded } = useSidebar();
      return (
        <div>
          <span data-testid="state">{`${collapsed}:${Boolean(yielded)}`}</span>
          <button data-testid="yield-on" onClick={() => setYielded?.(true)} type="button">
            on
          </button>
          <button data-testid="yield-off" onClick={() => setYielded?.(false)} type="button">
            off
          </button>
          <button data-testid="toggle" onClick={toggleCollapsed} type="button">
            toggle
          </button>
        </div>
      );
    }

    await act(async () => {
      root.render(
        <SidebarProvider>
          <Probe />
        </SidebarProvider>,
      );
    });

    const state = () => container.querySelector('[data-testid="state"]')?.textContent;
    expect(state()).toBe("false:false");

    // Auto-yield collapses visually without mutating localStorage
    await act(async () => {
      (container.querySelector('[data-testid="yield-on"]') as HTMLButtonElement).click();
    });
    expect(state()).toBe("true:true");
    expect(store.get("memento_sidebar_collapsed")).toBeUndefined();

    // User manually clicking toggle restores expanded state immediately
    await act(async () => {
      (container.querySelector('[data-testid="toggle"]') as HTMLButtonElement).click();
    });
    expect(state()).toBe("false:false");
    expect(store.get("memento_sidebar_collapsed")).toBeUndefined();

    // Re-yielding then clearing returns cleanly to expanded
    await act(async () => {
      (container.querySelector('[data-testid="yield-on"]') as HTMLButtonElement).click();
    });
    expect(state()).toBe("true:true");
    await act(async () => {
      (container.querySelector('[data-testid="yield-off"]') as HTMLButtonElement).click();
    });
    expect(state()).toBe("false:false");
  });
});

describe("3-column CSS & layout structural guards", () => {
  it("uses container queries on .ask-center-pane and unified gutter/content helpers", () => {
    const css = readFileSync(resolve(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toContain("container-name: askpane;");
    expect(css).toContain("@container askpane (min-width: 520px)");
    expect(css).toContain("@container askpane (min-width: 1480px)");
    expect(css).toContain(".ask-gutter-x");
    expect(css).toContain(".ask-content-column");
  });

  it("removes hardcoded tablet-breaking inline width on MediaInspectorPanel and fixed marginRight on ConversationViewer", () => {
    const inspector = readFileSync(resolve(process.cwd(), "src/components/viewers/MediaInspectorPanel.tsx"), "utf8");
    expect(inspector).toContain("lg:w-[var(--panel-dock-width)]");
    expect(inspector).toContain("max-lg:sm:w-[460px]");
    expect(inspector).not.toContain('window.innerWidth < 1024\n            ? { width: "100%" }');

    const viewer = readFileSync(resolve(process.cwd(), "src/components/viewers/ConversationViewer.tsx"), "utf8");
    expect(viewer).toContain("ask-center-pane");
    expect(viewer).not.toContain('clamp(380px, 32vw, 540px)');
  });

  it("centers workbench stage images horizontally and vertically in docked and fullscreen modes", () => {
    const dockedHtml = renderToString(
      createElement(ImagePreview, { src: "https://example.com/demo.webp", alt: "demo", variant: "stage" }),
    );
    expect(dockedHtml).toContain('data-workbench-image-stage="true"');
    expect(dockedHtml).toContain("flex items-center justify-center");
    expect(dockedHtml).toContain("mx-auto");
    expect(dockedHtml).toContain("max-h-[65dvh]");

    const fullHtml = renderToString(
      createElement(ImagePreview, { src: "https://example.com/demo.webp", alt: "demo", variant: "stage", fullScreen: true }),
    );
    expect(fullHtml).toContain("max-h-[calc(100dvh-56px)]");

    const inspector = readFileSync(resolve(process.cwd(), "src/components/viewers/MediaInspectorPanel.tsx"), "utf8");
    expect(inspector).toContain('variant="stage"');
  });
});
