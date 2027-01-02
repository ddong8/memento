// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    getLLMSettings: vi.fn(),
    updateLLMSettings: vi.fn(),
    testLLMConnection: vi.fn(),
    testAgentBridge: vi.fn(),
    getRetrievalSettings: vi.fn(),
    updateRetrievalSettings: vi.fn(),
    testRerankConnection: vi.fn(),
    testEmbeddingConnection: vi.fn(),
    getAgentRunSettings: vi.fn(),
    updateAgentRunSettings: vi.fn(),
    getGeminiCliKey: vi.fn(),
    saveGeminiCliKey: vi.fn(),
    deleteGeminiCliKey: vi.fn(),
  },
}));

vi.mock("@/lib/api-client", () => ({
  api: mockApi,
}));

vi.mock("@/components/quota/AgentQuotaCard", () => ({
  AgentQuotaCard: () => <div data-testid="mock-quota-card" />,
}));
vi.mock("@/components/profile/GeminiCliKeyCard", () => ({
  GeminiCliKeyCard: () => <div data-testid="mock-gemini-card" />,
}));
vi.mock("@/components/profile/AgentRunSettingsCard", () => ({
  AgentRunSettingsCard: () => <div data-testid="mock-agent-run-card" />,
}));

import { LLMSettingsView } from "../src/components/profile/LLMSettingsView";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Zero-Key Local Agent Bridge & Reranker UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    mockApi.getLLMSettings.mockResolvedValue({
      settings: {
        custom_enabled: false,
        provider: "deepseek",
        base_url: "",
        api_key_masked: "",
        has_api_key: false,
        primary_model: "",
        background_model: "",
        fallback_model: "",
        temperature: 0.7,
        max_tokens: 4096,
        agent_bridge: {
          enabled: true,
          min_quota_percent: 20,
          preferred_agents: ["antigravity", "codex", "claude", "gemini"],
          device_id: null,
        },
      },
      agent_bridge_status: {
        enabled: true,
        min_quota_percent: 20,
        preferred_agents: ["antigravity", "codex", "claude", "gemini"],
        device_id: null,
        online_devices: 1,
        active_target: {
          device_id: "mac-1",
          device_name: "MacBook-Pro",
          agent: "antigravity",
          agent_label: "Antigravity",
          model: "flash",
          remaining_percent: 90,
          usable: true,
          quota_guarded: false,
        },
        candidates: [
          {
            device_id: "mac-1",
            device_name: "MacBook-Pro",
            agent: "antigravity",
            agent_label: "Antigravity",
            model: "flash",
            remaining_percent: 90,
            usable: true,
            quota_guarded: false,
          },
        ],
      },
      system_default: { base_url: "", model: "", provider: "none" },
      presets: [
        {
          id: "deepseek",
          name: "DeepSeek",
          base_url: "https://api.deepseek.com/v1",
          models: ["deepseek-chat"],
          default_model: "deepseek-chat",
          default_background_model: "deepseek-chat",
        },
      ],
    });
    mockApi.testAgentBridge.mockResolvedValue({
      ok: true,
      success: true,
      latency_ms: 820,
      agent: "antigravity",
      model: "flash",
      device_name: "MacBook-Pro",
      reply: "本机连通",
    });
    mockApi.getRetrievalSettings.mockResolvedValue({
      status: "ok",
      rerank: {
        enabled: false,
        provider: "local_agent",
        api_url: "",
        api_key_masked: "",
        has_api_key: false,
        model: "auto",
        timeout_ms: 10000,
        candidates: 15,
      },
      embedding: {
        enabled: false,
        provider: "local",
        api_mode: "local",
        api_url: "http://127.0.0.1:8002",
        api_key_masked: "",
        has_api_key: false,
        model: "BAAI/bge-m3",
      },
      system_default: {
        rerank_enabled: false,
        rerank_model: "",
        rerank_configured: false,
        embedding_configured: true,
        embedding_provider: "local",
        embedding_model: "BAAI/bge-m3",
        embedding_dim: 1024,
        standalone_mode: true,
      },
      rerank_presets: [
        {
          id: "local_agent",
          name: "本机 Agent 智能重排（免 API Key）",
          api_url: "agent://local",
          models: ["auto"],
          default_model: "auto",
          no_key_required: true,
        },
        {
          id: "siliconflow",
          name: "硅基流动",
          api_url: "https://api.siliconflow.cn/v1/rerank",
          models: ["BAAI/bge-reranker-v2-m3"],
          default_model: "BAAI/bge-reranker-v2-m3",
          no_key_required: false,
        },
      ],
      embedding_presets: [],
    });
    mockApi.testRerankConnection.mockResolvedValue({
      ok: true,
      success: true,
      latency_ms: 1200,
      order_correct: true,
      top_score: 0.98,
      bottom_score: 0.25,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("shows zero-key agent bridge card first, collapses optional BYOK form by default, and supports zero-key rerank", async () => {
    await act(async () => {
      root.render(<LLMSettingsView />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const bridgeCard = container.querySelector('[data-testid="llm-agent-bridge-card"]');
    expect(bridgeCard).toBeTruthy();
    expect(bridgeCard?.textContent).toContain("MacBook-Pro");
    expect(bridgeCard?.textContent).toContain("Antigravity");

    // Optional BYOK form is collapsed by default when custom_enabled=false
    expect(container.textContent).not.toContain("快捷服务商预设");

    // Clicking expand reveals BYOK form
    const toggleBtn = container.querySelector('[data-testid="llm-toggle-custom-form-btn"]') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    expect(container.textContent).toContain("快捷服务商预设");

    // Clicking test local agent bridge calls /test-agent-bridge
    const testBridgeBtn = container.querySelector('[data-testid="llm-test-agent-bridge-btn"]') as HTMLButtonElement;
    await act(async () => {
      testBridgeBtn.click();
    });
    expect(mockApi.testAgentBridge).toHaveBeenCalledTimes(1);
    expect(bridgeCard?.textContent).toContain("本机连通");

    // Local agent reranker preset renders zero-key banner and hides API key input
    const rrBanner = container.querySelector('[data-testid="rerank-local-agent-banner"]');
    expect(rrBanner).toBeTruthy();
    expect(rrBanner?.textContent).toContain("免配置 API Key");
  });
});
