import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { documents, machines, tools } from "../src/db/pulled/schema";
import { countConversationMessages, messagesToStore, parseConversation, replyKey, rowKey, type StoredMessage } from "../src/services/conversation-parser";
import { pendingCommands } from "../src/services/device-commands";
import { claimSlice, ingestFile } from "../src/services/ingest-service";
import { AUDIT_VERSION, auditDocument, auditDue, TOO_BIG_CHARS } from "../src/services/message-audit";
import { LOOSE_KEY_SQL, PARKED, planAlignment, ROW_KEY_SQL, type StoredRow } from "../src/services/message-store";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_message_store.py: storing a conversation's messages once each, in the order of its
// text, keeping their ids (the learning scans read messages by id from a cursor). 10-29: 33 tool calls were missing
// from three days of one Mac's sessions (parallel calls of one tool in one second taken for copies) and five messages
// were there twice (slices replayed from the collector's offline buffer); the audit repairs what was left (2026-12-04).
const T0 = Date.parse("2026-10-29T08:00:00Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const user = (text: string, sec: number) => JSON.stringify({ type: "user", timestamp: iso(sec * 1000), message: { role: "user", content: text } });
const bash = (command: string, sec: number, id: string) =>
  JSON.stringify({ type: "assistant", timestamp: iso(sec * 1000), message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
/** A Codex rollout line: the user's turn, the reply, its event copy, or the turn's end repeating it */
const codex = (kind: "user" | "reply" | "event" | "done", text: string, ms: number) => {
  const [type, payload] =
    kind === "user" ? ["event_msg", { type: "user_message", message: text }]
    : kind === "reply" ? ["response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] }]
    : kind === "event" ? ["event_msg", { type: "agent_message", message: text }]
    : ["event_msg", { type: "task_complete", last_agent_message: text }];
  return JSON.stringify({ timestamp: iso(ms), type, payload });
};
const msg = (role: string, text: string, sec = 0, toolInput = ""): StoredMessage => {
  const ts = new Date(T0 + sec * 1000);
  return { messageType: role, role, content: text, metadata: toolInput ? { tool_input: toolInput } : {}, timestamp: ts, key: rowKey(role, ts, text, toolInput), loose: `${role}:${Math.floor(ts.getTime() / 1000)}` };
};
const row = (id: number, line: number, m: StoredMessage): StoredRow => ({ id: BigInt(id), lineNumber: line, rowKey: m.key, looseKey: m.loose });
const moves = (p: { move: [bigint, number][] }) => p.move.map(([id, l]) => [Number(id), l]);
const ids = (xs: bigint[]) => xs.map(Number).sort((a, b) => a - b);

describe("Codex reply copies (11-09: 72 replies twice in 30 conversations)", () => {
  it("the turn's end repeating the reply a second later is not stored", () => {
    const log = [codex("user", "Fcitx5 默认英文怎么改", 0), codex("reply", "改 DefaultIM", 3449), codex("event", "改 DefaultIM", 3449), codex("done", "改 DefaultIM", 4575)].join("\n");
    expect(messagesToStore(log, "codex").map((m) => m.content)).toEqual(["Fcitx5 默认英文怎么改", "改 DefaultIM"]);
    expect(parseConversation(log, "codex").map((m) => m.content)).toEqual(["Fcitx5 默认英文怎么改", "改 DefaultIM"]);
    expect(countConversationMessages(log, "codex")).toBe(2);
  });
  it("a turn's end with a reply of its own is kept; only the latest reply counts as repeated", () => {
    expect(messagesToStore([codex("reply", "先看配置", 1000), codex("done", "改好了", 9000)].join("\n"), "codex").map((m) => m.content)).toEqual(["先看配置", "改好了"]);
    expect(messagesToStore([codex("reply", "好的", 1000), codex("reply", "已改完", 5000), codex("done", "好的", 9000)].join("\n"), "codex").map((m) => m.content)).toEqual(["好的", "已改完", "好的"]);
  });
  it("a delta starting with the turn's end after its reply went up", () => {
    expect(messagesToStore(codex("done", "改 DefaultIM", 4575), "codex", new Set([replyKey("改 DefaultIM")]))).toEqual([]);
    expect(messagesToStore(codex("done", "改 DefaultIM", 4575), "codex", new Set())).toHaveLength(1);
  });
});

describe("messages to store", () => {
  it("parallel calls of one tool in one second are all kept", () => {
    const msgs = messagesToStore([bash("git status", 5, "a"), bash("git log", 5, "b"), bash("git diff", 5, "c")].join("\n"), "claude_code");
    expect(msgs.map((m) => m.metadata.tool_input)).toEqual(["git status", "git log", "git diff"]);
    expect(new Set(msgs.map((m) => m.key)).size).toBe(3);
  });
  it("a line there twice counts once", () => {
    const a = user("第一条", 1), b = bash("ls", 2, "x");
    expect(messagesToStore([a, b, a, b].join("\n"), "claude_code").map((m) => m.content)).toEqual(["第一条", "[Bash]"]);
  });
  it("the loose key is role and second", () => {
    const [m] = messagesToStore(bash("ls", 7, "x"), "claude_code");
    expect(m!.loose).toBe(`tool:${Math.floor((T0 + 7000) / 1000)}`);
  });
});

describe("laying stored rows against the text", () => {
  const a = msg("user", "一", 1), b = msg("assistant", "二", 2), c = msg("user", "三", 3);
  it("nothing to do when rows match", () => {
    const p = planAlignment([row(10, 1, a), row(11, 2, b)], [a, b]);
    expect([p.move, p.insert, p.delete, p.unchanged]).toEqual([[], [], [], 2]);
  });
  it("rows keep their ids and only the missing one is inserted", () => {
    const p = planAlignment([row(10, 1, a), row(11, 2, c)], [a, b, c]);
    expect(moves(p)).toEqual([[11, 3]]);
    expect(p.insert.map(([l, m]) => [l, m.content])).toEqual([[2, "二"]]);
    expect(p.delete).toEqual([]);
  });
  it("delete drops copies and rows the text doesn't hold", () => {
    const p = planAlignment([row(10, 1, a), row(11, 2, a), row(12, 3, msg("user", "旧解析器的", 9))], [a]);
    expect(ids(p.delete)).toEqual([11, 12]);
    expect([p.duplicates, p.unknown]).toEqual([1, 1]);
  });
  it("park sets aside what the first slice doesn't take; keep leaves parked rows for the next slice", () => {
    const p = planAlignment([row(10, 1, a), row(11, 2, b), row(12, 3, c)], [a], 1, "park");
    expect(moves(p)).toEqual([[11, PARKED], [12, PARKED + 1]]);
    expect([p.parked, p.delete]).toEqual([2, []]);
    const k = planAlignment([row(11, PARKED, b), row(12, PARKED + 1, c)], [b], 2, "keep");
    expect(moves(k)).toEqual([[11, 2]]);
    expect([k.parked, k.delete]).toEqual([1, []]);
  });
  it("interleave keeps unknown rows where they stood, and deletes copies and leftover parked rows", () => {
    const p = planAlignment([row(10, 1, a), row(11, 2, msg("system", "旧格式的摘要", 50)), row(12, 3, c)], [a, b, c], 1, "interleave");
    expect(p.insert.map(([l, m]) => [l, m.content])).toEqual([[3, "二"]]);
    expect(moves(p)).toEqual([[12, 4]]);
    expect([p.unknown, p.delete]).toEqual([1, []]);
    const q = planAlignment([row(10, 1, a), row(11, 2, a), row(12, 3, b), row(13, PARKED, msg("user", "停车场里没人认领的", 60))], [a, b], 1, "interleave");
    expect(ids(q.delete)).toEqual([11, 13]);
    expect([q.duplicates, q.parked, q.unknown]).toEqual([1, 1, 0]);
    expect(moves(q)).toEqual([[12, 2]]);
  });
  it("interleave: a row an older parser stored stands for its message; inserts what no row holds", () => {
    const call = msg("tool", "[Bash]", 4, "git status");
    const older: StoredRow = { id: 20n, lineNumber: 2, rowKey: rowKey("tool", call.timestamp, "[Bash]", ""), looseKey: call.loose };
    const p = planAlignment([row(10, 1, a), older], [a, call], 1, "interleave");
    expect([p.move, p.insert, p.delete, p.standIns, p.unknown]).toEqual([[], [], [], 1, 0]);
    const x = msg("tool", "[Bash]", 5, "git log"), y = msg("tool", "[Bash]", 5, "git diff");
    const q = planAlignment([row(10, 1, a), row(11, 2, x)], [a, x, y], 1, "interleave");
    expect(q.insert.map(([l, m]) => [l, m.metadata.tool_input])).toEqual([[3, "git diff"]]);
    expect(q.standIns).toBe(0);
  });
  it("interleave counts copies only the file can judge (10-30: a 2 GB log, 45,908 rows outside its stored text)", () => {
    const lost = msg("assistant", "文本里丢掉的中间段", 40);
    const p = planAlignment([row(10, 1, a), row(11, 2, lost), row(12, 3, lost), row(13, 4, lost), row(14, 5, a)], [a], 1, "interleave");
    expect(ids(p.delete)).toEqual([14]);
    expect([p.duplicates, p.unknown, p.unvouched]).toEqual([1, 3, 2]);
    const twice = planAlignment([row(10, 1, a), row(11, 2, a)], [a, a], 1, "interleave");
    expect([twice.move.length + twice.insert.length + twice.delete.length, twice.unvouched]).toEqual([0, 0]);
  });
});

describe.skipIf(!TEST_DB)("storing and checking a conversation's messages (Postgres)", () => {
  const REL = "projects/-w-app/s.jsonl";
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let redis: Redis | null = null;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let machineId: string;
  beforeAll(async () => {
    ctx = await setupApp();
    if (process.env.MEMENTO_TEST_REDIS_URL) redis = new Redis(process.env.MEMENTO_TEST_REDIS_URL);
    await ctx.db.insert(tools).values([{ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }, { id: "codex", displayName: "Codex", totalFiles: 0, totalSizeBytes: 0 }]).onConflictDoNothing();
  });
  afterAll(async () => {
    redis?.disconnect();
    await ctx?.sql.end();
  });
  beforeEach(async () => {
    await ctx.sql.unsafe("TRUNCATE documents, conversation_messages, conversation_messages_removed, message_audit, sync_state, machines CASCADE");
    await redis?.flushdb();
    owner = await addUser(ctx.db, { role: "owner" });
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac (Darwin)", collectorTokenHash: "dev-mac", userId: owner.id }).returning();
    machineId = m!.id;
  });

  const store = (content: string, mode: string, offset: number, end: number | null, size: number, tool = "claude_code") =>
    ingestFile({ db: ctx.db, redis: null, toolId: tool, category: "conversation", contentType: "jsonl", relativePath: REL, content, contentHash: `h${offset}-${end}-${content.length}`, fileSize: size, mode, offset, metadata: { session_id: "s" }, machineId, userId: owner.id, endOffset: end });
  const rows = async () =>
    ((await ctx.sql.unsafe(`SELECT m.id::int AS id, m.line_number, m.content, m.metadata->>'tool_input' AS input FROM conversation_messages m JOIN documents d ON d.id = m.document_id WHERE d.relative_path = '${REL}' ORDER BY m.line_number`)) as unknown as { id: number; line_number: number; content: string; input: string | null }[]).map((r) => [r.id, r.line_number, r.content, r.input] as const);
  const docId = async () => (await ctx.db.select({ id: documents.id }).from(documents).where(eq(documents.relativePath, REL)))[0]!.id;
  const bytes = (s: string) => Buffer.byteLength(s);
  const quiet = () => ctx.sql.unsafe("UPDATE documents SET synced_at = now() - interval '1 hour'");
  const reporting = () => ctx.db.update(machines).set({ collectStatus: { queued: 0, reported_at: "2026-10-30T00:00:00+00:00" } }).where(eq(machines.id, machineId));
  const copyRow = (id: number, line: number) =>
    ctx.sql.unsafe(`INSERT INTO conversation_messages (document_id, line_number, message_type, role, content, metadata, "timestamp") SELECT document_id, ${line}, message_type, role, content, metadata, "timestamp" FROM conversation_messages WHERE id = ${id}`);
  const files = async () => (await pendingCommands(redis!, "dev-mac")).map((c) => [c.action, (c.payload as { files: unknown }).files]);
  const detail = async (id: string) => ((await ctx.sql.unsafe(`SELECT detail FROM message_audit WHERE document_id = '${id}'`)) as unknown as { detail: Record<string, unknown> }[])[0]!.detail;
  const RESYNC = [["resync_files", [{ tool: "claude_code", relative_path: REL }]]];

  it("row keys in the database match the parser", async () => {
    const content = [user("你好", 1), bash("git status", 2, "a"), bash("git log", 2, "b")].join("\n");
    await store(content, "full", 0, bytes(content), bytes(content));
    const got = (await ctx.sql.unsafe(`SELECT ${ROW_KEY_SQL} AS k, ${LOOSE_KEY_SQL} AS l FROM conversation_messages ORDER BY line_number`)) as unknown as { k: string; l: string | null }[];
    expect(got.map((r) => [r.k, r.l])).toEqual(messagesToStore(content, "claude_code").map((m) => [m.key, m.loose]));
  });

  it("a delta starting with the turn's end doesn't store the reply again", async () => {
    const first = [codex("user", "Fcitx5 默认英文怎么改", 0), codex("reply", "改 DefaultIM", 3449)].join("\n") + "\n";
    const end = codex("done", "改 DefaultIM", 4575) + "\n";
    const size = bytes(first + end);
    await store(first.trimEnd(), "full", 0, bytes(first), bytes(first), "codex");
    await store(end.trimEnd(), "delta", bytes(first), size, size, "codex");
    expect((await rows()).map((r) => r[2])).toEqual(["Fcitx5 默认英文怎么改", "改 DefaultIM"]);
  });

  it("a full upload sent again in slices keeps the ids", async () => {
    const lines = Array.from({ length: 6 }, (_, i) => user(`消息${i}`, i));
    const content = lines.join("\n") + "\n";
    const size = bytes(content);
    await store(content.trimEnd(), "full", 0, size, size);
    const before = await rows();
    expect(before.map((r) => r[2])).toEqual(lines.map((_, i) => `消息${i}`));
    const first = lines.slice(0, 3).join("\n") + "\n";
    await store(first.trimEnd(), "full", 0, bytes(first), size); // the first slice can't tell what the rest holds
    expect((await rows()).map((r) => r[1]).slice(-3)).toEqual([PARKED, PARKED + 1, PARKED + 2]);
    await store(lines.slice(3).join("\n"), "delta", bytes(first), size, size);
    expect(await rows()).toEqual(before); // same rows, same ids, same lines
  });

  it("what a log sent again no longer holds is kept aside, not just deleted", async () => {
    const lines = Array.from({ length: 4 }, (_, i) => user(`消息${i}`, i));
    const content = lines.join("\n") + "\n";
    const size = bytes(content);
    await store(content.trimEnd(), "full", 0, size, size);
    const before = await rows();
    const id = await docId();
    await copyRow(before[1]![0], 5); // a replayed slice left a copy of 消息1 at the end
    const first = lines.slice(0, 2).join("\n") + "\n";
    await store(first.trimEnd(), "full", 0, bytes(first), size);
    await store(lines.slice(2).join("\n"), "delta", bytes(first), size, size);
    expect(await rows()).toEqual(before);
    const removed = (await ctx.sql.unsafe("SELECT document_id::text AS d, content, reason FROM conversation_messages_removed")) as unknown as { d: string; content: string; reason: string }[];
    expect(removed.map((r) => [r.d, r.content, r.reason])).toEqual([[id, "消息1", "upload"]]);
  });

  it("a retried slice is stored once, and a gap says where to start", async () => {
    const a = user("一", 1) + "\n", b = user("二", 2) + "\n";
    const sa = bytes(a), sab = bytes(a + b);
    await store(a.trimEnd(), "full", 0, sa, sa);
    await store(b.trimEnd(), "delta", sa, sab, sab);
    const id = await docId();
    await ctx.db.transaction(async (tx) => {
      const t = tx as unknown as typeof ctx.db;
      expect(await claimSlice(t, "claude_code", REL, machineId, "delta", sa, sab)).toEqual({ ok: true, claimed: [id, sab] }); // stored already
      expect(await claimSlice(t, "claude_code", REL, machineId, "delta", sab + 10, sab + 20)).toEqual({ ok: false, mismatch: sab });
      expect(await claimSlice(t, "claude_code", REL, machineId, "delta", sab, sab + 5)).toEqual({ ok: true, claimed: null }); // the next one fits
    });
    expect((await rows()).map((r) => r[2])).toEqual(["一", "二"]);
  });

  it("the audit observes, then repairs keeping the ids and what it deleted, then finds nothing", async () => {
    const content = [user("一", 1), bash("git status", 2, "a"), bash("git log", 2, "b"), user("二", 3)].join("\n");
    await store(content, "full", 0, bytes(content), bytes(content));
    const id = await docId();
    const r0 = await rows();
    await ctx.sql.unsafe(`DELETE FROM conversation_messages WHERE id = ${r0[2]![0]}`); // the second call dropped
    await copyRow(r0[3]![0], 9); // the last message there twice
    await quiet();

    const seen = await auditDocument(ctx.db, id, false);
    expect([seen!.outcome, seen!.missing, seen!.duplicates]).toEqual(["needs_repair", 1, 1]);
    expect(await rows()).toHaveLength(4); // observing changes nothing

    expect((await auditDocument(ctx.db, id, true))!.outcome).toBe("repaired");
    const after = await rows();
    expect(after.map((r) => [r[1], r[2], r[3]])).toEqual([[1, "一", null], [2, "[Bash]", "git status"], [3, "[Bash]", "git log"], [4, "二", null]]);
    expect([0, 1, 3].map((i) => after[i]![0])).toEqual([r0[0]![0], r0[1]![0], r0[3]![0]]); // ids kept
    const removed = (await ctx.sql.unsafe("SELECT content, reason FROM conversation_messages_removed")) as unknown as { content: string; reason: string }[];
    expect(removed.map((r) => [r.content, r.reason])).toEqual([["二", "audit"]]);
    expect(((await ctx.sql.unsafe(`SELECT outcome FROM message_audit WHERE document_id = '${id}'`)) as unknown as { outcome: string }[])[0]!.outcome).toBe("repaired");
    expect((await auditDocument(ctx.db, id, true))!.outcome).toBe("ok");
  });

  it("audit_due picks quiet conversations once, and off does nothing", async () => {
    const content = user("一", 1);
    await store(content, "full", 0, bytes(content), bytes(content));
    await quiet();
    expect((await auditDue(ctx.db, "observe", redis)).ok).toBe(1);
    expect(await auditDue(ctx.db, "observe", redis)).not.toHaveProperty("ok"); // unchanged since: not checked again
    expect(await auditDue(ctx.db, "off", redis)).toEqual({ mode: "off" });
  });

  it.skipIf(!process.env.MEMENTO_TEST_REDIS_URL)("a cut log is asked for again once its device can take the command, and only once", async () => {
    const cut = '{"type": "user", "message": {"content": "x\n...[TRUNCATED: line exceeded 128KB limit]...\n"}}\n';
    const content = user("一", 1) + cut;
    await store(content, "full", 0, bytes(content), bytes(content));
    await quiet();
    await auditDue(ctx.db, "observe", redis);
    expect(await files()).toEqual([]); // observing: found, nobody asked
    expect(await auditDue(ctx.db, "repair", redis)).not.toHaveProperty("resync_requested"); // a collector before 1.0.95 drops the command
    expect(await files()).toEqual([]);
    await reporting();
    expect((await auditDue(ctx.db, "repair", redis)).resync_requested).toBe(1);
    expect(await files()).toEqual(RESYNC);
    expect(await auditDue(ctx.db, "repair", redis)).not.toHaveProperty("resync_requested");
    expect(await files()).toHaveLength(1);
  });

  it.skipIf(!process.env.MEMENTO_TEST_REDIS_URL)("copies outside the stored text ask for the file, and a check by an older version is done again", async () => {
    const content = user("一", 1);
    await store(content, "full", 0, bytes(content), bytes(content));
    const id = await docId();
    for (const line of [2, 3]) {
      await ctx.sql.unsafe(`INSERT INTO conversation_messages (document_id, line_number, message_type, role, content, metadata, "timestamp") VALUES ('${id}', ${line}, 'message', 'assistant', '中间丢的', '{}', '${iso(0)}')`);
    }
    await quiet();
    await ctx.sql.unsafe("INSERT INTO message_audit (document_id, content_hash, checked_at, outcome, expected, stored, missing, duplicates, unknown, detail) SELECT id, content_hash, '2026-10-29T17:48:00+00:00', 'repaired', 1, 1, 0, 0, 0, '{}' FROM documents");
    await reporting();
    const first = await auditDue(ctx.db, "repair", redis);
    expect([first.ok, first.resync_requested]).toEqual([1, 1]);
    expect(await rows()).toHaveLength(3); // kept: only the file can tell
    expect(await files()).toEqual(RESYNC);
    const d = await detail(id);
    expect([d.v, d.unvouched]).toEqual([AUDIT_VERSION, 1]);
    expect(String(d.repaired_at)).toMatch(/^2026-10-29[T ]17:48/);
    expect(d).toHaveProperty("resync_requested_at");
    expect(await auditDue(ctx.db, "repair", redis)).not.toHaveProperty("ok");
    expect(await files()).toHaveLength(1);
  });

  it.skipIf(!process.env.MEMENTO_TEST_REDIS_URL)("rows from before the stored text ask for the file; ones from after it don't", async () => {
    const content = user("二", 60); // the stored text is a later part of the log (before 10-27 only the latest delta was kept)
    await store(content, "full", 0, bytes(content), bytes(content));
    const id = await docId();
    for (const [line, word, sec] of [[2, "后来一", 61], [3, "后来二", 62]] as const) {
      await ctx.sql.unsafe(`INSERT INTO conversation_messages (document_id, line_number, message_type, role, content, metadata, "timestamp") VALUES ('${id}', ${line}, 'message', 'assistant', '${word}', '{}', '${iso(sec * 1000)}')`);
    }
    await quiet();
    await reporting();
    const first = await auditDue(ctx.db, "repair", redis);
    expect([first.ok, first.resync_requested]).toEqual([1, undefined]);
    expect(await detail(id)).not.toHaveProperty("ahead");

    await ctx.sql.unsafe(`UPDATE conversation_messages SET "timestamp" = '${iso(0)}' WHERE document_id = '${id}' AND line_number > 1`);
    await ctx.sql.unsafe("UPDATE message_audit SET detail = jsonb_set(detail, '{v}', '2')");
    const second = await auditDue(ctx.db, "repair", redis);
    expect([second.ok, second.resync_requested]).toEqual([1, 1]);
    expect(await rows()).toHaveLength(3);
    expect(await files()).toEqual(RESYNC);
    const d = await detail(id);
    expect([d.v, d.ahead]).toEqual([AUDIT_VERSION, 2]);

    await ctx.sql.unsafe(`DELETE FROM conversation_messages WHERE document_id = '${id}' AND line_number > 1`);
    await ctx.sql.unsafe("UPDATE message_audit SET unknown = 0, detail = jsonb_set(detail - 'ahead', '{v}', '2')");
    expect(await auditDue(ctx.db, "repair", redis)).not.toHaveProperty("ok"); // nothing it doesn't hold: not again
  });

  it.skipIf(!process.env.MEMENTO_TEST_REDIS_URL)("a log too big to check is asked for once; one nothing was read from, not at all", async () => {
    const content = [user("一", 1), user("x".repeat(TOO_BIG_CHARS), 2)].join("\n");
    await store(content, "full", 0, bytes(content), bytes(content));
    await quiet();
    await reporting();
    const first = await auditDue(ctx.db, "observe", redis);
    expect(first.too_big).toBe(1);
    expect(await files()).toEqual([]); // observing: nobody asked
    expect((await auditDue(ctx.db, "repair", redis)).resync_requested).toBe(1);
    expect(await files()).toEqual(RESYNC);
    // it grows, still too big: checked again, not asked again
    await ctx.sql.unsafe("UPDATE documents SET content_hash = 'grown', synced_at = now() - interval '1 hour'");
    const third = await auditDue(ctx.db, "repair", redis);
    expect([third.too_big, third.resync_requested]).toEqual([1, undefined]);
    expect(await files()).toHaveLength(1);
    // one nothing was ever read from (an OpenClaw trajectory): the file gives nothing either
    await ctx.sql.unsafe("DELETE FROM conversation_messages");
    await ctx.sql.unsafe("UPDATE message_audit SET detail = detail - 'resync_requested_at'");
    await ctx.sql.unsafe("UPDATE documents SET content_hash = 'grown2', synced_at = now() - interval '1 hour'");
    expect(await auditDue(ctx.db, "repair", redis)).not.toHaveProperty("resync_requested");
    expect(await files()).toHaveLength(1);
  }, 60_000);

  it("reconcile lists the logs whose stored copy ends somewhere else than the device thinks", async () => {
    const content = user("一", 1);
    const size = bytes(content);
    await store(content, "full", 0, size, size);
    const res = await ctx.app.request("/api/ingest/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json", "x-collector-token": owner.collectorToken!, "x-device-id": "dev-mac", "x-device-name": "mac (Darwin)", "x-device-platform": "darwin" },
      body: JSON.stringify({ files: [{ tool: "claude_code", relative_path: REL, offset: 0 }, { tool: "claude_code", relative_path: "projects/-w-app/new.jsonl", offset: 0 }] }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { files: unknown }).files).toEqual([{ tool: "claude_code", relative_path: REL, expected_offset: size }]);
  });
});
