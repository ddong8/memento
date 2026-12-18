"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type AdminMetricsHistoryPoint,
  type AdminMetricsHistoryResponse,
  type AdminMetricsVersionSummary,
} from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Chip, Glass, Skeleton } from "@/components/aurora/primitives";

type RangeHours = 24 | 168 | 720;
type ChartMetricKey = "http_p95_ms" | "sse_first_chunk_p95_ms" | "ai_p95_ms" | "http_5xx";

function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(ms === 0 ? 0 : 1)} ms`;
}

function formatPct(val: number): string {
  if (!Number.isFinite(val) || val < 0) return "0%";
  if (val === 0) return "0%";
  if (val < 0.1) return `${val.toFixed(2)}%`;
  return `${val.toFixed(1)}%`;
}

function shortSha(sha: string | undefined): string {
  if (!sha) return "unknown";
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

function formatShortTime(iso: string, dateFmt: string, hours: RangeHours): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (hours <= 24) {
    return d.toLocaleTimeString(dateFmt, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(dateFmt, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function formatWindowRange(firstIso: string, lastIso: string, dateFmt: string): string {
  const f = new Date(firstIso);
  const l = new Date(lastIso);
  if (Number.isNaN(f.getTime()) || Number.isNaN(l.getTime())) return "—";
  const opts: Intl.DateTimeFormatOptions = { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };
  const fs = f.toLocaleString(dateFmt, opts);
  const ls = l.toLocaleString(dateFmt, opts);
  return fs === ls ? fs : `${fs} ~ ${ls}`;
}

function isUnsupportedStatus(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /\bAPI (404|405|501)\b|\bHTTP (404|405|501)\b|\b404\b/.test(err.message);
}

/** Downsample long series into at most maxBars buckets while preserving version transitions. */
function bucketSeries(points: AdminMetricsHistoryPoint[], maxBars = 36): AdminMetricsHistoryPoint[] {
  if (points.length <= maxBars) return points;
  const step = Math.ceil(points.length / maxBars);
  const out: AdminMetricsHistoryPoint[] = [];
  for (let i = 0; i < points.length; i += step) {
    const slice = points.slice(i, i + step);
    const last = slice[slice.length - 1]!;
    out.push({
      ...last,
      http_requests: slice.reduce((acc, p) => acc + p.http_requests, 0),
      http_5xx: slice.reduce((acc, p) => acc + p.http_5xx, 0),
      http_p50_ms: Math.max(...slice.map((p) => p.http_p50_ms)),
      http_p95_ms: Math.max(...slice.map((p) => p.http_p95_ms)),
      http_p99_ms: Math.max(...slice.map((p) => p.http_p99_ms)),
      sse_first_chunk_p95_ms: Math.max(...slice.map((p) => p.sse_first_chunk_p95_ms)),
      ai_calls: slice.reduce((acc, p) => acc + p.ai_calls, 0),
      ai_errors: slice.reduce((acc, p) => acc + p.ai_errors, 0),
      ai_p95_ms: Math.max(...slice.map((p) => p.ai_p95_ms)),
      anomalies_count: slice.reduce((acc, p) => acc + p.anomalies_count, 0),
    });
  }
  return out;
}

export function AdminMetricsHistorySection({
  currentBuildSha,
  refreshNonce,
}: {
  currentBuildSha?: string;
  refreshNonce: number;
}) {
  const { t, locale } = useI18n();
  const [hours, setHours] = useState<RangeHours>(24);
  const [metricKey, setMetricKey] = useState<ChartMetricKey>("http_p95_ms");
  const [history, setHistory] = useState<AdminMetricsHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);

  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadHistory = useCallback(async (targetHours: RangeHours) => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setUnavailable(false);
    try {
      const data = await api.getAdminMetricsHistory(targetHours, "timeline");
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      const validSeries = Array.isArray(data?.series) ? data.series : [];
      const validVersions = Array.isArray(data?.by_version) ? data.by_version : [];
      if (!data || (!Array.isArray(data.series) && !Array.isArray(data.by_version))) {
        setHistory(null);
        setUnavailable(true);
      } else {
        setHistory({
          hours: typeof data.hours === "number" ? data.hours : targetHours,
          group_by: data.group_by === "version" ? "version" : "timeline",
          series: validSeries,
          by_version: validVersions,
        });
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      // Graceful degradation on 404 or transient errors without disrupting live snapshot
      setHistory(null);
      setUnavailable(isUnsupportedStatus(err) || true);
    } finally {
      if (mountedRef.current && reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadHistory(hours);
  }, [hours, refreshNonce, loadHistory]);

  const bars = useMemo(() => bucketSeries(history?.series ?? [], 36), [history]);
  const versions = useMemo<AdminMetricsVersionSummary[]>(() => {
    const rows = history?.by_version ?? [];
    return [...rows].sort((a, b) => new Date(b.last_seen).getTime() - new Date(a.last_seen).getTime());
  }, [history]);

  const metricStats = useMemo(() => {
    if (bars.length === 0) return { max: 0, avg: 0 };
    const values = bars.map((p) => Number(p[metricKey]) || 0);
    const max = Math.max(...values, 0);
    const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
    return { max, avg };
  }, [bars, metricKey]);

  const maxVersionHttpP95 = useMemo(() => {
    if (versions.length === 0) return 0;
    return Math.max(...versions.map((v) => v.http_p95_ms || 0), 0);
  }, [versions]);

  const rangeOptions: Array<{ value: RangeHours; label: string }> = [
    { value: 24, label: t.admin.metricsHistoryRange24h },
    { value: 168, label: t.admin.metricsHistoryRange7d },
    { value: 720, label: t.admin.metricsHistoryRange30d },
  ];

  const metricOptions: Array<{ key: ChartMetricKey; label: string; isCount?: boolean }> = [
    { key: "http_p95_ms", label: t.admin.metricsHistoryMetricHttpP95 },
    { key: "sse_first_chunk_p95_ms", label: t.admin.metricsHistoryMetricSseP95 },
    { key: "ai_p95_ms", label: t.admin.metricsHistoryMetricAiP95 },
    { key: "http_5xx", label: t.admin.metricsHistoryMetricHttp5xx, isCount: true },
  ];

  const activeMetric = metricOptions.find((m) => m.key === metricKey) ?? metricOptions[0]!;
  const formatMetricVal = (v: number) => (activeMetric.isCount ? Math.round(v).toLocaleString() : formatLatencyMs(v));

  const hasData = bars.length > 0 || versions.length > 0;

  return (
    <Glass padding={16} radius={20} className="min-w-0">
      <div data-testid="admin-metrics-history-section" className="flex flex-col gap-3.5 min-w-0">
        {/* Header + range selector */}
        <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
          <div className="flex items-start gap-2.5 min-w-0 flex-1 basis-[240px]">
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 9,
                background: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Icon name="activity" size={15} />
            </div>
            <div className="min-w-0">
              <div style={{ fontSize: 14.5, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.01em" }}>
                {t.admin.metricsHistoryTitle}
              </div>
              <div style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 2, lineHeight: 1.45 }}>
                {t.admin.metricsHistorySubtitle}
              </div>
            </div>
          </div>

          <div
            role="group"
            aria-label={t.admin.metricsHistoryTitle}
            className="inline-flex items-center p-0.5 rounded-lg border shrink-0"
            style={{
              background: "var(--aurora-chip)",
              borderColor: "var(--aurora-border)",
              gap: 2,
            }}
          >
            {rangeOptions.map((opt) => {
              const active = hours === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`metrics-history-range-${opt.value}`}
                  aria-pressed={active}
                  onClick={() => setHours(opt.value)}
                  style={{
                    padding: "4px 10px",
                    fontSize: 12,
                    fontWeight: active ? 600 : 500,
                    border: 0,
                    borderRadius: 6,
                    cursor: "pointer",
                    background: active ? "var(--aurora-surface-solid)" : "transparent",
                    color: active ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Loading skeleton */}
        {loading && !history && (
          <div className="flex flex-col gap-3">
            <Skeleton height={116} radius={12} />
            <Skeleton height={88} radius={12} />
          </div>
        )}

        {/* Unavailable / 404 graceful degradation */}
        {!loading && unavailable && (
          <div
            data-testid="metrics-history-unavailable"
            className="px-3.5 py-4 rounded-xl border text-center"
            style={{
              background: "var(--aurora-surface-mute)",
              borderColor: "var(--aurora-border)",
              fontSize: 12.5,
              color: "var(--aurora-fg4)",
            }}
          >
            {t.admin.metricsHistoryUnavailable}
          </div>
        )}

        {/* Empty state */}
        {!loading && !unavailable && !hasData && (
          <div
            data-testid="metrics-history-empty"
            className="px-3.5 py-4 rounded-xl border text-center"
            style={{
              background: "var(--aurora-surface-mute)",
              borderColor: "var(--aurora-border)",
              fontSize: 12.5,
              color: "var(--aurora-fg4)",
            }}
          >
            {t.admin.metricsHistoryEmpty}
          </div>
        )}

        {/* Timeline lightweight pure-CSS bar chart */}
        {!unavailable && bars.length > 0 && (
          <div
            className="p-3.5 rounded-xl border flex flex-col gap-3 min-w-0"
            style={{
              background: "var(--aurora-surface-mute)",
              borderColor: "var(--aurora-border)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg2)" }}>
                  {t.admin.metricsHistoryTimelineTitle}
                </span>
                <span style={{ fontSize: 11, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
                  {fmt(t.admin.metricsHistoryPoints, { count: history?.series.length ?? bars.length })}
                </span>
                <span style={{ fontSize: 11, color: "var(--aurora-fg3)", fontVariantNumeric: "tabular-nums" }}>
                  · {fmt(t.admin.metricsHistoryPeak, { value: formatMetricVal(metricStats.max) })}
                </span>
                <span style={{ fontSize: 11, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
                  · {fmt(t.admin.metricsHistoryAvg, { value: formatMetricVal(metricStats.avg) })}
                </span>
              </div>

              <div className="flex items-center gap-1 flex-wrap">
                {metricOptions.map((opt) => {
                  const active = opt.key === metricKey;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      data-testid={`metrics-history-metric-${opt.key}`}
                      aria-pressed={active}
                      onClick={() => setMetricKey(opt.key)}
                      style={{
                        padding: "3px 8px",
                        fontSize: 11.5,
                        fontWeight: active ? 600 : 500,
                        borderRadius: 7,
                        border: "1px solid",
                        borderColor: active ? "var(--aurora-accent)" : "var(--aurora-border)",
                        background: active ? "var(--aurora-accent-soft)" : "var(--aurora-surface-solid)",
                        color: active ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="overflow-x-auto min-w-0 pb-1">
              <div
                data-testid="metrics-history-timeline-bars"
                className="flex items-end gap-1.5 min-w-[320px]"
                style={{ height: 112 }}
              >
                {bars.map((point, index) => {
                  const raw = Number(point[metricKey]) || 0;
                  const pct = metricStats.max > 0 ? Math.max(6, Math.round((raw / metricStats.max) * 100)) : 6;
                  const prevSha = index > 0 ? bars[index - 1]?.build_sha : point.build_sha;
                  const versionChanged = index > 0 && point.build_sha !== prevSha;
                  const barColor =
                    metricKey === "http_5xx"
                      ? raw > 0
                        ? "var(--aurora-danger)"
                        : "var(--aurora-chip)"
                      : point.anomalies_count > 0
                        ? "var(--aurora-warn)"
                        : "var(--aurora-accent)";
                  const labelText = `${formatShortTime(point.captured_at, dateFmt, hours)} · ${shortSha(point.build_sha)} · ${activeMetric.label}: ${formatMetricVal(raw)}`;
                  return (
                    <div
                      key={`${point.captured_at}-${index}`}
                      className="flex-1 min-w-[10px] h-full flex flex-col justify-end items-center relative"
                      style={{
                        borderLeft: versionChanged ? "1px dashed var(--aurora-warn)" : "none",
                        paddingLeft: versionChanged ? 3 : 0,
                      }}
                      aria-label={labelText}
                    >
                      <div
                        data-testid="metrics-history-bar"
                        style={{
                          width: "100%",
                          maxWidth: 26,
                          height: `${pct}%`,
                          borderRadius: "4px 4px 2px 2px",
                          background: barColor,
                          transition: "height 160ms ease",
                        }}
                      />
                    </div>
                  );
                })}
              </div>

              {/* Start / middle / end time axis labels */}
              <div
                className="flex items-center justify-between mt-1.5 min-w-[320px]"
                style={{ fontSize: 10.5, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}
              >
                <span>{formatShortTime(bars[0]!.captured_at, dateFmt, hours)}</span>
                {bars.length >= 3 && (
                  <span>{formatShortTime(bars[Math.floor(bars.length / 2)]!.captured_at, dateFmt, hours)}</span>
                )}
                <span>{formatShortTime(bars[bars.length - 1]!.captured_at, dateFmt, hours)}</span>
              </div>
            </div>
          </div>
        )}

        {/* Cross-version comparison table */}
        {!unavailable && versions.length > 0 && (
          <div className="flex flex-col gap-2 min-w-0">
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg2)" }}>
              {t.admin.metricsHistoryVersionTableTitle}
            </div>
            <div className="overflow-x-auto min-w-0">
              <table
                data-testid="metrics-history-version-table"
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: 12,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <thead>
                  <tr
                    style={{
                      borderBottom: "1px solid var(--aurora-border)",
                      color: "var(--aurora-fg4)",
                      textAlign: "left",
                    }}
                  >
                    <th style={{ padding: "6px 8px 6px 0", fontWeight: 500, whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColVersion}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColSamples}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColWindow}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColRequests}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColErrorRate}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColHttpLatency}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColSseP95}
                    </th>
                    <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColAi}
                    </th>
                    <th style={{ padding: "6px 0 6px 8px", fontWeight: 500, textAlign: "right", whiteSpace: "nowrap" }}>
                      {t.admin.metricsHistoryColAiP95}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {versions.map((ver) => {
                    const isCurrent = Boolean(
                      currentBuildSha &&
                        (ver.build_sha === currentBuildSha ||
                          currentBuildSha.startsWith(ver.build_sha) ||
                          ver.build_sha.startsWith(currentBuildSha)),
                    );
                    const p95Ratio =
                      maxVersionHttpP95 > 0 ? Math.max(8, Math.round((ver.http_p95_ms / maxVersionHttpP95) * 100)) : 0;
                    return (
                      <tr
                        key={ver.build_sha}
                        data-testid={`metrics-version-row-${shortSha(ver.build_sha)}`}
                        style={{
                          borderBottom: "1px solid var(--aurora-border)",
                          color: "var(--aurora-fg2)",
                        }}
                      >
                        <td style={{ padding: "8px 8px 8px 0", whiteSpace: "nowrap" }}>
                          <div className="inline-flex items-center gap-1.5">
                            <code
                              style={{
                                fontFamily: "var(--font-mono)",
                                fontSize: 11.5,
                                fontWeight: 600,
                                color: "var(--aurora-fg1)",
                                background: "var(--aurora-surface-mute)",
                                padding: "2px 6px",
                                borderRadius: 5,
                              }}
                            >
                              {shortSha(ver.build_sha)}
                            </code>
                            {isCurrent && <Chip tone="accent">{t.admin.metricsHistoryCurrentTag}</Chip>}
                          </div>
                        </td>
                        <td style={{ padding: "8px", textAlign: "right", color: "var(--aurora-fg3)" }}>
                          {ver.samples.toLocaleString()}
                        </td>
                        <td style={{ padding: "8px", color: "var(--aurora-fg4)", whiteSpace: "nowrap", fontSize: 11.5 }}>
                          {formatWindowRange(ver.first_seen, ver.last_seen, dateFmt)}
                        </td>
                        <td style={{ padding: "8px", textAlign: "right", color: "var(--aurora-fg1)" }}>
                          {ver.http_requests.toLocaleString()}
                        </td>
                        <td
                          style={{
                            padding: "8px",
                            textAlign: "right",
                            whiteSpace: "nowrap",
                            color: ver.http_5xx > 0 ? "var(--aurora-danger)" : "var(--aurora-fg3)",
                            fontWeight: ver.http_5xx > 0 ? 600 : 400,
                          }}
                        >
                          {ver.http_5xx.toLocaleString()} ({formatPct(ver.error_rate_pct)})
                        </td>
                        <td style={{ padding: "8px", minWidth: 168 }}>
                          <div className="flex flex-col gap-1">
                            <span style={{ whiteSpace: "nowrap", color: "var(--aurora-fg1)" }}>
                              {formatLatencyMs(ver.http_p50_ms)} / <strong>{formatLatencyMs(ver.http_p95_ms)}</strong> /{" "}
                              {formatLatencyMs(ver.http_p99_ms)}
                            </span>
                            {p95Ratio > 0 && (
                              <div
                                style={{
                                  width: "100%",
                                  height: 4,
                                  borderRadius: 999,
                                  background: "var(--aurora-chip)",
                                  overflow: "hidden",
                                }}
                              >
                                <div
                                  style={{
                                    width: `${p95Ratio}%`,
                                    height: "100%",
                                    borderRadius: 999,
                                    background: isCurrent ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        </td>
                        <td style={{ padding: "8px", textAlign: "right", whiteSpace: "nowrap" }}>
                          {formatLatencyMs(ver.sse_first_chunk_p95_ms)}
                        </td>
                        <td
                          style={{
                            padding: "8px",
                            textAlign: "right",
                            whiteSpace: "nowrap",
                            color: ver.ai_errors > 0 ? "var(--aurora-warn)" : "var(--aurora-fg3)",
                          }}
                        >
                          {ver.ai_calls.toLocaleString()} ({formatPct(ver.ai_error_rate_pct)})
                        </td>
                        <td style={{ padding: "8px 0 8px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                          {formatLatencyMs(ver.ai_p95_ms)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Glass>
  );
}
