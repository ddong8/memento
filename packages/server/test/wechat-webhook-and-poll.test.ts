import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  recentServerDiagEntries,
  resetServerDiagForTests,
  setServerDiagSink,
} from "../src/diag-log";
import * as rateLimit from "../src/rate-limit";
import {
  _clearWechatTicketsForTests,
  WECHAT_POLL_MAX_PER_IP,
  WECHAT_POLL_WINDOW,
} from "../src/routes/auth";

const SECRET = "wechat-webhook-test-secret-0123456789abcdef";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "wechat-test-collector-token-0123456789",
    MEMENTO_REDIS_URL: "none",
    ...overrides,
  });
}

function makeEmptyDb(): Db {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "orderBy"]) {
    chain[m] = () => chain;
  }
  chain.then = (resolve: (v: unknown) => void) => resolve([]);
  return chain as unknown as Db;
}

function signWechat(token: string, timestamp: string, nonce = "wxnonce"): string {
  return createHash("sha1").update([token, timestamp, nonce].sort().join(""), "utf8").digest("hex");
}

describe("WeChat webhook dual-token transition, rejection diagnostics, and poll quota", () => {
  afterEach(() => {
    _clearWechatTicketsForTests();
    rateLimit.resetLocalForTests();
    resetServerDiagForTests();
    setServerDiagSink(null);
  });

  it("allows enough per-IP polls for full 5-minute tickets plus refreshes without tripping 429", () => {
    // At 2s poll intervals a 300s ticket needs 150 polls; keep >= 300 headroom within the 10-minute window.
    expect(WECHAT_POLL_WINDOW).toBe(600);
    expect(WECHAT_POLL_MAX_PER_IP).toBeGreaterThanOrEqual(600);
  });

  it("accepts both current and previous webhook tokens and logs previous-token usage without leaking secrets", async () => {
    setServerDiagSink(() => {});
    const currentTok = "new-random-wechat-token-9999";
    const previousTok = "legacy-wechat-token-2026";
    const app = createApp({
      settings: makeSettings({
        MEMENTO_WECHAT_TOKEN: currentTok,
        MEMENTO_WECHAT_TOKEN_PREVIOUS: previousTok,
      }),
      db: makeEmptyDb(),
      redis: () => null,
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = "abc123";

    // Current token succeeds cleanly (GET + POST)
    const curSig = signWechat(currentTok, ts, nonce);
    const curGet = await app.request(
      `/api/auth/wechat/webhook?signature=${curSig}&timestamp=${ts}&nonce=${nonce}&echostr=ok_cur`,
    );
    expect(curGet.status).toBe(200);
    expect(await curGet.text()).toBe("ok_cur");

    const curPost = await app.request(
      `/api/auth/wechat/webhook?signature=${curSig}&timestamp=${ts}&nonce=${nonce}`,
      { method: "POST", body: "" },
    );
    expect(curPost.status).toBe(200);
    expect(await curPost.text()).toBe("success");

    // Previous token also succeeds and records a non-secret transition diagnostic
    const prevSig = signWechat(previousTok, ts, nonce);
    const prevPost = await app.request(
      `/api/auth/wechat/webhook?signature=${prevSig}&timestamp=${ts}&nonce=${nonce}`,
      { method: "POST", body: "" },
    );
    expect(prevPost.status).toBe(200);
    expect(await prevPost.text()).toBe("success");

    const entries = recentServerDiagEntries();
    const prevEntry = entries.find((e) => e.key === "auth.wechat.webhook.previous_token");
    expect(prevEntry).toBeDefined();
    expect(JSON.stringify(entries)).not.toContain(currentTok);
    expect(JSON.stringify(entries)).not.toContain(previousTok);
  });

  it("records exact rejection reasons for signature mismatch and stale timestamps without exposing tokens", async () => {
    setServerDiagSink(() => {});
    const currentTok = "secret-current-token-xyz";
    const app = createApp({
      settings: makeSettings({ MEMENTO_WECHAT_TOKEN: currentTok }),
      db: makeEmptyDb(),
      redis: () => null,
    });

    const tsNow = String(Math.floor(Date.now() / 1000));
    const badSigRes = await app.request(
      `/api/auth/wechat/webhook?signature=0000000000&timestamp=${tsNow}&nonce=n1`,
      { method: "POST", body: "" },
    );
    expect(badSigRes.status).toBe(403);

    const tsStale = String(Math.floor(Date.now() / 1000) - 900);
    const staleSig = signWechat(currentTok, tsStale, "n2");
    const staleRes = await app.request(
      `/api/auth/wechat/webhook?signature=${staleSig}&timestamp=${tsStale}&nonce=n2`,
      { method: "POST", body: "" },
    );
    expect(staleRes.status).toBe(403);

    const entries = recentServerDiagEntries();
    const rejected = entries.find((e) => e.key === "auth.wechat.webhook.rejected");
    expect(rejected).toBeDefined();
    expect(rejected?.context?.reason).toBe("signature_mismatch");
    expect(rejected?.context?.currentConfigured).toBe("true");
    expect(rejected?.context?.previousConfigured).toBe("false");
    expect(JSON.stringify(entries)).not.toContain(currentTok);
  });
});
