"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  getApiBase,
  type AdminMetricsSnapshot,
  type LatencyStats,
  type MetricsAnomaly,
} from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { isCollectorExchangeForbiddenError } from "@/lib/media-ticket";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, Skeleton } from "@/components/aurora/primitives";
import { AdminMetricsHistorySection } from "@/components/admin/AdminMetricsHistorySection";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";

type Flash = (tone: "ok" | "err", text: string) => void;

const AUTO_REFRESH_MS = 15_000;

function formatUptime(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const mins = Math.floor((safe % 3_600) / 60);
  const secs = safe % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(ms === 0 ? 0 : 1)} ms`;
}

function formatMetricNumber(val: number): string {
  if (!Number.isFinite(val)) return "—";
  return Number.isInteger(val) ? val.toLocaleString() : val.toFixed(2);
}

function isNotFoundError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /\bAPI 404\b|\bHTTP 404\b|\b404\b/.test(err.message);
}

export function AdminMetricsPanel({
  flash,
  onRequireElevation,
}: {
  flash: Flash;
  onRequireElevation?: () => void;
}) {
  const { t, locale } = useI18n();
  const [snapshot, setSnapshot] = useState<AdminMetricsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [copiedProm, setCopiedProm] = useState(false);
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadMetrics = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);
      setUnsupported(false);
      try {
        const data = await api.getAdminMetrics();
        if (!mountedRef.current) return;
        setSnapshot(data);
      } catch (e) {
        if (!mountedRef.current) return;
        if (isCollectorExchangeForbiddenError(e)) {
          onRequireElevation?.();
          return;
        }
        if (isNotFoundError(e)) {
          setUnsupported(true);
          setSnapshot(null);
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          setLoadError(msg);
          if (!opts?.silent) {
            flash("err", fmt(t.admin.metricsLoadError, { msg }));
          }
        }
      } finally {
        if (!mountedRef.current) return;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [flash, onRequireElevation, t.admin.metricsLoadError],
  );

  useEffect(() => {
    let active = true;
    api
      .getAdminMetrics()
      .then((data) => {
        if (!active) return;
        setSnapshot(data);
        setLoadError(null);
        setUnsupported(false);
      })
      .catch((e) => {
        if (!active) return;
        if (isCollectorExchangeForbiddenError(e)) {
          onRequireElevation?.();
          return;
        }
        if (isNotFoundError(e)) {
          setUnsupported(true);
          setSnapshot(null);
          setLoadError(null);
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          setLoadError(msg);
          setUnsupported(false);
          flash("err", fmt(t.admin.metricsLoadError, { msg }));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      });
    return () => {
      active = false;
    };
  }, [flash, onRequireElevation, t.admin.metricsLoadError]);

  useVisibilityPoll(
    () => loadMetrics({ silent: true }),
    {
      intervalMs: AUTO_REFRESH_MS,
      enabled: autoRefresh && !unsupported,
      immediate: false,
      tickOnVisible: true,
    },
  );

  const prometheusUrl = useMemo(() => {
    const base = getApiBase();
    if (base) return `${base.replace(/\/$/, "")}/api/admin/metrics?format=prometheus`;
    if (typeof window !== "undefined" && window.location?.origin) {
      return `${window.location.origin}/api/admin/metrics?format=prometheus`;
    }
    return "/api/admin/metrics?format=prometheus";
  }, []);

  const handleCopyPrometheus = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(prometheusUrl);
      } else {
        throw new Error("clipboard unavailable");
      }
      setCopiedProm(true);
      flash("ok", t.admin.metricsCopiedPrometheus);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedProm(false);
      }, 2500);
    } catch {
      flash("err", t.admin.metricsCopyFailed);
    }
  };

  const providerEntries = useMemo(() => {
    if (!snapshot?.ai_provider?.by_provider) return [];
    return Object.entries(snapshot.ai_provider.by_provider).sort((a, b) => b[1].calls - a[1].calls);
  }, [snapshot]);

  return (
    <div data-testid="admin-metrics-panel" className="flex flex-col gap-3.5 min-w-0">
      {/* Top bar: identity, uptime, refresh, auto-refresh toggle, copy Prometheus URL */}
      <Glass padding={16} radius={20}>
        <div className="flex flex-col gap-3 min-w-0">
          <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
            <div className="min-w-0 flex-1 basis-[240px]">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  style={{
                    fontSize: 15,
                    fontWeight: 600,
                    color: "var(--aurora-fg1)",
                    letterSpacing: "-0.01em",
                  }}
                >
                  {t.admin.metricsTitle}
                </span>
                {snapshot && (
                  <Chip
                    tone={snapshot.anomalies.length > 0 ? "danger" : "success"}
                    icon={snapshot.anomalies.length > 0 ? "alert" : "check_circle"}
                  >
                    {snapshot.anomalies.length > 0
                      ? fmt(t.admin.metricsStatusAnomalies, { count: snapshot.anomalies.length })
                      : t.admin.metricsStatusHealthy}
                  </Chip>
                )}
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: "var(--aurora-fg4)",
                  marginTop: 4,
                  lineHeight: 1.5,
                }}
              >
                {t.admin.metricsSubtitle}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]">
                <span style={{ fontSize: 12, color: "var(--aurora-fg2)", fontWeight: 500 }}>
                  {t.admin.metricsAutoRefresh}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoRefresh}
                  aria-label={t.admin.metricsAutoRefresh}
                  onClick={() => setAutoRefresh((v) => !v)}
                  style={{
                    position: "relative",
                    width: 36,
                    height: 20,
                    borderRadius: 9999,
                    border: "1px solid var(--aurora-border)",
                    background: autoRefresh ? "var(--aurora-accent)" : "var(--aurora-chip)",
                    cursor: "pointer",
                    padding: 2,
                    transition: "background-color 150ms ease",
                    flexShrink: 0,
                  }}
                >
                  <span
                    style={{
                      display: "block",
                      width: 14,
                      height: 14,
                      borderRadius: 9999,
                      background: "var(--aurora-surface-solid)",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.2)",
                      transform: autoRefresh ? "translateX(16px)" : "translateX(0px)",
                      transition: "transform 150ms ease",
                    }}
                  />
                </button>
              </div>

              <Btn
                variant="glass"
                size="sm"
                icon={copiedProm ? "check" : "copy"}
                onClick={() => void handleCopyPrometheus()}
              >
                {copiedProm ? t.admin.metricsCopiedPrometheus : t.admin.metricsCopyPrometheus}
              </Btn>

              <Btn
                size="sm"
                icon="refresh"
                onClick={() => {
                  void loadMetrics({ silent: Boolean(snapshot) });
                  setHistoryRefreshNonce((n) => n + 1);
                }}
                disabled={loading || refreshing}
              >
                {loading || refreshing ? t.admin.metricsRefreshing : t.admin.metricsRefresh}
              </Btn>
            </div>
          </div>

          {snapshot && (
            <div
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2.5 border-t border-[var(--aurora-border)] min-w-0"
              style={{ fontSize: 12, color: "var(--aurora-fg3)" }}
            >
              <MetaBadge label={t.admin.metricsPod} value={snapshot.pod_id} mono />
              <MetaBadge label={t.admin.metricsBuild} value={snapshot.build_sha.slice(0, 12)} mono />
              <MetaBadge label={t.admin.metricsUptime} value={formatUptime(snapshot.uptime_seconds)} />
              <span style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }}>
                {fmt(t.admin.metricsCapturedAt, {
                  time: new Date(snapshot.captured_at).toLocaleString(dateFmt),
                })}
              </span>
            </div>
          )}
        </div>
      </Glass>

      {/* Unavailable / 404 friendly state */}
      {!loading && unsupported && (
        <Glass padding={24} radius={20}>
          <div className="flex flex-col items-center text-center gap-2.5 py-3">
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg3)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="activity" size={18} />
            </div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {t.admin.metricsUnavailableTitle}
            </div>
            <div
              style={{
                fontSize: 12.5,
                color: "var(--aurora-fg4)",
                maxWidth: 480,
                lineHeight: 1.55,
              }}
            >
              {t.admin.metricsUnavailableDesc}
            </div>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void loadMetrics()}>
              {t.admin.metricsRefresh}
            </Btn>
          </div>
        </Glass>
      )}

      {/* Generic error state when no snapshot is loaded */}
      {!loading && !unsupported && loadError && !snapshot && (
        <Glass padding={20} radius={20}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Icon name="alert_circle" size={18} style={{ color: "var(--aurora-danger)" }} />
              <span style={{ fontSize: 13, color: "var(--aurora-danger)" }} className="break-all">
                {fmt(t.admin.metricsLoadError, { msg: loadError })}
              </span>
            </div>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void loadMetrics()}>
              {t.admin.metricsRefresh}
            </Btn>
          </div>
        </Glass>
      )}

      {/* Initial loading skeleton */}
      {loading && !snapshot && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {Array.from({ length: 6 }).map((_, idx) => (
            <Glass key={idx} padding={16} radius={18}>
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <Skeleton width="44%" height={16} />
                  <Skeleton width={68} height={20} radius={999} />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <Skeleton height={48} radius={10} />
                  <Skeleton height={48} radius={10} />
                  <Skeleton height={48} radius={10} />
                </div>
                <Skeleton height={34} radius={10} />
              </div>
            </Glass>
          ))}
        </div>
      )}

      {/* Anomaly banner */}
      {snapshot && (
        <AnomalyBanner
          anomalies={snapshot.anomalies}
          healthyLabel={t.admin.metricsStatusHealthy}
          anomaliesTitle={fmt(t.admin.metricsStatusAnomalies, { count: snapshot.anomalies.length })}
          criticalLabel={t.admin.metricsSeverityCritical}
          warnLabel={t.admin.metricsSeverityWarn}
          valueTemplate={t.admin.metricsAnomalyValue}
        />
      )}

      {/* 6 key-path metric cards */}
      {snapshot && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 min-w-0">
          {/* 1. Rolling Handover */}
          <MetricCard
            testId="metric-card-handover"
            icon="repeat"
            title={t.admin.metricsCardHandover}
            badge={
              snapshot.handover.failures > 0 ? (
                <Chip tone="danger">
                  {t.admin.metricsHandoverFailures}: {snapshot.handover.failures}
                </Chip>
              ) : (
                <Chip tone="neutral">
                  {fmt(t.admin.metricsSamples, { count: snapshot.handover.adopt_ms.count })}
                </Chip>
              )
            }
          >
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              <KpiTile label={t.admin.metricsHandoverDrains} value={snapshot.handover.drains} />
              <KpiTile label={t.admin.metricsHandoverAdopts} value={snapshot.handover.adopts} />
              <KpiTile
                label={t.admin.metricsHandoverSingleHop}
                value={snapshot.handover.single_hop_adopts}
              />
              <KpiTile
                label={t.admin.metricsHandoverDeferred}
                value={snapshot.handover.deferred_adopts}
              />
              <KpiTile
                label={t.admin.metricsHandoverFailures}
                value={snapshot.handover.failures}
                tone={snapshot.handover.failures > 0 ? "danger" : "neutral"}
              />
            </div>
            <LatencyBar
              label={t.admin.metricsHandoverAdoptLatency}
              stats={snapshot.handover.adopt_ms}
              p50Label={t.admin.metricsP50}
              p95Label={t.admin.metricsP95}
              p99Label={t.admin.metricsP99}
              samplesLabel={fmt(t.admin.metricsSamples, { count: snapshot.handover.adopt_ms.count })}
              noSamplesLabel={t.admin.metricsNoSamples}
            />
          </MetricCard>

          {/* 2. Realtime & SSE */}
          <MetricCard
            testId="metric-card-sse"
            icon="zap"
            title={t.admin.metricsCardSse}
            badge={
              <Chip tone="accent">
                {snapshot.sse.active_event_streams + snapshot.sse.active_run_streams}
              </Chip>
            }
          >
            <div className="grid grid-cols-2 gap-2">
              <KpiTile
                label={t.admin.metricsSseEventStreams}
                value={snapshot.sse.active_event_streams}
                tone={snapshot.sse.active_event_streams > 0 ? "accent" : "neutral"}
              />
              <KpiTile
                label={t.admin.metricsSseRunStreams}
                value={snapshot.sse.active_run_streams}
                tone={snapshot.sse.active_run_streams > 0 ? "accent" : "neutral"}
              />
            </div>
            <LatencyBar
              label={t.admin.metricsSseFirstChunk}
              stats={snapshot.sse.first_chunk_ms}
              p50Label={t.admin.metricsP50}
              p95Label={t.admin.metricsP95}
              p99Label={t.admin.metricsP99}
              samplesLabel={fmt(t.admin.metricsSamples, { count: snapshot.sse.first_chunk_ms.count })}
              noSamplesLabel={t.admin.metricsNoSamples}
            />
          </MetricCard>

          {/* 3. HTTP API Latency */}
          <MetricCard
            testId="metric-card-http"
            icon="server"
            title={t.admin.metricsCardHttp}
            badge={
              snapshot.http_api.status_5xx > 0 ? (
                <Chip tone="danger">5xx: {snapshot.http_api.status_5xx}</Chip>
              ) : (
                <Chip tone="success">5xx: 0</Chip>
              )
            }
          >
            <div className="grid grid-cols-2 gap-2">
              <KpiTile label={t.admin.metricsHttpRequests} value={snapshot.http_api.requests} />
              <KpiTile
                label={t.admin.metricsHttp5xx}
                value={snapshot.http_api.status_5xx}
                tone={snapshot.http_api.status_5xx > 0 ? "danger" : "neutral"}
              />
            </div>
            <LatencyBar
              label={t.admin.metricsHttpLatency}
              stats={snapshot.http_api.latency_ms}
              p50Label={t.admin.metricsP50}
              p95Label={t.admin.metricsP95}
              p99Label={t.admin.metricsP99}
              samplesLabel={fmt(t.admin.metricsSamples, { count: snapshot.http_api.latency_ms.count })}
              noSamplesLabel={t.admin.metricsNoSamples}
            />
          </MetricCard>

          {/* 4. Embedding */}
          <MetricCard
            testId="metric-card-embedding"
            icon="layers"
            title={t.admin.metricsCardEmbedding}
            badge={
              snapshot.embedding.errors > 0 ? (
                <Chip tone="warn">
                  {t.admin.metricsErrors}: {snapshot.embedding.errors}
                </Chip>
              ) : (
                <Chip tone="neutral">
                  {fmt(t.admin.metricsSamples, { count: snapshot.embedding.latency_ms.count })}
                </Chip>
              )
            }
          >
            <div className="grid grid-cols-2 gap-2">
              <KpiTile label={t.admin.metricsCalls} value={snapshot.embedding.calls} />
              <KpiTile
                label={t.admin.metricsErrors}
                value={snapshot.embedding.errors}
                tone={snapshot.embedding.errors > 0 ? "danger" : "neutral"}
              />
            </div>
            <LatencyBar
              label={t.admin.metricsLatency}
              stats={snapshot.embedding.latency_ms}
              p50Label={t.admin.metricsP50}
              p95Label={t.admin.metricsP95}
              p99Label={t.admin.metricsP99}
              samplesLabel={fmt(t.admin.metricsSamples, { count: snapshot.embedding.latency_ms.count })}
              noSamplesLabel={t.admin.metricsNoSamples}
            />
          </MetricCard>

          {/* 5. Device WebSocket Connections */}
          <MetricCard
            testId="metric-card-device-ws"
            icon="devices"
            title={t.admin.metricsCardDeviceWs}
            badge={
              <Chip tone={snapshot.device_ws.connected > 0 ? "success" : "neutral"}>
                {snapshot.device_ws.connected}
              </Chip>
            }
          >
            <div className="grid grid-cols-3 gap-2">
              <KpiTile
                label={t.admin.metricsWsConnected}
                value={snapshot.device_ws.connected}
                tone={snapshot.device_ws.connected > 0 ? "success" : "neutral"}
              />
              <KpiTile label={t.admin.metricsWsConnects} value={snapshot.device_ws.connects} />
              <KpiTile
                label={t.admin.metricsWsDisconnects}
                value={snapshot.device_ws.disconnects}
              />
            </div>
          </MetricCard>

          {/* 6. AI Provider Calls (spans full width when per-provider table is shown) */}
          <MetricCard
            testId="metric-card-ai"
            icon="sparkles"
            title={t.admin.metricsCardAi}
            className={providerEntries.length > 0 ? "md:col-span-2" : undefined}
            badge={
              snapshot.ai_provider.errors > 0 ? (
                <Chip tone="danger">
                  {t.admin.metricsErrors}: {snapshot.ai_provider.errors}
                </Chip>
              ) : (
                <Chip tone="neutral">
                  {fmt(t.admin.metricsSamples, { count: snapshot.ai_provider.latency_ms.count })}
                </Chip>
              )
            }
          >
            <div className="grid grid-cols-3 gap-2">
              <KpiTile label={t.admin.metricsCalls} value={snapshot.ai_provider.calls} />
              <KpiTile
                label={t.admin.metricsErrors}
                value={snapshot.ai_provider.errors}
                tone={snapshot.ai_provider.errors > 0 ? "danger" : "neutral"}
              />
              <KpiTile
                label={t.admin.metricsRetries}
                value={snapshot.ai_provider.retries}
                tone={snapshot.ai_provider.retries > 0 ? "warn" : "neutral"}
              />
            </div>
            <LatencyBar
              label={t.admin.metricsLatency}
              stats={snapshot.ai_provider.latency_ms}
              p50Label={t.admin.metricsP50}
              p95Label={t.admin.metricsP95}
              p99Label={t.admin.metricsP99}
              samplesLabel={fmt(t.admin.metricsSamples, { count: snapshot.ai_provider.latency_ms.count })}
              noSamplesLabel={t.admin.metricsNoSamples}
            />

            {providerEntries.length > 0 && (
              <div className="mt-1 pt-3 border-t border-[var(--aurora-border)] min-w-0">
                <div
                  style={{
                    fontSize: 11.5,
                    fontWeight: 600,
                    color: "var(--aurora-fg3)",
                    marginBottom: 8,
                  }}
                >
                  {t.admin.metricsByProvider}
                </div>
                <div className="overflow-x-auto min-w-0">
                  <table
                    data-testid="ai-provider-breakdown-table"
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
                        <th style={{ padding: "6px 8px 6px 0", fontWeight: 500 }}>
                          {t.admin.metricsProviderCol}
                        </th>
                        <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right" }}>
                          {t.admin.metricsCalls}
                        </th>
                        <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right" }}>
                          {t.admin.metricsErrors}
                        </th>
                        <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right" }}>
                          {t.admin.metricsRetries}
                        </th>
                        <th style={{ padding: "6px 8px", fontWeight: 500, textAlign: "right" }}>
                          {t.admin.metricsP50}
                        </th>
                        <th style={{ padding: "6px 0 6px 8px", fontWeight: 500, textAlign: "right" }}>
                          {t.admin.metricsP95}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {providerEntries.map(([provider, stats]) => (
                        <tr
                          key={provider}
                          style={{
                            borderBottom: "1px solid var(--aurora-border)",
                            color: "var(--aurora-fg2)",
                          }}
                        >
                          <td
                            style={{
                              padding: "7px 8px 7px 0",
                              fontFamily: "var(--font-mono)",
                              color: "var(--aurora-fg1)",
                              fontWeight: 500,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {provider}
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "right" }}>
                            {stats.calls.toLocaleString()}
                          </td>
                          <td
                            style={{
                              padding: "7px 8px",
                              textAlign: "right",
                              color: stats.errors > 0 ? "var(--aurora-danger)" : "var(--aurora-fg3)",
                              fontWeight: stats.errors > 0 ? 600 : 400,
                            }}
                          >
                            {stats.errors.toLocaleString()}
                          </td>
                          <td
                            style={{
                              padding: "7px 8px",
                              textAlign: "right",
                              color: stats.retries > 0 ? "var(--aurora-warn)" : "var(--aurora-fg3)",
                            }}
                          >
                            {stats.retries.toLocaleString()}
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                            {stats.latency_ms.count > 0 ? formatMs(stats.latency_ms.p50) : "—"}
                          </td>
                          <td
                            style={{
                              padding: "7px 0 7px 8px",
                              textAlign: "right",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {stats.latency_ms.count > 0 ? formatMs(stats.latency_ms.p95) : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </MetricCard>
        </div>
      )}

      {/* Cross-version performance trends (degrades gracefully if history API is unavailable) */}
      {!unsupported && (
        <AdminMetricsHistorySection
          currentBuildSha={snapshot?.build_sha}
          refreshNonce={historyRefreshNonce}
        />
      )}
    </div>
  );
}

function MetaBadge({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <span style={{ color: "var(--aurora-fg4)", fontSize: 11.5 }}>{label}</span>
      <span
        className="break-all"
        style={{
          color: "var(--aurora-fg1)",
          fontWeight: 500,
          fontSize: 12,
          fontFamily: mono ? "var(--font-mono)" : "inherit",
          background: mono ? "var(--aurora-surface-mute)" : "transparent",
          padding: mono ? "1px 6px" : 0,
          borderRadius: mono ? 5 : 0,
        }}
      >
        {value}
      </span>
    </span>
  );
}

function AnomalyBanner({
  anomalies,
  healthyLabel,
  anomaliesTitle,
  criticalLabel,
  warnLabel,
  valueTemplate,
}: {
  anomalies: MetricsAnomaly[];
  healthyLabel: string;
  anomaliesTitle: string;
  criticalLabel: string;
  warnLabel: string;
  valueTemplate: string;
}) {
  if (anomalies.length === 0) {
    return (
      <div
        data-testid="metrics-healthy-banner"
        className="flex items-center gap-2.5 px-4 py-3 rounded-2xl border min-w-0"
        style={{
          background: "var(--aurora-success-soft)",
          borderColor: "var(--aurora-border)",
          color: "var(--aurora-success)",
        }}
      >
        <Icon name="check_circle" size={16} />
        <span style={{ fontSize: 13, fontWeight: 500 }}>{healthyLabel}</span>
      </div>
    );
  }

  const hasCritical = anomalies.some((a) => a.severity === "critical");

  return (
    <div
      data-testid="metrics-anomaly-banner"
      role="alert"
      className="flex flex-col gap-2.5 p-4 rounded-2xl border min-w-0"
      style={{
        background: hasCritical ? "var(--aurora-danger-soft)" : "var(--aurora-warn-soft)",
        borderColor: hasCritical ? "var(--aurora-danger)" : "var(--aurora-warn)",
      }}
    >
      <div
        className="flex items-center gap-2 min-w-0"
        style={{
          color: hasCritical ? "var(--aurora-danger)" : "var(--aurora-warn)",
          fontSize: 13.5,
          fontWeight: 600,
        }}
      >
        <Icon name="alert" size={16} />
        <span>{anomaliesTitle}</span>
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        {anomalies.map((anomaly) => {
          const isCritical = anomaly.severity === "critical";
          return (
            <div
              key={`${anomaly.code}-${anomaly.value}`}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl border min-w-0"
              style={{
                background: "var(--aurora-surface-solid)",
                borderColor: "var(--aurora-border)",
              }}
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                <Chip tone={isCritical ? "danger" : "warn"}>
                  {isCritical ? criticalLabel : warnLabel}
                </Chip>
                <code
                  style={{
                    fontSize: 11,
                    fontFamily: "var(--font-mono)",
                    color: "var(--aurora-fg2)",
                    background: "var(--aurora-surface-mute)",
                    padding: "2px 6px",
                    borderRadius: 4,
                  }}
                >
                  {anomaly.code}
                </code>
                <span
                  style={{ fontSize: 12.5, color: "var(--aurora-fg1)", lineHeight: 1.4 }}
                  className="break-words"
                >
                  {anomaly.message}
                </span>
              </div>
              <span
                style={{
                  fontSize: 11.5,
                  color: "var(--aurora-fg3)",
                  fontVariantNumeric: "tabular-nums",
                  whiteSpace: "nowrap",
                }}
              >
                {fmt(valueTemplate, {
                  value: formatMetricNumber(anomaly.value),
                  threshold: formatMetricNumber(anomaly.threshold),
                })}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MetricCard({
  testId,
  icon,
  title,
  badge,
  className,
  children,
}: {
  testId: string;
  icon: IconName;
  title: string;
  badge?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Glass padding={16} radius={18} className={`min-w-0 ${className ?? ""}`}>
      <div data-testid={testId} className="flex flex-col gap-3 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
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
              <Icon name={icon} size={15} />
            </div>
            <span
              className="truncate"
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: "var(--aurora-fg1)",
                letterSpacing: "-0.01em",
              }}
            >
              {title}
            </span>
          </div>
          {badge && <div className="shrink-0">{badge}</div>}
        </div>
        {children}
      </div>
    </Glass>
  );
}

function KpiTile({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: number;
  tone?: "neutral" | "accent" | "success" | "warn" | "danger";
}) {
  const colorMap = {
    neutral: "var(--aurora-fg1)",
    accent: "var(--aurora-accent)",
    success: "var(--aurora-success)",
    warn: "var(--aurora-warn)",
    danger: "var(--aurora-danger)",
  };
  return (
    <div
      className="px-3 py-2.5 rounded-xl border min-w-0"
      style={{
        background: "var(--aurora-surface-mute)",
        borderColor: "var(--aurora-border)",
      }}
    >
      <div
        className="truncate"
        style={{ fontSize: 11, color: "var(--aurora-fg4)", fontWeight: 500 }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: 18,
          fontWeight: 600,
          color: colorMap[tone],
          marginTop: 2,
          letterSpacing: "-0.02em",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value.toLocaleString()}
      </div>
    </div>
  );
}

function LatencyBar({
  label,
  stats,
  p50Label,
  p95Label,
  p99Label,
  samplesLabel,
  noSamplesLabel,
}: {
  label: string;
  stats: LatencyStats;
  p50Label: string;
  p95Label: string;
  p99Label: string;
  samplesLabel: string;
  noSamplesLabel: string;
}) {
  const hasSamples = stats.count > 0;
  return (
    <div
      className="px-3 py-2.5 rounded-xl border min-w-0"
      style={{
        background: "var(--aurora-chip)",
        borderColor: "var(--aurora-border)",
      }}
    >
      <div className="flex items-center justify-between gap-2 mb-2 min-w-0">
        <span style={{ fontSize: 11.5, color: "var(--aurora-fg3)", fontWeight: 500 }}>
          {label}
        </span>
        <span
          style={{
            fontSize: 11,
            color: "var(--aurora-fg4)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {hasSamples ? samplesLabel : noSamplesLabel}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2 min-w-0">
        {[
          { k: p50Label, v: stats.p50 },
          { k: p95Label, v: stats.p95 },
          { k: p99Label, v: stats.p99 },
        ].map((item) => (
          <div key={item.k} className="min-w-0">
            <div style={{ fontSize: 10.5, color: "var(--aurora-fg4)", fontWeight: 600 }}>
              {item.k}
            </div>
            <div
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: hasSamples ? "var(--aurora-fg1)" : "var(--aurora-fg4)",
                fontVariantNumeric: "tabular-nums",
                marginTop: 1,
              }}
            >
              {hasSamples ? formatMs(item.v) : "—"}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
