// Which app is in front, sampled every 30 seconds while the user is active, summed per day and sent to the
// server's life rhythm (POST /api/life/rhythm). Split out of main.ts.
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { ACTIVE_APP_SAMPLE_MS, ACTIVE_APP_SAMPLE_SEC } from "./frontmost-app";
import { getTodayKey } from "./helpers";

/** It went up every minute, the same again while the computer sat idle: 3,153 requests on 2026-10-28. Now it
 * goes when it changed, at most every 5 minutes, and in full on sleep and quit. */
export const APP_USAGE_SYNC_GAP_MS = 5 * 60_000;
/** No input for this long: the user is away, the front app isn't counted */
export const APP_USAGE_IDLE_SECONDS = 120;
/** Apps used for less than this in a day aren't reported */
const MIN_SECONDS = 10;

export interface AppUsageDeps {
  /** The front app's name, null when unknown */
  frontmostApp: () => Promise<string | null>;
  /** Seconds since the last keyboard / mouse input (powerMonitor) */
  idleSeconds: () => number;
  /** Where and how to post: the server base URL and auth headers, or null when signed out */
  endpoint: () => Promise<{ base: string; headers: Record<string, string> } | null>;
  fetch?: typeof fetch;
  now?: () => number;
  today?: () => string;
}

export class AppUsageTracker {
  /** seconds by app, by day ("2026-12-09") */
  readonly secondsByDay: Record<string, Record<string, number>> = {};
  private readonly sent = new Map<string, string>();
  private sentAt = 0;
  private sampleTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly today: () => string;

  constructor(private readonly deps: AppUsageDeps) {
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.today = deps.today ?? (() => getTodayKey());
  }

  get running(): boolean {
    return this.sampleTimer !== null;
  }

  /** One sample: adds the sample period to the front app, unless the user is idle. */
  async sample(): Promise<void> {
    try {
      if (this.deps.idleSeconds() >= APP_USAGE_IDLE_SECONDS) return;
      const appName = await this.deps.frontmostApp();
      if (!appName) return;
      const day = this.today();
      const stats = (this.secondsByDay[day] ??= {});
      stats[appName] = (stats[appName] || 0) + ACTIVE_APP_SAMPLE_SEC;
    } catch (err) {
      logDesktopDiagIfUnexpected("app_usage.sample", err);
    }
  }

  start(): void {
    if (this.sampleTimer) return;
    this.sampleTimer = setInterval(() => void this.sample(), ACTIVE_APP_SAMPLE_MS);
    this.sampleTimer.unref?.();
    this.syncTimer = setInterval(() => void this.sync(), APP_USAGE_SYNC_GAP_MS);
    this.syncTimer.unref?.();
  }

  stop(): void {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.sampleTimer = null;
    this.syncTimer = null;
  }

  /** True when at least one day has accumulated >= 10s of app usage that has not yet been uploaded. */
  hasPendingSync(): boolean {
    for (const day of Object.keys(this.secondsByDay)) {
      const body = this.bodyFor(day);
      if (body && this.sent.get(day) !== body) return true;
    }
    return false;
  }

  /** Days that ended go up in full first (and are forgotten once the server has them), then today's. */
  async sync(force = false): Promise<void> {
    const today = this.today();
    for (const day of Object.keys(this.secondsByDay)) {
      if (day === today) continue;
      if (!(await this.post(day, true))) continue;
      delete this.secondsByDay[day];
      this.sent.delete(day);
    }
    await this.post(today, force);
  }

  /** The body sent for a day: apps used at least 10 seconds, in whole minutes, most used first. Null when none. */
  bodyFor(day: string): string | null {
    const dayStats = this.secondsByDay[day];
    if (!dayStats) return null;
    const appUsages = Object.entries(dayStats)
      .filter(([, sec]) => sec >= MIN_SECONDS)
      .map(([name, sec]) => ({ name, minutes: Math.max(1, Math.round(sec / 60)) }))
      .sort((a, b) => b.minutes - a.minutes);
    if (appUsages.length === 0) return null;
    return JSON.stringify({ log_date: day, app_usages: appUsages });
  }

  /** Whether the server has the day's usage as it stands. */
  private async post(day: string, force: boolean): Promise<boolean> {
    const body = this.bodyFor(day);
    if (!body) return true;
    if (this.sent.get(day) === body) return true;
    const startedAt = this.now();
    if (!force && startedAt - this.sentAt < APP_USAGE_SYNC_GAP_MS) return false;
    const target = await this.deps.endpoint();
    if (!target) return false;
    try {
      const res = await this.fetchFn(`${target.base}/api/life/rhythm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...target.headers },
        body,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return false;
      this.sent.set(day, body);
      this.sentAt = startedAt;
      return true;
    } catch {
      return false; // network errors: the next sync cycle tries again
    }
  }
}
