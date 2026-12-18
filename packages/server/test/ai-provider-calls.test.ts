import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadSettings } from "../src/config";

// Ported from server/tests/test_ai_provider.py (CallChatCompletionTests): one model call across providers — more
// room when reasoning used up the budget or a background answer was cut at the cap, the next provider on an empty
// answer, retries on 503, background calls switching thinking off, and a provider that rejects the switch remembered.
// Against a local OpenAI-compatible server instead of a patched HTTP client (2026-12-04).
const health = vi.hoisted(() => ({ calls: [] as { kind: string; outcome: string; failures: { provider: string; reason: string }[] }[] }));
vi.mock("../src/services/ai-health", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-health")>()),
  recordCall: vi.fn(async (_r: unknown, kind: string, outcome: string, opts: { failures?: { provider: string; reason: string }[] } = {}) => {
    health.calls.push({ kind, outcome, failures: [...(opts.failures ?? [])] });
  }),
}));

const { callChatCompletion, callPlainChat } = await import("../src/services/ai-provider");

type Reply = [number, Record<string, unknown>];
const completion = (content: string, finish = "stop", reasoning?: string): Reply => [
  200,
  { choices: [{ message: { role: "assistant", content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: finish }] },
];
const queue: Reply[] = [];
const seen: { path: string; body: Record<string, unknown> }[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  // Only the endpoints a test gives: none from the environment
  for (const k of ["MEMENTO_AI_API_KEY", "MEMENTO_AI_FALLBACK_API_KEY", "MEMENTO_AI_PROVIDERS"]) vi.stubEnv(k, "");
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
      const [status, body] = queue.length > 1 ? queue.shift()! : queue[0]!; // the last reply repeats
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  queue.length = 0;
  seen.length = 0;
  health.calls.length = 0;
});

const settings = loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_ALLOWED_MODEL_HOSTS: "127.0.0.1" });
/** The user's own endpoints: "a" first, "b" as the fallback when given */
const providers = (withFallback = false) => ({
  custom_enabled: true, base_url: `${base}/a`, api_key: "k1", model: "m1",
  ...(withFallback ? { fallback_enabled: true, fallback_base_url: `${base}/b`, fallback_api_key: "k2", fallback_model: "m2" } : {}),
});
const msgs = [{ role: "user", content: "hi" }];
const budgets = () => seen.map((s) => s.body.max_tokens);
const outcomes = () => health.calls.map((c) => c.outcome);

describe("one model call across providers", () => {
  it("reasoning that used up the budget is asked again with more room", async () => {
    queue.push(completion("", "length", "思考……"), completion("### 沟通\n- 始终用中文回复", "stop", "思考……"));
    const [data, used] = await callChatCompletion(settings, null, msgs, { maxTokens: 1500, customSettings: providers() });
    expect(used.name).toBe("user_custom");
    expect(budgets()).toEqual([1500, 9500]);
    expect(outcomes()).toEqual(["ok"]);
    expect(health.calls[0]!.failures[0]!.reason).toBe("reasoning_retry");
    expect(((data.choices as { message: { content: string } }[])[0]!.message.content)).toBe("### 沟通\n- 始终用中文回复");
  });

  it("a background answer cut at the cap is asked again with twice the room", async () => {
    queue.push(completion('{"notes": "半截', "length"), completion('{"notes": "完整"}'));
    expect(await callPlainChat(settings, null, msgs, { maxTokens: 2500, customSettings: providers() })).toBe('{"notes": "完整"}');
    expect(budgets()).toEqual([2500, 5000]);
    expect(outcomes()).toEqual(["ok"]);
    expect(health.calls[0]!.failures[0]!.reason).toBe("cut_retry");
  });

  it("the cut answer is kept when the roomier retry fails, without going to the next provider", async () => {
    queue.push(completion("被截断的日报", "length"), [400, { error: "max_tokens too large" }]);
    expect(await callPlainChat(settings, null, msgs, { maxTokens: 6000, customSettings: providers(true) })).toBe("被截断的日报");
    expect(budgets()).toEqual([6000, 8192]);
    expect(seen.every((s) => s.path.startsWith("/a/"))).toBe(true);
    expect(outcomes()).toEqual(["ok"]);
  });

  it("cut answers aren't asked again for interactive calls or at the ceiling", async () => {
    queue.push(completion("被截断的回答", "length"));
    await callChatCompletion(settings, null, msgs, { maxTokens: 1500, customSettings: providers() });
    await callPlainChat(settings, null, msgs, { maxTokens: 8192, customSettings: providers() });
    expect(budgets()).toEqual([1500, 8192]);
  });

  it("an empty answer falls through to the next provider", async () => {
    queue.push(completion(""), completion("ok"));
    expect(await callPlainChat(settings, null, msgs, { customSettings: providers(true) })).toBe("ok");
    expect(seen.map((s) => s.path)).toEqual(["/a/chat/completions", "/b/chat/completions"]);
    expect(outcomes()).toEqual(["fallback"]);
    expect(health.calls[0]!.failures.map((f) => [f.provider, f.reason])).toEqual([["user_custom", "empty"]]);
  });

  it("503 is retried and then succeeds; providers that keep failing are recorded as failed", async () => {
    queue.push([503, { error: "busy" }], completion("hello after retry"));
    expect(await callPlainChat(settings, null, msgs, { customSettings: providers() })).toBe("hello after retry");
    expect(seen).toHaveLength(2);
    expect(outcomes()).toEqual(["ok"]);

    queue.length = 0;
    health.calls.length = 0;
    queue.push([503, { error: "busy" }]);
    await expect(callChatCompletion(settings, null, msgs, { customSettings: providers() })).rejects.toThrow(/All 1 AI providers failed/);
    expect(health.calls.map((c) => [c.kind, c.outcome])).toEqual([["interactive", "failed"]]);
    expect(health.calls[0]!.failures[0]!.reason).toBe("server_error");
  }, 20_000);

  it("background calls switch thinking off; interactive ones keep the model's default", async () => {
    queue.push(completion("ok"));
    await callPlainChat(settings, null, msgs, { customSettings: providers() });
    await callChatCompletion(settings, null, msgs, { customSettings: providers() });
    expect(seen[0]!.body.thinking).toEqual({ type: "disabled" });
    expect(seen[1]!.body).not.toHaveProperty("thinking");
  });

  it("a provider rejecting the switch is asked again without it, and that is remembered", async () => {
    const p = { ...providers(), model: "m-remember" };
    queue.push([400, { error: "unknown field thinking" }], completion("ok"), completion("again"));
    expect(await callPlainChat(settings, null, msgs, { customSettings: p })).toBe("ok");
    expect(await callPlainChat(settings, null, msgs, { customSettings: p })).toBe("again");
    expect(seen.map((s) => "thinking" in s.body)).toEqual([true, false, false]);
  });

  it("an unrelated bad request doesn't blacklist the switch", async () => {
    const p = { ...providers(), model: "m-unrelated" };
    queue.push([400, { error: "context too long" }]);
    expect(await callPlainChat(settings, null, msgs, { customSettings: p })).toBeNull();
    expect(seen).toHaveLength(2);
    queue.length = 0;
    seen.length = 0;
    queue.push(completion("ok"));
    await callPlainChat(settings, null, msgs, { customSettings: p });
    expect(seen[0]!.body.thinking).toEqual({ type: "disabled" }); // still sent next time
  });
});
