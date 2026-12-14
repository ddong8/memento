import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import {
  askConversations,
  conversationMessages,
  documents,
  machines,
  projects,
  tools,
} from "../src/db/pulled/schema";
import * as askStore from "../src/services/ask-store";
import { getOrCreateConversation, loadConversationTurns } from "../src/services/ask-store";
import * as askStream from "../src/services/ask-stream";
import { answerStillThere, evidenceAnchor, holdersOf } from "../src/services/eval-service";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

describe("evidenceAnchor escaping and thresholds (pure)", () => {
  it("picks longest non-whitespace token and escapes LIKE metacharacters", () => {
    expect(evidenceAnchor("把 gitrepo 的 forceSyncGeneration 加一")).toBe("%forceSyncGeneration%");
    expect(evidenceAnchor("路径 100%_test\\dir 校验")).toBe("%100\\%\\_test\\\\dir%");
    expect(evidenceAnchor("a b c d e f")).toBeNull();
    expect(evidenceAnchor("短")).toBeNull();
  });
});

describe.skipIf(!TEST_DB)("DB query efficiency guards: deferred turns, LATERAL session slicing, and eval evidence SQL (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  const macId = crypto.randomUUID();
  const devHash = "tok-perf-mac";

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db
      .insert(tools)
      .values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 })
      .onConflictDoNothing();
    await ctx.db.insert(machines).values({
      id: macId,
      name: "perf-mac.local (Darwin)",
      collectorTokenHash: devHash,
      userId: user.id,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("getOrCreateConversation defers turns on SELECT and UPDATE RETURNING unless includeTurns is true", async () => {
    const cid = crypto.randomUUID();
    const bigTurns = [
      { role: "user", content: "q1", execution_mode: "claude" },
      { role: "assistant", content: "a1".repeat(500), execution_mode: "claude" },
    ];
    await ctx.db.insert(askConversations).values({
      id: cid,
      userId: user.id,
      title: "big-conv",
      turns: bigTurns,
      messageCount: 2,
      deviceId: devHash,
      cwd: "/work",
      config: { execution_mode: "claude", last_execution_mode: "claude", session_id: "s-1" },
    });

    // Read-only hit: turns must not be fetched
    const meta1 = await getOrCreateConversation(ctx.db, user, { conversationId: cid });
    expect(meta1.id).toBe(cid);
    expect(meta1.messageCount).toBe(2);
    expect("turns" in meta1).toBe(false);

    // Patching config triggers UPDATE RETURNING: still must not return turns
    const meta2 = await getOrCreateConversation(ctx.db, user, {
      conversationId: cid,
      config: { model: "claude-opus-5" },
    });
    expect("turns" in meta2).toBe(false);
    expect((meta2.config as Record<string, unknown>).model).toBe("claude-opus-5");

    // Explicit includeTurns & loadConversationTurns still read the full turns cleanly
    const full = await getOrCreateConversation(ctx.db, user, { conversationId: cid, includeTurns: true });
    expect(Array.isArray(full.turns) && full.turns.length).toBe(2);
    const loaded = await loadConversationTurns(ctx.db, cid);
    expect(loaded).toHaveLength(2);
  });

  it("POST /api/ask skips loading full turns on normal same-agent continuation and loads lazily on provider switch or rewind", async () => {
    const cid = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({
      id: cid,
      userId: user.id,
      title: "hot-path-conv",
      turns: [
        { role: "user", content: "帮我查一下部署状态", execution_mode: "claude" },
        { role: "assistant", content: "部署一切正常", execution_mode: "claude" },
      ],
      messageCount: 2,
      deviceId: devHash,
      cwd: "/work",
      config: { execution_mode: "claude", last_execution_mode: "claude", session_id: "sess-keep" },
    });

    const capturedOpts: Record<string, unknown>[] = [];
    vi.spyOn(askStream, "directAgentStream").mockImplementation(async function* (_deps, _u, opts) {
      capturedOpts.push(opts as unknown as Record<string, unknown>);
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    const loadSpy = vi.spyOn(askStore, "loadConversationTurns");
    const tailSpy = vi.spyOn(askStore, "tailTurns");

    // 1) Normal same-agent continuation (claude -> claude): ZERO full turns or tail reads
    const r1 = await ctx.app.request(
      "/api/ask",
      json(
        {
          question: "继续看日志",
          conversation_id: cid,
          device_id: devHash,
          execution_mode: "claude",
        },
        auth,
      ),
    );
    expect(r1.status).toBe(200);
    await r1.text();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(tailSpy).not.toHaveBeenCalled();
    expect(capturedOpts.at(-1)?.portableContext).toBeNull();
    expect(capturedOpts.at(-1)?.sessionId).toBe("sess-keep");

    // 2) Switching provider (claude -> codex): loads bounded tail turns lazily once and passes portableContext
    const r2 = await ctx.app.request(
      "/api/ask",
      json(
        {
          question: "换 codex 继续排查",
          conversation_id: cid,
          device_id: devHash,
          execution_mode: "codex",
        },
        auth,
      ),
    );
    expect(r2.status).toBe(200);
    await r2.text();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(tailSpy).toHaveBeenCalledTimes(1);
    expect(String(capturedOpts.at(-1)?.portableContext ?? "")).toContain("帮我查一下部署状态");
    expect(capturedOpts.at(-1)?.sessionId).toBeNull();
  });

  it("GET /api/projects/:id/conversations LATERAL slicing preserves exact counts, ordering, and noise filtering", async () => {
    const projId = crypto.randomUUID();
    const docLongId = crypto.randomUUID();
    const docShortId = crypto.randomUUID();
    await ctx.db.insert(projects).values({
      id: projId,
      slug: "claude_code/perf-proj",
      title: "perf-proj",
      toolId: "claude_code",
      sourcePath: "/Users/dev/perf-proj",
      visibility: "private",
    });
    const baseDoc = {
      toolId: "claude_code",
      projectId: projId,
      machineId: macId,
      category: "conversation",
      contentType: "jsonl",
      contentHash: "h-perf",
      fileSizeBytes: 1000,
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    };
    const nowIso = new Date().toISOString();
    await ctx.db.insert(documents).values([
      {
        ...baseDoc,
        id: docLongId,
        relativePath: "projects/perf-proj/long-sess.jsonl",
        title: "长会话",
        metadata: { session_id: "long-sess", context_tokens: 12000 },
        syncedAt: nowIso,
        sourceModifiedAt: nowIso,
      },
      {
        ...baseDoc,
        id: docShortId,
        relativePath: "projects/perf-proj/short-sess.jsonl",
        title: "短会话",
        metadata: { session_id: "short-sess", context_tokens: 1200 },
        syncedAt: new Date(Date.now() - 60_000).toISOString(),
        sourceModifiedAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    // Long session: 70 real dialogue messages + 3 noise rows (exceeds LATERAL cap=50)
    const msgRows: (typeof conversationMessages.$inferInsert)[] = [];
    const baseMs = Date.parse("2026-12-04T08:00:00Z");
    let ln = 1;
    for (let i = 1; i <= 70; i++) {
      msgRows.push({
        documentId: docLongId,
        lineNumber: ln++,
        role: i % 2 === 1 ? "user" : "assistant",
        messageType: i % 2 === 1 ? "user" : "assistant",
        content: `long-msg-${String(i).padStart(2, "0")}`,
        metadata: {},
        timestamp: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    msgRows.push(
      { documentId: docLongId, lineNumber: ln++, role: "user", messageType: "user", content: "[Result] noise", metadata: {}, timestamp: new Date(baseMs + 90_000).toISOString() },
      { documentId: docLongId, lineNumber: ln++, role: "assistant", messageType: "assistant", content: "[Tool: Bash] ls", metadata: {}, timestamp: new Date(baseMs + 91_000).toISOString() },
      { documentId: docLongId, lineNumber: ln++, role: "user", messageType: "user", content: '{"tool_use_id":"abc"}', metadata: {}, timestamp: new Date(baseMs + 92_000).toISOString() },
    );
    // Short session: 6 real dialogue messages (below LATERAL cap=50)
    for (let i = 1; i <= 6; i++) {
      msgRows.push({
        documentId: docShortId,
        lineNumber: i,
        role: i % 2 === 1 ? "user" : "assistant",
        messageType: i % 2 === 1 ? "user" : "assistant",
        content: `short-msg-${i}`,
        metadata: {},
        timestamp: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    await ctx.db.insert(conversationMessages).values(msgRows);

    // 1) order=desc with max_messages_per_session=5 -> last 5 messages chronologically, exact total count 70 & 6
    const descRes = await ctx.app.request(
      `/api/projects/${projId}/conversations?max_messages_per_session=5&order=desc&artifacts=false`,
      { headers: auth },
    );
    expect(descRes.status).toBe(200);
    const descBody = (await descRes.json()) as {
      sessions: { session_id: string; message_count: number; truncated: boolean; messages: { content: string }[] }[];
    };
    const longDesc = descBody.sessions.find((s) => s.session_id === "long-sess")!;
    const shortDesc = descBody.sessions.find((s) => s.session_id === "short-sess")!;
    expect(longDesc.message_count).toBe(70);
    expect(longDesc.truncated).toBe(true);
    expect(longDesc.messages.map((m) => m.content)).toEqual([
      "long-msg-66",
      "long-msg-67",
      "long-msg-68",
      "long-msg-69",
      "long-msg-70",
    ]);
    expect(shortDesc.message_count).toBe(6);
    expect(shortDesc.truncated).toBe(true);
    expect(shortDesc.messages.map((m) => m.content)).toEqual([
      "short-msg-2",
      "short-msg-3",
      "short-msg-4",
      "short-msg-5",
      "short-msg-6",
    ]);

    // 2) order=asc with max_messages_per_session=5 -> first 5 messages, exact total count 70
    const ascRes = await ctx.app.request(
      `/api/projects/${projId}/conversations?max_messages_per_session=5&order=asc&artifacts=false`,
      { headers: auth },
    );
    expect(ascRes.status).toBe(200);
    const ascBody = (await ascRes.json()) as {
      sessions: { session_id: string; message_count: number; messages: { content: string }[] }[];
    };
    const longAsc = ascBody.sessions.find((s) => s.session_id === "long-sess")!;
    expect(longAsc.message_count).toBe(70);
    expect(longAsc.messages.map((m) => m.content)).toEqual([
      "long-msg-01",
      "long-msg-02",
      "long-msg-03",
      "long-msg-04",
      "long-msg-05",
    ]);
  });

  it("holdersOf and answerStillThere match notes and conversations with whitespace, special chars, and short tokens", async () => {
    const noteId = crypto.randomUUID();
    const convHitId = crypto.randomUUID();
    const convMissId = crypto.randomUUID();
    const baseDoc = {
      toolId: "claude_code",
      machineId: macId,
      contentHash: "h-eval",
      fileSizeBytes: 500,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    };
    await ctx.db.insert(documents).values([
      {
        ...baseDoc,
        id: noteId,
        relativePath: "notes/special.md",
        category: "note",
        contentType: "markdown",
        title: "special",
        content: "生产配置：阈值 100%_limit\\v2 已在\u3000k3s\n集群生效。",
      },
      {
        ...baseDoc,
        id: convHitId,
        relativePath: "conv/hit.jsonl",
        category: "conversation",
        contentType: "jsonl",
        title: "hit",
        content: "",
      },
      {
        ...baseDoc,
        id: convMissId,
        relativePath: "conv/miss.jsonl",
        category: "conversation",
        contentType: "jsonl",
        title: "miss",
        content: "",
      },
    ]);
    const ts = new Date().toISOString();
    await ctx.db.insert(conversationMessages).values([
      { documentId: convHitId, lineNumber: 1, role: "assistant", messageType: "assistant", content: "[Tool: Bash] 阈值 100%_limit\\v2", metadata: {}, timestamp: ts },
      { documentId: convHitId, lineNumber: 2, role: "assistant", messageType: "assistant", content: "实测阈值 100%_limit\\v2 已在 k3s 集群生效，零报错。", metadata: {}, timestamp: ts },
      { documentId: convHitId, lineNumber: 3, role: "user", messageType: "user", content: "a b c d e f g h i j k l m n o", metadata: {}, timestamp: ts },
      { documentId: convMissId, lineNumber: 1, role: "assistant", messageType: "assistant", content: "[Result] 阈值 100%_limit\\v2", metadata: {}, timestamp: ts },
      { documentId: convMissId, lineNumber: 2, role: "assistant", messageType: "assistant", content: "无关内容", metadata: {}, timestamp: ts },
    ]);

    const hits = await holdersOf(ctx.db, [noteId, convHitId, convMissId], "阈值 100%_limit\\v2 已在 k3s 集群生效");
    expect([...hits].sort()).toEqual([noteId, convHitId].sort());

    // Short-token evidence (all tokens < 4 chars -> anchor is null) still matches accurately
    const shortHits = await holdersOf(ctx.db, [convHitId, convMissId], "a b c d e f g h i j k l");
    expect([...shortHits]).toEqual([convHitId]);

    expect(await answerStillThere(ctx.db, convHitId, "conversation", null, "阈值 100%_limit\\v2 已在 k3s 集群生效")).toBe(true);
    expect(await answerStillThere(ctx.db, convMissId, "conversation", null, "阈值 100%_limit\\v2 已在 k3s 集群生效")).toBe(false);
  });
});
