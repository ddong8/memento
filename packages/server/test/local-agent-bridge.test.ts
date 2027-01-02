import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSettings } from "../src/config";
import {
  callChatCompletion,
  callPlainChat,
  hasAnyLlmProvider,
  registerLocalAgentBridgeAvailability,
  registerLocalAgentChatFallback,
  streamChatCompletion,
} from "../src/services/ai-provider";
import {
  flattenMessagesForBridge,
  parseRerankIndices,
  pickLightweightModel,
  resolveAgentBridgeConfig,
} from "../src/services/local-agent-bridge";
import {
  isLocalAgentRerankUrl,
  isRerankConfigured,
  LOCAL_AGENT_RERANK_URL,
  type LocalAgentRerankFallbackFn,
  registerLocalAgentRerankFallback,
  rerankPassages,
  resolveRerankEndpoint,
  resolveUserRerankSettings,
} from "../src/services/rerank";

describe("local-agent-bridge & zero-key LLM/Rerank fallback", () => {
  afterEach(() => {
    registerLocalAgentChatFallback(null);
    registerLocalAgentBridgeAvailability(null);
    registerLocalAgentRerankFallback(null);
  });

  it("provides sensible zero-config defaults and clamps quota guard thresholds", () => {
    const def = resolveAgentBridgeConfig({ llmSettings: {} });
    expect(def.enabled).toBe(true);
    expect(def.min_quota_percent).toBe(20);
    expect(def.preferred_agents).toEqual(["antigravity", "codex", "claude", "gemini"]);
    expect(def.device_id).toBeNull();

    const custom = resolveAgentBridgeConfig({
      llmSettings: {
        agent_bridge: {
          enabled: false,
          min_quota_percent: 95,
          preferred_agents: ["claude-code", "agy", "codex"],
          device_id: "dev-1",
        },
      },
    });
    expect(custom.enabled).toBe(false);
    expect(custom.min_quota_percent).toBe(80);
    expect(custom.preferred_agents).toEqual(["claude", "antigravity", "codex"]);
    expect(custom.device_id).toBe("dev-1");
  });

  it("selects lightweight fast models to protect flagship coding quota", () => {
    expect(pickLightweightModel("claude", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-3-5-haiku"], "claude-opus-5-5")).toBe(
      "claude-3-5-haiku",
    );
    expect(pickLightweightModel("codex", ["gpt-5.4", "gpt-5.1-codex-mini"], "gpt-5.4")).toBe("gpt-5.1-codex-mini");
    expect(pickLightweightModel("antigravity", ["pro", "flash", "flash_lite"], "pro")).toBe("flash_lite");
  });

  it("flattens OpenAI messages cleanly and parses robust listwise rerank JSON", () => {
    const flat = flattenMessagesForBridge([
      { role: "system", content: "You are concise." },
      { role: "user", content: [{ type: "text", text: "Summarize X" }] },
    ]);
    expect(flat.system).toBe("You are concise.");
    expect(flat.prompt).toBe("Summarize X");

    expect(parseRerankIndices("[2, 0, 1]", 3)).toEqual([2, 0, 1]);
    expect(parseRerankIndices("```json\n{\"ranking\": [1, 1, 0, 99]}\n```", 3)).toEqual([1, 0]);
    expect(parseRerankIndices("Best order is [1, 0] clearly.", 2)).toEqual([1, 0]);
    expect(parseRerankIndices("no indices here", 2)).toEqual([]);
  });

  it("falls back seamlessly to localAgentChatFallback in callChatCompletion / callPlainChat when no HTTP API keys exist", async () => {
    const emptySettings = loadSettings({
      AI_API_KEY: "",
      AI_FALLBACK_API_KEY: "",
      AI_PROVIDERS_JSON: "",
    });
    const bridgeSpy = vi.fn(async () => ({
      text: "本机代理回复成功",
      agent: "antigravity",
      model: "flash",
      deviceName: "MacBook-Pro",
    }));
    registerLocalAgentChatFallback(bridgeSpy);

    const [resp, provider] = await callChatCompletion(
      emptySettings,
      null,
      [{ role: "user", content: "Summarize today" }],
      { background: true, user: { llmSettings: {} } },
    );
    expect(bridgeSpy).toHaveBeenCalledTimes(1);
    expect(provider.name).toBe("local_agent:antigravity");
    expect(provider.baseUrl).toBe("agent://local");
    const choices = resp.choices as Array<{ message: { content: string } }>;
    expect(choices[0]?.message.content).toBe("本机代理回复成功");

    const plain = await callPlainChat(emptySettings, null, [{ role: "user", content: "Hello" }], {
      user: { llmSettings: {} },
    });
    expect(plain).toBe("本机代理回复成功");

    // hasAnyLlmProvider unlocks background schedulers & health readiness when bridge is eligible
    expect(hasAnyLlmProvider(emptySettings, { background: true, user: { id: "u1", llmSettings: {} } })).toBe(false);
    registerLocalAgentBridgeAvailability(() => true);
    expect(hasAnyLlmProvider(emptySettings, { background: true, user: { id: "u1", llmSettings: {} } })).toBe(true);

    // streamChatCompletion also falls back cleanly when no HTTP API keys exist
    const chunks: string[] = [];
    for await (const ev of streamChatCompletion(emptySettings, null, [{ role: "user", content: "Hi" }], {
      user: { llmSettings: {} },
    })) {
      if (ev.type === "content") chunks.push(ev.text);
    }
    expect(chunks.join("")).toBe("本机代理回复成功");
  });

  it("routes provider=local_agent rerank settings through localAgentRerankFallback with zero API key", async () => {
    const baseSettings = loadSettings({ MEMENTO_RERANK_ENABLED: "false", MEMENTO_RERANK_API_URL: "" });
    const user = {
      id: "user-1",
      llmSettings: {
        rerank: {
          enabled: true,
          provider: "local_agent",
          api_url: "",
          model: "auto",
          timeout_ms: 10_000,
          candidates: 15,
        },
      },
    };
    const resolved = resolveUserRerankSettings(baseSettings, user);
    expect(isRerankConfigured(resolved)).toBe(true);
    expect(isLocalAgentRerankUrl(resolved.rerankApiUrl)).toBe(true);
    expect(resolveRerankEndpoint(resolved.rerankApiUrl)).toBe(LOCAL_AGENT_RERANK_URL);

    const rerankSpy = vi.fn(async <T extends { text: string }>(_u: unknown, _q: string, items: T[]) => {
      const reversed = [...items].reverse();
      const scores = new Map<T, number>();
      scores.set(reversed[0]!, 0.98);
      scores.set(reversed[1]!, 0.25);
      return { items: reversed, scores, used: true, degraded: false };
    });
    registerLocalAgentRerankFallback(rerankSpy as unknown as LocalAgentRerankFallbackFn);

    const sample = [
      { id: "noise", text: "喝咖啡" },
      { id: "target", text: "forceSyncGeneration 触发 Fleet 重同步" },
    ];
    const out = await rerankPassages(resolved, "Fleet 重同步", sample);
    expect(rerankSpy).toHaveBeenCalledTimes(1);
    expect(out.used).toBe(true);
    expect(out.degraded).toBe(false);
    expect(out.items[0]?.id).toBe("target");
    expect(out.scores.get(out.items[0]!)).toBe(0.98);
  });
});
