// tailTurns / sliceTurns cut the turns array inside the jsonpath engine. These compare them, for every size and page
// position, with the old WITH ORDINALITY unnesting they replaced (which spilled tens of MB to temp files per page).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql as dsql } from "drizzle-orm";

import { askConversations } from "../src/db/pulled/schema";
import { sliceTurns, tailTurns } from "../src/services/ask-store";
import { addUser, setupApp, TEST_DB } from "./helpers";

type Ctx = Awaited<ReturnType<typeof setupApp>>;

describe.skipIf(!TEST_DB)("turns slicing matches the unnesting it replaced", () => {
  let ctx: Ctx;
  const convs = new Map<number, string>();
  const sizes = [0, 1, 2, 5, 20, 21, 57];

  beforeAll(async () => {
    ctx = await setupApp();
    const u = await addUser(ctx.db);
    for (const n of sizes) {
      const id = crypto.randomUUID();
      const turns = Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}`, n: i, nested: { k: [i, `${i}`] } }));
      await ctx.db.insert(askConversations).values({ id, userId: u.id, title: `c${n}`, turns, messageCount: n });
      convs.set(n, id);
    }
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  async function oldTail(id: string, limit: number) {
    const rows = (await ctx.db.execute(dsql`
      SELECT elem FROM (
        SELECT elem, ord FROM ask_conversations, jsonb_array_elements(coalesce(turns, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
        WHERE id = ${id}::uuid ORDER BY ord DESC LIMIT ${limit}
      ) sub ORDER BY ord ASC
    `)) as unknown as { elem: unknown }[];
    return rows.map((r) => r.elem);
  }

  async function oldSlice(id: string, start: number, end: number) {
    const rows = (await ctx.db.execute(dsql`
      SELECT elem FROM ask_conversations, jsonb_array_elements(coalesce(turns, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      WHERE id = ${id}::uuid AND ord > ${start} AND ord <= ${end} ORDER BY ord ASC
    `)) as unknown as { elem: unknown }[];
    return rows.map((r) => r.elem);
  }

  it("tail of every size and limit", async () => {
    for (const [, id] of convs) {
      for (const limit of [1, 2, 3, 20, 100]) {
        expect(await tailTurns(ctx.db, id, limit)).toEqual(await oldTail(id, limit));
      }
      expect(await tailTurns(ctx.db, id, 0)).toEqual([]);
    }
  });

  it("pages walking back from the end, and out-of-range cursors", async () => {
    for (const [n, id] of convs) {
      const size = Math.max(n, 0);
      for (const before of [null, size, size - 1, 20, 3, 1, 0, size + 10, -5]) {
        for (const limit of [1, 7, 20]) {
          const got = await sliceTurns(ctx.db, id, before, limit);
          const end = before !== null ? Math.min(Math.max(0, before), size) : size;
          const start = Math.max(0, end - limit);
          expect(got.turns).toEqual(end > start ? await oldSlice(id, start, end) : []);
          expect(got.total).toBe(size);
          expect(got.hasMore).toBe(end > start && start > 0);
        }
      }
    }
  });

  it("an unknown conversation reads as empty", async () => {
    expect(await tailTurns(ctx.db, crypto.randomUUID(), 5)).toEqual([]);
    const page = await sliceTurns(ctx.db, crypto.randomUUID(), null, 5);
    expect(page).toEqual({ turns: [], total: 0, hasMore: false, nextBefore: null });
  });
});
