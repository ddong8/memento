export const DEFAULT_QUIT_TASK_QUERY_TIMEOUT_MS = 1_500;

export type RunningTasksProbeResult =
  | { status: "ok"; count: number }
  | { status: "unknown"; reason: string };

export interface QuitGuardDialogOptions {
  type?: "none" | "info" | "error" | "question" | "warning";
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
  message: string;
  detail?: string;
}

export interface DesktopQuitGuardDeps {
  isQuitting: () => boolean;
  isSwitchingServer: () => boolean;
  isDaemonActive: () => boolean;
  queryRunningAgentTasks: (timeoutMs: number) => Promise<RunningTasksProbeResult>;
  showMessageBox: (options: QuitGuardDialogOptions) => Promise<{ response: number }>;
  proceedQuit: () => void;
  queryTimeoutMs?: number;
  onDiagnostic?: (line: string) => void;
}

/**
 * Parse a daemon `/status` payload into a strict probe result.
 * Distinguishes a confirmed 0-task response from a missing or malformed payload so
 * quit-time protection never silently assumes zero running tasks on bad data.
 */
export function parseDaemonStatusTaskCount(status: unknown): RunningTasksProbeResult {
  if (!status || typeof status !== "object") {
    return { status: "unknown", reason: "invalid_status_payload" };
  }
  const rec = status as { runningTasks?: unknown; activeTasks?: unknown; active_tasks?: unknown };
  if (Array.isArray(rec.runningTasks)) {
    return { status: "ok", count: rec.runningTasks.length };
  }
  if (typeof rec.runningTasks === "number" && Number.isFinite(rec.runningTasks) && rec.runningTasks >= 0) {
    return { status: "ok", count: Math.floor(rec.runningTasks) };
  }
  if (Array.isArray(rec.activeTasks)) {
    return { status: "ok", count: rec.activeTasks.length };
  }
  if (typeof rec.activeTasks === "number" && Number.isFinite(rec.activeTasks) && rec.activeTasks >= 0) {
    return { status: "ok", count: Math.floor(rec.activeTasks) };
  }
  if (typeof rec.active_tasks === "number" && Number.isFinite(rec.active_tasks) && rec.active_tasks >= 0) {
    return { status: "ok", count: Math.floor(rec.active_tasks) };
  }
  return { status: "unknown", reason: "missing_task_count_field" };
}

/**
 * Guards Electron `before-quit` when no pending update prompt takes over.
 * Synchronously defers quit while querying the managed background daemon for running
 * agent tasks, and requires explicit user confirmation whenever tasks are active or
 * daemon task status cannot be verified.
 */
export class DesktopQuitGuard {
  private confirmedQuit = false;
  private checkingOrPrompting = false;
  private generation = 0;
  private readonly queryTimeoutMs: number;

  constructor(private readonly deps: DesktopQuitGuardDeps) {
    const rawTimeout = deps.queryTimeoutMs;
    this.queryTimeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_QUIT_TASK_QUERY_TIMEOUT_MS;
  }

  get isConfirmed(): boolean {
    return this.confirmedQuit;
  }

  get isPending(): boolean {
    return this.checkingOrPrompting;
  }

  /** Reset guard state and invalidate any in-flight check or prompt. */
  reset(): void {
    this.generation += 1;
    this.confirmedQuit = false;
    this.checkingOrPrompting = false;
  }

  /**
   * Called synchronously from Electron's `before-quit` handler.
   * Returns `true` when quit was intercepted for async task check / user confirmation,
   * or `false` when quit may proceed immediately.
   */
  handleBeforeQuit(preventDefault: () => void): boolean {
    if (
      this.confirmedQuit ||
      this.deps.isQuitting() ||
      this.deps.isSwitchingServer() ||
      !this.deps.isDaemonActive()
    ) {
      return false;
    }

    preventDefault();
    if (this.checkingOrPrompting) {
      return true;
    }

    this.checkingOrPrompting = true;
    const gen = ++this.generation;
    void this.runQuitCheck(gen);
    return true;
  }

  private async probeRunningTasks(): Promise<RunningTasksProbeResult> {
    const timeoutMs = this.queryTimeoutMs;
    let rawQuery: Promise<RunningTasksProbeResult>;
    try {
      rawQuery = Promise.resolve(this.deps.queryRunningAgentTasks(timeoutMs));
    } catch (err) {
      return {
        status: "unknown",
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race<RunningTasksProbeResult>([
        rawQuery
          .then((res): RunningTasksProbeResult => {
            if (res && res.status === "ok" && typeof res.count === "number" && Number.isFinite(res.count) && res.count >= 0) {
              return { status: "ok", count: Math.floor(res.count) };
            }
            if (res && res.status === "unknown") {
              return { status: "unknown", reason: res.reason || "unknown" };
            }
            return { status: "unknown", reason: "invalid_probe_result" };
          })
          .catch((err: unknown): RunningTasksProbeResult => ({
            status: "unknown",
            reason: err instanceof Error ? err.message : String(err),
          })),
        new Promise<RunningTasksProbeResult>((resolve) => {
          timer = setTimeout(() => {
            resolve({ status: "unknown", reason: `timeout_after_${timeoutMs}ms` });
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async runQuitCheck(gen: number): Promise<void> {
    try {
      const probe = await this.probeRunningTasks();
      if (gen !== this.generation || this.confirmedQuit || this.deps.isQuitting() || this.deps.isSwitchingServer()) {
        return;
      }

      if (probe.status === "ok" && probe.count === 0) {
        this.confirmedQuit = true;
        this.deps.proceedQuit();
        return;
      }

      const dialogOptions: QuitGuardDialogOptions =
        probe.status === "ok"
          ? {
              type: "warning",
              buttons: ["暂不退出（继续运行）", "仍要退出"],
              defaultId: 0,
              cancelId: 0,
              message: `当前有 ${probe.count} 个智能体任务正在运行`,
              detail:
                "现在退出 Memento 会终止当前设备正在执行的后台任务。建议等任务完成后再退出；如确需退出，未送达的已完成结果会保留在本机待下次启动补传。",
            }
          : {
              type: "warning",
              buttons: ["暂不退出", "仍要退出"],
              defaultId: 0,
              cancelId: 0,
              message: "无法确认后台智能体任务状态",
              detail: "暂时无法读取当前是否有正在运行的智能体任务。为避免误中断长任务，请确认是否仍要退出 Memento。",
            };

      if (probe.status === "unknown") {
        this.deps.onDiagnostic?.(`quit-guard: failed to confirm running agent tasks (${probe.reason}); prompting user`);
      }

      let response = 0;
      try {
        const res = await this.deps.showMessageBox(dialogOptions);
        response = res.response;
      } catch (err) {
        this.deps.onDiagnostic?.(
          `quit-guard: confirmation dialog failed (${err instanceof Error ? err.message : String(err)}); keeping app open`,
        );
        return;
      }

      if (gen !== this.generation || this.confirmedQuit || this.deps.isQuitting() || this.deps.isSwitchingServer()) {
        return;
      }

      if (response === 1) {
        this.confirmedQuit = true;
        this.deps.proceedQuit();
      }
    } finally {
      if (gen === this.generation) {
        this.checkingOrPrompting = false;
      }
    }
  }
}
