import { extname } from "node:path";

export const MAX_BATCH = 512 * 1024; // bytes per upload
export const MAX_LINE = 128 * 1024; // a longer line (a pasted screenshot, a huge tool output) is shrunk to this
export const USER_TEXT_MAX = 1_000_000; // characters of the user's own words a shrunk line keeps (shrinkLine)
// A line longer than a batch is read whole before it goes up; past this it keeps only its head and tail
export const MAX_WHOLE_LINE = 64 * 1024 * 1024;
// A last line without its newline is still being written, unless the file has been this quiet
export const PARTIAL_LINE_QUIET_MS = 30_000;
export const HEAD_BYTES = 64 * 1024; // where a session log says which folder it was started in
export const DEBOUNCE_MS = 800;
// A large session log goes up at most this often, on a timer that writes to it don't keep pushing back.
// It was 15 s while the server rewrote a large log whole for each upload; since 10-28 its slices wait in
// a staging table and go in with one write (content_staging.py), so this is only about request count.
export const LARGE_FILE_BYTES = 1024 * 1024;
export const LARGE_FILE_GAP_MS = 2_000;
export const RESCAN_MS = 5 * 60_000;
export const OFFSETS_SAVE_DEBOUNCE_MS = 1_500;
export const CONVERSATION_DB_HEAD_BYTES = 256 * 1024;
// Failures that pass (network, a server restarting): everything waits, 2 s doubling to a minute
export const BACKOFF_MIN_MS = 2_000;
export const BACKOFF_MAX_MS = 60_000;
// A file the server turns down: it alone waits, 30 s doubling to half an hour
export const FILE_BACKOFF_MIN_MS = 30_000;
export const FILE_BACKOFF_MAX_MS = 30 * 60_000;
// Asking the server where its copy of each log ends: a while after start, then daily
export const RECONCILE_FIRST_MS = 2 * 60_000;
export const RECONCILE_EVERY_MS = 24 * 3_600_000;
export const RECONCILE_BATCH = 500;
// Files sent whole (a subagent's .meta.json, a memory note) go up together, this many to a request
export const WHOLE_BATCH_FILES = 50;
export const WHOLE_BATCH_BYTES = 1024 * 1024;

export const isJsonl = (file: string): boolean => extname(file).toLowerCase() === ".jsonl";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type Log = (message: string) => void;

/** How collection is going on this device: sent with the heartbeat, shown on the devices page. */
export interface CollectStats {
  /** Session logs with an offset */
  files: number;
  /** Files waiting to go up: changed just now, and found by a scan / resync */
  queued: number;
  urgent: number;
  /** Files whose last upload failed */
  failing: number;
  backoff_until: string | null;
  /** Since the collector started */
  uploads: number;
  bytes: number;
  /** Slices the server said didn't follow its copy (and where to go on from) */
  conflicts: number;
  /** Logs set to where the server's copy ends by a reconcile */
  reconciled: number;
  /** Logs sent again from the start on the server's request */
  resent: number;
  last_upload_at: string | null;
  last_reconcile_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  started_at: string;
}

/** Detects Linux/Unix fs.watch limit exhaustion errors (`ENOSPC` / `EMFILE`). */
export function isWatchLimitError(err: unknown): "ENOSPC" | "EMFILE" | null {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (code === "ENOSPC" || code === "EMFILE") return code;
  return null;
}

/** Actionable tuning hint when `fs.watch` hits OS watch/FD limits and degrades to periodic rescans. */
export function formatWatchLimitHint(dir: string, code: "ENOSPC" | "EMFILE"): string {
  if (code === "ENOSPC") {
    return (
      `Watch limit reached (ENOSPC) on ${dir}: falling back to periodic rescan. ` +
      `On Linux, raise fs.inotify.max_user_watches (e.g. "sudo sysctl -w fs.inotify.max_user_watches=524288" ` +
      `and persist it in /etc/sysctl.conf).`
    );
  }
  return (
    `File descriptor / inotify instance limit reached (EMFILE) on ${dir}: falling back to periodic rescan. ` +
    `On Linux, raise fs.inotify.max_user_instances (e.g. "sudo sysctl -w fs.inotify.max_user_instances=1024") or ulimit -n.`
  );
}
