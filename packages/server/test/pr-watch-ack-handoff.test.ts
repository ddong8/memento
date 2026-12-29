import { EventEmitter } from "node:events";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import type { UserRow } from "../src/auth/current-user";
import { loadSettings, type Settings } from "../src/config";
import type { Deps } from "../src/context";
import type { Db } from "../src/db/client";
import { HttpError } from "../src/http";
import { buildPortableHandoffContext } from "../src/routes/ask";
import {
  clearTaskOwnerCacheForTests,
  handleDeviceWsConnection,
  LOST_TASK_ERROR,
} from "../src/routes/tasks";
import { cluster } from "../src/services/cluster";
import { buildHandoffEvidenceBlock, type HandoffTaskRecord } from "../src/services/handoff-evidence";
import {
  DEFAULT_WATCH_TTL_MS,
  EMPTY_CHECKS_GRACE_MS,
  evaluatePrSnapshot,
  parseGhPrSnapshot,
  pollPrWatchOnce,
  PR_WATCH_TICK_LOCK_KEY,
  stopUserPrWatch,
  tickActivePrWatches,
  type PrSnapshot,
  type PrWatchRow,
  type RunGhFn,
} from "../src/services/pr-watcher";
import { wsManager } from "../src/services/ws-manager";

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const MACHINE_ID = "33333333-3333-4333-8333-333333333333";
const CONV_ID = "44444444-4444-4444-8444-444444444444";
const WATCH_ID = "55555555-5555-4555-8555-555555555555";
const TASK_OK_ID = "66666666-6666-4666-8666-666666666666";
const TASK_CANCELLED_ID = "77777777-7777-4777-8777-777777777777";
const TASK_LOST_ID = "88888888-8888-4888-8888-888888888888";
const TASK_FOREIGN_ID = "99999999-9999-4999-8999-999999999999";

const pg = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  try {
    return pg.sqlToQuery(expr as SQL);
  } catch {
    return { sql: "", params: [] };
  }
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: "test-secret-key-pr-watch-ack-handoff-0123456789",
    MEMENTO_REMOTE_EXEC: "1",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: OWNER_ID,
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: null,
    collectorToken: "collector-tok-owner",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeWatchRow(over: Partial<PrWatchRow> = {}): PrWatchRow {
  const baseMs = Date.parse("2026-12-29T10:00:00.000Z");
  return {
    id: WATCH_ID,
    userId: OWNER_ID,
    deviceId: "dev-mac-1",
    cwd: "/repo/memento",
    repo: "ddong8/memento",
    prNumber: 42,
    prUrl: "https://github.com/ddong8/memento/pull/42",
    prTitle: "Add durable PR watcher",
    headSha: "sha-initial-111",
    conversationId: CONV_ID,
    status: "watching",
    lastCheckState: "pending",
    lastCheckSummary: "",
    lastNotifiedCheckKey: "",
    lastNotifiedCommentId: "",
    lastNotifiedMergeable: "",
    hasUnreadAttention: false,
    attentionKind: "",
    attentionSummary: "",
    emptyChecksSince: null,
    lastCheckedAt: null,
    expiresAt: new Date(baseMs + DEFAULT_WATCH_TTL_MS).toISOString(),
    createdAt: new Date(baseMs).toISOString(),
    updatedAt: new Date(baseMs).toISOString(),
    ...over,
  };
}

function applyPatch(row: PrWatchRow, patch: Partial<PrWatchRow>): PrWatchRow {
  return { ...row, ...patch };
}

class FakeDeviceWs extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: Record<string, unknown>[] = [];
  closeCode: number | null = null;
  send(payload: string) {
    try {
      this.sent.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      this.sent.push({ raw: payload });
    }
  }
  close(code?: number) {
    this.closeCode = code ?? 1000;
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
  ping() {
    // no-op
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  clearTaskOwnerCacheForTests();
});

// ============================================================================
// 1. Durable PR Watcher: evaluatePrSnapshot, pollPrWatchOnce & tickActivePrWatches
// ============================================================================
describe("1. Durable PR Watcher (evaluatePrSnapshot, polling & locking)", () => {
  it("does NOT prematurely stop when checks.state === 'none', waits past EMPTY_CHECKS_GRACE_MS, and resets on headSha change", () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    const row0 = makeWatchRow();
    const emptySnap: PrSnapshot = {
      state: "OPEN",
      title: "Add durable PR watcher",
      url: "https://github.com/ddong8/memento/pull/42",
      headRefOid: "sha-initial-111",
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
    };

    // Poll 1: records emptyChecksSince and stays watching
    const ev1 = evaluatePrSnapshot(row0, emptySnap, t0);
    expect(ev1.nextStatus).toBe("watching");
    expect(ev1.patch.status).toBe("watching");
    expect(ev1.patch.emptyChecksSince).toBe(new Date(t0).toISOString());
    expect(ev1.notifications).toHaveLength(0);

    // Poll 2: after EMPTY_CHECKS_GRACE_MS elapses, records summary and STILL keeps watching
    const row1 = applyPatch(row0, ev1.patch as Partial<PrWatchRow>);
    const tAfterGrace = t0 + EMPTY_CHECKS_GRACE_MS + 10_000;
    const ev2 = evaluatePrSnapshot(row1, emptySnap, tAfterGrace);
    expect(ev2.nextStatus).toBe("watching");
    expect(ev2.patch.status).toBe("watching");
    expect(ev2.patch.lastCheckSummary).toBe("未检测到需要运行的自动检查");
    expect(ev2.patch.emptyChecksSince).toBe(new Date(t0).toISOString());
    expect(ev2.notifications).toHaveLength(0);

    // Poll 3: new commit pushed (headSha changes) -> resets emptyChecksSince to fresh grace period
    const row2 = applyPatch(row1, ev2.patch as Partial<PrWatchRow>);
    const tNewCommit = tAfterGrace + 60_000;
    const ev3 = evaluatePrSnapshot(row2, { ...emptySnap, headRefOid: "sha-new-222" }, tNewCommit);
    expect(ev3.nextStatus).toBe("watching");
    expect(ev3.patch.headSha).toBe("sha-new-222");
    expect(ev3.patch.emptyChecksSince).toBe(new Date(tNewCommit).toISOString());
    expect(ev3.patch.lastCheckSummary).not.toBe("未检测到需要运行的自动检查");
  });

  it("deduplicates CI failures on the same SHA, notifies again on new SHA, and clears attention on CI recovery", () => {
    const t0 = Date.parse("2026-12-29T10:10:00.000Z");
    let row = makeWatchRow({ lastCheckedAt: new Date(t0 - 60_000).toISOString() });

    // Failure on sha-initial-111 with two failed checks
    const failSnap: PrSnapshot = {
      state: "OPEN",
      headRefOid: "sha-initial-111",
      mergeable: "MERGEABLE",
      statusCheckRollup: [
        { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "build", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "unit", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    };
    const ev1 = evaluatePrSnapshot(row, failSnap, t0);
    expect(ev1.notifications).toHaveLength(1);
    expect(ev1.notifications[0]?.kind).toBe("risky");
    expect(ev1.notifications[0]?.url).toBe(`/ask?conv=${CONV_ID}`);
    expect(ev1.patch.lastNotifiedCheckKey).toBe("sha-initial-111:failure:build,lint");
    expect(ev1.patch.hasUnreadAttention).toBe(true);
    expect(ev1.patch.attentionKind).toBe("ci_failure");
    row = applyPatch(row, ev1.patch as Partial<PrWatchRow>);

    // Repeat poll on same SHA with reversed check order -> 0 notifications, attention preserved
    const ev2 = evaluatePrSnapshot(
      row,
      {
        ...failSnap,
        statusCheckRollup: [...(failSnap.statusCheckRollup ?? [])].reverse(),
      },
      t0 + 60_000,
    );
    expect(ev2.notifications).toHaveLength(0);
    expect(ev2.patch.hasUnreadAttention).toBe(true);
    expect(ev2.patch.attentionKind).toBe("ci_failure");
    row = applyPatch(row, ev2.patch as Partial<PrWatchRow>);

    // New SHA with same failing checks -> dedup key changes, notifies again once!
    const ev3 = evaluatePrSnapshot(row, { ...failSnap, headRefOid: "sha-commit-222" }, t0 + 120_000);
    expect(ev3.notifications).toHaveLength(1);
    expect(ev3.notifications[0]?.kind).toBe("risky");
    expect(ev3.patch.lastNotifiedCheckKey).toBe("sha-commit-222:failure:build,lint");
    row = applyPatch(row, ev3.patch as Partial<PrWatchRow>);

    // CI passes on sha-commit-222 -> notifies task_done once and clears ci_failure attention
    const passSnap: PrSnapshot = {
      state: "OPEN",
      headRefOid: "sha-commit-222",
      mergeable: "MERGEABLE",
      statusCheckRollup: [
        { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    };
    const ev4 = evaluatePrSnapshot(row, passSnap, t0 + 180_000);
    expect(ev4.notifications).toHaveLength(1);
    expect(ev4.notifications[0]?.kind).toBe("task_done");
    expect(ev4.patch.lastNotifiedCheckKey).toBe("sha-commit-222:success");
    expect(ev4.patch.hasUnreadAttention).toBe(false);
    expect(ev4.patch.attentionKind).toBe("");
    row = applyPatch(row, ev4.patch as Partial<PrWatchRow>);

    // Repeat green poll -> deduplicated
    const ev5 = evaluatePrSnapshot(row, passSnap, t0 + 240_000);
    expect(ev5.notifications).toHaveLength(0);
  });

  it("notifies merge conflict once, captures initial comment baseline without spamming, notifies new comment once, and ends on MERGED/CLOSED/timeout", () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    // No conversationId -> notification URL falls back to prUrl
    let row = makeWatchRow({ conversationId: null });

    // Initial poll has an existing comment C1 -> baseline capture only (no comment notification)
    const evBase = evaluatePrSnapshot(
      row,
      {
        state: "OPEN",
        headRefOid: "sha-1",
        mergeable: "MERGEABLE",
        statusCheckRollup: [],
        latestCommentId: "comment-1",
        latestCommentAuthor: "alice",
        latestCommentBody: "Initial description note",
      },
      t0,
    );
    expect(evBase.notifications).toHaveLength(0);
    expect(evBase.patch.lastNotifiedCommentId).toBe("comment-1");
    row = applyPatch(row, evBase.patch as Partial<PrWatchRow>);

    // Merge conflict occurs -> notifies risky once with prUrl fallback
    const evConflict1 = evaluatePrSnapshot(
      row,
      {
        state: "OPEN",
        headRefOid: "sha-1",
        mergeable: "CONFLICTING",
        statusCheckRollup: [],
        latestCommentId: "comment-1",
      },
      t0 + 60_000,
    );
    expect(evConflict1.notifications).toHaveLength(1);
    expect(evConflict1.notifications[0]?.kind).toBe("risky");
    expect(evConflict1.notifications[0]?.url).toBe("https://github.com/ddong8/memento/pull/42");
    expect(evConflict1.patch.lastNotifiedMergeable).toBe("CONFLICTING");
    expect(evConflict1.patch.attentionKind).toBe("merge_conflict");
    expect(evConflict1.patch.attentionSummary).toBe("存在合并冲突，需要处理");
    row = applyPatch(row, evConflict1.patch as Partial<PrWatchRow>);

    // Repeat conflicting poll -> deduplicated
    const evConflict2 = evaluatePrSnapshot(
      row,
      { state: "OPEN", headRefOid: "sha-1", mergeable: "CONFLICTING", statusCheckRollup: [], latestCommentId: "comment-1" },
      t0 + 120_000,
    );
    expect(evConflict2.notifications).toHaveLength(0);

    // Conflict resolved + new review comment C2 arrives
    const evComment1 = evaluatePrSnapshot(
      row,
      {
        state: "OPEN",
        headRefOid: "sha-2",
        mergeable: "MERGEABLE",
        statusCheckRollup: [],
        latestCommentId: "comment-2",
        latestCommentAuthor: "bob",
        latestCommentBody: "Please add unit test for edge case",
      },
      t0 + 180_000,
    );
    expect(evComment1.notifications).toHaveLength(1);
    expect(evComment1.notifications[0]?.kind).toBe("task_done");
    expect(evComment1.patch.lastNotifiedMergeable).toBe("MERGEABLE");
    expect(evComment1.patch.lastNotifiedCommentId).toBe("comment-2");
    expect(evComment1.patch.hasUnreadAttention).toBe(true);
    expect(evComment1.patch.attentionKind).toBe("review_comment");
    expect(evComment1.patch.attentionSummary).toContain("bob");
    row = applyPatch(row, evComment1.patch as Partial<PrWatchRow>);

    // Repeat poll with same comment-2 -> deduplicated
    const evComment2 = evaluatePrSnapshot(
      row,
      { state: "OPEN", headRefOid: "sha-2", mergeable: "MERGEABLE", statusCheckRollup: [], latestCommentId: "comment-2" },
      t0 + 240_000,
    );
    expect(evComment2.notifications).toHaveLength(0);

    // MERGED -> ends watch cleanly & clears unread attention
    const evMerged = evaluatePrSnapshot(
      row,
      { state: "MERGED", headRefOid: "sha-2", mergeable: "MERGEABLE", statusCheckRollup: [] },
      t0 + 300_000,
    );
    expect(evMerged.nextStatus).toBe("merged");
    expect(evMerged.patch.status).toBe("merged");
    expect(evMerged.patch.hasUnreadAttention).toBe(false);
    expect(evMerged.notifications).toHaveLength(1);
    expect(evMerged.notifications[0]?.title).toContain("合并");

    // CLOSED -> ends watch cleanly
    const evClosed = evaluatePrSnapshot(
      row,
      { state: "CLOSED", headRefOid: "sha-2", statusCheckRollup: [] },
      t0 + 300_000,
    );
    expect(evClosed.nextStatus).toBe("closed");
    expect(evClosed.patch.hasUnreadAttention).toBe(false);
    expect(evClosed.notifications).toHaveLength(1);

    // Expired -> transitions to timeout and notifies cleanly
    const expiredAt = Date.parse(row.expiresAt) + 1000;
    const evExpired = evaluatePrSnapshot(
      row,
      { state: "OPEN", headRefOid: "sha-2", statusCheckRollup: [] },
      expiredAt,
    );
    expect(evExpired.nextStatus).toBe("timeout");
    expect(evExpired.patch.status).toBe("timeout");
    expect(evExpired.notifications).toHaveLength(1);
  });

  it("parseGhPrSnapshot extracts latest comment/review and pollPrWatchOnce tolerates offline 503/504 transiently", async () => {
    const snap = parseGhPrSnapshot({
      state: "OPEN",
      title: "Fix watcher",
      url: "https://github.com/ddong8/memento/pull/99",
      headRefOid: "abc123",
      mergeable: "MERGEABLE",
      statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      comments: [
        { id: "c1", author: { login: "alice" }, body: "first", createdAt: "2026-12-29T09:00:00Z" },
      ],
      reviews: [
        { id: "r1", author: { login: "bob" }, body: "LGTM", state: "APPROVED", submittedAt: "2026-12-29T10:00:00Z" },
      ],
    });
    expect(snap.latestCommentId).toBe("review:r1");
    expect(snap.latestCommentAuthor).toBe("bob");

    const watch = makeWatchRow();
    const user = makeUser();
    const deps: Deps = {
      settings: makeSettings(),
      db: {} as Db,
      redis: () => null,
    };
    const offlineGh: RunGhFn = async () => {
      throw new HttpError(503, "目标设备当前不在线");
    };
    const res = await pollPrWatchOnce(deps, watch, offlineGh, { user, nowMs: Date.parse("2026-12-29T10:05:00.000Z") });
    expect(res.status).toBe("watching");
    expect(res.transientError).toBe(503);
    expect(res.notified).toBe(0);
  });

  it("tickActivePrWatches protects polling with cluster lock memento:prwatch:tick and stopUserPrWatch scopes by userId", async () => {
    const tryLockSpy = vi.spyOn(cluster, "tryLock").mockResolvedValueOnce(null);
    const deps: Deps = {
      settings: makeSettings(),
      db: {} as Db,
      redis: () => null,
    };
    const skipped = await tickActivePrWatches(deps, async () => "{}");
    expect(tryLockSpy).toHaveBeenCalledWith(PR_WATCH_TICK_LOCK_KEY, 55);
    expect(skipped).toEqual({ locked: false, checked: 0, notified: 0, errors: 0 });

    // Verify stopUserPrWatch includes userId in WHERE clause and returns null for cross-user stop
    let capturedWhere: { sql: string; params: unknown[] } = { sql: "", params: [] };
    const scopedDb = {
      update: () => ({
        set: () => ({
          where: (expr: unknown) => {
            capturedWhere = compileSql(expr);
            return {
              returning: () => Promise.resolve([]),
            };
          },
        }),
      }),
    } as unknown as Db;

    const crossUserStop = await stopUserPrWatch(scopedDb, OTHER_USER_ID, WATCH_ID);
    expect(crossUserStop).toBeNull();
    expect(capturedWhere.sql).toContain("user_id");
    expect(capturedWhere.params).toContain(OTHER_USER_ID);
    expect(capturedWhere.params).toContain(WATCH_ID);
  });
});

// ============================================================================
// 2. Structured Handoff Evidence & buildPortableHandoffContext
// ============================================================================
describe("2. Structured Handoff Evidence on Agent Switch", () => {
  it("returns empty string when tasks have no concrete evidence", () => {
    expect(buildHandoffEvidenceBlock([])).toBe("");
    expect(
      buildHandoffEvidenceBlock([
        {
          id: TASK_OK_ID,
          status: "succeeded",
          payload: { binary: "claude" },
          events: [{ kind: "thinking", text: "analyzing..." }],
        },
      ]),
    ).toBe("");
  });

  it("extracts deduplicated modified files, pass/fail verification runs, unresolved errors/questions, and traceability anchors", () => {
    const tasks: HandoffTaskRecord[] = [
      {
        id: "aaaa1111-1111-4111-8111-111111111111",
        status: "failed",
        payload: { binary: "claude" },
        error: "Vitest exited with code 1",
        createdAt: "2026-12-29T10:05:00.000Z",
        events: [
          { kind: "tool", id: "t1", name: "Edit", detail: "packages/server/src/routes/ask.ts (L620-L660)", status: "running" },
          { kind: "tool", id: "t1", status: "done" },
          { kind: "tool", id: "t2", name: "write_file", detail: "packages/server/src/services/handoff-evidence.ts", status: "done" },
          { kind: "tool", id: "t3", name: "Bash", detail: "npm --workspace @memento/server run typecheck", status: "running" },
          { kind: "tool", id: "t3", status: "done", output: "0 errors" },
          { kind: "tool", id: "t4", name: "Shell", detail: "npx vitest run test/pr-watch-ack-handoff.test.ts", status: "running" },
          { kind: "tool", id: "t4", status: "failed", output: "AssertionError: expected 1 to be 2" },
          { kind: "question", id: "q1", question: "是否需要顺带迁移旧数据？", status: "waiting" },
          { kind: "question", id: "q2", question: "已经回答过的问题", status: "waiting" },
          { kind: "question", id: "q2", status: "answered", answer: "不用" },
          {
            kind: "checkpoint",
            files: [
              { path: "packages/server/src/services/pr-watcher.ts", status: "A", additions: 200, deletions: 0 },
              { path: "packages/server/src/routes/ask.ts", status: "M", additions: 20, deletions: 5 },
            ],
          },
        ],
      },
      {
        id: "bbbb2222-2222-4222-8222-222222222222",
        status: "succeeded",
        payload: { binary: "codex" },
        createdAt: "2026-12-29T10:00:00.000Z",
        events: [
          { kind: "tool", id: "c1", name: "MultiEdit", detail: "packages/server/src/routes/tasks.ts", status: "done" },
          { kind: "workspace", status: "applied", files: [{ path: "packages/server/src/services/scheduler.ts" }] },
        ],
      },
    ];

    const block = buildHandoffEvidenceBlock(tasks, { conversationId: CONV_ID });
    expect(block).toContain("来源任务: aaaa1111 (claude/failed)");
    expect(block).toContain("bbbb2222 (codex/succeeded)");
    // Files deduplicated & newest first
    expect(block).toContain("packages/server/src/routes/ask.ts");
    expect(block).toContain("packages/server/src/services/handoff-evidence.ts");
    expect(block).toContain("packages/server/src/services/pr-watcher.ts");
    expect(block).toContain("packages/server/src/routes/tasks.ts");
    expect(block).toContain("packages/server/src/services/scheduler.ts");
    expect(block.split("packages/server/src/routes/ask.ts").length - 1).toBe(1);
    // Verification status annotations
    expect(block).toContain("[已验证通过] `npm --workspace @memento/server run typecheck`");
    expect(block).toContain("[未通过/待修复] `npx vitest run test/pr-watch-ack-handoff.test.ts`");
    // Unresolved errors & unanswered questions only
    expect(block).toContain("Vitest exited with code 1");
    expect(block).toContain("是否需要顺带迁移旧数据？");
    expect(block).not.toContain("已经回答过的问题");
    expect(block.length).toBeLessThanOrEqual(3200);
  });

  it("caps modified files at 15 and strictly enforces maxChars budget both standalone and inside buildPortableHandoffContext", () => {
    const manyFileEvents = Array.from({ length: 25 }, (_, i) => ({
      kind: "tool",
      id: `f-${i}`,
      name: "edit_file",
      detail: `packages/server/src/module/very-long-subsystem-path-number-${i}/component-file-${i}.ts`,
      status: "done",
    }));
    const tasks: HandoffTaskRecord[] = [
      {
        id: "cccc3333-3333-4333-8333-333333333333",
        status: "failed",
        payload: { binary: "claude" },
        error: "E".repeat(400),
        events: [
          ...manyFileEvents,
          { kind: "tool", id: "v1", name: "Bash", detail: "npm run test -- " + "arg ".repeat(80), status: "failed", output: "fail ".repeat(80) },
        ],
      },
    ];

    const fullBlock = buildHandoffEvidenceBlock(tasks);
    expect(fullBlock).toContain("已修改/涉及文件 (15):");
    expect(fullBlock.length).toBeLessThanOrEqual(3200);

    const tightBlock = buildHandoffEvidenceBlock(tasks, { maxChars: 350 });
    expect(tightBlock.length).toBeLessThanOrEqual(350);
    expect(tightBlock.length).toBeGreaterThan(50);

    const turns = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 0 ? "Implement durable PR watcher & handoff evidence" : `Turn ${i} narrative ${"y".repeat(600)}`,
    }));
    const handoff = buildPortableHandoffContext(turns, {
      fromMode: "claude",
      toMode: "codex",
      maxChars: 4000,
      evidenceBlock: fullBlock,
    });
    expect(handoff.length).toBeLessThanOrEqual(4000);
    expect(handoff).toContain("前序执行结构化证据");
    // Evidence block appears BEFORE the historical turns!
    const evidenceIdx = handoff.indexOf("前序执行结构化证据");
    const firstTurnIdx = handoff.indexOf("### 原始需求");
    expect(evidenceIdx).toBeGreaterThan(0);
    expect(firstTurnIdx).toBeGreaterThan(evidenceIdx);
  });
});

// ============================================================================
// 3. WebSocket task_finished_ack in routes/tasks.ts
// ============================================================================
describe("3. Device WebSocket task_finished_ack protocol", () => {
  it("sends task_finished_ack for saved tasks, idempotent terminal redeliveries, and lost-task recoveries, while withholding ack for spoofed or unsaved tasks", async () => {
    const settings = makeSettings();
    const ownerUser = makeUser({ id: OWNER_ID, role: "viewer", collectorToken: "col-ack-1" });
    const machine = {
      id: MACHINE_ID,
      name: "Mac-Ack",
      collectorTokenHash: "dev-hash-ack",
      collectorVersion: "1.0.280",
      userId: OWNER_ID,
      lastHeartbeat: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      remoteExecKey: "exec-key-ack",
      profileTargets: [],
      profileTargetsOff: [],
      profileStatus: {},
      skillStatus: {},
      collectStatus: {},
      mergedInto: null,
      isArchived: false,
      archivedAt: null,
    };

    interface TaskRecord {
      id: string;
      deviceId: string;
      machineId: string;
      userId: string;
      status: string;
      action: string;
      payload: Record<string, unknown>;
      events: unknown[];
      stdout: string | null;
      stderr: string | null;
      error: string | null;
      sessionId: string | null;
    }

    const taskMap = new Map<string, TaskRecord>([
      [
        TASK_OK_ID,
        {
          id: TASK_OK_ID,
          deviceId: "dev-hash-ack",
          machineId: MACHINE_ID,
          userId: OWNER_ID,
          status: "running",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          error: null,
          sessionId: null,
        },
      ],
      [
        TASK_CANCELLED_ID,
        {
          id: TASK_CANCELLED_ID,
          deviceId: "dev-hash-ack",
          machineId: MACHINE_ID,
          userId: OWNER_ID,
          status: "cancelled",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          error: "stopped",
          sessionId: null,
        },
      ],
      [
        TASK_LOST_ID,
        {
          id: TASK_LOST_ID,
          deviceId: "dev-hash-ack",
          machineId: MACHINE_ID,
          userId: OWNER_ID,
          status: "failed",
          action: "agent",
          payload: {},
          events: [],
          stdout: "",
          stderr: LOST_TASK_ERROR,
          error: LOST_TASK_ERROR,
          sessionId: null,
        },
      ],
      [
        TASK_FOREIGN_ID,
        {
          id: TASK_FOREIGN_ID,
          deviceId: "dev-hash-other",
          machineId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          userId: OTHER_USER_ID,
          status: "running",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          error: null,
          sessionId: null,
        },
      ],
    ]);

    let authStep = 0;
    const db = {
      select: () => {
        let whereParams: unknown[] = [];
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            whereParams = compileSql(expr).params;
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            if (authStep === 0) {
              authStep++;
              return Promise.resolve([ownerUser]).then(res, rej);
            }
            if (authStep === 1) {
              authStep++;
              return Promise.resolve([machine]).then(res, rej);
            }
            const tid = whereParams.find((p) => typeof p === "string" && p.length === 36) as string | undefined;
            const row = tid ? taskMap.get(tid) : undefined;
            return Promise.resolve(row ? [row] : []).then(res, rej);
          },
        };
        return chain;
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: (expr: unknown) => {
            const params = compileSql(expr).params;
            const tid = params.find((p) => typeof p === "string" && taskMap.has(p)) as string | undefined;
            if (tid) {
              const cur = taskMap.get(tid)!;
              taskMap.set(tid, { ...cur, ...patch } as TaskRecord);
            }
            return Promise.resolve([]);
          },
        }),
      }),
    } as unknown as Db;

    vi.spyOn(wsManager, "pushFinished").mockImplementation(() => undefined);
    vi.spyOn(wsManager, "isWatched").mockResolvedValue(true);

    const fakeWs = new FakeDeviceWs();
    await handleDeviceWsConnection(
      fakeWs as unknown as WebSocket,
      "dev-hash-ack",
      "/api/tasks/ws/dev-hash-ack?token=col-ack-1&key=exec-key-ack",
      {},
      { settings, db, redis: () => null },
    );

    const flush = async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10));
    };

    // 1) Normal owned task finishes -> saved=true, sends task_finished_ack
    fakeWs.emit(
      "message",
      JSON.stringify({ type: "task_finished", task_id: TASK_OK_ID, status: "succeeded", exit_code: 0, stdout: "done" }),
    );
    await flush();
    expect(fakeWs.sent).toContainEqual({ type: "task_finished_ack", task_id: TASK_OK_ID, saved: true });
    expect(taskMap.get(TASK_OK_ID)?.status).toBe("succeeded");

    // 2) Already-terminal cancelled task redelivery -> saved=false, STILL acks idempotently
    fakeWs.emit(
      "message",
      JSON.stringify({ type: "task_finished", task_id: TASK_CANCELLED_ID, status: "succeeded", exit_code: 0, stdout: "partial" }),
    );
    await flush();
    expect(fakeWs.sent).toContainEqual({ type: "task_finished_ack", task_id: TASK_CANCELLED_ID, saved: false });

    // 3) Task previously marked failed by settleLostTasks receives real offline-completed result -> saved=true & acked!
    fakeWs.emit(
      "message",
      JSON.stringify({ type: "task_finished", task_id: TASK_LOST_ID, status: "succeeded", exit_code: 0, stdout: "offline completed!" }),
    );
    await flush();
    expect(fakeWs.sent).toContainEqual({ type: "task_finished_ack", task_id: TASK_LOST_ID, saved: true });
    expect(taskMap.get(TASK_LOST_ID)?.status).toBe("succeeded");
    expect(taskMap.get(TASK_LOST_ID)?.stdout).toBe("offline completed!");

    // 4) Foreign spoofed task_finished -> NO ack sent
    fakeWs.emit(
      "message",
      JSON.stringify({ type: "task_finished", task_id: TASK_FOREIGN_ID, status: "succeeded", stdout: "spoof" }),
    );
    await flush();
    expect(fakeWs.sent.some((m) => m.type === "task_finished_ack" && m.task_id === TASK_FOREIGN_ID)).toBe(false);

    fakeWs.close(1000);
    await flush();
  });

  it("withholds task_finished_ack when saveFinishedTask fails and task row is not yet terminal", async () => {
    const settings = makeSettings();
    const ownerUser = makeUser({ id: OWNER_ID, role: "viewer", collectorToken: "col-ack-fail" });
    const machine = {
      id: MACHINE_ID,
      name: "Mac-Ack-Fail",
      collectorTokenHash: "dev-hash-ack-fail",
      collectorVersion: "1.0.280",
      userId: OWNER_ID,
      lastHeartbeat: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      remoteExecKey: "exec-key-ack-fail",
      profileTargets: [],
      profileTargetsOff: [],
      profileStatus: {},
      skillStatus: {},
      collectStatus: {},
      mergedInto: null,
      isArchived: false,
      archivedAt: null,
    };

    const runningRow = {
      id: TASK_OK_ID,
      deviceId: "dev-hash-ack-fail",
      machineId: MACHINE_ID,
      userId: OWNER_ID,
      status: "running",
      action: "agent",
      payload: {},
      events: [],
      stdout: null,
      stderr: null,
      error: null,
      sessionId: null,
    };

    let authStep = 0;
    const db = {
      select: () => {
        let whereParams: unknown[] = [];
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            whereParams = compileSql(expr).params;
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            if (authStep === 0) {
              authStep++;
              return Promise.resolve([ownerUser]).then(res, rej);
            }
            if (authStep === 1) {
              authStep++;
              return Promise.resolve([machine]).then(res, rej);
            }
            const tid = whereParams.find((p) => typeof p === "string" && p === TASK_OK_ID);
            return Promise.resolve(tid ? [runningRow] : []).then(res, rej);
          },
        };
        return chain;
      },
      update: () => ({
        set: () => ({
          where: () => Promise.reject(new Error("simulated transient DB write failure")),
        }),
      }),
    } as unknown as Db;

    vi.spyOn(wsManager, "pushFinished").mockImplementation(() => undefined);
    vi.spyOn(wsManager, "isWatched").mockResolvedValue(true);

    const fakeWs = new FakeDeviceWs();
    await handleDeviceWsConnection(
      fakeWs as unknown as WebSocket,
      "dev-hash-ack-fail",
      "/api/tasks/ws/dev-hash-ack-fail?token=col-ack-fail&key=exec-key-ack-fail",
      {},
      { settings, db, redis: () => null },
    );

    const flush = async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10));
    };

    fakeWs.emit(
      "message",
      JSON.stringify({ type: "task_finished", task_id: TASK_OK_ID, status: "succeeded", exit_code: 0, stdout: "unsaved" }),
    );
    await flush();
    expect(fakeWs.sent.some((m) => m.type === "task_finished_ack" && m.task_id === TASK_OK_ID)).toBe(false);

    fakeWs.close(1000);
    await flush();
  });
});
