// @vitest-environment happy-dom
import React, { act } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
}));

vi.mock("next/dynamic", () => ({
  default: () => function DynamicStub() { return null; },
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import ClientLayout from "../src/app/client-layout";
import { Landing } from "../src/components/landing/Landing";

function renderServerHtml(): string {
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  try {
    // Emulate Node SSR where window is undefined during renderToString
    Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: undefined, configurable: true, writable: true });
    return renderToString(
      <ClientLayout>
        <Landing />
      </ClientLayout>,
    );
  } finally {
    Object.defineProperty(globalThis, "window", { value: savedWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: savedDocument, configurable: true, writable: true });
  }
}

describe("Landing page SSR hydration integrity (no React #418)", () => {
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;
  const store = new Map<string, string>();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
    store.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  async function hydrateAndCheckErrors(interact?: (host: HTMLElement) => Promise<void>) {
    const ssrHtml = renderServerHtml();
    const container = document.createElement("div");
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    const recoverableErrors: unknown[] = [];
    const consoleErrors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };

    let root: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        root = hydrateRoot(
          container,
          <ClientLayout>
            <Landing />
          </ClientLayout>,
          {
            onRecoverableError: (err) => {
              recoverableErrors.push(err);
            },
          },
        );
      });
      await interact?.(container);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      console.error = origError;
      container.remove();
    }

    expect(recoverableErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }

  it("keeps navigation, product screenshots and the tool list interactive after hydration", async () => {
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    await hydrateAndCheckErrors(async (host) => {
      const menu = host.querySelector<HTMLButtonElement>('[aria-controls="landing-links"]')!;
      await act(async () => menu.click());
      expect(menu.getAttribute("aria-expanded")).toBe("true");
      for (const link of host.querySelectorAll<HTMLAnchorElement>('nav a[href^="#"]')) {
        expect(host.querySelector(link.hash)).toBeTruthy();
      }
      await act(async () => {
        menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(menu.getAttribute("aria-expanded")).toBe("false");

      const views = host.querySelectorAll<HTMLButtonElement>("#tour button[aria-pressed]");
      expect(views).toHaveLength(5);
      await act(async () => views[3]!.click());
      expect(views[3]!.getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelector("#tour button img")?.getAttribute("src")).toBe("/landing/shot-devices.webp");
      await act(async () => views[4]!.click());
      expect(views[4]!.getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelector("#tour button img")?.getAttribute("src")).toBe("/landing/shot-remote-mcp.webp");

      const more = host.querySelector<HTMLButtonElement>('[aria-controls="tool-ecosystem"]')!;
      await act(async () => more.click());
      expect(host.querySelector("#tool-ecosystem")?.getAttribute("data-expanded")).toBe("true");
    });
  });

  it("hydrates cleanly with zero mismatches in default zh-CN light logged-out state", async () => {
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    await hydrateAndCheckErrors();
  });

  it("hydrates cleanly with zero mismatches when client prefers en-US, dark mode, arc skin, and glass=off", async () => {
    store.set("dr_locale", "en-US");
    store.set("dr_theme", "dark");
    store.set("dr_skin", "arc");
    store.set("dr_glass", "off");
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    await hydrateAndCheckErrors();
  });

  it("hydrates cleanly with zero mismatches when a stored auth token is present", async () => {
    store.set("dr_token", "fake-jwt-token");
    store.set("dr_locale", "en-US");
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    await hydrateAndCheckErrors();
  });
});
