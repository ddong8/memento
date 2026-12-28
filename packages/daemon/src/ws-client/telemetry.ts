import type { probeCapabilities } from "../capabilities.js";
import type { probeAllQuotas } from "../quotas.js";
import { capabilitiesPayloadSignature, quotaPayloadSignature, type WsLog } from "./protocol.js";

export interface QuotaReportOptions {
  force?: boolean;
  nonBlocking?: boolean;
  allowRefreshCallback?: boolean;
  explicit?: boolean;
}

export interface WsTelemetryOptions {
  quotaDebounceMs: number;
  quotaPushCooldownMs: number;
  quotaDedupWindowMs: number;
  probeQuotas: typeof probeAllQuotas;
  probeCapabilities: typeof probeCapabilities;
  isDisposed: () => boolean;
  isConnected: () => boolean;
  sendJson: (message: Record<string, unknown>) => void;
  log: WsLog;
}

/**
 * Serializes and deduplicates agent capability and quota probes pushed over the task WebSocket,
 * coalescing bursts of background refresh callbacks behind a trailing debounce + cooldown window.
 */
export class WsTelemetryReporter {
  private reportingCapabilities: Promise<void> | null = null;
  private reportingCapabilitiesIsForce = false;
  private pendingCapabilitiesForce = false;
  private lastCapabilitiesPayloadSig: string | null = null;

  private reportingQuotas: Promise<void> | null = null;
  private activeQuotaRun: { force: boolean; nonBlocking: boolean; explicit: boolean; allowRefreshCallback: boolean } | null = null;
  private pendingQuotaRun: { force: boolean; nonBlocking: boolean; explicit: boolean; allowRefreshCallback: boolean } | null = null;
  quotaRefreshTimer: NodeJS.Timeout | undefined;
  private lastQuotaPushAt = 0;
  private lastQuotaPayloadSig: string | null = null;
  private lastQuotaPayloadSentAt = 0;

  /** Stable bound listener so `quotas.ts` wave coalescer deduplicates it by reference. */
  private readonly onQuotasRefreshed = (): void => {
    this.scheduleQuotaRefreshPush();
  };

  constructor(private readonly opts: WsTelemetryOptions) {}

  resetOnConnect(): void {
    this.lastCapabilitiesPayloadSig = null;
  }

  resetQuotaSignature(): void {
    this.lastQuotaPayloadSig = null;
  }

  clearSessionState(): void {
    clearTimeout(this.quotaRefreshTimer);
    this.quotaRefreshTimer = undefined;
    this.pendingQuotaRun = null;
    this.pendingCapabilitiesForce = false;
    this.lastQuotaPayloadSig = null;
    this.lastCapabilitiesPayloadSig = null;
  }

  async reportCapabilities(force = false): Promise<void> {
    if (this.opts.isDisposed()) return;
    if (this.reportingCapabilities) {
      if (force && !this.reportingCapabilitiesIsForce) {
        this.pendingCapabilitiesForce = true;
      }
      return this.reportingCapabilities;
    }

    let currentForce = force;
    const run = (async () => {
      while (!this.opts.isDisposed()) {
        this.reportingCapabilitiesIsForce = currentForce;
        try {
          const capabilities = await this.opts.probeCapabilities(undefined, {
            force: currentForce,
            nonBlocking: !currentForce,
            onRefreshed: !currentForce
              ? () => {
                  if (!this.opts.isDisposed() && this.opts.isConnected()) {
                    void this.reportCapabilities(false);
                  }
                }
              : undefined,
          });
          if (this.opts.isDisposed() || !this.opts.isConnected()) break;
          const sig = capabilitiesPayloadSignature(capabilities);
          if (currentForce || this.lastCapabilitiesPayloadSig !== sig) {
            this.lastCapabilitiesPayloadSig = sig;
            this.opts.sendJson({ type: "agent_capabilities", capabilities });
            this.opts.log(`Reported agent capabilities: ${Object.keys(capabilities).join(", ")}`);
          }
        } catch (e) {
          this.opts.log(`Capability probe failed: ${e instanceof Error ? e.message : e}`);
        }
        if (!this.pendingCapabilitiesForce || this.opts.isDisposed() || !this.opts.isConnected()) break;
        this.pendingCapabilitiesForce = false;
        currentForce = true;
      }
    })().finally(() => {
      this.reportingCapabilitiesIsForce = false;
      this.pendingCapabilitiesForce = false;
      if (this.reportingCapabilities === run) this.reportingCapabilities = null;
    });
    this.reportingCapabilities = run;
    return run;
  }

  /**
   * Coalesces bursts of background quota refresh callbacks behind a single trailing debounce timer
   * and respects `quotaPushCooldownMs` so concurrent tool refreshes never trigger a WS push storm.
   */
  private scheduleQuotaRefreshPush(): void {
    if (this.opts.isDisposed() || !this.opts.isConnected()) return;
    if (this.quotaRefreshTimer) {
      clearTimeout(this.quotaRefreshTimer);
      this.quotaRefreshTimer = undefined;
    }
    const elapsed = Date.now() - this.lastQuotaPushAt;
    const cooldownRemaining = Math.max(0, this.opts.quotaPushCooldownMs - elapsed);
    const delayMs = Math.max(this.opts.quotaDebounceMs, cooldownRemaining);
    const arm = (waitMs: number) => {
      this.quotaRefreshTimer = setTimeout(() => {
        this.quotaRefreshTimer = undefined;
        if (this.opts.isDisposed() || !this.opts.isConnected()) return;
        const rem = this.opts.quotaPushCooldownMs - (Date.now() - this.lastQuotaPushAt);
        if (rem > 0) {
          arm(rem);
          return;
        }
        void this.reportQuotas({ force: true, nonBlocking: true, allowRefreshCallback: false, explicit: false });
      }, waitMs);
      this.quotaRefreshTimer.unref?.();
    };
    arm(delayMs);
  }

  async reportQuotas(options?: QuotaReportOptions): Promise<void> {
    if (this.opts.isDisposed()) return;
    const force = Boolean(options?.force);
    const nonBlocking = options?.nonBlocking ?? true;
    const blocking = !nonBlocking;
    const explicit = options?.explicit ?? (force && blocking);
    const allowRefreshCallback = options?.allowRefreshCallback ?? true;

    if (this.reportingQuotas) {
      const active = this.activeQuotaRun;
      const alreadyCovered =
        !force || (Boolean(active?.force) && (!blocking || active?.nonBlocking === false));
      if (alreadyCovered) {
        if (explicit && active) active.explicit = true;
      } else {
        this.pendingQuotaRun = {
          force: (this.pendingQuotaRun?.force ?? false) || force,
          nonBlocking: (this.pendingQuotaRun?.nonBlocking ?? true) && nonBlocking,
          explicit: (this.pendingQuotaRun?.explicit ?? false) || explicit,
          allowRefreshCallback: (this.pendingQuotaRun?.allowRefreshCallback ?? false) || allowRefreshCallback,
        };
      }
      return this.reportingQuotas;
    }

    let current = { force, nonBlocking, explicit, allowRefreshCallback };
    const run = (async () => {
      while (!this.opts.isDisposed()) {
        this.activeQuotaRun = current;
        // Stamp push start immediately so overlapping onRefreshed callbacks see an active cooldown window
        this.lastQuotaPushAt = Date.now();
        try {
          const report = await this.opts.probeQuotas(undefined, {
            force: current.force,
            nonBlocking: current.nonBlocking,
            onRefreshed: current.nonBlocking && current.allowRefreshCallback ? this.onQuotasRefreshed : undefined,
          });
          if (this.opts.isDisposed() || !this.opts.isConnected()) break;
          const now = Date.now();
          this.lastQuotaPushAt = now;
          const sig = quotaPayloadSignature(report);
          const isDuplicate =
            !current.explicit &&
            this.lastQuotaPayloadSig === sig &&
            now - this.lastQuotaPayloadSentAt < this.opts.quotaDedupWindowMs;
          if (!isDuplicate) {
            this.lastQuotaPayloadSig = sig;
            this.lastQuotaPayloadSentAt = now;
            this.opts.sendJson({ type: "agent_quotas", quotas: report });
            const activeTools = Object.entries(report.tools)
              .filter(([, quota]) => quota?.available)
              .map(([k]) => k);
            this.opts.log(`Reported agent quotas for tools: ${activeTools.join(", ")}`);
          }
        } catch (e) {
          this.opts.log(`Quota probe failed: ${e instanceof Error ? e.message : e}`);
        }
        if (!this.pendingQuotaRun || this.opts.isDisposed() || !this.opts.isConnected()) break;
        current = this.pendingQuotaRun;
        this.pendingQuotaRun = null;
      }
    })().finally(() => {
      this.activeQuotaRun = null;
      this.pendingQuotaRun = null;
      if (this.reportingQuotas === run) this.reportingQuotas = null;
    });
    this.reportingQuotas = run;
    return run;
  }
}
