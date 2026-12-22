// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";

import { AgentQuotaCard } from "@/components/quota/AgentQuotaCard";
import { AgentQuotaPopover } from "@/components/quota/AgentQuotaPopover";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { QUOTAS_CACHE_KEY } from "@/lib/ask/cache";
import { quotaDeviceBadge, summarizeModeQuota } from "@/lib/ask/quota-status";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OFFLINE_REPORT: AgentQuotasResponse = {
  device_id: "tok-mini",
  device_name: "Mac-mini (Darwin)",
  timestamp: "2026-12-04T09:00:00+00:00",
  updated_at: "2026-12-04T09:00:00+00:00",
  device_online: false,
  stale: true,
  stale_reason: "设备当前已离线，显示离线前最后一次上报的缓存额度",
  tools: {
    antigravity: { tool: "antigravity", name: "Google Antigravity", available: true, remaining_percent: 85, plan_name: "Google AI Pro" },
    claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 70, tier: "MAX 5X", plan_name: "Claude Max" },
    codex: { tool: "codex", name: "OpenAI Codex", available: true, tier: "PLUS", plan_name: "ChatGPT Plus" },
    workbuddy: { tool: "workbuddy", name: "WorkBuddy", available: true, tier: "CN", plan_name: "WorkBuddy 个人版" },
  },
};

const ONLINE_REPORT: AgentQuotasResponse = {
  ...OFFLINE_REPORT,
  device_online: true,
  stale: false,
  stale_reason: undefined,
};

const memStore = new Map<string, string>();
const fakeStorage: Storage = {
  get length() {
    return memStore.size;
  },
  clear() {
    memStore.clear();
  },
  getItem(k: string) {
    return memStore.has(k) ? memStore.get(k)! : null;
  },
  key(i: number) {
    return [...memStore.keys()][i] ?? null;
  },
  removeItem(k: string) {
    memStore.delete(k);
  },
  setItem(k: string, v: string) {
    memStore.set(k, String(v));
  },
};

beforeEach(() => {
  memStore.clear();
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  Object.defineProperty(window, "localStorage", { value: fakeStorage, configurable: true, writable: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  memStore.clear();
  document.body.innerHTML = "";
});

describe("quota-status helpers (R-QUOTA-PANEL-TRUE)", () => {
  it("reports offline, stale, fallback and live badges truthfully", () => {
    expect(quotaDeviceBadge(OFFLINE_REPORT)).toMatchObject({ kind: "offline", label: "设备离线" });
    expect(quotaDeviceBadge({ ...ONLINE_REPORT, stale: true })).toMatchObject({ kind: "stale", label: "数据过期" });
    expect(quotaDeviceBadge({ ...ONLINE_REPORT, is_fallback: true })).toMatchObject({ kind: "fallback", label: "未收到上报" });
    expect(quotaDeviceBadge(ONLINE_REPORT)).toMatchObject({ kind: "live", label: "Live 探测" });
  });

  it("summarizeModeQuota never pretends an offline device or unavailable tool is online/PRO", () => {
    expect(summarizeModeQuota(null, "claude", "claude")).toBeNull();
    expect(summarizeModeQuota(OFFLINE_REPORT, "claude", "claude")).toMatchObject({ label: "离线", offline: true });
    expect(summarizeModeQuota(OFFLINE_REPORT, "antigravity", "antigravity")).toMatchObject({ label: "离线", offline: true });

    const fallback: AgentQuotasResponse = {
      ...ONLINE_REPORT,
      is_fallback: true,
      tools: {
        antigravity: { tool: "antigravity", name: "Google Antigravity", available: false, remaining_percent: null },
        claude_code: { tool: "claude_code", name: "Claude Code", available: false, remaining_percent: null },
      },
    };
    expect(summarizeModeQuota(fallback, "antigravity", "antigravity")).toMatchObject({ label: "未上报", unavailable: true });
    expect(summarizeModeQuota(fallback, "claude", "claude")).toMatchObject({ label: "未上报", unavailable: true });

    const unavailableAgy: AgentQuotasResponse = {
      ...ONLINE_REPORT,
      tools: {
        ...ONLINE_REPORT.tools,
        antigravity: { tool: "antigravity", name: "Google Antigravity", available: false, remaining_percent: null },
      },
    };
    expect(summarizeModeQuota(unavailableAgy, "antigravity", "antigravity")).toMatchObject({ label: "未启动", unavailable: true });
    expect(summarizeModeQuota(ONLINE_REPORT, "claude", "claude")).toMatchObject({ label: "70%", percent: 70 });
  });
});

describe("AgentQuotaPopover & AgentQuotaCard offline and device isolation", () => {
  it("AgentQuotaPopover marks offline cached quotas as offline instead of online and isolates localStorage per device", async () => {
    // Seed generic cache with Device A's report; opening for concrete Device B must NOT leak Device A
    localStorage.setItem(QUOTAS_CACHE_KEY, JSON.stringify({ ...ONLINE_REPORT, device_id: "tok-other", device_name: "Other-PC" }));
    vi.spyOn(api, "getAgentQuotas").mockResolvedValue(OFFLINE_REPORT);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <AgentQuotaPopover
          deviceId="tok-mini"
          isOpen={true}
          onClose={() => {}}
          activeTool="claude"
        />,
      );
    });

    const text = host.textContent || "";
    expect(text).toContain("设备已离线");
    expect(text).toContain("离线缓存");
    expect(text).not.toContain("· 在线");
    expect(text).not.toContain("· 已授权");
    expect(text).not.toContain("· 已连接");
    expect(text).not.toContain("Other-PC");
    // Concrete device write must not overwrite the generic cache key
    expect(localStorage.getItem(`${QUOTAS_CACHE_KEY}_tok-mini`)).toContain("Mac-mini");
    expect(localStorage.getItem(QUOTAS_CACHE_KEY)).toContain("Other-PC");

    act(() => root.unmount());
  });

  it("AgentQuotaCard shows 设备离线 and 离线缓存 instead of Live 探测 when device is offline", async () => {
    vi.spyOn(api, "getAgentQuotas").mockResolvedValue(OFFLINE_REPORT);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<AgentQuotaCard deviceId="tok-mini" activeTool="claude" />);
    });

    const text = host.textContent || "";
    expect(text).toContain("设备离线");
    expect(text).toContain("离线缓存");
    expect(text).not.toContain("Live 探测");
    expect(text).not.toContain("正常登录授权");

    act(() => root.unmount());
  });
});
