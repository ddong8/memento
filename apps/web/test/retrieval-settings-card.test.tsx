// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getRetrievalSettingsMock,
  updateRetrievalSettingsMock,
  testRerankConnectionMock,
  testEmbeddingConnectionMock,
  getLLMSettingsMock,
  getAgentRunSettingsMock,
} = vi.hoisted(() => ({
  getRetrievalSettingsMock: vi.fn(),
  updateRetrievalSettingsMock: vi.fn(),
  testRerankConnectionMock: vi.fn(),
  testEmbeddingConnectionMock: vi.fn(),
  getLLMSettingsMock: vi.fn(),
  getAgentRunSettingsMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  api: {
    getRetrievalSettings: (...args: unknown[]) => getRetrievalSettingsMock(...args),
    updateRetrievalSettings: (...args: unknown[]) => updateRetrievalSettingsMock(...args),
    testRerankConnection: (...args: unknown[]) => testRerankConnectionMock(...args),
    testEmbeddingConnection: (...args: unknown[]) => testEmbeddingConnectionMock(...args),
    getLLMSettings: (...args: unknown[]) => getLLMSettingsMock(...args),
    updateLLMSettings: vi.fn(),
    testLLMConnection: vi.fn(),
    getAgentRunSettings: (...args: unknown[]) => getAgentRunSettingsMock(...args),
    updateAgentRunSettings: vi.fn(),
  },
}));

vi.mock("@/components/quota/AgentQuotaCard", () => ({
  AgentQuotaCard: () => <div data-testid="agent-quota-card" />,
}));

vi.mock("@/components/profile/AgentRunSettingsCard", () => ({
  AgentRunSettingsCard: () => <div data-testid="agent-run-settings-card" />,
}));

import { RetrievalSettingsCard } from "../src/components/profile/RetrievalSettingsCard";
import { LLMSettingsView } from "../src/components/profile/LLMSettingsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MOCK_RETRIEVAL_SETTINGS = {
  rerank: {
    enabled: true,
    provider: "siliconflow",
    api_url: "https://api.siliconflow.cn/v1/rerank",
    api_key_masked: "sk-***1234",
    model: "BAAI/bge-reranker-v2-m3",
    timeout_ms: 3000,
    candidates: 40,
  },
  embedding: {
    enabled: true,
    provider: "siliconflow",
    api_mode: "openai" as const,
    api_url: "https://api.siliconflow.cn/v1/embeddings",
    api_key_masked: "sk-***5678",
    model: "BAAI/bge-m3",
  },
  rerank_presets: [
    {
      id: "siliconflow",
      name: "SiliconFlow",
      api_url: "https://api.siliconflow.cn/v1/rerank",
      default_model: "BAAI/bge-reranker-v2-m3",
      models: ["BAAI/bge-reranker-v2-m3"],
    },
  ],
  embedding_presets: [
    {
      id: "siliconflow",
      name: "SiliconFlow",
      api_mode: "openai" as const,
      api_url: "https://api.siliconflow.cn/v1/embeddings",
      default_model: "BAAI/bge-m3",
      models: ["BAAI/bge-m3"],
    },
  ],
  system_default: {
    rerank_configured: false,
    rerank_model: "BAAI/bge-reranker-v2-m3",
    embedding_dim: 1024,
  },
};

describe("RetrievalSettingsCard UI integration", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    getRetrievalSettingsMock.mockReset().mockResolvedValue(MOCK_RETRIEVAL_SETTINGS);
    updateRetrievalSettingsMock.mockReset().mockResolvedValue(MOCK_RETRIEVAL_SETTINGS);
    testRerankConnectionMock.mockReset().mockResolvedValue({
      success: true,
      order_correct: true,
      latency_ms: 42,
      top_score: 0.92,
      bottom_score: 0.11,
    });
    testEmbeddingConnectionMock.mockReset().mockResolvedValue({
      success: true,
      dim: 1024,
      expected_dim: 1024,
      latency_ms: 35,
    });
    getLLMSettingsMock.mockReset().mockResolvedValue({
      settings: { custom_enabled: false, provider: "custom", base_url: "", primary_model: "" },
      presets: [],
      system_default: { base_url: "https://api.example.com", model: "gpt-4o", provider: "system" },
    });
    getAgentRunSettingsMock.mockReset().mockResolvedValue({});

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it("exposes both Rerank and 1024-dim Embedding controls, connectivity tests, and mounts inside LLMSettingsView", async () => {
    await act(async () => {
      root.render(<RetrievalSettingsCard />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getRetrievalSettingsMock).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("记忆检索重排 (Rerank)");
    expect(host.textContent).toContain("语义向量模型 (Embedding");
    expect(host.textContent).toContain("1024 维");
    expect(host.textContent).toContain("保存检索增强配置");
    expect(host.innerHTML).not.toContain("linear-gradient");

    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));

    await act(async () => {
      findBtn("测试重排连通性")?.click();
    });
    expect(testRerankConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        api_url: "https://api.siliconflow.cn/v1/rerank",
        model: "BAAI/bge-reranker-v2-m3",
      }),
    );
    expect(host.textContent).toContain("重排服务连通正常");

    await act(async () => {
      findBtn("测试向量连通性")?.click();
    });
    expect(testEmbeddingConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        api_mode: "openai",
        api_url: "https://api.siliconflow.cn/v1/embeddings",
        model: "BAAI/bge-m3",
      }),
    );
    expect(host.textContent).toContain("向量服务连通正常（维度 1024 / 1024 匹配）");

    await act(async () => {
      findBtn("保存检索增强配置")?.click();
    });
    expect(updateRetrievalSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        rerank: expect.objectContaining({ enabled: true, model: "BAAI/bge-reranker-v2-m3" }),
        embedding: expect.objectContaining({ enabled: true, model: "BAAI/bge-m3", api_mode: "openai" }),
      }),
    );
    expect(host.textContent).toContain("检索增强配置已生效");

    // Verify RetrievalSettingsCard actually mounts inside LLMSettingsView
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(<LLMSettingsView />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getRetrievalSettingsMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("记忆检索重排 (Rerank)");
    expect(host.textContent).toContain("保存检索增强配置");
  });
});
