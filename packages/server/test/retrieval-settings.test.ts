import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { resolveUserEmbeddingSettings } from "../src/services/embedding";
import { resolveUserRerankSettings } from "../src/services/rerank";
import { isSealed, revealLlmSettings, sealLlmSettings } from "../src/services/secret-box";

const SECRET = "retrieval-settings-test-secret-key-32";

function makeUser(llmSettings: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alice@example.com",
    displayName: "Alice",
    role: "member",
    status: "active",
    collectorToken: "ct-alice",
    llmSettings,
    avatarSettings: {},
    notifySettings: {},
    proactiveSettings: {},
    collectSettings: {},
    pluginSettings: {},
  };
}

function makeMockDb(userRef: { current: ReturnType<typeof makeUser> }) {
  let savedLlmSettings: Record<string, unknown> | null = null;
  const selectBuilder = () => {
    const chain = {
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([userRef.current]),
      then: (res: (v: unknown) => unknown) => Promise.resolve([userRef.current]).then(res),
    };
    return chain;
  };
  const updateBuilder = () => {
    const chain = {
      set: (patch: Record<string, unknown>) => {
        if (patch.llmSettings && typeof patch.llmSettings === "object") {
          savedLlmSettings = patch.llmSettings as Record<string, unknown>;
          userRef.current = { ...userRef.current, llmSettings: savedLlmSettings };
        }
        return chain;
      },
      where: () => Promise.resolve([]),
    };
    return chain;
  };
  const insertBuilder = () => ({
    values: () => Promise.resolve([]),
  });
  return {
    db: {
      select: selectBuilder,
      update: updateBuilder,
      insert: insertBuilder,
    } as unknown as Db,
    getSaved: () => savedLlmSettings,
  };
}

describe("personal rerank & embedding settings (encryption, resolution, and API)", () => {
  it("encrypts and decrypts nested rerank/embedding API keys cleanly via secret-box", () => {
    const settings = loadSettings({ MEMENTO_SECRET_KEY: SECRET });
    const raw = {
      api_key: "sk-chat-12345678",
      rerank: { enabled: true, api_url: "https://api.siliconflow.cn/v1/rerank", api_key: "sk-rerank-98765432" },
      embedding: { enabled: true, api_url: "https://api.siliconflow.cn/v1", api_key: "sk-embed-55556666" },
    };
    const sealed = sealLlmSettings(raw, settings);
    expect(isSealed(sealed.api_key)).toBe(true);
    expect(isSealed((sealed.rerank as Record<string, unknown>).api_key)).toBe(true);
    expect(isSealed((sealed.embedding as Record<string, unknown>).api_key)).toBe(true);

    const revealed = revealLlmSettings(sealed, settings);
    expect(revealed.api_key).toBe("sk-chat-12345678");
    expect((revealed.rerank as Record<string, unknown>).api_key).toBe("sk-rerank-98765432");
    expect((revealed.embedding as Record<string, unknown>).api_key).toBe("sk-embed-55556666");
  });

  it("resolves user personal rerank & embedding overrides while falling back to server defaults when disabled", () => {
    const base = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento",
    });
    expect(base.rerankEnabled).toBe(false);
    expect(base.embeddingServerUrl).toBe("");

    const sealedUser = {
      llmSettings: sealLlmSettings(
        {
          rerank: {
            enabled: true,
            api_url: "http://127.0.0.1:8003/v1/rerank",
            api_key: "rk-local",
            model: "BAAI/bge-reranker-v2-m3",
            timeout_ms: 4500,
            candidates: 35,
          },
          embedding: {
            enabled: true,
            api_mode: "openai",
            api_url: "https://api.siliconflow.cn/v1",
            api_key: "sf-embed-key",
            model: "BAAI/bge-m3",
          },
        },
        base,
      ),
    };

    const rr = resolveUserRerankSettings(base, sealedUser);
    expect(rr.rerankEnabled).toBe(true);
    expect(rr.rerankApiUrl).toBe("http://127.0.0.1:8003/v1/rerank");
    expect(rr.rerankApiKey).toBe("rk-local");
    expect(rr.rerankTimeoutMs).toBe(4500);
    expect(rr.rerankCandidates).toBe(35);

    const emb = resolveUserEmbeddingSettings(base, sealedUser);
    expect(emb.embeddingProvider).toBe("openai");
    expect(emb.embeddingApiUrl).toBe("https://api.siliconflow.cn/v1");
    expect(emb.embeddingApiKey).toBe("sf-embed-key");
    expect(emb.embeddingModel).toBe("BAAI/bge-m3");

    // Disabled user config falls back cleanly to base server settings
    const disabled = resolveUserRerankSettings(base, { llmSettings: { rerank: { enabled: false, api_url: "http://127.0.0.1:8003" } } });
    expect(disabled.rerankEnabled).toBe(false);
  });

  it("GET/PUT /api/profile/llm/retrieval masks keys, encrypts at rest, allows localhost in standalone, and survives chat LLM saves", async () => {
    const settings = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_DEBUG: "1",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-standalone",
    });
    const userRef = { current: makeUser() };
    const { db, getSaved } = makeMockDb(userRef);
    const app = createApp({ settings, db, redis: () => null });
    const jwt = await createAccessToken(userRef.current.id, userRef.current.role, SECRET, 60);
    const auth = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    const g1 = await app.request("/api/profile/llm/retrieval", { headers: auth });
    expect(g1.status).toBe(200);
    const body1 = (await g1.json()) as {
      rerank: { enabled: boolean };
      embedding: { enabled: boolean };
      system_default: { standalone_mode: boolean; embedding_dim: number };
      rerank_presets: unknown[];
      embedding_presets: unknown[];
    };
    expect(body1.rerank.enabled).toBe(false);
    expect(body1.system_default.standalone_mode).toBe(true);
    expect(body1.system_default.embedding_dim).toBe(1024);
    expect(body1.rerank_presets.length).toBeGreaterThanOrEqual(4);
    expect(body1.embedding_presets.length).toBeGreaterThanOrEqual(5);

    // Save local rerank + openai embedding
    const p1 = await app.request("/api/profile/llm/retrieval", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        rerank: {
          enabled: true,
          provider: "local",
          api_url: "http://127.0.0.1:8003/v1/rerank",
          api_key: "sk-rr-1234567890",
          model: "BAAI/bge-reranker-v2-m3",
          timeout_ms: 3500,
          candidates: 30,
        },
        embedding: {
          enabled: true,
          provider: "ollama",
          api_mode: "openai",
          api_url: "http://127.0.0.1:11434/v1",
          api_key: "",
          model: "bge-m3",
        },
      }),
    });
    expect(p1.status).toBe(200);
    const savedResp = (await p1.json()) as { rerank: { api_key_masked: string; has_api_key: boolean; candidates: number } };
    expect(savedResp.rerank.has_api_key).toBe(true);
    expect(savedResp.rerank.api_key_masked).toContain("****");
    expect(savedResp.rerank.api_key_masked).not.toContain("1234567890");
    expect(savedResp.rerank.candidates).toBe(30);

    // Stored in DB encrypted
    const persisted = getSaved()!;
    expect(isSealed((persisted.rerank as Record<string, unknown>).api_key)).toBe(true);

    // Saving main chat LLM settings preserves rerank & embedding sections intact
    const chatSave = await app.request("/api/profile/llm", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        custom_enabled: true,
        provider: "deepseek",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-chat-12345678",
        primary_model: "deepseek-chat",
        background_model: "deepseek-chat",
      }),
    });
    expect(chatSave.status).toBe(200);
    const afterChat = revealLlmSettings(getSaved()!, settings);
    expect((afterChat.rerank as Record<string, unknown>).api_key).toBe("sk-rr-1234567890");
    expect((afterChat.embedding as Record<string, unknown>).model).toBe("bge-m3");
  });

  it("blocks private/loopback URLs in multi-tenant cloud mode and rejects wrong embedding dimensions on test", async () => {
    const cloudSettings = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_DEBUG: "1",
      MEMENTO_REDIS_URL: "redis://redis:6379/0",
    });
    const userRef = { current: makeUser() };
    const { db } = makeMockDb(userRef);
    const app = createApp({ settings: cloudSettings, db, redis: () => null });
    const jwt = await createAccessToken(userRef.current.id, userRef.current.role, SECRET, 60);
    const auth = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    const blocked = await app.request("/api/profile/llm/retrieval", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        rerank: {
          enabled: true,
          provider: "local",
          api_url: "http://127.0.0.1:6379/v1/rerank",
          model: "x",
          timeout_ms: 3000,
          candidates: 40,
        },
      }),
    });
    expect(blocked.status).toBe(403);

    // Standalone test-embedding catches dimension mismatch (e.g. 1536 != 1024)
    const standalone = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_DEBUG: "1",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-standalone",
    });
    const standaloneApp = createApp({ settings: standalone, db, redis: () => null });
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/embeddings")) {
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: new Array(1536).fill(0.01) }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/rerank")) {
        return new Response(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.96 },
              { index: 0, relevance_score: 0.04 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return origFetch(input);
    });

    try {
      const badDim = await standaloneApp.request("/api/profile/llm/retrieval/test-embedding", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ api_mode: "openai", api_url: "http://127.0.0.1:11434/v1", model: "wrong-dim" }),
      });
      const badJson = (await badDim.json()) as { success: boolean; dim: number; expected_dim: number; error: string };
      expect(badJson.success).toBe(false);
      expect(badJson.dim).toBe(1536);
      expect(badJson.expected_dim).toBe(1024);
      expect(badJson.error).toContain("1024");

      const okRr = await standaloneApp.request("/api/profile/llm/retrieval/test-rerank", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ api_url: "http://127.0.0.1:8003/v1", model: "BAAI/bge-reranker-v2-m3" }),
      });
      const okJson = (await okRr.json()) as { success: boolean; order_correct: boolean; top_score: number };
      expect(okJson.success).toBe(true);
      expect(okJson.order_correct).toBe(true);
      expect(okJson.top_score).toBeCloseTo(0.96, 3);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
