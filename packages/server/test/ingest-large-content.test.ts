import { count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { conversationMessages, documentPendingDeltas, documents, machines, tools } from "../src/db/pulled/schema";
import { MAX_WAIT_SECONDS, mergeDue, mergePending, QUIET_SECONDS, stageDelta, STAGE_MIN_BYTES, withPending } from "../src/services/content-staging";
import { ingestFile } from "../src/services/ingest-service";
import { MAX_INPUT_CHARS } from "../src/services/tokenize";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ingest_large_content.py: a long conversation keeps its whole text as deltas arrive.
// Past what the full-text index reads (200k characters) the deltas wait in document_pending_deltas and are appended
// in one write once the conversation goes quiet (rewriting 8 MB for each 1.5 KB delta wrote 24 GB a day).
const line = (i: number, size: number) => `{"type":"user","uuid":"u${String(i).padStart(6, "0")}","message":{"content":"m${String(i).padStart(6, "0")} ${"x".repeat(size)}"}}`;

describe.skipIf(!TEST_DB)("a long conversation's text as deltas arrive (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let userId: string;
  let machineId: string;
  beforeAll(async () => {
    ctx = await setupApp();
    const u = await addUser(ctx.db, { role: "owner" });
    userId = u.id;
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac (Darwin)", collectorTokenHash: "dev-mac", userId: u.id }).returning();
    machineId = m!.id;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const ingest = async (rel: string, parts: string[], firstMode = "full", offset0 = 0) => {
    let offset = offset0;
    for (const [n, part] of parts.entries()) {
      await ingestFile({
        db: ctx.db, redis: null, toolId: "claude_code", category: "conversation", contentType: "jsonl", relativePath: rel, content: part,
        contentHash: `h${offset0}-${n}`, fileSize: offset + part.length, mode: n === 0 ? firstMode : "delta", offset, metadata: { session_id: `big-${rel}` }, machineId, userId,
      });
      offset += part.length + 1;
    }
    return offset;
  };
  const doc = async (rel: string) => (await ctx.db.select().from(documents).where(eq(documents.relativePath, rel)))[0]!;
  const pending = async (id: string) => (await ctx.db.select({ n: count() }).from(documentPendingDeltas).where(eq(documentPendingDeltas.documentId, id)))[0]!.n;

  it("deltas past what the index reads wait, the whole text is still readable, and one merge writes it", async () => {
    const rel = "projects/-Users-me-dev-memento/big.jsonl";
    const slices = Array.from({ length: 6 }, (_, s) => Array.from({ length: 10 }, (_, i) => line(s * 10 + i, 6000)).join("\n"));
    await ingest(rel, slices);
    const d = await doc(rel);
    expect(d.content).toBe(slices.slice(0, 4).join("\n"));
    expect(d.content!.length).toBeGreaterThanOrEqual(MAX_INPUT_CHARS);
    expect(slices.slice(0, 3).join("\n").length).toBeLessThan(MAX_INPUT_CHARS);
    expect(Buffer.byteLength(d.content!)).toBeLessThan(STAGE_MIN_BYTES);
    expect(await pending(d.id)).toBe(2);
    expect(await withPending(ctx.db, d.id, d.content)).toBe(slices.join("\n"));
    expect((await ctx.db.select({ n: count() }).from(conversationMessages).where(eq(conversationMessages.documentId, d.id)))[0]!.n).toBe(60);
    expect(await mergePending(ctx.db, d.id)).toBe(2);
    expect((await doc(rel)).content).toBe(slices.join("\n"));
    expect(await pending(d.id)).toBe(0);
  });

  it("the sweep merges quiet conversations only", async () => {
    const rel = "projects/-Users-me-dev-memento/sweep.jsonl";
    const slices = Array.from({ length: 5 }, (_, s) => Array.from({ length: 10 }, (_, i) => line(s * 10 + i, 6000)).join("\n"));
    await ingest(rel, slices);
    const d = await doc(rel);
    expect(await pending(d.id)).toBe(1);
    const age = (seconds: number) => ctx.db.update(documentPendingDeltas).set({ createdAt: sql`now() - ${seconds} * interval '1 second'` }).where(eq(documentPendingDeltas.documentId, d.id));
    expect((await mergeDue(ctx.db)).deltas).toBe(0);
    await age(QUIET_SECONDS - 60);
    expect((await mergeDue(ctx.db)).deltas).toBe(0);
    await age(QUIET_SECONDS + 60);
    expect(await mergeDue(ctx.db)).toMatchObject({ documents: 1, deltas: 1 });
    expect((await doc(rel)).content).toBe(slices.join("\n"));
  });

  it("a session that never pauses is merged once its oldest delta waited long enough", async () => {
    const rel = "projects/-Users-me-dev-memento/busy.jsonl";
    const head = Array.from({ length: 40 }, (_, i) => line(i, 30_000)).join("\n");
    await ingest(rel, [head]);
    const d = await doc(rel);
    const deltas = [line(900, 10), line(901, 10)];
    for (const x of deltas) await stageDelta(ctx.db, d.id, x);
    const ageOldest = async (seconds: number) => {
      await ctx.db.execute(sql`UPDATE document_pending_deltas SET created_at = now() - ${seconds} * interval '1 second' WHERE id = (SELECT min(id) FROM document_pending_deltas WHERE document_id = ${d.id})`);
    };
    await ageOldest(MAX_WAIT_SECONDS - 60);
    expect((await mergeDue(ctx.db)).deltas).toBe(0);
    await ageOldest(MAX_WAIT_SECONDS + 60);
    expect(await mergeDue(ctx.db)).toMatchObject({ documents: 1, deltas: 2 });
    expect((await doc(rel)).content).toBe([head, ...deltas].join("\n"));
    expect(await pending(d.id)).toBe(0);
  });

  it("a full upload supersedes waiting deltas", async () => {
    const rel = "projects/-Users-me-dev-memento/full.jsonl";
    const slices = Array.from({ length: 5 }, (_, s) => Array.from({ length: 10 }, (_, i) => line(s * 10 + i, 6000)).join("\n"));
    await ingest(rel, slices);
    const d = await doc(rel);
    expect(await pending(d.id)).toBe(1);
    const whole = [...slices, line(999, 10)].join("\n");
    await ingest(rel, [whole], "full", 10_000_000);
    expect((await doc(rel)).content).toBe(whole);
    expect(await pending(d.id)).toBe(0);
  });

  it("a short conversation is still rewritten as it goes", async () => {
    const rel = "projects/-Users-me-dev-memento/short.jsonl";
    const slices = [0, 1, 2].map((i) => line(i, 100));
    await ingest(rel, slices);
    const d = await doc(rel);
    expect(d.content).toBe(slices.join("\n"));
    expect(await pending(d.id)).toBe(0);
  });
});
