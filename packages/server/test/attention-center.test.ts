import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests, clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetServerDiagForTests, setServerDiagSink } from "../src/diag-log";
import {
  assembleAttentionFeed,
  getUserAttentionFeed,
  type AttentionFeedResponse,
} from "../src/services/attention-service";

const SECRET = "attention-center-test-secret-0123456789abcdef";
const dialect = new PgDialect();

const USER_A_ID = "11111111-1111-4111-8111-111111111111";
const USER_B_ID = "22222222-2222-4222-8222-222222222222";
const CONV_A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const CONV_A2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const CONV_B1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

function makeSettings() {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "attention-test-collector-token-0123456789",
    MEMENTO_REDIS_URL: "none",
  });
}

interface FakeUserRecord {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  collectorToken: string;
  proactiveSettings: Record<string, unknown>;
  llmSettings: Record<string, unknown>;
  collectSettings: Record<string, unknown>;
  pluginSettings: Record<string, unknown>;
  tokenVersion: number;
  createdAt: string;
  updatedAt: string;
}

interface FakeTaskRecord {
  id: string;
  userId: string;
  deviceId: string;
  machineId: string | null;
  action: string;
  payload: Record<string, unknown>;
  status: string;
  error: string | null;
  events: unknown[];
  createdAt: string;
  dispatchedAt: string | null;
  finishedAt: string | null;
}

interface FakePrWatchRecord {
  id: string;
  userId: string;
  deviceId: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  headSha: string;
  conversationId: string | null;
  status: string;
  lastCheckState: string;
  lastCheckSummary: string;
  lastNotifiedMergeable: string;
  hasUnreadAttention: boolean;
  attentionKind: string;
  attentionSummary: string;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface FakePlanRecord {
  id: string;
  userId: string;
  title: string;
  goal: string;
  status: string;
  sourceDeviceId: string | null;
  planNote: string | null;
  summary: string | null;
  error: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface FakeDismissalRecord {
  userId: string;
  itemKey: string;
  dismissedAt: string;
}

interface FakeMachineRecord {
  id: string;
  userId: string;
  name: string;
  collectorTokenHash: string;
}

interface FakeConversationRecord {
  id: string;
  userId: string;
  title: string;
}

interface FakeStore {
  users: FakeUserRecord[];
  device_tasks: FakeTaskRecord[];
  pr_watches: FakePrWatchRecord[];
  agent_plans: FakePlanRecord[];
  attention_dismissals: FakeDismissalRecord[];
  machines: FakeMachineRecord[];
  ask_conversations: FakeConversationRecord[];
  nowIso: () => string;
  throwOnTable?: string | null;
}

interface RecordedQuery {
  op: "select" | "insert" | "delete";
  table: string;
  sqlText: string;
  params: unknown[];
}

function makeUser(id: string, email: string): FakeUserRecord {
  const now = new Date().toISOString();
  return {
    id,
    email,
    name: email.split("@")[0] ?? "user",
    role: "member",
    status: "active",
    collectorToken: id.replaceAll("-", ""),
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Table-aware stateful fake Drizzle DB that compiles real `where` SQL via PgDialect,
 * enforces user_id scoping on every query, and records all SQL queries for isolation assertions.
 */
function makeStatefulAttentionDb(store: FakeStore): { db: Db; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];

  function extractEqParam(sqlText: string, params: unknown[], colName: string): string | null {
    const re = new RegExp(`"${colName}"\\s*=\\s*\\$(\\d+)`);
    const m = re.exec(sqlText);
    if (!m) return null;
    const idx = Number(m[1]) - 1;
    const val = params[idx];
    return typeof val === "string" ? val : null;
  }

  function extractInParams(sqlText: string, params: unknown[], colPattern: string): string[] | null {
    const re = new RegExp(`${colPattern}\\s+in\\s*\\(([^)]+)\\)`, "i");
    const m = re.exec(sqlText);
    if (!m) return null;
    const out: string[] = [];
    for (const pm of m[1]!.matchAll(/\$(\d+)/g)) {
      const val = params[Number(pm[1]) - 1];
      if (typeof val === "string") out.push(val);
    }
    return out;
  }

  function extractGteParam(sqlText: string, params: unknown[], colName: string): string | null {
    const re = new RegExp(`"${colName}"\\s*>=\\s*\\$(\\d+)`);
    const m = re.exec(sqlText);
    if (!m) return null;
    const val = params[Number(m[1]) - 1];
    return typeof val === "string" ? val : null;
  }

  function executeSelect(table: string, whereExpr: SQL | undefined, limitVal: number | undefined): unknown[] {
    const compiled = whereExpr ? dialect.sqlToQuery(whereExpr) : { sql: "", params: [] };
    queries.push({ op: "select", table, sqlText: compiled.sql, params: compiled.params });
    if (store.throwOnTable && store.throwOnTable === table) {
      throw new Error(`simulated db error on ${table}`);
    }

    if (table === "users") {
      const uid = extractEqParam(compiled.sql, compiled.params, "id");
      const rows = uid ? store.users.filter((u) => u.id === uid) : [...store.users];
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    const uid = extractEqParam(compiled.sql, compiled.params, "user_id");
    if (!uid) {
      // Fail closed if any query forgot user_id isolation.
      return [];
    }

    if (table === "device_tasks") {
      let rows = store.device_tasks.filter((r) => r.userId === uid);
      const eqStatus = extractEqParam(compiled.sql, compiled.params, "status");
      if (eqStatus) rows = rows.filter((r) => r.status === eqStatus);
      const inStatuses = extractInParams(compiled.sql, compiled.params, `"status"`);
      if (inStatuses) rows = rows.filter((r) => inStatuses.includes(r.status));
      const gteCreated = extractGteParam(compiled.sql, compiled.params, "created_at");
      if (gteCreated) {
        const minMs = Date.parse(gteCreated);
        rows = rows.filter((r) => Date.parse(r.createdAt) >= minMs);
      }
      const inConvIds = extractInParams(compiled.sql, compiled.params, `conversation_id'`);
      if (inConvIds) {
        rows = rows.filter((r) => {
          const cid = typeof r.payload?.conversation_id === "string" ? r.payload.conversation_id : "";
          return inConvIds.includes(cid);
        });
      }
      rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    if (table === "pr_watches") {
      let rows = store.pr_watches.filter((r) => r.userId === uid);
      const eqStatus = extractEqParam(compiled.sql, compiled.params, "status");
      if (eqStatus) rows = rows.filter((r) => r.status === eqStatus);
      rows = rows.filter(
        (r) =>
          r.hasUnreadAttention === true ||
          r.lastCheckState === "failure" ||
          r.lastNotifiedMergeable === "CONFLICTING",
      );
      rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    if (table === "agent_plans") {
      let rows = store.agent_plans.filter((r) => r.userId === uid);
      const inStatuses = extractInParams(compiled.sql, compiled.params, `"status"`);
      if (inStatuses) rows = rows.filter((r) => inStatuses.includes(r.status));
      const gteUpdated = extractGteParam(compiled.sql, compiled.params, "updated_at");
      if (gteUpdated) {
        const minMs = Date.parse(gteUpdated);
        rows = rows.filter((r) => Date.parse(r.updatedAt) >= minMs);
      }
      rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    if (table === "attention_dismissals") {
      const rows = store.attention_dismissals
        .filter((r) => r.userId === uid)
        .sort((a, b) => Date.parse(b.dismissedAt) - Date.parse(a.dismissedAt));
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    if (table === "machines") {
      const rows = store.machines.filter((r) => r.userId === uid);
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    if (table === "ask_conversations") {
      let rows = store.ask_conversations.filter((r) => r.userId === uid);
      const inIds = extractInParams(compiled.sql, compiled.params, `"id"`);
      if (inIds) rows = rows.filter((r) => inIds.includes(r.id));
      return limitVal !== undefined ? rows.slice(0, limitVal) : rows;
    }

    return [];
  }

  const db = {
    select() {
      let tableName = "";
      let whereExpr: SQL | undefined;
      let limitVal: number | undefined;
      const builder: Record<string, unknown> = {
        from(tbl: Parameters<typeof getTableName>[0]) {
          tableName = getTableName(tbl);
          return builder;
        },
        where(expr: SQL) {
          whereExpr = expr;
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit(n: number) {
          limitVal = n;
          return builder;
        },
        then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
          try {
            resolve(executeSelect(tableName, whereExpr, limitVal));
          } catch (err) {
            if (reject) reject(err);
            else throw err;
          }
        },
      };
      return builder;
    },
    insert(tbl: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(tbl);
      let pendingValues: Record<string, unknown> | null = null;
      const runUpsert = () => {
        queries.push({
          op: "insert",
          table: tableName,
          sqlText: `insert into "${tableName}"`,
          params: pendingValues ? [pendingValues.userId, pendingValues.itemKey] : [],
        });
        if (tableName === "attention_dismissals" && pendingValues) {
          const userId = String(pendingValues.userId ?? "");
          const itemKey = String(pendingValues.itemKey ?? "");
          const nowStr = store.nowIso();
          const idx = store.attention_dismissals.findIndex(
            (r) => r.userId === userId && r.itemKey === itemKey,
          );
          if (idx >= 0) {
            store.attention_dismissals[idx] = { userId, itemKey, dismissedAt: nowStr };
          } else {
            store.attention_dismissals.push({ userId, itemKey, dismissedAt: nowStr });
          }
        }
        return [];
      };
      const builder: Record<string, unknown> = {
        values(vals: Record<string, unknown>) {
          pendingValues = vals;
          return builder;
        },
        onConflictDoUpdate() {
          return builder;
        },
        then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
          try {
            resolve(runUpsert());
          } catch (err) {
            if (reject) reject(err);
            else throw err;
          }
        },
      };
      return builder;
    },
    delete(tbl: Parameters<typeof getTableName>[0]) {
      const tableName = getTableName(tbl);
      let whereExpr: SQL | undefined;
      const runDelete = () => {
        const compiled = whereExpr ? dialect.sqlToQuery(whereExpr) : { sql: "", params: [] };
        queries.push({ op: "delete", table: tableName, sqlText: compiled.sql, params: compiled.params });
        if (tableName === "attention_dismissals") {
          const uid = extractEqParam(compiled.sql, compiled.params, "user_id");
          const itemKey = extractEqParam(compiled.sql, compiled.params, "item_key");
          if (uid && itemKey) {
            store.attention_dismissals = store.attention_dismissals.filter(
              (r) => !(r.userId === uid && r.itemKey === itemKey),
            );
          }
        }
        return [];
      };
      const builder: Record<string, unknown> = {
        where(expr: SQL) {
          whereExpr = expr;
          return builder;
        },
        then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
          try {
            resolve(runDelete());
          } catch (err) {
            if (reject) reject(err);
            else throw err;
          }
        },
      };
      return builder;
    },
  };

  return { db: db as unknown as Db, queries };
}

describe("assembleAttentionFeed (pure aggregation)", () => {
  it("aggregates all 4 categories and sorts strictly by severity (urgent -> warn -> info) then updated_at desc", () => {
    const feed = assembleAttentionFeed({
      machines: [
        { id: "m-1", name: "MacBook Pro", collectorTokenHash: "hash-mac" },
        { id: "m-2", name: "Linux Workstation", collectorTokenHash: "hash-linux" },
      ],
      conversations: [
        { id: CONV_A1, title: "重构 Attention Center" },
        { id: CONV_A2, title: "修复构建脚本" },
      ],
      activeTasks: [
        {
          id: "task-wait-1",
          deviceId: "hash-mac",
          machineId: "m-1",
          status: "running",
          payload: { conversation_id: CONV_A1, prompt: "继续实现" },
          createdAt: "2026-12-29T10:00:00Z",
          dispatchedAt: "2026-12-29T10:01:00Z",
          events: [
            // Already answered question (via later answered event) -> must NOT appear
            { kind: "question", id: "q-done", status: "waiting", question: "Old question", ts: "2026-12-29T10:02:00Z" },
            { kind: "question", id: "q-done", status: "answered", answer: "yes", ts: "2026-12-29T10:03:00Z" },
            // Active unanswered question -> MUST appear (urgent)
            { kind: "question", id: "q-open", status: "waiting", question: "是否确认发布到生产环境？", ts: "2026-12-29T10:10:00Z" },
            // Active tool waiting_approval -> MUST appear (urgent)
            { kind: "tool", id: "tool-1", status: "waiting_approval", name: "Bash", command: "kubectl apply -f prod.yaml", ts: "2026-12-29T10:20:00Z" },
            // Resolved tool approval -> must NOT appear
            { kind: "tool", id: "tool-2", status: "waiting_approval", name: "Write", ts: "2026-12-29T10:05:00Z" },
            { kind: "tool", id: "tool-2", status: "done", name: "Write", ts: "2026-12-29T10:06:00Z" },
          ],
        },
        {
          // Unkeyed question with no status and no answer, and no conversation_id -> fallback href /tasks/<id>
          id: "task-wait-2",
          deviceId: "hash-linux",
          status: "still_running",
          payload: { prompt: "跑端到端测试" },
          createdAt: "2026-12-29T09:50:00Z",
          events: [{ kind: "question", question: "请选择目标集群", ts: "2026-12-29T10:05:00Z" }],
        },
      ],
      failedTasks: [
        {
          id: "task-fail-1",
          deviceId: "hash-mac",
          machineId: "m-1",
          status: "failed",
          error: "进程意外断开连接",
          payload: { conversation_id: CONV_A2, prompt: "修复 CI" },
          createdAt: "2026-12-29T09:00:00Z",
          finishedAt: "2026-12-29T09:30:00Z",
        },
      ],
      prWatches: [
        {
          id: "pr-urgent-1",
          deviceId: "hash-mac",
          repo: "org/memento",
          prNumber: 42,
          prUrl: "https://github.com/org/memento/pull/42",
          prTitle: "Add Attention Center API",
          headSha: "abc1234",
          conversationId: CONV_A1,
          status: "watching",
          lastCheckState: "failure",
          lastNotifiedMergeable: "MERGEABLE",
          hasUnreadAttention: true,
          attentionKind: "ci_failure",
          attentionSummary: "CI typecheck failed on packages/server",
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T10:15:00Z",
        },
        {
          id: "pr-warn-2",
          deviceId: "hash-linux",
          repo: "org/memento",
          prNumber: 43,
          prUrl: "https://github.com/org/memento/pull/43",
          prTitle: "Update docs",
          headSha: "def5678",
          conversationId: null,
          status: "watching",
          lastCheckState: "success",
          lastNotifiedMergeable: "MERGEABLE",
          hasUnreadAttention: true,
          attentionKind: "review_comment",
          attentionSummary: "收到新的 Review 评论",
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T10:00:00Z",
        },
        {
          // Non-watching PR -> must NOT appear
          id: "pr-closed",
          deviceId: "hash-mac",
          repo: "org/memento",
          prNumber: 99,
          prUrl: "https://github.com/org/memento/pull/99",
          status: "closed",
          lastCheckState: "failure",
          hasUnreadAttention: true,
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T10:25:00Z",
        },
      ],
      plans: [
        {
          id: "plan-failed-1",
          title: "多设备联调计划",
          goal: "完成端到端发布",
          status: "failed",
          sourceDeviceId: "hash-mac",
          error: "子任务步骤 3 失败",
          createdAt: "2026-12-28T08:00:00Z",
          updatedAt: "2026-12-29T09:45:00Z",
        },
        {
          id: "plan-paused-2",
          title: "夜间记忆巩固",
          goal: "整理长期记忆",
          status: "paused",
          sourceDeviceId: "hash-linux",
          planNote: "等待用户确认下一步",
          createdAt: "2026-12-28T08:00:00Z",
          updatedAt: "2026-12-29T11:00:00Z",
        },
        {
          // Completed plan -> must NOT appear
          id: "plan-done",
          title: "已完成计划",
          status: "completed",
          createdAt: "2026-12-28T08:00:00Z",
          updatedAt: "2026-12-29T11:30:00Z",
        },
      ],
    });

    // Exact counts across all 4 categories
    expect(feed.counts).toEqual({
      total: 8,
      waiting_input: 3,
      interrupted_task: 1,
      pr_attention: 2,
      plan_attention: 2,
    });

    // Strict ordering: urgent (newest first), then warn (newest first), then info (newest first)
    expect(feed.items.map((item) => [item.key, item.kind, item.severity])).toEqual([
      ["wait:task-wait-1:tool-1", "waiting_input", "urgent"],
      ["pr:pr-urgent-1:abc1234:ci_failure", "pr_attention", "urgent"],
      ["wait:task-wait-1:q-open", "waiting_input", "urgent"],
      ["wait:task-wait-2:0", "waiting_input", "urgent"],
      ["pr:pr-warn-2:def5678:review_comment", "pr_attention", "warn"],
      ["plan:plan-failed-1:failed", "plan_attention", "warn"],
      ["interrupted:task-fail-1", "interrupted_task", "warn"],
      ["plan:plan-paused-2:paused", "plan_attention", "info"],
    ]);

    // Check hrefs, device_name resolution, and PR/task metadata
    const byKey = new Map(feed.items.map((i) => [i.key, i]));
    expect(byKey.get("wait:task-wait-1:q-open")).toMatchObject({
      device_name: "MacBook Pro",
      conversation_id: CONV_A1,
      task_id: "task-wait-1",
      href: `/ask?conv=${CONV_A1}`,
    });
    expect(byKey.get("wait:task-wait-2:0")).toMatchObject({
      device_name: "Linux Workstation",
      conversation_id: null,
      task_id: "task-wait-2",
      href: "/tasks/task-wait-2",
    });
    expect(byKey.get("pr:pr-urgent-1:abc1234:ci_failure")).toMatchObject({
      pr_url: "https://github.com/org/memento/pull/42",
      conversation_id: CONV_A1,
      href: `/ask?conv=${CONV_A1}`,
    });
    expect(byKey.get("pr:pr-warn-2:def5678:review_comment")).toMatchObject({
      pr_url: "https://github.com/org/memento/pull/43",
      conversation_id: null,
      href: "https://github.com/org/memento/pull/43",
    });
    expect(byKey.get("plan:plan-paused-2:paused")).toMatchObject({
      href: "/plans/plan-paused-2",
      device_name: "Linux Workstation",
    });
  });

  it("excludes interrupted_task when a newer succeeded or running task exists for the same conversation_id", () => {
    const feed = assembleAttentionFeed({
      failedTasks: [
        // Superseded by newer succeeded task in CONV_A1 -> excluded
        {
          id: "fail-superseded-succeeded",
          status: "failed",
          error: "timeout",
          payload: { conversation_id: CONV_A1 },
          createdAt: "2026-12-29T10:00:00Z",
          finishedAt: "2026-12-29T10:05:00Z",
        },
        // Superseded by newer running task in CONV_A2 -> excluded
        {
          id: "fail-superseded-running",
          status: "failed",
          error: "disconnected",
          payload: { conversation_id: CONV_A2 },
          createdAt: "2026-12-29T10:00:00Z",
          finishedAt: "2026-12-29T10:05:00Z",
        },
        // Newer failure AFTER an earlier succeeded task in CONV_B1 -> MUST remain visible
        {
          id: "fail-after-old-success",
          status: "failed",
          error: "oom",
          payload: { conversation_id: CONV_B1 },
          createdAt: "2026-12-29T11:00:00Z",
          finishedAt: "2026-12-29T11:05:00Z",
        },
        // Standalone task with no conversation_id -> MUST remain visible
        {
          id: "fail-no-conv",
          status: "failed",
          error: "exit 1",
          payload: { command: "npm test" },
          createdAt: "2026-12-29T10:30:00Z",
          finishedAt: "2026-12-29T10:31:00Z",
        },
      ],
      recoveryTasks: [
        {
          id: "ok-new",
          status: "succeeded",
          payload: { conversation_id: CONV_A1 },
          createdAt: "2026-12-29T10:06:00Z",
          finishedAt: "2026-12-29T10:08:00Z",
        },
        {
          id: "ok-old",
          status: "succeeded",
          payload: { conversation_id: CONV_B1 },
          createdAt: "2026-12-29T09:00:00Z",
          finishedAt: "2026-12-29T09:05:00Z",
        },
      ],
      activeTasks: [
        {
          id: "run-retry",
          status: "running",
          payload: { conversation_id: CONV_A2 },
          createdAt: "2026-12-29T10:10:00Z",
          events: [],
        },
      ],
    });

    expect(feed.counts).toEqual({
      total: 2,
      waiting_input: 0,
      interrupted_task: 2,
      pr_attention: 0,
      plan_attention: 0,
    });
    expect(feed.items.map((i) => i.key)).toEqual([
      "interrupted:fail-after-old-success",
      "interrupted:fail-no-conv",
    ]);
  });

  it("suppresses dismissed items when dismissedAt >= updated_at and resurfaces them when updated_at is newer", () => {
    const baseInput = {
      prWatches: [
        {
          id: "pr-1",
          repo: "org/repo",
          prNumber: 7,
          prUrl: "https://github.com/org/repo/pull/7",
          headSha: "sha1",
          status: "watching",
          lastCheckState: "failure",
          lastNotifiedMergeable: "CONFLICTING",
          hasUnreadAttention: true,
          attentionKind: "merge_conflict",
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T10:00:00Z",
        },
      ],
      plans: [
        {
          id: "plan-1",
          title: "Plan One",
          status: "waiting_approval",
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T10:00:00Z",
        },
      ],
    };

    // Dismissed at exact same timestamp (and after) -> both suppressed
    const suppressed = assembleAttentionFeed({
      ...baseInput,
      dismissals: [
        { itemKey: "pr:pr-1:sha1:merge_conflict", dismissedAt: "2026-12-29 10:00:00+00" },
        { itemKey: "plan:plan-1:waiting_approval", dismissedAt: "2026-12-29T10:05:00Z" },
      ],
    });
    expect(suppressed.items).toEqual([]);
    expect(suppressed.counts.total).toBe(0);

    // Newer updated_at on pr-1 -> pr-1 resurfaces cleanly while plan-1 stays suppressed
    const resurfaced = assembleAttentionFeed({
      ...baseInput,
      prWatches: [
        {
          ...baseInput.prWatches[0]!,
          updatedAt: "2026-12-29T10:00:01Z",
        },
      ],
      dismissals: [
        { itemKey: "pr:pr-1:sha1:merge_conflict", dismissedAt: "2026-12-29 10:00:00+00" },
        { itemKey: "plan:plan-1:waiting_approval", dismissedAt: "2026-12-29T10:05:00Z" },
      ],
    });
    expect(resurfaced.items.map((i) => i.key)).toEqual(["pr:pr-1:sha1:merge_conflict"]);
    expect(resurfaced.counts).toEqual({
      total: 1,
      waiting_input: 0,
      interrupted_task: 0,
      pr_attention: 1,
      plan_attention: 0,
    });
  });

  it("caps feed at 50 items and keeps exact counts matching returned items", () => {
    const plans = Array.from({ length: 65 }, (_, idx) => ({
      id: `plan-${idx}`,
      title: `Plan ${idx}`,
      status: idx < 5 ? "failed" : "paused",
      createdAt: "2026-12-29T08:00:00Z",
      updatedAt: new Date(Date.UTC(2026, 11, 29, 9, 0, idx)).toISOString(),
    }));
    const feed = assembleAttentionFeed({ plans });
    expect(feed.items).toHaveLength(50);
    expect(feed.counts.total).toBe(50);
    expect(feed.counts.plan_attention).toBe(50);
    // All 5 failed (warn) plans must rank ahead of paused (info) plans
    expect(feed.items.slice(0, 5).every((i) => i.severity === "warn")).toBe(true);
    expect(feed.items.slice(5).every((i) => i.severity === "info")).toBe(true);
  });
});

describe("Attention Center HTTP routes & strict user_id isolation", () => {
  afterEach(() => {
    clearAuthUserCacheForTests();
    clearTokenVersionCacheForTests();
    resetServerDiagForTests();
    setServerDiagSink(null);
  });

  function buildSeededStore(): FakeStore {
    const now = Date.now();
    const isoAgo = (ms: number) => new Date(now - ms).toISOString();

    return {
      nowIso: () => new Date().toISOString(),
      users: [makeUser(USER_A_ID, "alice@example.com"), makeUser(USER_B_ID, "bob@example.com")],
      machines: [
        { id: "m-a", userId: USER_A_ID, name: "Alice-Mac", collectorTokenHash: "hash-a" },
        { id: "m-b", userId: USER_B_ID, name: "Bob-Linux", collectorTokenHash: "hash-b" },
      ],
      ask_conversations: [
        { id: CONV_A1, userId: USER_A_ID, title: "Alice 会话 1" },
        { id: CONV_A2, userId: USER_A_ID, title: "Alice 会话 2" },
        { id: CONV_B1, userId: USER_B_ID, title: "Bob 机密会话" },
      ],
      device_tasks: [
        {
          id: "task-a-wait",
          userId: USER_A_ID,
          deviceId: "hash-a",
          machineId: "m-a",
          action: "agent",
          payload: { conversation_id: CONV_A1, prompt: "处理构建" },
          status: "running",
          error: null,
          events: [
            { kind: "question", id: "qa1", status: "waiting", question: "是否继续部署？", ts: isoAgo(30_000) },
          ],
          createdAt: isoAgo(120_000),
          dispatchedAt: isoAgo(110_000),
          finishedAt: null,
        },
        {
          id: "task-a-fail",
          userId: USER_A_ID,
          deviceId: "hash-a",
          machineId: "m-a",
          action: "agent",
          payload: { conversation_id: CONV_A2, prompt: "跑单测" },
          status: "failed",
          error: "连接超时",
          events: [],
          createdAt: isoAgo(600_000),
          dispatchedAt: isoAgo(590_000),
          finishedAt: isoAgo(500_000),
        },
        {
          // Bob's tasks: MUST NEVER leak to Alice
          id: "task-b-wait",
          userId: USER_B_ID,
          deviceId: "hash-b",
          machineId: "m-b",
          action: "agent",
          payload: { conversation_id: CONV_B1, prompt: "Bob 秘密操作" },
          status: "running",
          error: null,
          events: [
            { kind: "tool", id: "tb1", status: "waiting_approval", name: "Bash", command: "cat /secret", ts: isoAgo(20_000) },
          ],
          createdAt: isoAgo(100_000),
          dispatchedAt: isoAgo(95_000),
          finishedAt: null,
        },
      ],
      pr_watches: [
        {
          id: "pr-a1",
          userId: USER_A_ID,
          deviceId: "hash-a",
          repo: "alice/repo",
          prNumber: 12,
          prUrl: "https://github.com/alice/repo/pull/12",
          prTitle: "Alice PR",
          headSha: "aaa111",
          conversationId: CONV_A1,
          status: "watching",
          lastCheckState: "failure",
          lastCheckSummary: "CI failed",
          lastNotifiedMergeable: "MERGEABLE",
          hasUnreadAttention: true,
          attentionKind: "ci_failure",
          attentionSummary: "Unit tests failed",
          lastCheckedAt: isoAgo(60_000),
          createdAt: isoAgo(3600_000),
          updatedAt: isoAgo(60_000),
        },
        {
          id: "pr-b1",
          userId: USER_B_ID,
          deviceId: "hash-b",
          repo: "bob/secret-repo",
          prNumber: 88,
          prUrl: "https://github.com/bob/secret-repo/pull/88",
          prTitle: "Bob Secret PR",
          headSha: "bbb222",
          conversationId: CONV_B1,
          status: "watching",
          lastCheckState: "failure",
          lastCheckSummary: "Secret CI failed",
          lastNotifiedMergeable: "CONFLICTING",
          hasUnreadAttention: true,
          attentionKind: "merge_conflict",
          attentionSummary: "Conflict in secret file",
          lastCheckedAt: isoAgo(50_000),
          createdAt: isoAgo(3600_000),
          updatedAt: isoAgo(50_000),
        },
      ],
      agent_plans: [
        {
          id: "plan-a1",
          userId: USER_A_ID,
          title: "Alice 协作计划",
          goal: "发布版本",
          status: "paused",
          sourceDeviceId: "hash-a",
          planNote: "等待确认",
          summary: null,
          error: null,
          finishedAt: null,
          createdAt: isoAgo(7200_000),
          updatedAt: isoAgo(300_000),
        },
        {
          id: "plan-b1",
          userId: USER_B_ID,
          title: "Bob 机密计划",
          goal: "机密重构",
          status: "failed",
          sourceDeviceId: "hash-b",
          planNote: null,
          summary: null,
          error: "Bob 失败",
          finishedAt: isoAgo(180_000),
          createdAt: isoAgo(7200_000),
          updatedAt: isoAgo(180_000),
        },
      ],
      attention_dismissals: [],
    };
  }

  it("enforces authentication and request body validation on all attention routes", async () => {
    const store = buildSeededStore();
    const { db } = makeStatefulAttentionDb(store);
    const settings = makeSettings();
    const app = createApp({ settings, db, redis: () => null });

    expect((await app.request("/api/inbox/attention")).status).toBe(401);
    expect(
      (
        await app.request("/api/inbox/attention/dismiss", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "plan:plan-a1:paused" }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request("/api/inbox/attention/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "plan:plan-a1:paused" }),
        })
      ).status,
    ).toBe(401);
    expect((await app.request("/api/inbox/attention/plan%3Aplan-a1%3Apaused/dismiss", { method: "POST" })).status).toBe(401);

    // Media-scoped token must be rejected
    const mediaTok = await createAccessToken(USER_A_ID, "member", SECRET, 60, "HS256", { scope: "media_ticket" });
    expect(
      (await app.request("/api/inbox/attention", { headers: { authorization: `Bearer ${mediaTok}` } })).status,
    ).toBe(401);

    // Validation errors for empty / overlong keys
    const tokA = await createAccessToken(USER_A_ID, "member", SECRET, 60);
    const authA = { authorization: `Bearer ${tokA}`, "content-type": "application/json" };

    expect(
      (await app.request("/api/inbox/attention/dismiss", { method: "POST", headers: authA, body: JSON.stringify({ key: "   " }) }))
        .status,
    ).toBe(422);
    expect(
      (
        await app.request("/api/inbox/attention/dismiss", {
          method: "POST",
          headers: authA,
          body: JSON.stringify({ key: "x".repeat(201) }),
        })
      ).status,
    ).toBe(422);
    expect(
      (await app.request("/api/inbox/attention/restore", { method: "POST", headers: authA, body: JSON.stringify({}) }))
        .status,
    ).toBe(422);
    expect(
      (
        await app.request(`/api/inbox/attention/${"y".repeat(201)}/dismiss`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokA}` },
        })
      ).status,
    ).toBe(400);
  });

  it("enforces strict user_id isolation and supports cross-device dismiss, restore, alias route, and newer-event resurfacing", async () => {
    const store = buildSeededStore();
    const { db, queries } = makeStatefulAttentionDb(store);
    const settings = makeSettings();
    const app = createApp({ settings, db, redis: () => null });

    const tokA = await createAccessToken(USER_A_ID, "member", SECRET, 60);
    const tokB = await createAccessToken(USER_B_ID, "member", SECRET, 60);
    const authA = { authorization: `Bearer ${tokA}`, "content-type": "application/json" };
    const authB = { authorization: `Bearer ${tokB}`, "content-type": "application/json" };

    // 1) User A only sees Alice's 4 items (never Bob's)
    const resA1 = await app.request("/api/inbox/attention", { headers: authA });
    expect(resA1.status).toBe(200);
    const feedA1 = (await resA1.json()) as AttentionFeedResponse;
    expect(feedA1.counts).toEqual({
      total: 4,
      waiting_input: 1,
      interrupted_task: 1,
      pr_attention: 1,
      plan_attention: 1,
    });
    expect(feedA1.items.map((i) => i.key)).toEqual([
      "wait:task-a-wait:qa1",
      "pr:pr-a1:aaa111:ci_failure",
      "interrupted:task-a-fail",
      "plan:plan-a1:paused",
    ]);
    expect(JSON.stringify(feedA1)).not.toContain("Bob");
    expect(JSON.stringify(feedA1)).not.toContain("task-b-wait");

    // Verify every single attention data query carried explicit user_id predicate for Alice
    const dataQueries = queries.filter((q) => q.table !== "users");
    expect(dataQueries.length).toBeGreaterThanOrEqual(6);
    for (const q of dataQueries) {
      expect(q.sqlText).toContain(`"user_id"`);
      expect(q.params).toContain(USER_A_ID);
      expect(q.params).not.toContain(USER_B_ID);
    }

    // 2) User B only sees Bob's 3 items (never Alice's)
    const resB1 = await app.request("/api/inbox/attention", { headers: authB });
    expect(resB1.status).toBe(200);
    const feedB1 = (await resB1.json()) as AttentionFeedResponse;
    expect(feedB1.counts).toEqual({
      total: 3,
      waiting_input: 1,
      interrupted_task: 0,
      pr_attention: 1,
      plan_attention: 1,
    });
    expect(feedB1.items.map((i) => i.key)).toEqual([
      "wait:task-b-wait:tb1",
      "pr:pr-b1:bbb222:merge_conflict",
      "plan:plan-b1:failed",
    ]);
    expect(JSON.stringify(feedB1)).not.toContain("Alice");

    // 3) User A dismisses an item via POST /api/inbox/attention/dismiss
    const dismissKey = "pr:pr-a1:aaa111:ci_failure";
    const dismissRes = await app.request("/api/inbox/attention/dismiss", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ key: dismissKey }),
    });
    expect(dismissRes.status).toBe(200);
    expect(await dismissRes.json()).toEqual({ ok: true, key: dismissKey });

    // Dismissed item disappears on subsequent GET for User A
    const feedA2 = (await (await app.request("/api/inbox/attention", { headers: authA })).json()) as AttentionFeedResponse;
    expect(feedA2.items.map((i) => i.key)).not.toContain(dismissKey);
    expect(feedA2.counts).toEqual({
      total: 3,
      waiting_input: 1,
      interrupted_task: 1,
      pr_attention: 0,
      plan_attention: 1,
    });

    // 4) User B trying to restore User A's dismissed key MUST NOT affect User A's dismissal
    const crossRestoreRes = await app.request("/api/inbox/attention/restore", {
      method: "POST",
      headers: authB,
      body: JSON.stringify({ key: dismissKey }),
    });
    expect(crossRestoreRes.status).toBe(200);
    const feedAAfterBobRestore = (await (await app.request("/api/inbox/attention", { headers: authA })).json()) as AttentionFeedResponse;
    expect(feedAAfterBobRestore.items.map((i) => i.key)).not.toContain(dismissKey);

    // 5) User A restoring their own dismissed key brings it back immediately
    const restoreResA = await app.request("/api/inbox/attention/restore", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ key: dismissKey }),
    });
    expect(restoreResA.status).toBe(200);
    expect(await restoreResA.json()).toEqual({ ok: true, key: dismissKey });
    const feedA3 = (await (await app.request("/api/inbox/attention", { headers: authA })).json()) as AttentionFeedResponse;
    expect(feedA3.items.map((i) => i.key)).toContain(dismissKey);

    // 6) Convenience alias POST /api/inbox/attention/:key/dismiss works with encoded colon keys
    const planKey = "plan:plan-a1:paused";
    const aliasRes = await app.request(`/api/inbox/attention/${encodeURIComponent(planKey)}/dismiss`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokA}` },
    });
    expect(aliasRes.status).toBe(200);
    expect(await aliasRes.json()).toEqual({ ok: true, key: planKey });
    const feedA4 = (await (await app.request("/api/inbox/attention", { headers: authA })).json()) as AttentionFeedResponse;
    expect(feedA4.items.map((i) => i.key)).not.toContain(planKey);

    // 7) If the dismissed plan updates later with a newer updatedAt, it automatically resurfaces
    store.agent_plans[0]!.updatedAt = new Date(Date.now() + 60_000).toISOString();
    const feedA5 = (await (await app.request("/api/inbox/attention", { headers: authA })).json()) as AttentionFeedResponse;
    expect(feedA5.items.map((i) => i.key)).toContain(planKey);
  });

  it("degrades gracefully when one sub-query fails instead of returning 500", async () => {
    setServerDiagSink(() => {});
    const store = buildSeededStore();
    store.throwOnTable = "pr_watches";
    const { db } = makeStatefulAttentionDb(store);

    const feed = await getUserAttentionFeed(db, USER_A_ID);
    expect(feed.counts).toEqual({
      total: 3,
      waiting_input: 1,
      interrupted_task: 1,
      pr_attention: 0,
      plan_attention: 1,
    });
    expect(feed.items.map((i) => i.key)).toEqual([
      "wait:task-a-wait:qa1",
      "interrupted:task-a-fail",
      "plan:plan-a1:paused",
    ]);
  });
});
