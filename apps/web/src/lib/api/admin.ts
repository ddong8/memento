import { authFetch, getApiBase } from "../server-endpoint";
import { apiFetch } from "./http";

export interface SystemSettingItem {
  key: string;
  value: number | boolean;
  default_value: number | boolean;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  source: "default" | "override";
  updated_at: string | null;
}

export interface SystemSettingsResponse {
  items: SystemSettingItem[];
  values: Record<string, number | boolean>;
  updated?: string[];
}

export type SystemSettingsPatch = Record<string, number | boolean | null>;

export type SystemSettingsResult =
  | { supported: true; data: SystemSettingsResponse }
  | { supported: false; status: number };

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface MetricsAnomaly {
  code: string;
  severity: "warn" | "critical";
  message: string;
  value: number;
  threshold: number;
}

export interface AdminMetricsSnapshot {
  pod_id: string;
  build_sha: string;
  uptime_seconds: number;
  captured_at: string;
  anomalies: MetricsAnomaly[];
  handover: {
    drains: number;
    adopts: number;
    single_hop_adopts: number;
    deferred_adopts: number;
    failures: number;
    adopt_ms: LatencyStats;
  };
  sse: {
    active_event_streams: number;
    active_run_streams: number;
    first_chunk_ms: LatencyStats;
  };
  ai_provider: {
    calls: number;
    errors: number;
    retries: number;
    latency_ms: LatencyStats;
    by_provider: Record<
      string,
      { calls: number; errors: number; retries: number; latency_ms: LatencyStats }
    >;
  };
  embedding: {
    calls: number;
    errors: number;
    latency_ms: LatencyStats;
  };
  device_ws: {
    connected: number;
    connects: number;
    disconnects: number;
  };
  http_api: {
    requests: number;
    status_5xx: number;
    latency_ms: LatencyStats;
  };
}

export interface AdminMetricsHistoryPoint {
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

export interface AdminMetricsVersionSummary {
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

export interface AdminMetricsHistoryResponse {
  hours: number;
  group_by: "timeline" | "version";
  series: AdminMetricsHistoryPoint[];
  by_version: AdminMetricsVersionSummary[];
}

export const adminApi = {
  getSystemSettings: async (): Promise<SystemSettingsResult> => {
    const res = await authFetch(`${getApiBase()}/api/admin/system-settings`, {
      cache: "no-store",
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { supported: false, status: res.status };
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { detail?: string; error?: string } | null;
      throw new Error(body?.detail || body?.error || `HTTP ${res.status}`);
    }
    const raw = (await res.json()) as Partial<SystemSettingsResponse>;
    return {
      supported: true,
      data: {
        items: Array.isArray(raw.items) ? raw.items : [],
        values: raw.values && typeof raw.values === "object" ? raw.values : {},
        ...(Array.isArray(raw.updated) ? { updated: raw.updated } : {}),
      },
    };
  },

  updateSystemSettings: async (patch: SystemSettingsPatch): Promise<SystemSettingsResponse> => {
    const res = await authFetch(`${getApiBase()}/api/admin/system-settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values: patch }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { detail?: string; error?: string } | null;
      throw new Error(body?.detail || body?.error || `HTTP ${res.status}`);
    }
    const raw = (await res.json()) as Partial<SystemSettingsResponse>;
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      values: raw.values && typeof raw.values === "object" ? raw.values : {},
      ...(Array.isArray(raw.updated) ? { updated: raw.updated } : {}),
    };
  },

  getAdminMetrics: (): Promise<AdminMetricsSnapshot> =>
    apiFetch<AdminMetricsSnapshot>("/api/admin/metrics", { skipCache: true }),

  getAdminMetricsHistory: (
    hours = 24,
    groupBy: "timeline" | "version" = "timeline",
  ): Promise<AdminMetricsHistoryResponse> => {
    const params = new URLSearchParams({
      hours: String(hours),
      group_by: groupBy,
    });
    return apiFetch<AdminMetricsHistoryResponse>(`/api/admin/metrics/history?${params.toString()}`, {
      skipCache: true,
    });
  },
};
