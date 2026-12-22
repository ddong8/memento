// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import { api, type SystemSettingsResponse } from "../src/lib/api-client";

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u1", email: "admin@example.com", name: "Admin", role: "owner", status: "active" },
    token: "test-jwt",
    loading: false,
  }),
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  confirmDialog: vi.fn(async () => true),
}));

import AdminPage from "../src/app/admin/page";

const SAMPLE_RESPONSE: SystemSettingsResponse = {
  items: [
    { key: "max_attachment_mb", value: 100, default_value: 100, type: "number", min: 1, max: 500, source: "default", updated_at: null },
    { key: "ai_balance_alert", value: 10, default_value: 10, type: "number", min: 0, max: 1000, source: "default", updated_at: null },
    { key: "plan_max_concurrent_steps", value: 4, default_value: 4, type: "number", min: 1, max: 16, source: "default", updated_at: null },
    { key: "plan_step_timeout_s", value: 600, default_value: 600, type: "number", min: 30, max: 3600, source: "default", updated_at: null },
    { key: "media_cache_max_mb", value: 2048, default_value: 2048, type: "number", min: 128, max: 20480, source: "default", updated_at: null },
    { key: "relay_max_tunnels", value: 32, default_value: 32, type: "number", min: 1, max: 500, source: "default", updated_at: null },
    { key: "allow_public_registration", value: true, default_value: true, type: "boolean", source: "default", updated_at: null },
  ],
  values: {
    max_attachment_mb: 100,
    ai_balance_alert: 10,
    plan_max_concurrent_steps: 4,
    plan_step_timeout_s: 600,
    media_cache_max_mb: 2048,
    relay_max_tunnels: 32,
    allow_public_registration: true,
  },
};

function renderWithI18n(container: HTMLElement) {
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nContext.Provider
        value={{
          locale: "zh-CN",
          t: locales["zh-CN"].translations,
          setLocale: () => {},
        }}
      >
        <AdminPage />
      </I18nContext.Provider>,
    );
  });
  return root;
}

describe("admin system settings API and UI tab", () => {
  const originalFetch = globalThis.fetch;
  const store = new Map<string, string>();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    store.clear();
    store.set("dr_token", "test-jwt");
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
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    store.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("handles GET 404 gracefully and sends PUT { values } contract cleanly", async () => {
    globalThis.fetch = vi.fn(async () => new Response("Not Found", { status: 404 })) as typeof fetch;
    const missing = await api.getSystemSettings();
    expect(missing).toEqual({ supported: false, status: 404 });

    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, body: init?.body as string | undefined });
      return new Response(JSON.stringify({ ...SAMPLE_RESPONSE, updated: ["max_attachment_mb"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const updated = await api.updateSystemSettings({ max_attachment_mb: 250, relay_max_tunnels: null });
    expect(updated.updated).toEqual(["max_attachment_mb"]);
    expect(calls[0]!.url).toContain("/api/admin/system-settings");
    expect(calls[0]!.method).toBe("PUT");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      values: { max_attachment_mb: 250, relay_max_tunnels: null },
    });
  });

  it("renders System Settings tab, validates range, saves overrides, and resets item to default", async () => {
    const putPayloads: unknown[] = [];
    let currentResponse: SystemSettingsResponse = structuredClone(SAMPLE_RESPONSE);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/admin/users")) {
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/admin/system-settings") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { values: Record<string, number | boolean | null> };
        putPayloads.push(body);
        const updatedKeys = Object.keys(body.values);
        currentResponse = {
          items: currentResponse.items.map((item) => {
            if (!(item.key in body.values)) return item;
            const incoming = body.values[item.key];
            if (incoming === null) {
              return { ...item, value: item.default_value, source: "default", updated_at: null };
            }
            return { ...item, value: incoming, source: "override", updated_at: "2026-12-18T02:30:00Z" };
          }),
          values: { ...currentResponse.values },
          updated: updatedKeys,
        };
        return new Response(JSON.stringify(currentResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/admin/system-settings")) {
        return new Response(JSON.stringify(currentResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderWithI18n(container);

    try {
      const settingsTabBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "系统参数");
      expect(settingsTabBtn).toBeTruthy();

      await act(async () => {
        settingsTabBtn!.click();
        await Promise.resolve();
      });

      // All 7 parameters are rendered
      for (const key of [
        "max_attachment_mb",
        "ai_balance_alert",
        "plan_max_concurrent_steps",
        "plan_step_timeout_s",
        "media_cache_max_mb",
        "relay_max_tunnels",
        "allow_public_registration",
      ]) {
        expect(container.querySelector(`[data-testid="system-setting-${key}"]`)).toBeTruthy();
      }

      // Out-of-range value displays validation error and disables save
      const attachInput = container.querySelector(
        '[data-testid="system-setting-max_attachment_mb"] input',
      ) as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(attachInput, "9999");
        attachInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.textContent).toContain("数值需在 1 到 500 之间");
      const saveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("保存改动")) as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(true);

      // Valid number + toggling boolean enables save and sends PUT { values: ... }
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(attachInput, "200");
        attachInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const regSwitch = container.querySelector(
        '[data-testid="system-setting-allow_public_registration"] button[role="switch"]',
      ) as HTMLButtonElement;
      await act(async () => {
        regSwitch.click();
      });
      expect(saveBtn.disabled).toBe(false);

      await act(async () => {
        saveBtn.click();
        await Promise.resolve();
      });

      expect(putPayloads).toEqual([
        {
          values: {
            max_attachment_mb: 200,
            allow_public_registration: false,
          },
        },
      ]);

      // Reset button appears for overridden setting and sends null
      const resetAttachBtn = [
        ...container.querySelectorAll('[data-testid="system-setting-max_attachment_mb"] button'),
      ].find((b) => b.textContent?.includes("恢复默认")) as HTMLButtonElement;
      expect(resetAttachBtn).toBeTruthy();

      await act(async () => {
        resetAttachBtn.click();
        await Promise.resolve();
      });

      expect(putPayloads[1]).toEqual({ values: { max_attachment_mb: null } });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("renders friendly upgrade hint when backend returns 404", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/system-settings")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderWithI18n(container);

    try {
      const settingsTabBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "系统参数");
      await act(async () => {
        settingsTabBtn!.click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("当前服务端尚未启用在线系统参数接口");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
