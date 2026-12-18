// Lightweight in-memory key-path observability with bounded ring buffers (zero external dependencies).

const RING_CAPACITY = 512;
const MAX_PROVIDERS = 32;
const OVERFLOW_PROVIDER = "_other";

export interface LatencySummary {
  p50: number;
  p95: number;
  p99: number;
  count: number;
}

export interface ProviderMetricSnapshot {
  calls: number;
  errors: number;
  retries: number;
  latency_ms: LatencySummary;
}

export interface MetricAnomaly {
  code: string;
  severity: "warn" | "critical";
  message: string;
  value: number;
  threshold: number;
}

export interface MetricsMeta {
  podId?: string;
  buildSha?: string;
}

export interface MetricsSnapshot {
  pod_id: string;
  build_sha: string;
  started_at: string;
  captured_at: string;
  uptime_seconds: number;
  handover: {
    drains: number;
    adopts: number;
    single_hop_adopts: number;
    deferred_adopts: number;
    failures: number;
    adopt_ms: LatencySummary;
  };
  sse: {
    active_event_streams: number;
    active_run_streams: number;
    first_chunk_ms: LatencySummary;
  };
  ai_provider: {
    calls: number;
    errors: number;
    retries: number;
    latency_ms: LatencySummary;
    by_provider: Record<string, ProviderMetricSnapshot>;
  };
  embedding: {
    calls: number;
    errors: number;
    latency_ms: LatencySummary;
  };
  device_ws: {
    connected: number;
    connects: number;
    disconnects: number;
  };
  http_api: {
    requests: number;
    status_5xx: number;
    latency_ms: LatencySummary;
  };
  anomalies: MetricAnomaly[];
}

class LatencySeries {
  private readonly buf = new Float64Array(RING_CAPACITY);
  private writeIdx = 0;
  private filled = 0;
  private totalCount = 0;

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.buf[this.writeIdx] = ms;
    this.writeIdx = (this.writeIdx + 1) % RING_CAPACITY;
    if (this.filled < RING_CAPACITY) this.filled++;
    this.totalCount++;
  }

  summary(): LatencySummary {
    if (this.filled === 0) {
      return { p50: 0, p95: 0, p99: 0, count: this.totalCount };
    }
    const sorted = Array.from(this.buf.subarray(0, this.filled)).sort((a, b) => a - b);
    const pct = (q: number): number => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
      return Math.round(sorted[idx]! * 100) / 100;
    };
    return {
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      count: this.totalCount,
    };
  }

  reset(): void {
    this.buf.fill(0);
    this.writeIdx = 0;
    this.filled = 0;
    this.totalCount = 0;
  }
}

interface ProviderCounters {
  calls: number;
  errors: number;
  retries: number;
  latency: LatencySeries;
}

function escapePromLabel(val: string): string {
  return val.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function pushSummaryLines(lines: string[], name: string, help: string, s: LatencySummary): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} summary`);
  lines.push(`${name}{quantile="0.5"} ${s.p50}`);
  lines.push(`${name}{quantile="0.95"} ${s.p95}`);
  lines.push(`${name}{quantile="0.99"} ${s.p99}`);
  lines.push(`${name}_count ${s.count}`);
}

export class MetricsRegistry {
  private startedAtMs = Date.now();

  private handoverDrains = 0;
  private handoverAdopts = 0;
  private handoverSingleHopAdopts = 0;
  private handoverDeferredAdopts = 0;
  private handoverFailures = 0;
  private readonly handoverAdoptMs = new LatencySeries();

  private activeEventStreams = 0;
  private activeRunStreams = 0;
  private readonly sseFirstChunkMs = new LatencySeries();

  private aiCalls = 0;
  private aiErrors = 0;
  private aiRetries = 0;
  private readonly aiLatencyMs = new LatencySeries();
  private readonly aiByProvider = new Map<string, ProviderCounters>();

  private embeddingCalls = 0;
  private embeddingErrors = 0;
  private readonly embeddingLatencyMs = new LatencySeries();

  private deviceWsConnected = 0;
  private deviceWsConnects = 0;
  private deviceWsDisconnects = 0;

  private httpRequests = 0;
  private http5xx = 0;
  private readonly httpLatencyMs = new LatencySeries();

  private getProviderSlot(provider: string): ProviderCounters {
    const clean = (provider || "unknown").trim().slice(0, 64) || "unknown";
    let key = clean;
    if (!this.aiByProvider.has(key) && this.aiByProvider.size >= MAX_PROVIDERS - 1 && !this.aiByProvider.has(OVERFLOW_PROVIDER)) {
      key = OVERFLOW_PROVIDER;
    } else if (!this.aiByProvider.has(key) && this.aiByProvider.size >= MAX_PROVIDERS) {
      key = OVERFLOW_PROVIDER;
    }
    let slot = this.aiByProvider.get(key);
    if (!slot) {
      slot = { calls: 0, errors: 0, retries: 0, latency: new LatencySeries() };
      this.aiByProvider.set(key, slot);
    }
    return slot;
  }

  recordHandoverDrain(): void {
    this.handoverDrains++;
  }

  recordHandoverAdopt(ms: number, deferred: boolean): void {
    this.handoverAdopts++;
    if (deferred) this.handoverDeferredAdopts++;
    else this.handoverSingleHopAdopts++;
    this.handoverAdoptMs.record(ms);
  }

  recordHandoverFailure(): void {
    this.handoverFailures++;
  }

  setActiveEventStreams(count: number): void {
    this.activeEventStreams = Math.max(0, Math.floor(count));
  }

  addActiveRunStream(delta: number): void {
    this.activeRunStreams = Math.max(0, this.activeRunStreams + delta);
  }

  recordSseFirstChunk(ms: number): void {
    this.sseFirstChunkMs.record(ms);
  }

  recordAiCall(provider: string, latencyMs: number, ok: boolean): void {
    this.aiCalls++;
    if (!ok) this.aiErrors++;
    this.aiLatencyMs.record(latencyMs);
    const slot = this.getProviderSlot(provider);
    slot.calls++;
    if (!ok) slot.errors++;
    slot.latency.record(latencyMs);
  }

  recordAiRetry(provider: string): void {
    this.aiRetries++;
    const slot = this.getProviderSlot(provider);
    slot.retries++;
  }

  recordEmbeddingCall(latencyMs: number, ok: boolean): void {
    this.embeddingCalls++;
    if (!ok) this.embeddingErrors++;
    this.embeddingLatencyMs.record(latencyMs);
  }

  recordDeviceWsConnect(connectedCount?: number): void {
    this.deviceWsConnects++;
    if (typeof connectedCount === "number" && Number.isFinite(connectedCount)) {
      this.deviceWsConnected = Math.max(0, Math.floor(connectedCount));
    } else {
      this.deviceWsConnected++;
    }
  }

  recordDeviceWsDisconnect(connectedCount?: number): void {
    this.deviceWsDisconnects++;
    if (typeof connectedCount === "number" && Number.isFinite(connectedCount)) {
      this.deviceWsConnected = Math.max(0, Math.floor(connectedCount));
    } else {
      this.deviceWsConnected = Math.max(0, this.deviceWsConnected - 1);
    }
  }

  setDeviceWsConnected(connectedCount: number): void {
    this.deviceWsConnected = Math.max(0, Math.floor(connectedCount));
  }

  recordHttpApi(status: number, latencyMs: number): void {
    this.httpRequests++;
    if (status >= 500 && status < 600) this.http5xx++;
    this.httpLatencyMs.record(latencyMs);
  }

  evaluateAnomalies(): MetricAnomaly[] {
    const out: MetricAnomaly[] = [];
    if (this.httpRequests >= 20) {
      const rate = this.http5xx / this.httpRequests;
      if (rate >= 0.05) {
        out.push({
          code: "http_5xx_rate",
          severity: rate >= 0.2 ? "critical" : "warn",
          message: `HTTP 5xx rate ${(rate * 100).toFixed(1)}% (${this.http5xx}/${this.httpRequests}) exceeds 5% threshold`,
          value: Number(rate.toFixed(4)),
          threshold: 0.05,
        });
      }
    }
    if (this.handoverFailures > 0) {
      out.push({
        code: "handover_failures",
        severity: "critical",
        message: `Rolling handover recorded ${this.handoverFailures} failure(s)`,
        value: this.handoverFailures,
        threshold: 0,
      });
    }
    if (this.aiCalls >= 8) {
      const rate = this.aiErrors / this.aiCalls;
      if (rate >= 0.25) {
        out.push({
          code: "ai_error_rate",
          severity: rate >= 0.5 ? "critical" : "warn",
          message: `AI provider error rate ${(rate * 100).toFixed(1)}% (${this.aiErrors}/${this.aiCalls}) exceeds 25% threshold`,
          value: Number(rate.toFixed(4)),
          threshold: 0.25,
        });
      }
    }
    if (this.embeddingCalls >= 8) {
      const rate = this.embeddingErrors / this.embeddingCalls;
      if (rate >= 0.25) {
        out.push({
          code: "embedding_error_rate",
          severity: rate >= 0.5 ? "critical" : "warn",
          message: `Embedding error rate ${(rate * 100).toFixed(1)}% (${this.embeddingErrors}/${this.embeddingCalls}) exceeds 25% threshold`,
          value: Number(rate.toFixed(4)),
          threshold: 0.25,
        });
      }
    }
    return out;
  }

  snapshot(meta?: MetricsMeta): MetricsSnapshot {
    const byProvider: Record<string, ProviderMetricSnapshot> = {};
    for (const [name, p] of this.aiByProvider) {
      byProvider[name] = {
        calls: p.calls,
        errors: p.errors,
        retries: p.retries,
        latency_ms: p.latency.summary(),
      };
    }
    return {
      pod_id: meta?.podId ?? "",
      build_sha: meta?.buildSha ?? "",
      started_at: new Date(this.startedAtMs).toISOString(),
      captured_at: new Date().toISOString(),
      uptime_seconds: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000)),
      handover: {
        drains: this.handoverDrains,
        adopts: this.handoverAdopts,
        single_hop_adopts: this.handoverSingleHopAdopts,
        deferred_adopts: this.handoverDeferredAdopts,
        failures: this.handoverFailures,
        adopt_ms: this.handoverAdoptMs.summary(),
      },
      sse: {
        active_event_streams: this.activeEventStreams,
        active_run_streams: this.activeRunStreams,
        first_chunk_ms: this.sseFirstChunkMs.summary(),
      },
      ai_provider: {
        calls: this.aiCalls,
        errors: this.aiErrors,
        retries: this.aiRetries,
        latency_ms: this.aiLatencyMs.summary(),
        by_provider: byProvider,
      },
      embedding: {
        calls: this.embeddingCalls,
        errors: this.embeddingErrors,
        latency_ms: this.embeddingLatencyMs.summary(),
      },
      device_ws: {
        connected: this.deviceWsConnected,
        connects: this.deviceWsConnects,
        disconnects: this.deviceWsDisconnects,
      },
      http_api: {
        requests: this.httpRequests,
        status_5xx: this.http5xx,
        latency_ms: this.httpLatencyMs.summary(),
      },
      anomalies: this.evaluateAnomalies(),
    };
  }

  renderPrometheus(meta?: MetricsMeta): string {
    const s = this.snapshot(meta);
    const lines: string[] = [];

    lines.push("# HELP memento_build_info Build and pod identity information");
    lines.push("# TYPE memento_build_info gauge");
    lines.push(`memento_build_info{pod_id="${escapePromLabel(s.pod_id)}",build_sha="${escapePromLabel(s.build_sha)}"} 1`);

    lines.push("# HELP memento_uptime_seconds Process uptime in seconds");
    lines.push("# TYPE memento_uptime_seconds gauge");
    lines.push(`memento_uptime_seconds ${s.uptime_seconds}`);

    lines.push("# HELP memento_handover_drains_total Total resumable runs drained during rolling handover");
    lines.push("# TYPE memento_handover_drains_total counter");
    lines.push(`memento_handover_drains_total ${s.handover.drains}`);

    lines.push("# HELP memento_handover_adopts_total Total handed-over runs adopted");
    lines.push("# TYPE memento_handover_adopts_total counter");
    lines.push(`memento_handover_adopts_total ${s.handover.adopts}`);

    lines.push("# HELP memento_handover_single_hop_adopts_total Total runs adopted without sibling deferral");
    lines.push("# TYPE memento_handover_single_hop_adopts_total counter");
    lines.push(`memento_handover_single_hop_adopts_total ${s.handover.single_hop_adopts}`);

    lines.push("# HELP memento_handover_deferred_adopts_total Total runs adopted after sibling deferral");
    lines.push("# TYPE memento_handover_deferred_adopts_total counter");
    lines.push(`memento_handover_deferred_adopts_total ${s.handover.deferred_adopts}`);

    lines.push("# HELP memento_handover_failures_total Total rolling handover failures");
    lines.push("# TYPE memento_handover_failures_total counter");
    lines.push(`memento_handover_failures_total ${s.handover.failures}`);
    pushSummaryLines(lines, "memento_handover_adopt_ms", "Handover adoption latency in milliseconds", s.handover.adopt_ms);

    lines.push("# HELP memento_sse_active_event_streams Active SSE event stream subscribers");
    lines.push("# TYPE memento_sse_active_event_streams gauge");
    lines.push(`memento_sse_active_event_streams ${s.sse.active_event_streams}`);

    lines.push("# HELP memento_sse_active_run_streams Active Ask run SSE stream readers");
    lines.push("# TYPE memento_sse_active_run_streams gauge");
    lines.push(`memento_sse_active_run_streams ${s.sse.active_run_streams}`);
    pushSummaryLines(lines, "memento_sse_first_chunk_ms", "Ask run time to first content chunk in milliseconds", s.sse.first_chunk_ms);

    lines.push("# HELP memento_ai_provider_calls_total Total AI provider calls");
    lines.push("# TYPE memento_ai_provider_calls_total counter");
    lines.push(`memento_ai_provider_calls_total ${s.ai_provider.calls}`);

    lines.push("# HELP memento_ai_provider_errors_total Total AI provider call errors");
    lines.push("# TYPE memento_ai_provider_errors_total counter");
    lines.push(`memento_ai_provider_errors_total ${s.ai_provider.errors}`);

    lines.push("# HELP memento_ai_provider_retries_total Total AI provider retries");
    lines.push("# TYPE memento_ai_provider_retries_total counter");
    lines.push(`memento_ai_provider_retries_total ${s.ai_provider.retries}`);
    pushSummaryLines(lines, "memento_ai_provider_latency_ms", "AI provider call latency in milliseconds", s.ai_provider.latency_ms);

    const providerEntries = Object.entries(s.ai_provider.by_provider);
    if (providerEntries.length) {
      lines.push("# HELP memento_ai_provider_by_provider_calls_total AI provider calls by provider");
      lines.push("# TYPE memento_ai_provider_by_provider_calls_total counter");
      for (const [name, p] of providerEntries) {
        lines.push(`memento_ai_provider_by_provider_calls_total{provider="${escapePromLabel(name)}"} ${p.calls}`);
      }
      lines.push("# HELP memento_ai_provider_by_provider_errors_total AI provider errors by provider");
      lines.push("# TYPE memento_ai_provider_by_provider_errors_total counter");
      for (const [name, p] of providerEntries) {
        lines.push(`memento_ai_provider_by_provider_errors_total{provider="${escapePromLabel(name)}"} ${p.errors}`);
      }
      lines.push("# HELP memento_ai_provider_by_provider_retries_total AI provider retries by provider");
      lines.push("# TYPE memento_ai_provider_by_provider_retries_total counter");
      for (const [name, p] of providerEntries) {
        lines.push(`memento_ai_provider_by_provider_retries_total{provider="${escapePromLabel(name)}"} ${p.retries}`);
      }
    }

    lines.push("# HELP memento_embedding_calls_total Total embedding upstream batch calls");
    lines.push("# TYPE memento_embedding_calls_total counter");
    lines.push(`memento_embedding_calls_total ${s.embedding.calls}`);

    lines.push("# HELP memento_embedding_errors_total Total embedding upstream batch errors");
    lines.push("# TYPE memento_embedding_errors_total counter");
    lines.push(`memento_embedding_errors_total ${s.embedding.errors}`);
    pushSummaryLines(lines, "memento_embedding_latency_ms", "Embedding upstream batch latency in milliseconds", s.embedding.latency_ms);

    lines.push("# HELP memento_device_ws_connected Currently connected local device WebSocket sessions");
    lines.push("# TYPE memento_device_ws_connected gauge");
    lines.push(`memento_device_ws_connected ${s.device_ws.connected}`);

    lines.push("# HELP memento_device_ws_connects_total Total device WebSocket connections");
    lines.push("# TYPE memento_device_ws_connects_total counter");
    lines.push(`memento_device_ws_connects_total ${s.device_ws.connects}`);

    lines.push("# HELP memento_device_ws_disconnects_total Total device WebSocket disconnections");
    lines.push("# TYPE memento_device_ws_disconnects_total counter");
    lines.push(`memento_device_ws_disconnects_total ${s.device_ws.disconnects}`);

    lines.push("# HELP memento_http_api_requests_total Total HTTP API requests");
    lines.push("# TYPE memento_http_api_requests_total counter");
    lines.push(`memento_http_api_requests_total ${s.http_api.requests}`);

    lines.push("# HELP memento_http_api_status_5xx_total Total HTTP API 5xx responses");
    lines.push("# TYPE memento_http_api_status_5xx_total counter");
    lines.push(`memento_http_api_status_5xx_total ${s.http_api.status_5xx}`);
    pushSummaryLines(lines, "memento_http_api_latency_ms", "HTTP API request latency in milliseconds", s.http_api.latency_ms);

    lines.push("# HELP memento_anomalies_active Active metric anomaly count");
    lines.push("# TYPE memento_anomalies_active gauge");
    lines.push(`memento_anomalies_active ${s.anomalies.length}`);

    return `${lines.join("\n")}\n`;
  }

  resetForTests(): void {
    this.startedAtMs = Date.now();
    this.handoverDrains = 0;
    this.handoverAdopts = 0;
    this.handoverSingleHopAdopts = 0;
    this.handoverDeferredAdopts = 0;
    this.handoverFailures = 0;
    this.handoverAdoptMs.reset();

    this.activeEventStreams = 0;
    this.activeRunStreams = 0;
    this.sseFirstChunkMs.reset();

    this.aiCalls = 0;
    this.aiErrors = 0;
    this.aiRetries = 0;
    this.aiLatencyMs.reset();
    this.aiByProvider.clear();

    this.embeddingCalls = 0;
    this.embeddingErrors = 0;
    this.embeddingLatencyMs.reset();

    this.deviceWsConnected = 0;
    this.deviceWsConnects = 0;
    this.deviceWsDisconnects = 0;

    this.httpRequests = 0;
    this.http5xx = 0;
    this.httpLatencyMs.reset();
  }
}

export const metrics = new MetricsRegistry();
