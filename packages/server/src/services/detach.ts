// Abort reason for "stop following, keep the work going" (Python's ask_runs.keeps_device_tasks).
//
// A replica shutting down at a release hands its runs over and stops its plan runner. Aborting those with a plain
// abort() told the device to cancel the task too: every release killed the agents running through memento — the
// user's Claude Code session ended with exit 130, which the daemon reports as "任务已由用户手动停止" (found
// 2026-12-04 from this very session being cut at the 9d8fd701 and 34c69b3c rollouts). Whoever aborts with this
// reason only lets go; the replica that adopts the run follows the device task by its id.
export const DETACH_DEVICE_TASK = Symbol.for("memento.detach-device-task");

export function isDetached(signal: AbortSignal | null | undefined): boolean {
  return Boolean(signal?.aborted && signal.reason === DETACH_DEVICE_TASK);
}
