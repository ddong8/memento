import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { cacheDeletePrefix, cacheGet, cacheSet, l1ClearForTests } from "../src/cache";
import { loadSettings } from "../src/config";
import { callEmbeddingServer, isEmbeddingConfigured } from "../src/services/embedding";

describe("standalone performance optimizations", () => {
  it("disables default host.docker.internal embedding server in embedded standalone mode", () => {
    const standalone = loadSettings({
      MEMENTO_SECRET_KEY: "k",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-storage",
      MEMENTO_WEB_UPSTREAM: "http://127.0.0.1:38770",
    });
    expect(standalone.redisUrl).toBe("");
    expect(standalone.embeddingServerUrl).toBe("");
    expect(isEmbeddingConfigured(standalone)).toBe(false);

    const explicitNone = loadSettings({
      MEMENTO_SECRET_KEY: "k",
      MEMENTO_EMBEDDING_SERVER_URL: "none",
    });
    expect(explicitNone.embeddingServerUrl).toBe("");
    expect(isEmbeddingConfigured(explicitNone)).toBe(false);

    const explicitCustom = loadSettings({
      MEMENTO_SECRET_KEY: "k",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-storage",
      MEMENTO_EMBEDDING_SERVER_URL: "http://192.168.1.87:18002/",
    });
    expect(explicitCustom.embeddingServerUrl).toBe("http://192.168.1.87:18002");
    expect(isEmbeddingConfigured(explicitCustom)).toBe(true);

    const defaultServer = loadSettings({ MEMENTO_SECRET_KEY: "k" });
    expect(defaultServer.embeddingServerUrl).toBe("http://host.docker.internal:8002");
    expect(isEmbeddingConfigured(defaultServer)).toBe(true);
  });

  it("short-circuits callEmbeddingServer immediately without network calls when unconfigured", async () => {
    const standalone = loadSettings({
      MEMENTO_SECRET_KEY: "k",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_EMBEDDING_SERVER_URL: "none",
    });
    const t0 = performance.now();
    const res = await callEmbeddingServer(standalone, null, ["hello standalone"]);
    expect(res).toBeNull();
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("caches hot values in-process when Redis is absent (standalone) even with l1:false and clears synchronously", async () => {
    l1ClearForTests();
    await cacheSet(null, "standalone:k1", { ok: true }, 120, { l1: false });
    expect(await cacheGet(null, "standalone:k1")).toEqual({ ok: true });
    await cacheDeletePrefix(null, "standalone:");
    expect(await cacheGet(null, "standalone:k1")).toBeNull();
  });

  it("uses persistent keep-alive HTTP agents when proxying standalone web upstream", () => {
    const src = readFileSync(join(__dirname, "../src/app.ts"), "utf8");
    expect(src).toContain("new http.Agent({ keepAlive: true");
    expect(src).toContain("new https.Agent({ keepAlive: true");
    expect(src).toContain("agent: isHttps ? webHttpsAgent : webHttpAgent");
  });
});
