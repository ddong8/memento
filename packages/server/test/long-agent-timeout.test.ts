import { afterEach, describe, expect, it, vi } from "vitest";

import type { UserRow } from "../src/auth/current-user";
import type { Deps } from "../src/context";
import { askRuns } from "../src/services/ask-runs";
import * as askStore from "../src/services/ask-store";
import { directAgentStream } from "../src/services/ask-stream";
import { cluster } from "../src/services/cluster";
import { createTaskDeadline, MAX_AGENT_WALL_MS } from "../src/services/orchestrator";
import { overdueTaskReason, runCloseStaleTasks } from "../src/services/scheduler";
import { wsManager } from "../src/services/ws-manager";

const NOW = Date.UTC(2026, 11, 15, 0, 0, 0);

describe("long-running agent activity-based timeouts & stale reaper protection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("createTaskDeadline extends agent deadline on activity past 2h budget up to 24h wall cap, while shell stays fixed", () => {
    const start = NOW;
    const budgetMs = 7200_000; // 2h inactivity budget
    const dl = createTaskDeadline({ action: "agent", timeoutMs: budgetMs, startedAtMs: start, nowMs: start });

    // Simulate a 6-hour render with task_progress every 2 minutes: never expires at 2h or 3h
    for (let elapsed = 120_000; elapsed <= 6 * 3600_000; elapsed += 120_000) {
      const t = start + elapsed;
      expect(dl.expired(t)).toBe(false);
      dl.touch(t);
    }
    expect(dl.expired(start + 6 * 3600_000)).toBe(false);

    // Silence for 2h + 1ms after last touch at 6h -> expires as inactivity timeout (not wall cap)
    expect(dl.expired(start + 8 * 3600_000 + 1)).toBe(true);
    expect(dl.hitWallCap(start + 8 * 3600_000 + 1)).toBe(false);

    // Resumed run after handover keeps original startedAtMs and enforces 24h absolute wall cap
    const resumed = createTaskDeadline({
      action: "agent",
      timeoutMs: budgetMs,
      startedAtMs: start,
      nowMs: start + 23 * 3600_000,
    });
    resumed.touch(start + 23.5 * 3600_000);
    expect(resumed.idleDeadline).toBe(start + MAX_AGENT_WALL_MS);
    expect(resumed.expired(start + MAX_AGENT_WALL_MS)).toBe(true);
    expect(resumed.hitWallCap(start + MAX_AGENT_WALL_MS)).toBe(true);

    // Shell commands ignore touch() and always enforce fixed wall-clock timeout
    const shell = createTaskDeadline({ action: "shell", timeoutMs: 60_000, startedAtMs: start, nowMs: start });
    shell.touch(start + 50_000);
    expect(shell.expired(start + 60_000)).toBe(true);
    expect(shell.hitWallCap(start + 60_000)).toBe(false);
  });

  it("overdueTaskReason spares actively watched multi-hour tasks until 24h while still reaping unwatched stale tasks", () => {
    const mk = (ageMs: number, timeoutSeconds = 7200) => ({
      status: "running",
      createdAt: new Date(NOW - ageMs).toISOString(),
      dispatchedAt: new Date(NOW - ageMs).toISOString(),
      timeoutSeconds,
    });

    // Unwatched 4-hour task with 2h timeout -> reaped (preserves existing orphan cleanup)
    expect(overdueTaskReason(mk(4 * 3600_000), NOW)).toBeTruthy();
    expect(overdueTaskReason(mk(4 * 3600_000), NOW, { watched: false })).toBeTruthy();

    // Watched 4-hour and 12-hour tasks -> spared!
    expect(overdueTaskReason(mk(4 * 3600_000), NOW, { watched: true })).toBeNull();
    expect(overdueTaskReason(mk(12 * 3600_000), NOW, { watched: true })).toBeNull();

    // Watched task past 24h absolute ceiling -> closed cleanly
    expect(overdueTaskReason(mk(25 * 3600_000), NOW, { watched: true })).toContain("24 小时");
  });

  it("runCloseStaleTasks skips running tasks watched via wsManager and closes unwatched stale ones", async () => {
    const watchedId = "11111111-1111-4111-8111-111111111111";
    const orphanId = "22222222-2222-4222-8222-222222222222";
    const fourHoursAgo = new Date(Date.now() - 4 * 3600_000).toISOString();
    const openRows = [
      { id: watchedId, status: "running", createdAt: fourHoursAgo, dispatchedAt: fourHoursAgo, timeoutSeconds: 7200, error: null },
      { id: orphanId, status: "running", createdAt: fourHoursAgo, dispatchedAt: fourHoursAgo, timeoutSeconds: 7200, error: null },
    ];
    const updatedIds: string[] = [];
    const extractParamStrings = (node: unknown): string[] => {
      if (!node || typeof node !== "object") return [];
      const out: string[] = [];
      const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
      if (Array.isArray(chunks)) {
        for (const ch of chunks) {
          if (ch && typeof ch === "object" && "value" in ch && typeof (ch as { value?: unknown }).value === "string") {
            out.push((ch as { value: string }).value);
          } else {
            out.push(...extractParamStrings(ch));
          }
        }
      }
      return out;
    };
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => openRows,
        }),
      }),
      update: () => ({
        set: () => ({
          where: async (cond: unknown) => {
            const vals = extractParamStrings(cond);
            for (const v of vals) {
              if (v === watchedId || v === orphanId) updatedIds.push(v);
            }
            return [];
          },
        }),
      }),
    };

    await wsManager.subscribeTask(watchedId);
    try {
      const res = await runCloseStaleTasks({ db: fakeDb as never, settings: {} as never, redis: () => null });
      expect(res).toEqual({ open: 2, closed: 1 });
      expect(updatedIds).toEqual([orphanId]);
    } finally {
      await wsManager.unsubscribeTask(watchedId);
    }
  });

  it("directAgentStream survives past initial timeoutSeconds when task_progress/task_chunk keep arriving, and reports explicit timeout when silent", async () => {
    const user = { id: "user-long-1", username: "tester", role: "owner" } as unknown as UserRow;

    const makeDeps = (taskId: string) => {
      const taskRows = [{ id: taskId, userId: user.id, status: "running", finishedAt: null }];
      const fakeDb = {
        select: () => ({
          from: (table: unknown) => {
            const rows = table && typeof table === "object" && "finishedAt" in table ? taskRows : [];
            const query = Object.assign(Promise.resolve(rows), {
              limit: async () => rows,
            });
            return {
              where: () => query,
              limit: async () => rows,
            };
          },
        }),
      };
      return {
        db: fakeDb as unknown as Deps["db"],
        settings: { remoteExec: true } as unknown as Deps["settings"],
        redis: () => null,
      } as unknown as Deps;
    };

    const appendSpy = vi.spyOn(askStore, "appendConversationTurns").mockResolvedValue({
      assistantCreatedAt: new Date().toISOString(),
    } as never);
    vi.spyOn(askStore, "reconcileSession").mockResolvedValue(undefined as never);

    // Case 1: Active task runs 420ms with a 180ms inactivity budget because task_progress/chunk refresh deadline
    const activeTaskId = "33333333-3333-4333-8333-333333333333";
    const activeFrames: string[] = [];
    const activeRun = (async () => {
      for await (const frame of directAgentStream(makeDeps(activeTaskId), user, {
        convId: "conv-active",
        question: "长时渲染三集视频",
        device: "mac-mini",
        executionMode: "antigravity",
        timeoutSeconds: 0.18,
        resume: true,
        checkpoint: { task_id: activeTaskId, started_at: Date.now() / 1000 },
      })) {
        activeFrames.push(frame);
      }
    })();

    // Feed heartbeats past the 180ms wall-clock mark (at 60ms, 150ms, 240ms, 330ms), then finish at 410ms
    await new Promise((r) => setTimeout(r, 60));
    wsManager.pushProgress(activeTaskId, "后台任务运行中（当前 1 个），等待结果后自动继续");
    await new Promise((r) => setTimeout(r, 90));
    wsManager.pushChunk(activeTaskId, "stdout", "第 1 集渲染完成\n");
    await new Promise((r) => setTimeout(r, 90));
    wsManager.pushEvent(activeTaskId, { kind: "background", tasks: [{ id: "bg-1", description: "Colab A100" }] });
    await new Promise((r) => setTimeout(r, 90));
    wsManager.pushProgress(activeTaskId, "running");
    await new Promise((r) => setTimeout(r, 80));
    wsManager.pushFinished(activeTaskId, { status: "succeeded", exit_code: 0, stdout: "三集全部渲染完成" });
    await activeRun;

    const activeOutput = activeFrames.join("");
    expect(activeOutput).toContain("三集全部渲染完成");
    expect(activeOutput).toContain('"status":"succeeded"');
    expect(activeOutput).not.toContain('"status":"timeout"');

    // Case 2: Genuinely silent task past inactivity budget reports explicit timeout (never silent "succeeded")
    const silentTaskId = "44444444-4444-4444-8444-444444444444";
    const silentFrames: string[] = [];
    appendSpy.mockClear();
    const silentRun = (async () => {
      for await (const frame of directAgentStream(makeDeps(silentTaskId), user, {
        convId: "conv-silent",
        question: "静默卡死测试",
        device: "mac-mini",
        executionMode: "antigravity",
        timeoutSeconds: 0.12,
        resume: true,
        checkpoint: { task_id: silentTaskId, started_at: Date.now() / 1000 },
      })) {
        silentFrames.push(frame);
      }
    })();

    await new Promise((r) => setTimeout(r, 30));
    wsManager.pushChunk(silentTaskId, "stdout", "已执行前半段内容");
    // Then complete silence -> should time out cleanly after ~120ms from last chunk
    await silentRun;

    const silentOutput = silentFrames.join("");
    expect(silentOutput).toContain('"status":"timeout"');
    expect(silentOutput).toContain("未收到设备任何新进展");
    expect(silentOutput).toContain("已执行前半段内容");
    const savedCall = appendSpy.mock.calls[0]?.[2]?.toolCalls?.[0] as { status?: string; result?: { status?: string } } | undefined;
    expect(savedCall?.status).toBe("timeout");
    expect(savedCall?.result?.status).toBe("timeout");

    // Case 3: Resuming a task that already finished during handover returns its finished result even with old started_at
    const finishedTaskId = "55555555-5555-4555-8555-555555555555";
    const finishedDeps = {
      db: {
        select: () => ({
          from: (table: unknown) => {
            const rows =
              table && typeof table === "object" && "finishedAt" in table
                ? [
                    {
                      id: finishedTaskId,
                      userId: user.id,
                      status: "succeeded",
                      exitCode: 0,
                      stdout: "全部通过",
                      stderr: "",
                      error: null,
                      sessionId: null,
                      alerts: [],
                      events: [],
                      finishedAt: new Date().toISOString(),
                    },
                  ]
                : [];
            const query = Object.assign(Promise.resolve(rows), { limit: async () => rows });
            return { where: () => query, limit: async () => rows };
          },
        }),
      } as unknown as Deps["db"],
      settings: { remoteExec: true } as unknown as Deps["settings"],
      redis: () => null,
    } as unknown as Deps;

    const finishedFrames: string[] = [];
    for await (const frame of directAgentStream(finishedDeps, user, {
      convId: "conv-finished-handover",
      question: "跑测试",
      device: "mac-mini",
      executionMode: "claude",
      resume: true,
      checkpoint: { task_id: finishedTaskId, started_at: 1000 },
    })) {
      finishedFrames.push(frame);
    }
    const finishedOutput = finishedFrames.join("");
    expect(finishedOutput).toContain('"status":"succeeded"');
    expect(finishedOutput).toContain("全部通过");
    expect(finishedOutput).not.toContain('"status":"timeout"');
  });

  it("overdueTaskReason & runCloseStaleTasks protect unwatched multi-hour agent tasks with live device activity, active conversation runs, handover claims, or Redis outage", async () => {
    const mk = (ageMs: number, timeoutSeconds = 7200, action = "agent") => ({
      action,
      status: "running",
      createdAt: new Date(NOW - ageMs).toISOString(),
      dispatchedAt: new Date(NOW - ageMs).toISOString(),
      timeoutSeconds,
    });

    // 1) Unwatched 4-hour agent task with fresh device activity (1 minute ago) -> SPARED!
    expect(overdueTaskReason(mk(4 * 3600_000), NOW, { watched: false, lastActivityMs: NOW - 60_000 })).toBeNull();
    // 2) Unwatched 4-hour agent task whose conversation still holds an active/handing-over run claim -> SPARED!
    expect(overdueTaskReason(mk(4 * 3600_000), NOW, { watched: false, activeRun: true })).toBeNull();
    // 3) Unwatched 10-hour agent task with last activity 3.5 hours ago (> 2h + 1h silence) -> REAPED!
    expect(overdueTaskReason(mk(10 * 3600_000), NOW, { watched: false, lastActivityMs: NOW - 3.5 * 3600_000 })).toContain("超过超时时间");
    // 4) Unwatched 25-hour agent task even with fresh activity -> hits 24h ceiling cleanly!
    expect(overdueTaskReason(mk(25 * 3600_000), NOW, { watched: false, lastActivityMs: NOW - 60_000 })).toContain("24 小时");
    // 5) Shell task ignores lastActivityMs and keeps strict wall-clock reaping!
    expect(overdueTaskReason(mk(4 * 3600_000, 600, "shell"), NOW, { watched: false, lastActivityMs: NOW - 10_000 })).toBeTruthy();

    // 6) unsubscribeTask({ keepClusterClaim: true }) preserves cluster claim during rolling handover
    const handoverTaskId = "66666666-6666-4666-8666-666666666666";
    const disownSpy = vi.spyOn(cluster, "disown").mockResolvedValue();
    const forgetSpy = vi.spyOn(cluster, "forget").mockImplementation(() => {});
    await wsManager.subscribeTask(handoverTaskId);
    await wsManager.unsubscribeTask(handoverTaskId, { keepClusterClaim: true });
    expect(forgetSpy).toHaveBeenCalledWith(`taskwait:${handoverTaskId}`);
    expect(disownSpy).not.toHaveBeenCalled();

    // 7) runCloseStaleTasks spares an unwatched 4h agent task that has recent touchTaskActivity,
    //    and fails safe (skips reaping running tasks) when Redis is configured but temporarily unavailable.
    const activeByHeartbeatId = "77777777-7777-4777-8777-777777777777";
    const deadTaskId = "88888888-8888-4888-8888-888888888888";
    const fourHoursAgo = new Date(Date.now() - 4 * 3600_000).toISOString();
    const openRows = [
      { id: activeByHeartbeatId, action: "agent", status: "running", createdAt: fourHoursAgo, dispatchedAt: fourHoursAgo, timeoutSeconds: 7200, error: null, payload: {} },
      { id: deadTaskId, action: "agent", status: "running", createdAt: fourHoursAgo, dispatchedAt: fourHoursAgo, timeoutSeconds: 7200, error: null, payload: {} },
    ];
    const updatedIds: string[] = [];
    const extractIds = (node: unknown): string[] => {
      if (!node || typeof node !== "object") return [];
      const out: string[] = [];
      const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
      if (Array.isArray(chunks)) {
        for (const ch of chunks) {
          if (ch && typeof ch === "object" && "value" in ch && typeof (ch as { value?: unknown }).value === "string") {
            out.push((ch as { value: string }).value);
          } else {
            out.push(...extractIds(ch));
          }
        }
      }
      return out;
    };
    const fakeDb = {
      select: () => ({ from: () => ({ where: async () => openRows }) }),
      update: () => ({
        set: () => ({
          where: async (cond: unknown) => {
            for (const v of extractIds(cond)) {
              if (v === activeByHeartbeatId || v === deadTaskId) updatedIds.push(v);
            }
            return [];
          },
        }),
      }),
    };

    wsManager.touchTaskActivity(activeByHeartbeatId, Date.now());
    try {
      // Cluster Redis started (`configured === true`) + temporarily unavailable -> fail-safe skip ALL running tasks
      const prevAvail = cluster.available;
      const cfgSpy = vi.spyOn(cluster, "configured", "get").mockReturnValue(true);
      cluster.available = false;
      try {
        const skipped = await runCloseStaleTasks({
          db: fakeDb as never,
          settings: { redisUrl: "redis://127.0.0.1:6379" } as never,
          redis: () => null,
        });
        expect(skipped).toEqual({ open: 2, closed: 0 });
        expect(updatedIds).toEqual([]);
      } finally {
        cfgSpy.mockRestore();
        cluster.available = prevAvail;
      }

      // Single-process / healthy mode -> spares activeByHeartbeatId (live touchTaskActivity), reaps only deadTaskId
      const res = await runCloseStaleTasks({ db: fakeDb as never, settings: {} as never, redis: () => null });
      expect(res).toEqual({ open: 2, closed: 1 });
      expect(updatedIds).toEqual([deadTaskId]);
    } finally {
      wsManager.clearTaskActivity(activeByHeartbeatId);
    }
    expect(typeof askRuns.isDraining).toBe("function");
  });
});
