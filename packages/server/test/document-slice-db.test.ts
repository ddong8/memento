import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { documents, machines, tools } from "../src/db/pulled/schema";
import { stageDelta } from "../src/services/content-staging";
import { addUser, setupApp, TEST_DB } from "./helpers";

// GET /api/documents/:docId with offset_chars / max_chars is what the MCP memory_open tool calls. The mocked-db tests
// never run its SQL, so a subquery that compared document_id (uuid) with document_pending_deltas.id (bigint) went unseen.
describe.skipIf(!TEST_DB)("GET /api/documents/:docId slices on a real Postgres", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let auth: Record<string, string>;
  const ids = { note: crypto.randomUUID(), plain: crypto.randomUUID(), pending: crypto.randomUUID() };

  beforeAll(async () => {
    ctx = await setupApp();
    const user = await addUser(ctx.db);
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const machineId = crypto.randomUUID();
    await ctx.db.insert(machines).values({ id: machineId, name: "mini", collectorTokenHash: "tok-slice", userId: user.id });
    const add = (id: string, category: string, content: string) =>
      ctx.db.insert(documents).values({
        id, toolId: "claude_code", machineId, relativePath: `p/${id}.jsonl`, category, contentType: "jsonl", title: id,
        content, contentHash: id, fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false,
        embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0,
      });
    await add(ids.note, "memory", "0123456789");
    await add(ids.plain, "conversation", "abcdefghij");
    await add(ids.pending, "conversation", '{"text":"stored"}\n');
    await stageDelta(ctx.db, ids.pending, '{"text":"staged"}\n');
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const get = async (id: string, query = "") => {
    const res = await ctx.app.request(`/api/documents/${id}${query}`, { headers: auth });
    expect(res.status).toBe(200);
    return (await res.json()) as { content: string; total_chars: number; truncated?: boolean };
  };

  it("slices a note and a conversation that has nothing staged", async () => {
    expect(await get(ids.note, "?offset_chars=2&max_chars=3")).toMatchObject({ content: "234", total_chars: 10, truncated: true });
    // Another conversation has a staged delta: it must not leak into this one.
    expect(await get(ids.plain, "?offset_chars=7&max_chars=100")).toMatchObject({ content: "hij", total_chars: 10, truncated: false });
  });

  it("includes text still staged for the conversation, matching the unsliced document", async () => {
    const full = await get(ids.pending);
    expect(full.content).toContain("staged");
    const all = await get(ids.pending, "?offset_chars=0");
    expect(all).toMatchObject({ content: full.content, total_chars: full.content.length, truncated: false });
    const from = full.content.indexOf("staged");
    expect((await get(ids.pending, `?offset_chars=${from}&max_chars=6`)).content).toBe("staged");
  });
});
