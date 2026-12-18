// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext, locales } from "../src/lib/i18n";
import { api, getAdminMetrics, type AdminMetricsSnapshot } from "../src/lib/api-client";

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

const HEALTHY_SNAPSHOT: AdminMetricsSnapshot = {
  pod_id: "memento-server-7b9d4c-xk2p9",
  build_sha: "abc1234567890def",
  uptime_seconds: 93785,
  captured_at: "2026-12-18T03:40:00Z",
  anomalies: [],
  handover: {
    drains: 4,
    adopts: 4,
    single_hop_adopts: 3,
    deferred_adopts: 1,
    failures: 0,
    adopt_ms: { count: 4, p50: 42.5, p95: 88.2, p99: 112 },
  },
  sse: {
    active_event_streams: 12,
    active_run_streams: 3,
    first_chunk_ms: { count: 28, p50: 145, p95: 410, p99: 680 },
  },
  ai_provider: {
    calls: 152,
    errors: 1,
    retries: 2,
    latency_ms: { count: 152, p50: 820, p95: 2350, p99: 3900 },
    by_provider: {
      deepseek: {
        calls: 120,
        errors: 0,
        retries: 1,
        latency_ms: { count: 120, p50: 760, p95: 1920, p99: 2800 },
      },
      dashscope: {
        calls: 32,
        errors: 1,
        retries: 1,
        latency_ms: { count: 32, p50: 1150, p95: 2800, p99: 4100 },
      },
    },
  },
  embedding: {
    calls: 640,
    errors: 0,
    latency_ms: { count: 640, p50: 18.4, p95: 45.2, p99: 79.1 },
  },
  device_ws: {
    connected: 5,
    connects: 19,
    disconnects: 14,
  },
  http_api: {
    requests: 4821,
    status_5xx: 0,
    latency_ms: { count: 4821, p50: 11.2, p95: 62.5, p99: 185 },
  },
};

const ANOMALY_SNAPSHOT: AdminMetricsSnapshot = {
  ...HEALTHY_SNAPSHOT,
  pod_id: "memento-server-7b9d4c-z99",
  anomalies: [
    {
      code: "HTTP_5XX_SPIKE",
      severity: "critical",
      message: "HTTP 5xx error ratio exceeded budget",
      value: 14,
      threshold: 5,
    },
    {
      code: "SSE_FIRST_CHUNK_SLOW",
      severity: "warn",
      message: "SSE first chunk p95 latency elevated",
      value: 2450,
      threshold: 1500,
    },
  ],
  http_api: {
    requests: 5100,
    status_5xx: 14,
    latency_ms: { count: 5100, p50: 25.0, p95: 320, p99: 980 },
  },
};

function renderAdmin(container: HTMLElement) {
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

describe("admin key-path observability metrics API and panel", () => {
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

  it("fetches GET /api/admin/metrics through api.getAdminMetrics and getAdminMetrics", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify(HEALTHY_SNAPSHOT), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const snap1 = await api.getAdminMetrics();
    const snap2 = await getAdminMetrics();
    expect(snap1.pod_id).toBe(HEALTHY_SNAPSHOT.pod_id);
    expect(snap2.http_api.requests).toBe(4821);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("/api/admin/metrics");
  });

  it("renders all 6 metric cards, provider breakdown, healthy banner, and refreshes on click", async () => {
    let metricsCallCount = 0;
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/users")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/admin/metrics")) {
        metricsCallCount += 1;
        const payload =
          metricsCallCount === 1
            ? HEALTHY_SNAPSHOT
            : {
                ...HEALTHY_SNAPSHOT,
                http_api: { ...HEALTHY_SNAPSHOT.http_api, requests: 9999 },
              };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      const metricsTab = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "运行观测",
      );
      expect(metricsTab).toBeTruthy();

      await act(async () => {
        metricsTab!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(metricsCallCount).toBe(1);
      expect(container.querySelector('[data-testid="metrics-healthy-banner"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="metrics-anomaly-banner"]')).toBeFalsy();

      // Identity metadata bar
      expect(container.textContent).toContain("memento-server-7b9d4c-xk2p9");
      expect(container.textContent).toContain("abc123456789");
      expect(container.textContent).toContain("1d 2h 3m");

      // All 6 metric cards
      for (const testId of [
        "metric-card-handover",
        "metric-card-sse",
        "metric-card-http",
        "metric-card-ai",
        "metric-card-embedding",
        "metric-card-device-ws",
      ]) {
        expect(container.querySelector(`[data-testid="${testId}"]`), `missing ${testId}`).toBeTruthy();
      }

      // Metric values & provider table
      expect(container.querySelector('[data-testid="metric-card-http"]')?.textContent).toContain("4,821");
      expect(container.querySelector('[data-testid="metric-card-sse"]')?.textContent).toContain("145 ms");
      expect(container.querySelector('[data-testid="metric-card-embedding"]')?.textContent).toContain("640");
      expect(container.querySelector('[data-testid="metric-card-device-ws"]')?.textContent).toContain("19");
      const providerTable = container.querySelector('[data-testid="ai-provider-breakdown-table"]');
      expect(providerTable).toBeTruthy();
      expect(providerTable?.textContent).toContain("deepseek");
      expect(providerTable?.textContent).toContain("dashscope");

      // Copy Prometheus endpoint URL
      const copyBtn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("复制 Prometheus 链接"),
      );
      expect(copyBtn).toBeTruthy();
      await act(async () => {
        copyBtn!.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]![0]).toContain("/api/admin/metrics?format=prometheus");

      // Manual refresh reloads metrics and updates DOM
      const refreshBtn = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "刷新",
      );
      expect(refreshBtn).toBeTruthy();
      await act(async () => {
        refreshBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(metricsCallCount).toBe(2);
      expect(container.querySelector('[data-testid="metric-card-http"]')?.textContent).toContain("9,999");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("renders anomaly alert banner with critical and warn severities", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/metrics")) {
        return new Response(JSON.stringify(ANOMALY_SNAPSHOT), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      const metricsTab = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "运行观测",
      );
      await act(async () => {
        metricsTab!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const banner = container.querySelector('[data-testid="metrics-anomaly-banner"]');
      expect(banner).toBeTruthy();
      expect(container.querySelector('[data-testid="metrics-healthy-banner"]')).toBeFalsy();
      expect(banner?.textContent).toContain("检测到 2 项运行异常");
      expect(banner?.textContent).toContain("HTTP_5XX_SPIKE");
      expect(banner?.textContent).toContain("HTTP 5xx error ratio exceeded budget");
      expect(banner?.textContent).toContain("严重");
      expect(banner?.textContent).toContain("SSE_FIRST_CHUNK_SLOW");
      expect(banner?.textContent).toContain("警告");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("shows friendly unavailable notice when metrics API returns 404", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/metrics")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      const metricsTab = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "运行观测",
      );
      await act(async () => {
        metricsTab!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toContain("当前服务端尚未启用运行观测接口");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
