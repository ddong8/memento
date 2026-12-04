import { describe, expect, it } from "vitest";

import type { Db } from "../src/db/client";
import { saveFinishedTask } from "../src/routes/tasks";

// Ported from server/tests/test_finish_save_fallback.py: a finished result that fails to save is kept in parts, not
// lost (2026-10-29 a NUL in a tool's output failed the write: the task stayed "running" and its answer was lost).
const TID = crypto.randomUUID();
const DATA = { task_id: TID, status: "succeeded", exit_code: 0, stdout: "答案", stderr: "", session_id: "0198a3b4-1c2d-7e8f-9a0b-1c2d3e4f5a6b", events: [{ kind: "tool", id: "t1" }] };

/** A database whose first `fails` writes throw; records what each write tried to set. */
function fakeDb(status: string, fails: number) {
  const writes: Record<string, unknown>[] = [];
  let n = 0;
  const row = { id: TID, status, action: "agent", payload: { binary: "claude" }, events: [], stdout: null, stderr: null, sessionId: null };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          writes.push(patch);
          if (n++ < fails) throw new SyntaxError("unsupported Unicode escape sequence");
        },
      }),
    }),
  } as unknown as Db;
  return { db, writes };
}

describe("a finished result that fails to save", () => {
  it("is saved whole when it fits", async () => {
    const { db, writes } = fakeDb("running", 0);
    expect(await saveFinishedTask(db, TID, { ...DATA })).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ status: "succeeded", events: DATA.events, stdout: "答案" });
  });

  it("drops the step log when the whole result fails, keeping the answer and session", async () => {
    const { db, writes } = fakeDb("running", 1);
    expect(await saveFinishedTask(db, TID, { ...DATA })).toBe(true);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ status: "succeeded", stdout: "答案", sessionId: DATA.session_id });
    expect(writes[1]!.events).toBeUndefined();
    expect(writes[1]!.finishedAt).toBeTruthy();
  });

  it("records why when nothing else saves", async () => {
    const { db, writes } = fakeDb("running", 2);
    expect(await saveFinishedTask(db, TID, { ...DATA })).toBe(true);
    const last = writes[2]!;
    expect(last.status).toBe("failed");
    expect(String(last.error)).toContain("结果没能存进数据库");
    expect(String(last.error)).toContain("SyntaxError");
    expect(last.stdout).toBeUndefined();
  });

  it("gives up quietly when the database is gone", async () => {
    const { db, writes } = fakeDb("running", 3);
    expect(await saveFinishedTask(db, TID, { ...DATA })).toBe(false);
    expect(writes).toHaveLength(3);
  });

  it("a stopped task stays stopped (what the agent said is kept, the status isn't changed)", async () => {
    const { db, writes } = fakeDb("cancelled", 0);
    expect(await saveFinishedTask(db, TID, { ...DATA })).toBe(false);
    expect(writes.every((w) => w.status === undefined)).toBe(true);
  });

  it("a bad task id is ignored", async () => {
    expect(await saveFinishedTask(fakeDb("running", 0).db, "not-a-uuid", DATA)).toBe(false);
  });
});
