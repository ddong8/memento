// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext } from "@/lib/i18n";
import { locales } from "@/lib/i18n/locales-sync";
import { openServerSwitchModal } from "@/lib/server-endpoint";
import ServerSwitchModal from "@/components/server/ServerSwitchModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ServerSwitchModal portal, pending-open durability, and desktop switch", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const store = new Map<string, string>();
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
    delete (window as unknown as { mementoDesktop?: unknown }).mementoDesktop;
    vi.unstubAllGlobals();
  });

  function renderModal() {
    return (
      <I18nContext.Provider value={{ locale: "zh-CN", t: locales["zh-CN"].translations, setLocale: () => {} }}>
        <ServerSwitchModal />
      </I18nContext.Provider>
    );
  }

  it("opens into document.body portal when openServerSwitchModal fires after mount and switches via desktop IPC", async () => {
    const setSpy = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { mementoDesktop?: unknown }).mementoDesktop = {
      isDesktop: true,
      server: {
        get: vi.fn().mockResolvedValue({ current: "http://127.0.0.1:8770", defaultUrl: "https://mem.ihasy.com", locked: false }),
        test: vi.fn().mockResolvedValue({ ok: true, latencyMs: 4 }),
        set: setSpy,
      },
      localServer: {
        status: vi.fn().mockResolvedValue({ engine: "embedded", docker: "ready", installed: true, running: true, url: "http://127.0.0.1:8770" }),
        onProgress: () => () => {},
      },
    };

    await act(async () => {
      root.render(renderModal());
    });
    expect(document.body.querySelector('[data-testid="server-switch-modal"]')).toBeNull();

    await act(async () => {
      openServerSwitchModal();
      await Promise.resolve();
      await Promise.resolve();
    });

    const modal = document.body.querySelector('[data-testid="server-switch-modal"]');
    expect(modal).not.toBeNull();
    // Portal mounts directly under document.body (outside container) so ancestor stacking never clips it
    expect(modal?.parentElement).toBe(document.body);
    expect(modal?.className).toContain("app-region-no-drag");

    // Click the Official Cloud preset card -> triggers desktop server.set IPC
    const officialCard = modal!.querySelector<HTMLElement>('[data-testid="preset-official-cloud"]');
    expect(officialCard).not.toBeNull();
    await act(async () => {
      officialCard!.click();
      await Promise.resolve();
    });
    expect(setSpy).toHaveBeenCalledWith({ url: "https://mem.ihasy.com", resetAuth: true });
  });

  it("honors an openServerSwitchModal call dispatched right before the modal mounts", async () => {
    (window as unknown as { mementoDesktop?: unknown }).mementoDesktop = {
      isDesktop: true,
      server: {
        get: vi.fn().mockResolvedValue({ current: "http://127.0.0.1:8770", defaultUrl: "https://mem.ihasy.com", locked: false }),
        test: vi.fn().mockResolvedValue({ ok: true, latencyMs: 4 }),
        set: vi.fn().mockResolvedValue({ ok: true }),
      },
    };

    // Dispatched before ServerSwitchModal finishes mounting (e.g. during route/auth layout switch)
    openServerSwitchModal();

    await act(async () => {
      root.render(renderModal());
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.querySelector('[data-testid="server-switch-modal"]')).not.toBeNull();
  });
});
