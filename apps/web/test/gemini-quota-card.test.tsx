// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskTopBar } from "@/components/ask/AskTopBar";
import { AgentQuotaPopover } from "@/components/quota/AgentQuotaPopover";
import { GeminiQuotaCard } from "@/components/quota/GeminiQuotaCard";
import { api, type AgentQuotasResponse, type ToolQuotaInfo } from "@/lib/api-client";
import { I18nProvider } from "@/lib/i18n";
import zh from "@/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_TOOLS: AgentQuotasResponse["tools"] = {
  antigravity: {
    tool: "antigravity",
    name: "Google Antigravity",
    available: true,
    remaining_percent: 85,
    plan_name: "Google AI Pro",
  },
  claude_code: {
    tool: "claude_code",
    name: "Claude Code",
    available: true,
    remaining_percent: 70,
    tier: "MAX 5X",
    plan_name: "Claude Max",
  },
  codex: {
    tool: "codex",
    name: "OpenAI Codex",
    available: true,
    tier: "PLUS",
    plan_name: "ChatGPT Plus",
  },
  workbuddy: {
    tool: "workbuddy",
    name: "WorkBuddy",
    available: true,
    tier: "CN",
    plan_name: "WorkBuddy 个人版",
  },
};

const GEMINI_API_KEY_TOOL: ToolQuotaInfo = {
  tool: "gemini",
  name: "Gemini CLI",
  available: true,
  plan_name: "API Key",
  tier: "API KEY",
  quota_type: "token_payg",
  quota_desc: "通过 GEMINI_API_KEY 按量计费直连 Google AI",
  probe_source: "env:GEMINI_API_KEY",
  models: [
    { label: "Gemini 2.5 Pro", model_id: "gemini-2.5-pro", status_text: "API Key 可用" },
    { label: "Gemini 2.5 Flash", model_id: "gemini-2.5-flash", status_text: "API Key 可用" },
  ],
};

const GEMINI_UNAVAILABLE_TOOL: ToolQuotaInfo = {
  tool: "gemini",
  name: "Gemini CLI",
  available: false,
  probe_source: "cli_oauth",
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

let root: Root | null = null;
let host: HTMLDivElement;

beforeEach(() => {
  memStore.clear();
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  Object.defineProperty(window, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  vi.restoreAllMocks();
  memStore.clear();
});

describe("GeminiQuotaCard", () => {
  it("renders API Key mode with plan badge, description, probe source, and expandable models", async () => {
    function Harness() {
      const [expanded, setExpanded] = useState(false);
      return (
        <GeminiQuotaCard
          gemini={GEMINI_API_KEY_TOOL}
          isActive={true}
          deviceOffline={false}
          isStaleLive={false}
          expanded={expanded}
          onToggleExpand={() => setExpanded((prev) => !prev)}
          qt={zh.quota}
        />
      );
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(<Harness />);
    });

    const card = host.querySelector('[data-testid="gemini-quota-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Gemini CLI");
    expect(card?.textContent).toContain(zh.quota.geminiDesc);
    expect(card?.textContent).toContain("env:GEMINI_API_KEY");
    expect(card?.textContent).toContain("API Key");
    expect(card?.textContent).toContain(zh.quota.activeInChat);
    expect(card?.textContent).toContain("通过 GEMINI_API_KEY 按量计费直连 Google AI");
    expect(card?.querySelector("svg")).not.toBeNull();
    expect(card?.querySelector(".quota-badge-blue")).not.toBeNull();

    // Collapsed initially: models not yet listed
    expect(card?.textContent).not.toContain("Gemini 2.5 Pro");
    const toggleBtn = card?.querySelector("button");
    expect(toggleBtn?.textContent).toContain("2");

    await act(async () => {
      toggleBtn?.click();
    });
    expect(card?.textContent).toContain("Gemini 2.5 Pro");
    expect(card?.textContent).toContain("Gemini 2.5 Flash");
    expect(card?.textContent).toContain("API Key 可用");

    await act(async () => {
      toggleBtn?.click();
    });
    expect(card?.textContent).not.toContain("Gemini 2.5 Pro");
  });

  it("renders clear Chinese guidance in unavailable / expired auth mode", async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <GeminiQuotaCard
          gemini={GEMINI_UNAVAILABLE_TOOL}
          isActive={false}
          deviceOffline={false}
          isStaleLive={false}
          expanded={false}
          onToggleExpand={() => {}}
          qt={zh.quota}
        />,
      );
    });

    const text = host.textContent || "";
    expect(text).toContain("Gemini CLI");
    expect(text).toContain(zh.quota.notConfigured);
    expect(text).toContain("Gemini CLI 尚未配置有效鉴权（个人订阅已迁至 Antigravity），请配置 GEMINI_API_KEY 或登录企业版 Code Assist");
    expect(text).not.toContain(zh.quota.geminiDesc);

    // Custom expired auth error overrides fallback text
    await act(async () => {
      root!.render(
        <GeminiQuotaCard
          gemini={{
            ...GEMINI_UNAVAILABLE_TOOL,
            account_email: "dev@example.com",
            error: "OAuth 凭据已失效，请重新登录企业版 Code Assist 或改用 GEMINI_API_KEY。",
          }}
          isActive={false}
          deviceOffline={false}
          isStaleLive={false}
          expanded={false}
          onToggleExpand={() => {}}
          qt={zh.quota}
        />,
      );
    });

    const expiredText = host.textContent || "";
    expect(expiredText).toContain("dev@example.com");
    expect(expiredText).toContain("OAuth 凭据已失效，请重新登录企业版 Code Assist 或改用 GEMINI_API_KEY。");
  });
});

describe("AgentQuotaPopover Gemini CLI integration", () => {
  it("renders GeminiQuotaCard after ordered cards when present and not active, and hoists it first when activeTool is gemini", async () => {
    const withGemini: AgentQuotasResponse = {
      device_id: "mac-1",
      device_name: "MacBook-Pro",
      timestamp: "2026-12-28T08:00:00Z",
      updated_at: "2026-12-28T08:00:00Z",
      device_online: true,
      tools: {
        ...BASE_TOOLS,
        gemini: GEMINI_API_KEY_TOOL,
      },
    };
    vi.spyOn(api, "getAgentQuotas").mockResolvedValue(withGemini);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentQuotaPopover
            deviceId="mac-1"
            isOpen={true}
            onClose={() => {}}
            initialData={withGemini}
            activeTool="claude"
          />
        </I18nProvider>,
      );
    });

    let text = host.textContent || "";
    expect(host.querySelector('[data-testid="gemini-quota-card"]')).not.toBeNull();
    expect(text.indexOf("Claude Code")).toBeLessThan(text.indexOf("Gemini CLI"));
    expect(text.indexOf("WorkBuddy")).toBeLessThan(text.indexOf("Gemini CLI"));

    // Remount with activeTool="gemini" -> Gemini card hoisted first and expanded by default
    act(() => root!.unmount());
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentQuotaPopover
            deviceId="mac-1"
            isOpen={true}
            onClose={() => {}}
            initialData={withGemini}
            activeTool="gemini"
          />
        </I18nProvider>,
      );
    });

    text = host.textContent || "";
    expect(text.indexOf("Gemini CLI")).toBeGreaterThan(-1);
    expect(text.indexOf("Gemini CLI")).toBeLessThan(text.indexOf("Google Antigravity"));
    expect(text).toContain("Gemini 2.5 Pro");

    // Toggle expand/collapse all syncs Gemini card expansion
    const toggleAllBtn = Array.from(host.querySelectorAll("button")).find((b) => {
      const label = b.getAttribute("aria-label") || "";
      return label === zh.quota.expandAll || label === zh.quota.collapseAll;
    });
    expect(toggleAllBtn).toBeDefined();
    // Click once to expand all (codex/workbuddy start collapsed), then click again to collapse all including Gemini
    await act(async () => {
      toggleAllBtn?.click();
    });
    expect(host.textContent).toContain("Gemini 2.5 Pro");
    await act(async () => {
      toggleAllBtn?.click();
    });
    expect(host.textContent).not.toContain("Gemini 2.5 Pro");
  });

  it("omits GeminiQuotaCard completely when tools.gemini is absent", async () => {
    const withoutGemini: AgentQuotasResponse = {
      device_id: "mac-2",
      device_name: "Mac-Mini",
      timestamp: "2026-12-28T08:00:00Z",
      updated_at: "2026-12-28T08:00:00Z",
      device_online: true,
      tools: BASE_TOOLS,
    };
    vi.spyOn(api, "getAgentQuotas").mockResolvedValue(withoutGemini);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentQuotaPopover
            deviceId="mac-2"
            isOpen={true}
            onClose={() => {}}
            initialData={withoutGemini}
            activeTool="gemini"
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="gemini-quota-card"]')).toBeNull();
    expect(host.textContent).not.toContain("Gemini CLI");
  });
});

describe("AskTopBar Gemini CLI quota status pill", () => {
  it("uses tools.gemini instead of falling through to antigravity when executionMode is gemini", async () => {
    const quotasWithGemini: AgentQuotasResponse = {
      device_id: "mac-1",
      device_name: "MacBook-Pro",
      timestamp: "2026-12-28T08:00:00Z",
      updated_at: "2026-12-28T08:00:00Z",
      device_online: true,
      tools: {
        ...BASE_TOOLS,
        gemini: GEMINI_API_KEY_TOOL,
      },
    };

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar
            conversationCount={3}
            turnCount={1}
            activeConversationId="conv-gemini-1"
            title="Gemini 调试"
            agent={{ id: "gemini", name: "Gemini CLI" }}
            agentColor="#4285F4"
            executionMode="gemini"
            selectedDevice="mac-1"
            quotasData={quotasWithGemini}
            selecting={false}
            onOpenHistory={vi.fn()}
            onOpenQuota={vi.fn()}
            onNewChat={vi.fn()}
            onToggleSelectTurns={vi.fn()}
            onExportMarkdown={vi.fn()}
            onShare={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const quotaWrap = host.querySelector('[data-ask-quota-trigger-wrap="true"]');
    expect(quotaWrap?.textContent).toContain("API KEY");
    expect(quotaWrap?.textContent).not.toContain("85%");

    // When tools.gemini is unavailable, shows stopped status instead of antigravity's 85%
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar
            conversationCount={3}
            turnCount={1}
            activeConversationId="conv-gemini-1"
            title="Gemini 调试"
            agent={{ id: "gemini", name: "Gemini CLI" }}
            agentColor="#4285F4"
            executionMode="gemini"
            selectedDevice="mac-1"
            quotasData={{
              ...quotasWithGemini,
              tools: { ...BASE_TOOLS, gemini: GEMINI_UNAVAILABLE_TOOL },
            }}
            selecting={false}
            onOpenHistory={vi.fn()}
            onOpenQuota={vi.fn()}
            onNewChat={vi.fn()}
            onToggleSelectTurns={vi.fn()}
            onExportMarkdown={vi.fn()}
            onShare={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(quotaWrap?.textContent).toContain(zh.askTopBar.quotaStopped);
    expect(quotaWrap?.textContent).not.toContain("85%");
  });
});
