import { existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";

import { extractUserTitleFromText, stripXmlTagBlock } from "../src/antigravity.js";
import type { CollectorConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { geminiApiKeyFile, readSavedGeminiApiKey } from "../src/gemini-env.js";
import { IngestClient } from "../src/ingest.js";
import { TaskRunner } from "../src/task-runner.js";
import { taskSocketUrl, trimTrailingSlashes } from "../src/ws-client/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<CollectorConfig> = {}): CollectorConfig {
  return {
    serverUrl: "https://mem.example.com",
    token: "tok-sec-etag-1",
    deviceId: "dev-1",
    deviceName: "mac-mini",
    platform: "Darwin",
    extraWatchDirs: [],
    ...overrides,
  };
}

const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Gemini CLI runtime ETag / If-None-Match 304 caching and recovery", () => {
  it("caches ETag on /api/profile/llm/gemini-cli/runtime, serves 304 notModified=true, and bypasses If-None-Match on force refresh", async () => {
    const seenIfNoneMatch: Array<string | null> = [];
    let version = 1;

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const inm = new Headers(init?.headers).get("If-None-Match");
      seenIfNoneMatch.push(inm);
      const currentEtag = `"gemini-v${version}"`;
      if (inm === currentEtag) {
        return new Response(null, { status: 304, headers: { ETag: currentEtag } });
      }
      return new Response(
        JSON.stringify({
          configured: true,
          api_key: `AIzaSyKeyVersion_${version}`,
          updated_at: `2026-12-28T0${version}:00:00Z`,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: currentEtag },
        },
      );
    }) as typeof fetch;

    const client = new IngestClient(makeConfig(), () => {}, fakeFetch);

    // 1. Initial fetch -> 200, caches ETag "gemini-v1"
    const first = await client.fetchGeminiCliRuntimeKeyConditional();
    expect(first.notModified).toBe(false);
    expect(first.data).toEqual({
      configured: true,
      api_key: "AIzaSyKeyVersion_1",
      updated_at: "2026-12-28T01:00:00Z",
    });

    // Mutating returned object must not corrupt cached 304 clone
    first.data!.api_key = "mutated";

    // 2. Second fetch -> sends If-None-Match: "gemini-v1", gets 304
    const second = await client.fetchGeminiCliRuntimeKeyConditional();
    expect(second.notModified).toBe(true);
    expect(second.data).toEqual({
      configured: true,
      api_key: "AIzaSyKeyVersion_1",
      updated_at: "2026-12-28T01:00:00Z",
    });

    // 3. Force refresh -> skips If-None-Match even when cached, updates ETag to "gemini-v2"
    version = 2;
    const forced = await client.fetchGeminiCliRuntimeKeyConditional({ force: true });
    expect(forced.notModified).toBe(false);
    expect(forced.data).toEqual({
      configured: true,
      api_key: "AIzaSyKeyVersion_2",
      updated_at: "2026-12-28T02:00:00Z",
    });

    // 4. Subsequent normal fetch sends updated ETag "gemini-v2" and gets 304
    const fourth = await client.fetchGeminiCliRuntimeKeyConditional();
    expect(fourth.notModified).toBe(true);
    expect(fourth.data?.api_key).toBe("AIzaSyKeyVersion_2");

    expect(seenIfNoneMatch).toEqual([null, '"gemini-v1"', null, '"gemini-v2"']);
  });

  it("Daemon skips rewriting gemini-cli.env on 304, recovers if deleted locally, and honors force refresh", async () => {
    const home = makeTempDir("memento-gemini-etag-daemon-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const seenIfNoneMatch: Array<string | null> = [];
    let currentKey: string | null = "AIzaSyInitialKey_100";
    let etag = '"gk-1"';

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const inm = new Headers(init?.headers).get("If-None-Match");
      seenIfNoneMatch.push(inm);
      if (inm === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return new Response(
        JSON.stringify({
          configured: Boolean(currentKey),
          api_key: currentKey,
          updated_at: currentKey ? "2026-12-28T10:00:00Z" : null,
        }),
        { status: 200, headers: { "Content-Type": "application/json", ETag: etag } },
      );
    }) as typeof fetch;

    const ingest = new IngestClient(makeConfig(), () => {}, fakeFetch);
    const daemon = new Daemon();
    const syncKey = (
      daemon as unknown as {
        syncGeminiCliKey: (
          client: IngestClient,
          opts?: { force?: boolean; now?: number; home?: string },
        ) => Promise<void>;
      }
    ).syncGeminiCliKey.bind(daemon);

    const envFile = geminiApiKeyFile(home);
    const t0 = 1_700_000_000_000;

    // 1. Initial sync writes gemini-cli.env
    await syncKey(ingest, { now: t0, home });
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyInitialKey_100");
    const past = new Date(t0 - 60_000);
    utimesSync(envFile, past, past);
    const prevMtime = statSync(envFile).mtimeMs;

    // 2. 5m later -> sends If-None-Match, gets 304, skips file rewrite (mtime unchanged)
    await syncKey(ingest, { now: t0 + 5 * 60_000, home });
    expect(statSync(envFile).mtimeMs).toBe(prevMtime);

    // 3. Local gemini-cli.env deleted -> skips If-None-Match (force recovery) and recreates file
    unlinkSync(envFile);
    expect(existsSync(envFile)).toBe(false);
    await syncKey(ingest, { now: t0 + 10 * 60_000, home });
    expect(existsSync(envFile)).toBe(true);
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyInitialKey_100");

    // 4. WebSocket nudge force refresh after server key rotation -> skips If-None-Match and updates file
    currentKey = "AIzaSyRotatedKey_200";
    etag = '"gk-2"';
    await syncKey(ingest, { force: true, now: t0 + 11 * 60_000, home });
    expect(readSavedGeminiApiKey(home)).toBe("AIzaSyRotatedKey_200");

    expect(seenIfNoneMatch).toEqual([null, '"gk-1"', null, null]);
  });
});

describe("Linear ReDoS-safe XML block stripping and trailing slash trimming", () => {
  it("extractUserTitleFromText handles normal metadata/system/USER_REQUEST tags and case-insensitive multiple blocks", () => {
    const input = [
      "<ADDITIONAL_METADATA>time: 2026-12-28</ADDITIONAL_METADATA>",
      "<user_settings_change>theme=dark</USER_SETTINGS_CHANGE>",
      "<Context_Summary>summary block</context_summary>",
      "<SYSTEM>internal prompt</system>",
      "<additional_metadata>second block</additional_metadata>",
      "<USER_REQUEST>\n修复标题提取与安全告警\n第二行详情\n</USER_REQUEST>",
    ].join("\n");

    expect(extractUserTitleFromText(input)).toBe("修复标题提取与安全告警");

    // Multiple mixed-case blocks and unclosed trailing tags are handled accurately
    expect(stripXmlTagBlock("A<System>1</SYSTEM>B<system>2</system>C<system>tail", "system")).toBe("ABC<system>tail");
  });

  it("extractUserTitleFromText handles pathological 10,000-repetition <ADDITIONAL_METADATA> input in < 50ms", () => {
    const pathological = `${"<ADDITIONAL_METADATA>".repeat(10_000)}<USER_REQUEST>\n线性扫描标题\n</USER_REQUEST>`;
    const start = performance.now();
    const title = extractUserTitleFromText(pathological);
    const elapsedMs = performance.now() - start;

    expect(title).toBe("线性扫描标题");
    expect(elapsedMs).toBeLessThan(50);

    // Also verify unclosed <ADDITIONAL_METADATA> with no <USER_REQUEST> completes in linear time
    const unclosed = "<ADDITIONAL_METADATA>".repeat(10_000);
    const start2 = performance.now();
    const title2 = extractUserTitleFromText(unclosed);
    const elapsedMs2 = performance.now() - start2;

    expect(title2).toBeUndefined();
    expect(elapsedMs2).toBeLessThan(50);
  });

  it("taskSocketUrl handles pathological 50,000 trailing '/' input in < 50ms", () => {
    const pathologicalUrl = `https://mem.example.com${"/".repeat(50_000)}`;
    const start = performance.now();
    const wsUrl = taskSocketUrl(pathologicalUrl, "dev-42");
    const elapsedMs = performance.now() - start;

    expect(wsUrl).toBe("wss://mem.example.com/api/tasks/ws/dev-42");
    expect(elapsedMs).toBeLessThan(50);

    expect(taskSocketUrl("http://127.0.0.1:8001///", "my device")).toBe("ws://127.0.0.1:8001/api/tasks/ws/my%20device");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("https://a.b")).toBe("https://a.b");
  });
});

describe("TaskRunner answerer invocation hardening", () => {
  it("invokes validated function answerers and safely ignores non-function map entries", () => {
    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((msg) => sent.push(msg));
    const internals = runner as unknown as {
      answerers: Map<string, unknown>;
    };

    const calls: Array<{ questionId: string | undefined; text: string }> = [];
    internals.answerers.set("task-ok", (qid: string | undefined, text: string) => {
      calls.push({ questionId: qid, text });
      return true;
    });
    runner.input("task-ok", "yes", "q-1");
    expect(calls).toEqual([{ questionId: "q-1", text: "yes" }]);

    // Even if a non-function value were present, input must not throw and falls through safely
    internals.answerers.set("task-bad", "not-a-function");
    expect(() => runner.input("task-bad", "hello", "q-2")).not.toThrow();
    expect(sent.some((m) => m.type === "agent_event" && m.task_id === "task-bad")).toBe(true);

    runner.dispose();
  });
});
