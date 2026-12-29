import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_QUIT_TASK_QUERY_TIMEOUT_MS,
  DesktopQuitGuard,
  parseDaemonStatusTaskCount,
  type QuitGuardDialogOptions,
  type RunningTasksProbeResult,
} from "../src/quit-guard";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("DesktopQuitGuard", () => {
  it("0 running tasks: prevents default synchronously, queries tasks, then proceeds to quit with zero dialog shown", async () => {
    let quitting = false;
    const queryDeferred = createDeferred<RunningTasksProbeResult>();
    const queryRunningAgentTasks = vi.fn(() => queryDeferred.promise);
    const showMessageBox = vi.fn(async (_opts: QuitGuardDialogOptions) => ({ response: 0 }));
    const proceedQuit = vi.fn(() => {
      quitting = true;
    });

    const guard = new DesktopQuitGuard({
      isQuitting: () => quitting,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    const preventDefault = vi.fn();
    expect(guard.handleBeforeQuit(preventDefault)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(guard.isPending).toBe(true);
    expect(proceedQuit).not.toHaveBeenCalled();

    queryDeferred.resolve({ status: "ok", count: 0 });
    await flushMicrotasks();

    expect(queryRunningAgentTasks).toHaveBeenCalledTimes(1);
    expect(queryRunningAgentTasks).toHaveBeenCalledWith(DEFAULT_QUIT_TASK_QUERY_TIMEOUT_MS);
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(proceedQuit).toHaveBeenCalledTimes(1);
    expect(guard.isConfirmed).toBe(true);
    expect(guard.isPending).toBe(false);

    // Re-entrant before-quit emitted by proceedQuit -> app.quit() passes right through
    const secondPrevent = vi.fn();
    expect(guard.handleBeforeQuit(secondPrevent)).toBe(false);
    expect(secondPrevent).not.toHaveBeenCalled();
  });

  it("2 running tasks + user clicks cancel: keeps app open, does not call proceedQuit, and subsequent quit re-checks cleanly", async () => {
    let taskCount = 2;
    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => ({
      status: "ok",
      count: taskCount,
    }));
    const showMessageBox = vi.fn(async (_opts: QuitGuardDialogOptions) => ({ response: 0 }));
    const proceedQuit = vi.fn();

    const guard = new DesktopQuitGuard({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    // First quit attempt: 2 tasks running, user chooses "暂不退出（继续运行）" (index 0)
    const prevent1 = vi.fn();
    expect(guard.handleBeforeQuit(prevent1)).toBe(true);
    expect(prevent1).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(showMessageBox).toHaveBeenCalledWith({
      type: "warning",
      buttons: ["暂不退出（继续运行）", "仍要退出"],
      defaultId: 0,
      cancelId: 0,
      message: "当前有 2 个智能体任务正在运行",
      detail:
        "现在退出 Memento 会终止当前设备正在执行的后台任务。建议等任务完成后再退出；如确需退出，未送达的已完成结果会保留在本机待下次启动补传。",
    });
    expect(proceedQuit).not.toHaveBeenCalled();
    expect(guard.isConfirmed).toBe(false);
    expect(guard.isPending).toBe(false);

    // Subsequent quit attempt after tasks finish: re-checks freshly and proceeds with no dialog
    taskCount = 0;
    const prevent2 = vi.fn();
    expect(guard.handleBeforeQuit(prevent2)).toBe(true);
    expect(prevent2).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    expect(queryRunningAgentTasks).toHaveBeenCalledTimes(2);
    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(proceedQuit).toHaveBeenCalledTimes(1);
  });

  it("2 running tasks + user clicks '仍要退出': calls proceedQuit and re-entrant before-quit lets quit proceed without prompting again", async () => {
    let quitting = false;
    let reentrantResult: boolean | undefined;
    const reentrantPrevent = vi.fn();

    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => ({
      status: "ok",
      count: 2,
    }));
    const showMessageBox = vi.fn(async (_opts: QuitGuardDialogOptions) => ({ response: 1 }));
    const proceedQuit = vi.fn(() => {
      quitting = true;
      // Simulate Electron's synchronous before-quit emitted inside app.quit()
      reentrantResult = guard.handleBeforeQuit(reentrantPrevent);
    });

    const guard = new DesktopQuitGuard({
      isQuitting: () => quitting,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    const prevent1 = vi.fn();
    expect(guard.handleBeforeQuit(prevent1)).toBe(true);
    expect(prevent1).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(proceedQuit).toHaveBeenCalledTimes(1);
    expect(reentrantResult).toBe(false);
    expect(reentrantPrevent).not.toHaveBeenCalled();
    expect(queryRunningAgentTasks).toHaveBeenCalledTimes(1);
  });

  it("query throws error: shows explicit '无法确认后台智能体任务状态' dialog and never silently quits", async () => {
    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => {
      throw new Error("ECONNREFUSED");
    });
    const showMessageBox = vi
      .fn<(opts: QuitGuardDialogOptions) => Promise<{ response: number }>>()
      .mockResolvedValueOnce({ response: 0 })
      .mockResolvedValueOnce({ response: 1 });
    const proceedQuit = vi.fn();
    const onDiagnostic = vi.fn();

    const guard = new DesktopQuitGuard({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
      onDiagnostic,
    });

    // First attempt: error -> user clicks "暂不退出" (0) -> stays open
    const prevent1 = vi.fn();
    expect(guard.handleBeforeQuit(prevent1)).toBe(true);
    await flushMicrotasks();

    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(showMessageBox).toHaveBeenNthCalledWith(1, {
      type: "warning",
      buttons: ["暂不退出", "仍要退出"],
      defaultId: 0,
      cancelId: 0,
      message: "无法确认后台智能体任务状态",
      detail: "暂时无法读取当前是否有正在运行的智能体任务。为避免误中断长任务，请确认是否仍要退出 Memento。",
    });
    expect(proceedQuit).not.toHaveBeenCalled();
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));

    // Second attempt: error -> user clicks "仍要退出" (1) -> proceeds to quit
    const prevent2 = vi.fn();
    expect(guard.handleBeforeQuit(prevent2)).toBe(true);
    await flushMicrotasks();

    expect(showMessageBox).toHaveBeenCalledTimes(2);
    expect(proceedQuit).toHaveBeenCalledTimes(1);
  });

  it("query times out: shows explicit '无法确认后台智能体任务状态' dialog and never silently quits", async () => {
    vi.useFakeTimers();
    try {
      const neverResolving = new Promise<RunningTasksProbeResult>(() => {});
      const queryRunningAgentTasks = vi.fn(() => neverResolving);
      const showMessageBox = vi.fn(async (_opts: QuitGuardDialogOptions) => ({ response: 0 }));
      const proceedQuit = vi.fn();
      const onDiagnostic = vi.fn();

      const guard = new DesktopQuitGuard({
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isDaemonActive: () => true,
        queryRunningAgentTasks,
        showMessageBox,
        proceedQuit,
        queryTimeoutMs: 120,
        onDiagnostic,
      });

      const preventDefault = vi.fn();
      expect(guard.handleBeforeQuit(preventDefault)).toBe(true);
      expect(preventDefault).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(119);
      expect(showMessageBox).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2);
      await flushMicrotasks();

      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(showMessageBox).toHaveBeenCalledWith({
        type: "warning",
        buttons: ["暂不退出", "仍要退出"],
        defaultId: 0,
        cancelId: 0,
        message: "无法确认后台智能体任务状态",
        detail: "暂时无法读取当前是否有正在运行的智能体任务。为避免误中断长任务，请确认是否仍要退出 Memento。",
      });
      expect(proceedQuit).not.toHaveBeenCalled();
      expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("timeout_after_120ms"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("daemon not running, already quitting, or switching server: allows quit immediately without prompting", () => {
    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => ({ status: "ok", count: 3 }));
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const proceedQuit = vi.fn();

    const makeGuard = (flags: { quitting?: boolean; switching?: boolean; daemonActive?: boolean }) =>
      new DesktopQuitGuard({
        isQuitting: () => Boolean(flags.quitting),
        isSwitchingServer: () => Boolean(flags.switching),
        isDaemonActive: () => flags.daemonActive ?? true,
        queryRunningAgentTasks,
        showMessageBox,
        proceedQuit,
      });

    for (const flags of [
      { daemonActive: false },
      { quitting: true, daemonActive: true },
      { switching: true, daemonActive: true },
    ]) {
      const preventDefault = vi.fn();
      const guard = makeGuard(flags);
      expect(guard.handleBeforeQuit(preventDefault)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
    }

    expect(queryRunningAgentTasks).not.toHaveBeenCalled();
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(proceedQuit).not.toHaveBeenCalled();
  });

  it("concurrent before-quit events during pending probe and prompt are deduplicated into a single query and dialog", async () => {
    const queryDeferred = createDeferred<RunningTasksProbeResult>();
    const dialogDeferred = createDeferred<{ response: number }>();
    const queryRunningAgentTasks = vi.fn(() => queryDeferred.promise);
    const showMessageBox = vi.fn(() => dialogDeferred.promise);
    const proceedQuit = vi.fn();

    const guard = new DesktopQuitGuard({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    // Event 1 starts probe; Event 2 arrives while probe is still pending
    const prevent1 = vi.fn();
    const prevent2 = vi.fn();
    expect(guard.handleBeforeQuit(prevent1)).toBe(true);
    expect(guard.handleBeforeQuit(prevent2)).toBe(true);
    expect(prevent1).toHaveBeenCalledTimes(1);
    expect(prevent2).toHaveBeenCalledTimes(1);
    expect(queryRunningAgentTasks).toHaveBeenCalledTimes(1);

    // Resolve probe -> opens dialog; Event 3 arrives while dialog is open
    queryDeferred.resolve({ status: "ok", count: 1 });
    await flushMicrotasks();
    expect(showMessageBox).toHaveBeenCalledTimes(1);

    const prevent3 = vi.fn();
    expect(guard.handleBeforeQuit(prevent3)).toBe(true);
    expect(prevent3).toHaveBeenCalledTimes(1);
    expect(queryRunningAgentTasks).toHaveBeenCalledTimes(1);
    expect(showMessageBox).toHaveBeenCalledTimes(1);

    // Resolve dialog with confirm -> single proceedQuit
    dialogDeferred.resolve({ response: 1 });
    await flushMicrotasks();
    expect(proceedQuit).toHaveBeenCalledTimes(1);
  });

  it("reset() clears confirmed/pending state and invalidates any stale in-flight prompt", async () => {
    const dialogDeferred = createDeferred<{ response: number }>();
    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => ({ status: "ok", count: 1 }));
    const showMessageBox = vi.fn(() => dialogDeferred.promise);
    const proceedQuit = vi.fn();

    const guard = new DesktopQuitGuard({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    expect(guard.handleBeforeQuit(vi.fn())).toBe(true);
    await flushMicrotasks();
    expect(guard.isPending).toBe(true);

    guard.reset();
    expect(guard.isPending).toBe(false);
    expect(guard.isConfirmed).toBe(false);

    // Resolving the stale dialog after reset must NOT trigger quit
    dialogDeferred.resolve({ response: 1 });
    await flushMicrotasks();
    expect(proceedQuit).not.toHaveBeenCalled();
    expect(guard.isConfirmed).toBe(false);
  });

  it("dialog rejection fails safe (keeps app open and allows subsequent quit attempts)", async () => {
    const queryRunningAgentTasks = vi.fn(async (): Promise<RunningTasksProbeResult> => ({ status: "ok", count: 1 }));
    const showMessageBox = vi
      .fn<(opts: QuitGuardDialogOptions) => Promise<{ response: number }>>()
      .mockRejectedValueOnce(new Error("dialog failed"))
      .mockResolvedValueOnce({ response: 1 });
    const proceedQuit = vi.fn();

    const guard = new DesktopQuitGuard({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isDaemonActive: () => true,
      queryRunningAgentTasks,
      showMessageBox,
      proceedQuit,
    });

    expect(guard.handleBeforeQuit(vi.fn())).toBe(true);
    await flushMicrotasks();
    expect(proceedQuit).not.toHaveBeenCalled();
    expect(guard.isPending).toBe(false);

    expect(guard.handleBeforeQuit(vi.fn())).toBe(true);
    await flushMicrotasks();
    expect(proceedQuit).toHaveBeenCalledTimes(1);
  });

  it("parseDaemonStatusTaskCount distinguishes confirmed counts from missing or malformed payloads", () => {
    expect(parseDaemonStatusTaskCount({ runningTasks: [] })).toEqual({ status: "ok", count: 0 });
    expect(parseDaemonStatusTaskCount({ runningTasks: ["t1", "t2"] })).toEqual({ status: "ok", count: 2 });
    expect(parseDaemonStatusTaskCount({ runningTasks: 3.9 })).toEqual({ status: "ok", count: 3 });
    expect(parseDaemonStatusTaskCount({ activeTasks: ["t1"] })).toEqual({ status: "ok", count: 1 });
    expect(parseDaemonStatusTaskCount({ active_tasks: 4 })).toEqual({ status: "ok", count: 4 });
    expect(parseDaemonStatusTaskCount(null)).toEqual({ status: "unknown", reason: "invalid_status_payload" });
    expect(parseDaemonStatusTaskCount({})).toEqual({ status: "unknown", reason: "missing_task_count_field" });
    expect(parseDaemonStatusTaskCount({ runningTasks: -1 })).toEqual({ status: "unknown", reason: "missing_task_count_field" });
  });

  it("main.ts wires quitGuard.handleBeforeQuit on before-quit after updateController and before setting quitting = true", () => {
    const mainSrc = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    const beforeQuitBlock = mainSrc.match(/app\.on\("before-quit",\s*\(event\)\s*=>\s*\{[\s\S]*?\n\s*\}\);/)?.[0] ?? "";
    expect(beforeQuitBlock).toBeTruthy();

    const updaterIdx = beforeQuitBlock.indexOf("updateController?.handleBeforeQuit(() => event.preventDefault())");
    const guardIdx = beforeQuitBlock.indexOf("quitGuard.handleBeforeQuit(() => event.preventDefault())");
    const quittingIdx = beforeQuitBlock.indexOf("quitting = true;");

    expect(updaterIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(updaterIdx);
    expect(quittingIdx).toBeGreaterThan(guardIdx);
    expect(mainSrc).toContain("new DesktopQuitGuard(");
    expect(mainSrc).toContain("parseDaemonStatusTaskCount");
  });
});
