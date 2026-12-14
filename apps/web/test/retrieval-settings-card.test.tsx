// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("RetrievalSettingsCard UI integration", () => {
  it("exposes both Rerank and 1024-dim Embedding controls, connectivity tests, and mounts inside LLMSettingsView", () => {
    const cardSrc = readFileSync(join(__dirname, "../src/components/profile/RetrievalSettingsCard.tsx"), "utf8");
    expect(cardSrc).toContain("api.getRetrievalSettings()");
    expect(cardSrc).toContain("api.updateRetrievalSettings(");
    expect(cardSrc).toContain("api.testRerankConnection(");
    expect(cardSrc).toContain("api.testEmbeddingConnection(");
    expect(cardSrc).toContain("记忆检索重排 (Rerank)");
    expect(cardSrc).toContain("语义向量模型 (Embedding");
    expect(cardSrc).toContain("保存检索增强配置");
    // Respects no-gradient UI rule
    expect(cardSrc).not.toContain("linear-gradient");

    const llmViewSrc = readFileSync(join(__dirname, "../src/components/profile/LLMSettingsView.tsx"), "utf8");
    expect(llmViewSrc).toContain("<RetrievalSettingsCard />");
  });
});
