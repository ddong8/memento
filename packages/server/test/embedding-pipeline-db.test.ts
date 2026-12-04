import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { loadSettings } from "../src/config";
import { conversationMessages, documentEmbeddings, documents, machines, tools } from "../src/db/pulled/schema";
import { EmbeddingRateLimited, embedPendingDocuments, embedTexts } from "../src/services/embedding";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_embedding_pipeline.py: the embedding providers' requests, and the sweep that embeds
// documents once they go quiet — all chunks the first time and only the changed tail after, a document still being
// written waits (but not forever), failures back off and a success resets it, a sync during embedding keeps it
// pending, one sweep at a time, a document cut below the minimum loses its old vectors, notes embedded too.
// Against a local embedding server instead of a patched client (2026-12-04).
type Handler = (path: string, body: Record<string, unknown>, headers: Record<string, string | string[] | undefined>) => [number, unknown, Record<string, string>?];
let handler: Handler = () => [500, {}];
let calls = 0;
let delayMs = 0;
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls++;
      const [status, body, headers] = handler(req.url ?? "", JSON.parse(raw || "{}") as Record<string, unknown>, req.headers);
      setTimeout(() => res.writeHead(status, { "content-type": "application/json", ...(headers ?? {}) }).end(JSON.stringify(body)), delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  calls = 0;
  delayMs = 0;
});

const DIM = 1024;
const unit = () => [1, ...new Array<number>(DIM - 1).fill(0)];
const local = () => loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_EMBEDDING_PROVIDER: "local", MEMENTO_EMBEDDING_SERVER_URL: base, MEMENTO_EMBEDDING_DIM: String(DIM) });
const working: Handler = (_p, body) => [200, { embeddings: (body.texts as string[]).map(unit) }];

describe("embedding providers", () => {
  it("an OpenAI-compatible request: the model, the auth, the order by index, normalized", async () => {
    const seen: { path?: string; auth?: unknown; body?: unknown } = {};
    handler = (path, body, headers) => {
      Object.assign(seen, { path, auth: headers.authorization, body });
      const data = (body.input as string[]).map((_, i) => ({ index: i, embedding: [i + 1, 0, 0] }));
      return [200, { data: data.reverse() }];
    };
    const s = loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_EMBEDDING_PROVIDER: "openai", MEMENTO_EMBEDDING_API_URL: `${base}/v1`, MEMENTO_EMBEDDING_API_KEY: "k1", MEMENTO_EMBEDDING_MODEL: "BAAI/bge-m3" });
    expect(await embedTexts(s, ["a", "b"])).toEqual([[1, 0, 0], [1, 0, 0]]);
    expect(seen).toEqual({ path: "/v1/embeddings", auth: "Bearer k1", body: { model: "BAAI/bge-m3", input: ["a", "b"], encoding_format: "float" } });
  });

  it("a rate limit is told apart from a failure", async () => {
    handler = () => [429, {}, { "retry-after": "3" }];
    const s = loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_EMBEDDING_PROVIDER: "openai", MEMENTO_EMBEDDING_API_URL: base });
    await expect(embedTexts(s, ["a"])).rejects.toBeInstanceOf(EmbeddingRateLimited);
  });

  it("the local server, in batches, normalized", async () => {
    handler = (path, body) => {
      expect(path).toBe("/embed");
      return [200, { embeddings: (body.texts as string[]).map(() => [3, 4]) }];
    };
    const vecs = await embedTexts(local(), new Array(12).fill("x"));
    expect(vecs).toHaveLength(12);
    expect(vecs.every((v) => Math.abs(v[0]! - 0.6) < 1e-9 && Math.abs(v[1]! - 0.8) < 1e-9)).toBe(true);
    expect(calls).toBe(2); // ten to a request
  });
});

describe.skipIf(!TEST_DB)("the embedding sweep (Postgres with pgvector)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let docId: string;
  let machineId: string;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const u = await addUser(ctx.db, { role: "owner" });
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mini", collectorTokenHash: "dev-emb", userId: u.id }).returning();
    machineId = m!.id;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(async () => {
    handler = working;
    await ctx.sql.unsafe("DELETE FROM document_embeddings; DELETE FROM conversation_messages; DELETE FROM documents");
    const [d] = await ctx.db
      .insert(documents)
      .values({ id: crypto.randomUUID(), toolId: "claude_code", machineId, relativePath: "p/s.jsonl", category: "conversation", contentType: "jsonl", content: "x".repeat(200), contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "pending", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0, syncedAt: ago(10 * 60_000) })
      .returning();
    docId = d!.id;
    await turns(0, 40);
  });

  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const turns = async (start: number, n: number) => {
    for (let i = start; i < start + n; i++) {
      await ctx.db.insert(conversationMessages).values({ documentId: docId, lineNumber: i, role: i % 2 ? "assistant" : "user", content: `第 ${i} 轮。${"这一轮讨论设备、项目和会话怎么对上。".repeat(20)}`, messageType: "text", metadata: {} });
    }
  };
  const sweep = () => embedPendingDocuments(ctx.db, local(), 20);
  const doc = async () => (await ctx.db.select().from(documents).where(eq(documents.id, docId)))[0]!;
  const chunks = async () => (await ctx.db.select({ n: count() }).from(documentEmbeddings).where(eq(documentEmbeddings.documentId, docId)))[0]!.n;
  const set = (v: Partial<typeof documents.$inferInsert>) => ctx.db.update(documents).set(v).where(eq(documents.id, docId));

  it("embeds every chunk the first time, then only the changed tail", async () => {
    const first = await sweep();
    const total = await chunks();
    expect([first.embedded, first.chunks]).toEqual([1, total]);
    const d = await doc();
    expect([d.embeddingStatus, d.embeddingAttempts]).toEqual(["ok", 0]);
    await turns(40, 4);
    await set({ embeddingStatus: "pending", syncedAt: ago(5 * 60_000) });
    const again = await sweep();
    expect(again.embedded).toBe(1);
    expect(Number(again.chunks)).toBeLessThanOrEqual(4);
    expect(await chunks()).toBeGreaterThan(total);
  });

  it("a document still being written waits, but not past half an hour", async () => {
    await sweep();
    await set({ embeddingStatus: "pending", syncedAt: new Date().toISOString() });
    expect((await sweep()).chunks).toBe(0);
    await set({ embeddedAt: ago(3600_000) });
    expect((await sweep()).embedded).toBe(1);
  });

  it("a failure backs off, and a success resets it", async () => {
    handler = () => [503, {}];
    expect((await sweep()).failed).toBe(1);
    let d = await doc();
    expect([d.embeddingStatus, d.embeddingAttempts]).toEqual(["failed", 1]);
    expect(new Date(d.embeddingNextAt!).getTime()).toBeGreaterThan(Date.now());
    handler = working;
    expect((await sweep()).chunks).toBe(0); // backing off
    await set({ embeddingNextAt: null });
    const ok = await sweep();
    d = await doc();
    expect([ok.embedded, d.embeddingStatus, d.embeddingAttempts]).toEqual([1, "ok", 0]);
  });

  it("a sync while it embeds keeps it pending", async () => {
    handler = (_p, body) => {
      void ctx.sql.unsafe(`UPDATE documents SET synced_at = now(), embedding_status = 'pending' WHERE id = '${docId}'`).then(() => {}); // postgres.js runs a query once it's awaited
      return [200, { embeddings: (body.texts as string[]).map(unit) }];
    };
    delayMs = 200; // the update lands before the answer
    await sweep();
    const d = await doc();
    expect(d.embeddingStatus).toBe("pending");
    expect(d.embeddedAt).not.toBeNull();
  });

  it("only one sweep at a time", async () => {
    delayMs = 300;
    const results = await Promise.all([sweep(), sweep()]);
    expect(results.filter((r) => r.busy)).toHaveLength(1);
  });

  it("a document cut below the minimum loses its old vectors, without asking the provider", async () => {
    await sweep();
    expect(await chunks()).toBeGreaterThan(0);
    await ctx.sql.unsafe(`DELETE FROM conversation_messages WHERE document_id = '${docId}' AND line_number > 0`);
    await ctx.sql.unsafe(`UPDATE conversation_messages SET content = '好' WHERE document_id = '${docId}'`);
    await set({ embeddingStatus: "pending", syncedAt: ago(5 * 60_000) });
    calls = 0;
    await sweep();
    expect((await doc()).embeddingStatus).toBe("skipped");
    expect(await chunks()).toBe(0);
    expect(calls).toBe(0);
  });

  it("notes are embedded", async () => {
    await set({ embeddingStatus: "ok" });
    const [note] = await ctx.db
      .insert(documents)
      .values({ id: crypto.randomUUID(), toolId: "claude_code", machineId, relativePath: "vault/部署.md", category: "note", contentType: "text/markdown", content: "部署走 GitOps，推送后等 CI。".repeat(20), contentHash: "n", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "pending", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0, syncedAt: ago(10 * 60_000) })
      .returning();
    expect((await sweep()).embedded).toBe(1);
    expect((await ctx.db.select({ n: count() }).from(documentEmbeddings).where(eq(documentEmbeddings.documentId, note!.id)))[0]!.n).toBeGreaterThan(0);
  });
});
