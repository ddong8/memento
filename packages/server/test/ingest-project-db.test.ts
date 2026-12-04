import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { documents, machines, projects, tools } from "../src/db/pulled/schema";
import { ensureProject, ingestFile } from "../src/services/ingest-service";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ingest_project.py: which project a session is filed under — a later slice after the
// agent ran `cd server` doesn't move it, an Antigravity brain file never becomes a project, a folder called scratch
// is its own project (but not Antigravity's own), a session filed under a file takes its real project — and the
// full-text index left alone when a delta can't change it (2026-12-04).
const SID = "e8acd96e-e64f-4dac-8546-6a35e2f7e3da";
const BRAIN_FILE = `/Users/me/.gemini/antigravity/brain/${SID}/.system_generated/steps/2/output.txt`;

describe.skipIf(!TEST_DB)("the project a session is filed under (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let userId: string;
  let machineId: string;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values([{ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }, { id: "antigravity", displayName: "Antigravity", totalFiles: 0, totalSizeBytes: 0 }]).onConflictDoNothing();
    const u = await addUser(ctx.db, { role: "owner" });
    userId = u.id;
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "haixingdeMac-mini.local (Darwin)", collectorTokenHash: "dev-mini", userId }).returning();
    machineId = m!.id;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const ingest = (toolId: string, rel: string, content: string, mode: string, offset: number, metadata: Record<string, unknown>) =>
    ingestFile({ db: ctx.db, redis: null, toolId, category: "conversation", contentType: "jsonl", relativePath: rel, content, contentHash: `h-${offset}-${content.length}`, fileSize: offset + content.length, mode, offset, metadata, machineId, userId });
  const docOf = async (rel: string) => (await ctx.db.select().from(documents).where(eq(documents.relativePath, rel)))[0]!;
  const projectOf = async (rel: string) => {
    const d = await docOf(rel);
    return d.projectId ? (await ctx.db.select().from(projects).where(eq(projects.id, d.projectId)))[0]! : null;
  };

  it("a later slice after `cd server` doesn't move the session", async () => {
    const rel = "projects/-Users-me-dev-memento/s1.jsonl";
    const first = '{"type":"user","cwd":"/Users/me/dev/memento","message":{"content":"看看"}}';
    await ingest("claude_code", rel, first, "full", 0, { session_id: "s1", project_path: "/Users/me/dev/memento", project_hash: "memento" });
    expect((await projectOf(rel))!.title).toBe("memento");
    const later = '{"type":"user","cwd":"/Users/me/dev/memento/server","message":{"content":"跑测试"}}';
    await ingest("claude_code", rel, later, "delta", first.length + 1, { session_id: "s1", project_path: "/Users/me/dev/memento/server", project_hash: "server" });
    expect((await projectOf(rel))!.title).toBe("memento");
    expect(((await docOf(rel)).metadata as Record<string, unknown>).project_path).toBe("/Users/me/dev/memento");
  });

  it("an Antigravity brain file never becomes a project", async () => {
    const rel = `brain/${SID}/transcript.jsonl`;
    await ingest("antigravity", rel, '{"type":"user","content":"做个视频"}', "full", 0, { session_id: SID, project_path: BRAIN_FILE, project_hash: "output.txt" });
    expect((await docOf(rel)).projectId).toBeNull();
    const slugs = (await ctx.db.select({ slug: projects.slug }).from(projects)).map((p) => p.slug);
    expect(slugs).not.toContain("antigravity/output.txt");
  });

  it("a folder called scratch is its own project; Antigravity's own scratch folder isn't", async () => {
    const mine = await ensureProject(ctx.db, "antigravity", "scratch", "c:/Users/me/Documents/antigravity/scratch");
    const agy = await ensureProject(ctx.db, "antigravity", "scratch", "C:/Users/me/.gemini/antigravity/scratch");
    expect([mine!.slug, mine!.sourcePath]).toEqual(["antigravity/scratch", "c:/Users/me/Documents/antigravity/scratch"]);
    expect(agy!.slug).toBe("antigravity/general");
  });

  it("a session filed under a file takes its real project", async () => {
    const rel = `brain/${SID}/transcript2.jsonl`;
    const [junk] = await ctx.db.insert(projects).values({ id: crypto.randomUUID(), slug: "antigravity/output-x.txt", title: "output.txt", toolId: "antigravity", sourcePath: BRAIN_FILE, visibility: "private" }).returning();
    await ctx.db.insert(documents).values({
      id: crypto.randomUUID(), toolId: "antigravity", projectId: junk!.id, machineId, relativePath: rel, category: "conversation", contentType: "jsonl", title: "做个视频",
      content: '{"type":"user"}', contentHash: "h0", fileSizeBytes: 15, metadata: { session_id: SID, project_path: BRAIN_FILE, project_hash: "output.txt" },
      visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0,
    });
    await ingest("antigravity", rel, '{"type":"assistant"}', "delta", 16, { session_id: SID, project_path: "/Users/me/work/video-tool", project_hash: "video-tool" });
    expect((await projectOf(rel))!.title).toBe("video-tool");
  });

  it("the full-text index is left alone when a delta can't change it; a short document gets every delta indexed", async () => {
    const meta = { session_id: "long", project_path: "/Users/me/dev/memento", project_hash: "memento" };
    const rel = "projects/-Users-me-dev-memento/long.jsonl";
    const start = '{"type":"user","message":{"content":"开头的问题"}}\n'.repeat(6000); // past what the index reads
    await ingest("claude_code", rel, start, "full", 0, { ...meta });
    // xmin changes whenever the row is written again
    const tsv = async (r: string) =>
      ((await ctx.sql.unsafe(`SELECT s.content_tsv::text AS t, s.xmin::text AS x FROM document_search s JOIN documents d ON d.id = s.document_id WHERE d.relative_path = '${r}'`)) as unknown as { t: string; x: string }[])[0];
    const before = await tsv(rel);
    expect(before?.t).toBeTruthy();
    await ingest("claude_code", rel, '{"type":"user","message":{"content":"后来的话"}}', "delta", start.length, { ...meta });
    expect(await tsv(rel)).toEqual(before); // not written again

    const short = "projects/-Users-me-dev-memento/short.jsonl";
    await ingest("claude_code", short, '{"type":"user"}', "full", 0, { ...meta, session_id: "short" });
    await ingest("claude_code", short, '{"type":"user","message":{"content":"新词汇"}}', "delta", 16, { ...meta, session_id: "short" });
    expect(String((await tsv(short))!.t)).toContain("词汇");
  });
});
