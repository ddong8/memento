import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import type { Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_INDEXES, IDEMPOTENT_TABLES } from "../src/db/migrate";
import { SCHEDULED_JOBS } from "../src/services/scheduler";
import {
  deriveCanonicalSessionKey,
  extractTokenUsageEvents,
  isCodexExternalImportContent,
} from "../src/services/token-usage";

const SECRET = "daily-token-usage-test-secret-0123456789";

function makeSettings(): Settings {
  return {
    databaseUrl: "postgres://test:test@localhost:5432/test",
    redisUrl: "",
    secretKey: SECRET,
    storageDir: "/tmp/memento-token-usage-test",
    s3Endpoint: "",
    s3Bucket: "",
    s3AccessKey: "",
    s3SecretKey: "",
    s3Region: "us-east-1",
    s3PublicUrl: "",
    corsAllowOriginRegex: "",
    remoteExec: true,
    singleUserMode: false,
    autoApproveUsers: true,
    maxAttachmentMb: 500,
    studioFilmkitUrl: "",
    studioFilmkitToken: "",
    wechatAppId: "",
    wechatAppSecret: "",
    githubClientId: "",
    githubClientSecret: "",
    googleClientId: "",
    googleClientSecret: "",
    publicBaseUrl: "https://mem.ihasy.com",
    cookieSecure: false,
    allowLocalSubnets: false,
    llmBaseUrl: "",
    llmApiKey: "",
    llmModel: "",
    embeddingUrl: "",
  } as unknown as Settings;
}

function makeQueueDb(queue: unknown[][]): Db {
  let idx = 0;
  const next = () => {
    const val = idx < queue.length ? queue[idx]! : [];
    idx += 1;
    return Promise.resolve(val);
  };
  const chain = (): unknown => ({
    from: () => chain(),
    innerJoin: () => chain(),
    leftJoin: () => chain(),
    where: () => chain(),
    groupBy: () => chain(),
    orderBy: () => chain(),
    offset: () => chain(),
    limit: () => next(),
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => next().then(resolve, reject),
  });
  return {
    select: () => chain(),
    insert: () => chain(),
    update: () => chain(),
    delete: () => chain(),
  } as unknown as Db;
}

describe("persistent token usage extraction & daily activity alignment", () => {
  it("extracts & deduplicates Antigravity, Claude Code, Codex, WorkBuddy, OpenClaw, and Gemini CLI token events accurately", () => {
    // 1) Antigravity PLANNER_RESPONSE (disjoint input + cache_read + output)
    const agyLines = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-19T06:53:00Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 23467,
        cache_read_tokens: 0,
        output_tokens: 1047,
      }),
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-19T06:53:09Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 11678,
        cache_read_tokens: 23468,
        output_tokens: 697,
      }),
    ].join("\n");
    const agyEvents = extractTokenUsageEvents({
      toolId: "antigravity",
      contentType: "jsonl",
      relativePath: "antigravity/brain/062e72bd-6e47-4e60-9f5b-91f3c2471afb/transcript.jsonl",
      content: agyLines,
    });
    expect(agyEvents).toHaveLength(2);
    expect(agyEvents[0]!.sessionKey).toBe("antigravity:062e72bd-6e47-4e60-9f5b-91f3c2471afb");
    expect(agyEvents[0]!.callId).toBe("step:1");
    expect(agyEvents[0]!.totalTokens).toBe(24514);
    expect(agyEvents[1]!.totalTokens).toBe(11678 + 23468 + 697);

    // 2) Claude Code: skips <synthetic>, deduplicates streaming chunks sharing message.id keeping max total
    const claudeLines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-21T17:07:42.267Z",
        message: { id: "msg_syn", model: "<synthetic>", usage: { input_tokens: 100, output_tokens: 10 } },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-21T17:08:00.000Z",
        message: {
          id: "msg_01abc",
          model: "claude-opus-4-6",
          usage: { input_tokens: 15, cache_read_input_tokens: 40000, cache_creation_input_tokens: 500, output_tokens: 120 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-21T17:08:04.000Z",
        message: {
          id: "msg_01abc",
          model: "claude-opus-4-6",
          usage: { input_tokens: 15, cache_read_input_tokens: 40000, cache_creation_input_tokens: 500, output_tokens: 680 },
        },
      }),
    ].join("\n");
    const claudeEvents = extractTokenUsageEvents({
      toolId: "claude_code",
      contentType: "jsonl",
      relativePath: "projects/memento/0c3bf419-5684-460a-8846-4f5acd6393ca.jsonl",
      content: claudeLines,
      sessionId: "0c3bf419-5684-460a-8846-4f5acd6393ca",
    });
    expect(claudeEvents).toHaveLength(1);
    expect(claudeEvents[0]!.callId).toBe("msg_01abc");
    expect(claudeEvents[0]!.outputTokens).toBe(680);
    expect(claudeEvents[0]!.totalTokens).toBe(41195);

    // 3) Codex: subtracts cached_input_tokens from input_tokens, deduplicates repeated rate-limit ticks, tracks model
    const codexLines = [
      JSON.stringify({
        timestamp: "2026-12-21T09:38:25.153Z",
        type: "world_state",
        payload: { state: { collaboration_mode: { model: "gpt-6.3-astra" } } },
      }),
      JSON.stringify({
        timestamp: "2026-12-21T09:38:37.171Z",
        ordinal: 21,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 26481, cached_input_tokens: 11392, output_tokens: 272, total_tokens: 26753 },
            last_token_usage: { input_tokens: 26481, cached_input_tokens: 11392, cache_write_input_tokens: 0, output_tokens: 272, total_tokens: 26753 },
            last_usage_includes_reasoning: true,
          },
        },
      }),
      // Duplicate tick with identical cumulative total_token_usage must be deduplicated
      JSON.stringify({
        timestamp: "2026-12-21T09:38:38.000Z",
        ordinal: 22,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 26481, cached_input_tokens: 11392, output_tokens: 272, total_tokens: 26753 },
            last_token_usage: { input_tokens: 26481, cached_input_tokens: 11392, cache_write_input_tokens: 0, output_tokens: 272, total_tokens: 26753 },
            last_usage_includes_reasoning: true,
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-21T09:38:50.399Z",
        ordinal: 27,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 53944, cached_input_tokens: 37870, output_tokens: 419, total_tokens: 54363 },
            last_token_usage: { input_tokens: 27463, cached_input_tokens: 26478, cache_write_input_tokens: 0, output_tokens: 147, total_tokens: 27610 },
            last_usage_includes_reasoning: true,
          },
        },
      }),
    ].join("\n");
    const codexEvents = extractTokenUsageEvents({
      toolId: "codex",
      contentType: "jsonl",
      relativePath: "sessions/2026/12/21/rollout-abc.jsonl",
      content: codexLines,
      sessionId: "rollout-abc",
    });
    expect(codexEvents).toHaveLength(2);
    expect(codexEvents[0]!.model).toBe("gpt-6.3-astra");
    expect(codexEvents[0]!.inputTokens).toBe(26481 - 11392);
    expect(codexEvents[0]!.cacheReadTokens).toBe(11392);
    expect(codexEvents[0]!.totalTokens).toBe(26753);
    expect(codexEvents[1]!.inputTokens).toBe(27463 - 26478);
    expect(codexEvents[1]!.totalTokens).toBe(27610);

    // 4) WorkBuddy rawUsage
    const wbEvents = extractTokenUsageEvents({
      toolId: "workbuddy",
      contentType: "jsonl",
      relativePath: "projects/claw/sess-1.jsonl",
      content: JSON.stringify({
        id: "wb-1",
        timestamp: 1788402834095,
        type: "message",
        role: "assistant",
        providerData: {
          traceId: "trace-wb-1",
          model: "deepseek-v4-flash",
          rawUsage: { prompt_tokens: 20174, prompt_cache_hit_tokens: 15000, prompt_cache_miss_tokens: 5174, completion_tokens: 64, total_tokens: 20238 },
        },
      }),
    });
    expect(wbEvents).toHaveLength(1);
    expect(wbEvents[0]!.inputTokens).toBe(5174);
    expect(wbEvents[0]!.cacheReadTokens).toBe(15000);
    expect(wbEvents[0]!.outputTokens).toBe(64);
    expect(wbEvents[0]!.totalTokens).toBe(20238);

    // 5) OpenClaw usage
    const ocEvents = extractTokenUsageEvents({
      toolId: "openclaw",
      contentType: "jsonl",
      relativePath: "openclaw/sess-oc.jsonl",
      content: JSON.stringify({
        type: "message",
        id: "839e961f",
        timestamp: "2026-06-12T09:12:18.595Z",
        message: {
          role: "assistant",
          model: "qwen3-max-2026-01-23",
          responseId: "chatcmpl-123",
          usage: { input: 16821, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 16830 },
        },
      }),
    });
    expect(ocEvents).toHaveLength(1);
    expect(ocEvents[0]!.callId).toBe("chatcmpl-123");
    expect(ocEvents[0]!.totalTokens).toBe(16830);

    // 6) Gemini CLI JSON
    const gemEvents = extractTokenUsageEvents({
      toolId: "gemini",
      contentType: "json",
      relativePath: "gemini/sess-gem.json",
      content: JSON.stringify({
        messages: [
          {
            id: "0d0b42e6",
            timestamp: "2026-01-12T12:33:51.602Z",
            type: "gemini",
            model: "gemini-3-flash-preview",
            tokens: { input: 30300, output: 180, cached: 28861, thoughts: 0, tool: 0, total: 30480 },
          },
        ],
      }),
    });
    expect(gemEvents).toHaveLength(1);
    expect(gemEvents[0]!.inputTokens).toBe(30300 - 28861);
    expect(gemEvents[0]!.cacheReadTokens).toBe(28861);
    expect(gemEvents[0]!.totalTokens).toBe(30480);
  });

  it("detects Codex external-import sessions and skips token extraction for external-import & memento wrappers", () => {
    const extImport = '{"type":"event_msg","payload":{"type":"task_started","turn_id":"external-import-turn-1"}}';
    expect(isCodexExternalImportContent("codex", extImport)).toBe(true);
    expect(isCodexExternalImportContent("claude_code", extImport)).toBe(false);
    expect(isCodexExternalImportContent("codex", '{"type":"event_msg","payload":{"type":"task_started","turn_id":"normal-1"}}')).toBe(false);

    expect(
      extractTokenUsageEvents({
        toolId: "codex",
        contentType: "jsonl",
        relativePath: "sessions/2026/07/22/rollout-import.jsonl",
        content: `${extImport}\n{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":500,"output_tokens":50,"total_tokens":550}}}}`,
      }),
    ).toEqual([]);

    expect(
      extractTokenUsageEvents({
        toolId: "memento",
        contentType: "jsonl",
        relativePath: "ask-conversations/123.jsonl",
        content: '{"type":"assistant","message":{"usage":{"input_tokens":500,"output_tokens":50}}}',
      }),
    ).toEqual([]);

    // Subagent transcripts get isolated session keys
    expect(deriveCanonicalSessionKey("claude_code", "projects/memento/abc/subagents/agent-123.jsonl", "abc")).toBe(
      "claude_code:sub:agent-123",
    );
  });

  it("GET /api/daily merges message counts with daily token telemetry (including >365d windows & token-only days) and GET /api/daily/:date returns token_usage", async () => {
    const owner = {
      id: "11111111-1111-4111-8111-111111111111",
      email: "owner@example.com",
      name: "Owner",
      role: "owner",
      status: "active",
      tokenVersion: 1,
      collectorToken: "col-owner",
      avatarUrl: null,
      createdAt: new Date().toISOString(),
    };
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const settings = makeSettings();

    // 1) GET /api/daily?days=1095 (3 years) merges msgRows + tokRows including a token-only historical day
    const listDb = makeQueueDb([
      [owner], // currentUser
      [
        { day: "2026-12-22", total: 42, tools: ["antigravity", "claude_code"] },
        { day: "2025-10-14", total: 10, tools: ["codex"] },
      ], // msgRows
      [
        {
          day: "2026-12-22",
          totalTokens: "15000000",
          inputTokens: "1200000",
          cacheReadTokens: "13500000",
          cacheWriteTokens: "100000",
          outputTokens: "200000",
          calls: 88,
          tools: ["antigravity", "claude_code"],
        },
        {
          day: "2025-10-13",
          totalTokens: "450000",
          inputTokens: "50000",
          cacheReadTokens: "390000",
          cacheWriteTokens: "0",
          outputTokens: "10000",
          calls: 5,
          tools: ["gemini"],
        },
      ], // tokRows
    ]);
    const listApp = createApp({ settings, db: listDb, redis: () => null });
    const listRes = await listApp.request("/api/daily?days=1095&tz_offset=-480", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Array<{
      date: string;
      message_count: number;
      tokens_total: number;
      tokens_cache_read: number;
      token_calls: number;
      tools: string[];
    }>;
    expect(listBody.map((d) => d.date)).toEqual(["2026-12-22", "2025-10-14", "2025-10-13"]);
    expect(listBody[0]!.message_count).toBe(42);
    expect(listBody[0]!.tokens_total).toBe(15_000_000);
    expect(listBody[0]!.tokens_cache_read).toBe(13_500_000);
    expect(listBody[0]!.token_calls).toBe(88);
    // Token-only day survives even after local files/messages were pruned
    expect(listBody[2]!.message_count).toBe(0);
    expect(listBody[2]!.tokens_total).toBe(450_000);
    expect(listBody[2]!.tools).toEqual(["gemini"]);

    // 2) GET /api/daily/2026-12-22 returns token_usage breakdown by tool and model
    const detailDb = makeQueueDb([
      [owner], // currentUser
      [
        {
          docId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          toolId: "antigravity",
          title: "Token Stats",
          relPath: "antigravity/brain/a/transcript.jsonl",
          contentType: "jsonl",
          role: "user",
          cnt: 3,
        },
      ], // msgRows
      [], // summaries
      [
        {
          toolId: "antigravity",
          model: "gemini-4-neon-xhigh",
          totalTokens: "12000000",
          inputTokens: "900000",
          cacheReadTokens: "10900000",
          cacheWriteTokens: "0",
          outputTokens: "200000",
          calls: 60,
        },
        {
          toolId: "claude_code",
          model: "claude-opus-4-6",
          totalTokens: "3000000",
          inputTokens: "300000",
          cacheReadTokens: "2600000",
          cacheWriteTokens: "100000",
          outputTokens: "0",
          calls: 28,
        },
      ], // tokenRows
    ]);
    const detailApp = createApp({ settings, db: detailDb, redis: () => null });
    const detailRes = await detailApp.request("/api/daily/2026-12-22?tz_offset=-480", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      total_messages: number;
      token_usage: {
        total_tokens: number;
        calls: number;
        by_tool: Record<string, { total_tokens: number }>;
        by_model: Array<{ model: string; total_tokens: number }>;
      };
    };
    expect(detailBody.total_messages).toBe(3);
    expect(detailBody.token_usage.total_tokens).toBe(15_000_000);
    expect(detailBody.token_usage.calls).toBe(88);
    expect(detailBody.token_usage.by_tool.antigravity?.total_tokens).toBe(12_000_000);
    expect(detailBody.token_usage.by_model[0]!.model).toBe("gemini-4-neon-xhigh");
  });

  it("declares token_usage_events DDL, ON DELETE SET NULL FK, indexes, and token-usage-backfill job across migrate.ts & db/schema.sql", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261223_018_token_usage_events_and_daily_filters");
    expect(IDEMPOTENT_TABLES.some((s) => s.includes("CREATE TABLE IF NOT EXISTS token_usage_events"))).toBe(true);
    expect(IDEMPOTENT_TABLES.some((s) => s.includes("document_id UUID REFERENCES documents(id) ON DELETE SET NULL"))).toBe(true);

    for (const idx of [
      "uq_token_usage_session_call",
      "idx_token_usage_user_time",
      "idx_token_usage_machine_time",
      "idx_token_usage_doc",
    ]) {
      expect(IDEMPOTENT_INDEXES.some((s) => s.includes(idx))).toBe(true);
    }

    const schemaSql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toContain("CREATE TABLE public.token_usage_events");
    expect(schemaSql).toContain("uq_token_usage_session_call");
    expect(schemaSql).toContain("idx_token_usage_user_time");
    expect(schemaSql).toContain("idx_token_usage_machine_time");
    expect(schemaSql).toContain("idx_token_usage_doc");
    expect(schemaSql).toContain("REFERENCES public.documents(id) ON DELETE SET NULL");

    expect(SCHEDULED_JOBS.some((j) => j.name === "token-usage-backfill")).toBe(true);
  });
});
