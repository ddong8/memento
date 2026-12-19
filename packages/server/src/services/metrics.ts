// Lightweight in-memory key-path observability with bounded ring buffers (zero external dependencies)
// plus PostgreSQL snapshot persistence and cross-version trend aggregation.
import { asc, gte } from "drizzle-orm";

import type { Db } from "../db/client";
import { metricsSnapshots } from "../db/pulled/schema";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { pgToIso } from "../pytime";

const RING_CAPACITY = 512;
const MAX_PROVIDERS = 32;
const OVERFLOW_PROVIDER = "_other";
export const HTTP_DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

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
  activeRuns?: number;
  devicesOnline?: number;
  clusterAvailable?: boolean;
  redisConfigured?: boolean;
  memoryUsage?: NodeJS.MemoryUsage;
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
  private readonly httpDurationBuckets = new Float64Array(HTTP_DURATION_BUCKETS_MS.length);
  private httpDurationSumMs = 0;
  private httpDurationCount = 0;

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
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      this.httpDurationSumMs += latencyMs;
      this.httpDurationCount++;
      for (let i = 0; i < HTTP_DURATION_BUCKETS_MS.length; i++) {
        if (latencyMs <= HTTP_DURATION_BUCKETS_MS[i]!) {
          this.httpDurationBuckets[i] = (this.httpDurationBuckets[i] ?? 0) + 1;
        }
      }
    }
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

    lines.push("# HELP memento_http_api_request_duration_ms HTTP API request duration histogram in milliseconds");
    lines.push("# TYPE memento_http_api_request_duration_ms histogram");
    for (let i = 0; i < HTTP_DURATION_BUCKETS_MS.length; i++) {
      lines.push(`memento_http_api_request_duration_ms_bucket{le="${HTTP_DURATION_BUCKETS_MS[i]!}"} ${this.httpDurationBuckets[i] ?? 0}`);
    }
    lines.push(`memento_http_api_request_duration_ms_bucket{le="+Inf"} ${this.httpDurationCount}`);
    lines.push(`memento_http_api_request_duration_ms_sum ${Math.round(this.httpDurationSumMs * 100) / 100}`);
    lines.push(`memento_http_api_request_duration_ms_count ${this.httpDurationCount}`);

    const activeRuns = typeof meta?.activeRuns === "number" && Number.isFinite(meta.activeRuns)
      ? Math.max(0, Math.floor(meta.activeRuns))
      : s.sse.active_run_streams;
    lines.push("# HELP memento_active_runs Active Ask runs on this replica");
    lines.push("# TYPE memento_active_runs gauge");
    lines.push(`memento_active_runs ${activeRuns}`);

    const devicesOnline = typeof meta?.devicesOnline === "number" && Number.isFinite(meta.devicesOnline)
      ? Math.max(0, Math.floor(meta.devicesOnline))
      : s.device_ws.connected;
    lines.push("# HELP memento_devices_online Currently connected online devices");
    lines.push("# TYPE memento_devices_online gauge");
    lines.push(`memento_devices_online ${devicesOnline}`);

    const mem = meta?.memoryUsage ?? process.memoryUsage();
    lines.push("# HELP memento_process_resident_memory_bytes Process resident set size in bytes");
    lines.push("# TYPE memento_process_resident_memory_bytes gauge");
    lines.push(`memento_process_resident_memory_bytes ${mem.rss}`);

    lines.push("# HELP memento_process_heap_used_bytes Process V8 heap used in bytes");
    lines.push("# TYPE memento_process_heap_used_bytes gauge");
    lines.push(`memento_process_heap_used_bytes ${mem.heapUsed}`);

    lines.push("# HELP memento_process_heap_total_bytes Process V8 heap total in bytes");
    lines.push("# TYPE memento_process_heap_total_bytes gauge");
    lines.push(`memento_process_heap_total_bytes ${mem.heapTotal}`);

    lines.push("# HELP memento_process_external_memory_bytes Process external memory in bytes");
    lines.push("# TYPE memento_process_external_memory_bytes gauge");
    lines.push(`memento_process_external_memory_bytes ${mem.external}`);

    const clusterAvail = meta?.clusterAvailable ? 1 : 0;
    const redisCfg = meta?.redisConfigured ? 1 : 0;
    lines.push("# HELP memento_cluster_available Whether Redis cluster coordination is currently available (1=up, 0=down/local)");
    lines.push("# TYPE memento_cluster_available gauge");
    lines.push(`memento_cluster_available ${clusterAvail}`);

    lines.push("# HELP memento_cluster_redis_configured Whether external Redis cluster mode is configured (1=yes, 0=local)");
    lines.push("# TYPE memento_cluster_redis_configured gauge");
    lines.push(`memento_cluster_redis_configured ${redisCfg}`);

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
    this.httpDurationBuckets.fill(0);
    this.httpDurationSumMs = 0;
    this.httpDurationCount = 0;
  }
}

export const metrics = new MetricsRegistry();

/** Standard Prometheus Exposition text formatter (0.0.4) with HTTP histograms, runs, devices, memory & cluster gauges. */
export function formatPrometheusMetrics(meta?: MetricsMeta): string {
  return metrics.renderPrometheus(meta);
}

// ---------------------------------------------------------------------------
// PostgreSQL persistence & cross-version trend aggregation
// ---------------------------------------------------------------------------

export type MetricsHistoryGroupBy = "timeline" | "version";

export interface MetricsHistorySeriesPoint {
  captured_at: string;
  build_sha: string;
  pod_id?: string;
  http_requests: number;
  http_5xx: number;
  http_p50_ms: number;
  http_p95_ms: number;
  http_p99_ms: number;
  sse_first_chunk_p95_ms: number;
  ai_calls: number;
  ai_errors: number;
  ai_p95_ms: number;
  device_ws_connected: number;
  anomalies_count: number;
}

export interface MetricsHistoryVersionSummary {
  build_sha: string;
  samples: number;
  first_seen: string;
  last_seen: string;
  http_requests: number;
  http_5xx: number;
  error_rate_pct: number;
  http_p50_ms: number;
  http_p95_ms: number;
  http_p99_ms: number;
  sse_first_chunk_p95_ms: number;
  ai_calls: number;
  ai_errors: number;
  ai_error_rate_pct: number;
  ai_p95_ms: number;
}

export interface MetricsHistoryResult {
  hours: number;
  group_by: MetricsHistoryGroupBy;
  series: MetricsHistorySeriesPoint[];
  by_version: MetricsHistoryVersionSummary[];
}

export interface MetricsSnapshotRow {
  capturedAt: string;
  podId: string;
  buildSha: string;
  httpRequests: number;
  http5xx: number;
  httpP50Ms: number;
  httpP95Ms: number;
  httpP99Ms: number;
  sseFirstChunkP95Ms: number;
  aiCalls: number;
  aiErrors: number;
  aiP95Ms: number;
  deviceWsConnected: number;
  anomaliesCount: number;
}

const MAX_SERIES_POINTS = 1500;
const DOWNSAMPLE_BUCKETS = 720;

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function safeNonNegInt(n: unknown): number {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
}

function safeNonNegFloat(n: unknown): number {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function normalizeIso(raw: string): string {
  return pgToIso(raw) ?? raw;
}

function avgOrZero(values: number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return round2(sum / values.length);
}

/**
 * Computes restart-safe cumulative counter totals across per-pod monotonic series:
 * within a pod, `cur >= prev` adds `(cur - prev)`, while a reset (`cur < prev`) adds `cur`.
 */
function sumCounterAcrossPods(entries: { podId: string; value: number }[]): number {
  const prevByPod = new Map<string, number>();
  let total = 0;
  for (const e of entries) {
    const cur = Math.max(0, e.value);
    const prev = prevByPod.get(e.podId);
    if (prev === undefined) {
      total += cur;
    } else if (cur >= prev) {
      total += cur - prev;
    } else {
      total += cur;
    }
    prevByPod.set(e.podId, cur);
  }
  return total;
}

/**
 * Best-effort inserts one point-in-time metrics snapshot into `metrics_snapshots`.
 * Failures are throttled-logged and never throw so caller loops remain unaffected.
 */
export async function persistMetricsSnapshot(
  db: Db | null | undefined,
  snapshot: MetricsSnapshot,
): Promise<boolean> {
  if (!db) return false;
  try {
    await db.insert(metricsSnapshots).values({
      capturedAt: snapshot.captured_at || new Date().toISOString(),
      podId: (snapshot.pod_id || "unknown").slice(0, 128),
      buildSha: (snapshot.build_sha || "").slice(0, 64),
      httpRequests: safeNonNegInt(snapshot.http_api.requests),
      http5xx: safeNonNegInt(snapshot.http_api.status_5xx),
      httpP50Ms: safeNonNegFloat(snapshot.http_api.latency_ms.p50),
      httpP95Ms: safeNonNegFloat(snapshot.http_api.latency_ms.p95),
      httpP99Ms: safeNonNegFloat(snapshot.http_api.latency_ms.p99),
      sseFirstChunkP95Ms: safeNonNegFloat(snapshot.sse.first_chunk_ms.p95),
      aiCalls: safeNonNegInt(snapshot.ai_provider.calls),
      aiErrors: safeNonNegInt(snapshot.ai_provider.errors),
      aiP95Ms: safeNonNegFloat(snapshot.ai_provider.latency_ms.p95),
      deviceWsConnected: safeNonNegInt(snapshot.device_ws.connected),
      anomaliesCount: Array.isArray(snapshot.anomalies) ? snapshot.anomalies.length : 0,
      payload: snapshot as unknown as Record<string, unknown>,
    });
    return true;
  } catch (err) {
    logWarnThrottled(
      "metrics:persist-snapshot",
      "failed to persist metrics snapshot",
      { pod_id: snapshot.pod_id, build_sha: snapshot.build_sha, err: formatErr(err) },
      5 * 60_000,
    );
    return false;
  }
}

function downsampleSeries(points: MetricsHistorySeriesPoint[]): MetricsHistorySeriesPoint[] {
  if (points.length <= MAX_SERIES_POINTS) return points;
  const bucketSize = Math.ceil(points.length / DOWNSAMPLE_BUCKETS);
  const out: MetricsHistorySeriesPoint[] = [];
  for (let i = 0; i < points.length; i += bucketSize) {
    const chunk = points.slice(i, i + bucketSize);
    const last = chunk[chunk.length - 1]!;
    const httpActive = chunk.filter((p) => p.http_requests > 0 || p.http_p95_ms > 0);
    const sseActive = chunk.filter((p) => p.sse_first_chunk_p95_ms > 0);
    const aiActive = chunk.filter((p) => p.ai_calls > 0 || p.ai_p95_ms > 0);
    out.push({
      captured_at: last.captured_at,
      build_sha: last.build_sha,
      http_requests: sumCounterAcrossPods(chunk.map((p) => ({ podId: p.pod_id || "pod", value: p.http_requests }))),
      http_5xx: sumCounterAcrossPods(chunk.map((p) => ({ podId: p.pod_id || "pod", value: p.http_5xx }))),
      http_p50_ms: avgOrZero(httpActive.map((p) => p.http_p50_ms)),
      http_p95_ms: avgOrZero(httpActive.map((p) => p.http_p95_ms)),
      http_p99_ms: avgOrZero(httpActive.map((p) => p.http_p99_ms)),
      sse_first_chunk_p95_ms: avgOrZero(sseActive.map((p) => p.sse_first_chunk_p95_ms)),
      ai_calls: sumCounterAcrossPods(chunk.map((p) => ({ podId: p.pod_id || "pod", value: p.ai_calls }))),
      ai_errors: sumCounterAcrossPods(chunk.map((p) => ({ podId: p.pod_id || "pod", value: p.ai_errors }))),
      ai_p95_ms: avgOrZero(aiActive.map((p) => p.ai_p95_ms)),
      device_ws_connected: Math.max(...chunk.map((p) => p.device_ws_connected), 0),
      anomalies_count: Math.max(...chunk.map((p) => p.anomalies_count), 0),
    });
  }
  return out;
}

/** Pure aggregation helper shared by `queryMetricsHistory` and unit tests. */
export function aggregateMetricsHistory(
  rows: MetricsSnapshotRow[],
  opts: { hours?: number; groupBy?: MetricsHistoryGroupBy } = {},
): MetricsHistoryResult {
  const hours = Math.max(1, Math.min(720, Math.trunc(opts.hours ?? 24)));
  const groupBy: MetricsHistoryGroupBy = opts.groupBy === "version" ? "version" : "timeline";

  const normalized = rows
    .map((r) => {
      const iso = normalizeIso(r.capturedAt);
      const ms = Date.parse(iso);
      return {
        ms: Number.isFinite(ms) ? ms : 0,
        captured_at: iso,
        pod_id: r.podId || "unknown",
        build_sha: (r.buildSha || "").trim() || "unknown",
        http_requests: safeNonNegInt(r.httpRequests),
        http_5xx: safeNonNegInt(r.http5xx),
        http_p50_ms: round2(safeNonNegFloat(r.httpP50Ms)),
        http_p95_ms: round2(safeNonNegFloat(r.httpP95Ms)),
        http_p99_ms: round2(safeNonNegFloat(r.httpP99Ms)),
        sse_first_chunk_p95_ms: round2(safeNonNegFloat(r.sseFirstChunkP95Ms)),
        ai_calls: safeNonNegInt(r.aiCalls),
        ai_errors: safeNonNegInt(r.aiErrors),
        ai_p95_ms: round2(safeNonNegFloat(r.aiP95Ms)),
        device_ws_connected: safeNonNegInt(r.deviceWsConnected),
        anomalies_count: safeNonNegInt(r.anomaliesCount),
      };
    })
    .sort((a, b) => a.ms - b.ms || a.pod_id.localeCompare(b.pod_id));

  const rawSeries: MetricsHistorySeriesPoint[] = normalized.map((r) => ({
    captured_at: r.captured_at,
    build_sha: r.build_sha,
    pod_id: r.pod_id,
    http_requests: r.http_requests,
    http_5xx: r.http_5xx,
    http_p50_ms: r.http_p50_ms,
    http_p95_ms: r.http_p95_ms,
    http_p99_ms: r.http_p99_ms,
    sse_first_chunk_p95_ms: r.sse_first_chunk_p95_ms,
    ai_calls: r.ai_calls,
    ai_errors: r.ai_errors,
    ai_p95_ms: r.ai_p95_ms,
    device_ws_connected: r.device_ws_connected,
    anomalies_count: r.anomalies_count,
  }));

  const grouped = new Map<string, typeof normalized>();
  for (const row of normalized) {
    const list = grouped.get(row.build_sha) ?? [];
    list.push(row);
    grouped.set(row.build_sha, list);
  }

  const byVersion: MetricsHistoryVersionSummary[] = [];
  for (const [buildSha, list] of grouped.entries()) {
    const httpRequests = sumCounterAcrossPods(list.map((r) => ({ podId: r.pod_id, value: r.http_requests })));
    const http5xx = sumCounterAcrossPods(list.map((r) => ({ podId: r.pod_id, value: r.http_5xx })));
    const aiCalls = sumCounterAcrossPods(list.map((r) => ({ podId: r.pod_id, value: r.ai_calls })));
    const aiErrors = sumCounterAcrossPods(list.map((r) => ({ podId: r.pod_id, value: r.ai_errors })));

    const httpActive = list.filter((r) => r.http_requests > 0 || r.http_p95_ms > 0);
    const sseActive = list.filter((r) => r.sse_first_chunk_p95_ms > 0);
    const aiActive = list.filter((r) => r.ai_calls > 0 || r.ai_p95_ms > 0);

    byVersion.push({
      build_sha: buildSha,
      samples: list.length,
      first_seen: list[0]!.captured_at,
      last_seen: list[list.length - 1]!.captured_at,
      http_requests: httpRequests,
      http_5xx: http5xx,
      error_rate_pct: httpRequests > 0 ? round2((http5xx / httpRequests) * 100) : 0,
      http_p50_ms: avgOrZero(httpActive.map((r) => r.http_p50_ms)),
      http_p95_ms: avgOrZero(httpActive.map((r) => r.http_p95_ms)),
      http_p99_ms: avgOrZero(httpActive.map((r) => r.http_p99_ms)),
      sse_first_chunk_p95_ms: avgOrZero(sseActive.map((r) => r.sse_first_chunk_p95_ms)),
      ai_calls: aiCalls,
      ai_errors: aiErrors,
      ai_error_rate_pct: aiCalls > 0 ? round2((aiErrors / aiCalls) * 100) : 0,
      ai_p95_ms: avgOrZero(aiActive.map((r) => r.ai_p95_ms)),
    });
  }
  byVersion.sort((a, b) => Date.parse(b.last_seen) - Date.parse(a.last_seen));

  return {
    hours,
    group_by: groupBy,
    series: downsampleSeries(rawSeries),
    by_version: byVersion,
  };
}

/**
 * Queries persisted `metrics_snapshots` over the last `hours` (1..720) and returns both timeline
 * series and cross-version (`build_sha`) trend summaries.
 */
export async function queryMetricsHistory(
  db: Db,
  opts: { hours?: number; groupBy?: MetricsHistoryGroupBy; nowMs?: number } = {},
): Promise<MetricsHistoryResult> {
  const hours = Math.max(1, Math.min(720, Math.trunc(opts.hours ?? 24)));
  const groupBy: MetricsHistoryGroupBy = opts.groupBy === "version" ? "version" : "timeline";
  const sinceIso = new Date((opts.nowMs ?? Date.now()) - hours * 3600_000).toISOString();

  const rows = await db
    .select({
      capturedAt: metricsSnapshots.capturedAt,
      podId: metricsSnapshots.podId,
      buildSha: metricsSnapshots.buildSha,
      httpRequests: metricsSnapshots.httpRequests,
      http5xx: metricsSnapshots.http5xx,
      httpP50Ms: metricsSnapshots.httpP50Ms,
      httpP95Ms: metricsSnapshots.httpP95Ms,
      httpP99Ms: metricsSnapshots.httpP99Ms,
      sseFirstChunkP95Ms: metricsSnapshots.sseFirstChunkP95Ms,
      aiCalls: metricsSnapshots.aiCalls,
      aiErrors: metricsSnapshots.aiErrors,
      aiP95Ms: metricsSnapshots.aiP95Ms,
      deviceWsConnected: metricsSnapshots.deviceWsConnected,
      anomaliesCount: metricsSnapshots.anomaliesCount,
    })
    .from(metricsSnapshots)
    .where(gte(metricsSnapshots.capturedAt, sinceIso))
    .orderBy(asc(metricsSnapshots.capturedAt));

  return aggregateMetricsHistory(rows, { hours, groupBy });
}
