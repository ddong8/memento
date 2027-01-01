"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api, DailyDate } from "@/lib/api-client";
import { SOFT_REFRESH_EVENT, type SoftRefreshEventDetail } from "@/components/layout/MobilePullToRefresh";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { fmt, useI18n } from "@/lib/i18n";
import { computeTokenCacheHitPct, formatTokenCompact, formatTokenReadable } from "@/lib/token-format";
import { Btn, Glass, Skeleton, TopBar, SectionLabel } from "@/components/aurora/primitives";
import { ToolGlyph } from "@/components/aurora/Icon";

type CalendarMetric = "messages" | "tokens";

export const DAILY_MAX_HISTORY_DAYS = 3650;
export const DAILY_DEFAULT_DAYS = 365;

/** Compute expanded lookback window (days) when navigating into earlier months/years without a 365-day ceiling. */
export function computeNeededHistoryDays(targetMonthStart: Date, currentDays: number, nowMs = Date.now()): number {
  const diffDays = Math.ceil((nowMs - targetMonthStart.getTime()) / 86_400_000) + 60;
  if (diffDays <= currentDays) return currentDays;
  return Math.min(DAILY_MAX_HISTORY_DAYS, Math.max(currentDays + 365, diffDays));
}

/** Return YYYY-MM key for a Date (local). */
function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(key: string, locale: string): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString(locale, { year: "numeric", month: "long" });
}

interface DayDataEntry {
  count: number;
  tools: string[];
  tokensTotal: number;
  tokensInput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  tokensOutput: number;
  tokenCalls: number;
}

/** Fills a 5–6 row month grid: Mon→Sun, with day numbers, message counts, and daily tokens. */
interface CalendarCell {
  date: string | null;
  day: number | null;
  count: number;
  tools: string[];
  tokensTotal: number;
  tokensInput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  tokensOutput: number;
  tokenCalls: number;
  inMonth: boolean;
}

function buildMonthGrid(monthKeyStr: string, data: Map<string, DayDataEntry>): CalendarCell[] {
  const [y, m] = monthKeyStr.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const lastDay = new Date(y, m, 0).getDate();
  const firstWeekday = (first.getDay() + 6) % 7;

  const emptyCell = (): CalendarCell => ({
    date: null,
    day: null,
    count: 0,
    tools: [],
    tokensTotal: 0,
    tokensInput: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    tokensOutput: 0,
    tokenCalls: 0,
    inMonth: false,
  });

  const cells: CalendarCell[] = [];
  for (let i = 0; i < firstWeekday; i++) {
    cells.push(emptyCell());
  }
  for (let d = 1; d <= lastDay; d++) {
    const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const entry = data.get(iso);
    cells.push({
      date: iso,
      day: d,
      count: entry?.count ?? 0,
      tools: entry?.tools ?? [],
      tokensTotal: entry?.tokensTotal ?? 0,
      tokensInput: entry?.tokensInput ?? 0,
      tokensCacheRead: entry?.tokensCacheRead ?? 0,
      tokensCacheWrite: entry?.tokensCacheWrite ?? 0,
      tokensOutput: entry?.tokensOutput ?? 0,
      tokenCalls: entry?.tokenCalls ?? 0,
      inMonth: true,
    });
  }
  while (cells.length % 7 !== 0) {
    cells.push(emptyCell());
  }
  return cells;
}

let cachedDailyDates: DailyDate[] | null = null;
let cachedDailyDays: number = DAILY_DEFAULT_DAYS;

/** Clear module-level daily dates cache on logout, account switch, or API base switch. */
export function clearDailyClientCache(): void {
  cachedDailyDates = null;
  cachedDailyDays = DAILY_DEFAULT_DAYS;
}

registerAskCacheCleanup(clearDailyClientCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearDailyClientCache);
}

export default function DailyPage() {
  const [allDates, setAllDates] = useState<DailyDate[]>(() => cachedDailyDates || []);
  const [days, setDays] = useState<number>(() => cachedDailyDays);
  // Start as true only when there is no memory cache, eliminating page switch flicker
  const [loading, setLoading] = useState(() => !cachedDailyDates);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => monthKey(new Date()));
  const [metric, setMetric] = useState<CalendarMetric>("messages");
  const { t, locale } = useI18n();

  useEffect(() => {
    let cancelled = false;
    const loadDates = () =>
      api
        .getDailyDates(days)
        .then((d) => {
          if (!cancelled) {
            const rows = Array.isArray(d) ? d : [];
            cachedDailyDates = rows;
            cachedDailyDays = days;
            setAllDates(rows);
          }
        })
        .catch(console.error)
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    void loadDates();

    const onSoftRefresh = (e: Event) => {
      const detail = (e as CustomEvent<SoftRefreshEventDetail>).detail;
      if (detail?.pathname && !detail.pathname.startsWith("/daily")) return;
      detail?.register?.(loadDates());
    };
    window.addEventListener(SOFT_REFRESH_EVENT, onSoftRefresh);
    return () => {
      cancelled = true;
      window.removeEventListener(SOFT_REFRESH_EVENT, onSoftRefresh);
    };
  }, [days]);

  // Map: YYYY-MM-DD → {count, tools, tokens...}
  const dayMap = useMemo(() => {
    const m = new Map<string, DayDataEntry>();
    for (const d of allDates) {
      m.set(d.date, {
        count: d.message_count ?? d.document_count ?? 0,
        tools: d.tools ?? [],
        tokensTotal: d.tokens_total ?? 0,
        tokensInput: d.tokens_input ?? 0,
        tokensCacheRead: d.tokens_cache_read ?? 0,
        tokensCacheWrite: d.tokens_cache_write ?? 0,
        tokensOutput: d.tokens_output ?? 0,
        tokenCalls: d.token_calls ?? 0,
      });
    }
    return m;
  }, [allDates]);

  const cells = useMemo(() => buildMonthGrid(selectedMonth, dayMap), [selectedMonth, dayMap]);
  const monthCells = cells.filter((c) => c.inMonth);

  const monthTotal = monthCells.reduce((s, c) => s + c.count, 0);
  const activeDays = monthCells.filter((c) => c.count > 0 || c.tokensTotal > 0).length;
  const msgActiveDays = monthCells.filter((c) => c.count > 0).length;
  const busiestDay = monthCells.reduce<CalendarCell | null>(
    (best, c) => (c.count > (best?.count ?? 0) ? c : best),
    null,
  );
  const dailyAvg = msgActiveDays ? Math.round(monthTotal / msgActiveDays) : 0;
  const maxCount = Math.max(1, ...monthCells.map((c) => c.count));

  const monthTokensTotal = monthCells.reduce((s, c) => s + c.tokensTotal, 0);
  const monthTokensInput = monthCells.reduce((s, c) => s + c.tokensInput, 0);
  const monthTokensCacheRead = monthCells.reduce((s, c) => s + c.tokensCacheRead, 0);
  const monthTokensCacheWrite = monthCells.reduce((s, c) => s + c.tokensCacheWrite, 0);
  const monthTokensOutput = monthCells.reduce((s, c) => s + c.tokensOutput, 0);
  const monthTokenCalls = monthCells.reduce((s, c) => s + c.tokenCalls, 0);
  const tokenActiveDays = monthCells.filter((c) => c.tokensTotal > 0).length;
  const dailyAvgTokens = tokenActiveDays ? Math.round(monthTokensTotal / tokenActiveDays) : 0;
  const peakTokenDay = monthCells.reduce<CalendarCell | null>(
    (best, c) => (c.tokensTotal > (best?.tokensTotal ?? 0) ? c : best),
    null,
  );
  const maxTokens = Math.max(1, ...monthCells.map((c) => c.tokensTotal));
  const monthCacheHitPct = computeTokenCacheHitPct(monthTokensInput, monthTokensCacheRead, monthTokensCacheWrite);

  const now = new Date();
  const currentMonthStr = monthKey(now);
  const [selYear, selMonth] = selectedMonth.split("-").map(Number);

  const navigateToMonth = (nextDate: Date) => {
    const cap = new Date(now.getFullYear(), now.getMonth(), 1);
    const clamped = nextDate.getTime() > cap.getTime() ? cap : nextDate;
    setSelectedMonth(monthKey(clamped));
    const needed = computeNeededHistoryDays(clamped, days);
    if (needed > days) {
      setDays(needed);
    }
  };

  const goMonth = (delta: number) => {
    navigateToMonth(new Date(selYear, selMonth - 1 + delta, 1));
  };

  const goYear = (delta: number) => {
    navigateToMonth(new Date(selYear + delta, selMonth - 1, 1));
  };

  const isCurrentMonth = selectedMonth === currentMonthStr;
  const canGoNextYear = selYear < now.getFullYear();
  const isZh = locale.startsWith("zh");
  const weekLabels = isZh ? ["一", "二", "三", "四", "五", "六", "日"] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar
        title={t.daily.title}
        subtitle={
          isZh
            ? "跨设备、跨工具每日沉淀的编程对话与 Token 消耗日历"
            : "Daily conversations & token telemetry across all tools"
        }
        right={
          <div className="flex items-center flex-wrap gap-1.5 justify-end">
            <Btn variant="glass" size="sm" onClick={() => goYear(-1)}>
              {t.daily.prevYear}
            </Btn>
            <Btn variant="glass" size="sm" icon="chevron_left" onClick={() => goMonth(-1)}>
              {isZh ? "上月" : "Prev"}
            </Btn>
            {!isCurrentMonth && (
              <Btn variant="glass" size="sm" onClick={() => setSelectedMonth(currentMonthStr)}>
                {t.daily.thisMonth}
              </Btn>
            )}
            <Btn
              variant="glass"
              size="sm"
              iconRight="chevron_right"
              onClick={() => goMonth(1)}
              disabled={isCurrentMonth}
            >
              {isZh ? "下月" : "Next"}
            </Btn>
            {canGoNextYear && (
              <Btn variant="glass" size="sm" onClick={() => goYear(1)}>
                {t.daily.nextYear}
              </Btn>
            )}
          </div>
        }
      />

      <div className="grid gap-5 lg:[grid-template-columns:minmax(0,1fr)_316px] grid-cols-1">
        {/* Calendar */}
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2 mb-1">
            <SectionLabel style={{ margin: 0 }}>{monthLabel(selectedMonth, locale)}</SectionLabel>
            <div className="memento-segmented-track text-[11.5px]" role="tablist" aria-label={t.daily.title}>
              <button
                type="button"
                role="tab"
                aria-selected={metric === "messages"}
                onClick={() => setMetric("messages")}
                className="memento-segmented-pill"
              >
                {t.daily.metricMessages}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={metric === "tokens"}
                onClick={() => setMetric("tokens")}
                className="memento-segmented-pill"
              >
                {t.daily.metricTokens}
              </button>
            </div>
          </div>

          <Glass padding={0} radius={16} style={{ overflow: "hidden", marginTop: 8 }}>
            {/* Day-of-week header */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
                borderBottom: "1px solid var(--aurora-border)",
                background: "var(--aurora-thinking-header)",
              }}
            >
              {weekLabels.map((d) => (
                <div
                  key={d}
                  className="px-1.5 sm:px-3 py-2 text-[10px] sm:text-[11px] text-center sm:text-left"
                  style={{
                    color: "var(--aurora-fg3)",
                    textTransform: "uppercase",
                    letterSpacing: "0.06em",
                    fontWeight: 600,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {d}
                </div>
              ))}
            </div>
            {/* Cells */}
            {loading && allDates.length === 0 ? (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gap: 6, padding: 10 }}>
                {Array.from({ length: 35 }).map((_, i) => (
                  <Skeleton key={i} width="100%" height={76} radius={10} />
                ))}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))" }}>
                {cells.map((c, i) => {
                  const intensity =
                    metric === "tokens"
                      ? c.tokensTotal > 0
                        ? c.tokensTotal / maxTokens
                        : 0
                      : c.count > 0
                        ? c.count / maxCount
                        : 0;
                  return (
                    <DayCell
                      key={i}
                      cell={c}
                      metric={metric}
                      intensity={intensity}
                      isLast={i >= cells.length - 7}
                      isEndOfRow={(i + 1) % 7 === 0}
                    />
                  );
                })}
              </div>
            )}
          </Glass>
        </div>

        {/* Right stats column: Messages overview + Monthly Token card */}
        <div className="space-y-4">
          <div>
            <SectionLabel>{isZh ? "本月概览" : "This month"}</SectionLabel>
            <Glass padding={18} radius={16}>
              {loading && allDates.length === 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <Skeleton width={96} height={32} radius={8} />
                  <Skeleton width="68%" height={13} />
                  <div style={{ height: 1, background: "var(--aurora-border)", margin: "4px 0" }} />
                  <Skeleton width="100%" height={16} />
                  <Skeleton width="100%" height={16} />
                  <Skeleton width="100%" height={16} />
                </div>
              ) : (
                <>
                  <div
                    style={{
                      fontSize: 30,
                      fontWeight: 600,
                      color: "var(--aurora-fg1)",
                      letterSpacing: "-0.03em",
                      lineHeight: 1.05,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {monthTotal.toLocaleString()}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 4 }}>
                    {t.daily.title} · {isZh ? `${activeDays} 天活跃` : `${activeDays} active days`}
                  </div>
                  <div style={{ height: 1, background: "var(--aurora-border)", margin: "12px 0" }} />

                  <StatRow label={isZh ? "日均沉淀" : "Daily average"} value={dailyAvg.toLocaleString()} />
                  <StatRow
                    label={isZh ? "峰值单日" : "Busiest day"}
                    value={
                      busiestDay && busiestDay.count > 0
                        ? `${busiestDay.day}${isZh ? "日" : ""} · ${busiestDay.count.toLocaleString()}`
                        : "—"
                    }
                  />
                  <StatRow label={isZh ? "活跃天数" : "Active days"} value={`${activeDays} / ${monthCells.length}`} />

                  {allDates.length === 0 && (
                    <p style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 14 }}>{t.daily.noActivity}</p>
                  )}
                </>
              )}
            </Glass>
          </div>

          {/* Monthly Token consumption card */}
          <div>
            <SectionLabel>{t.daily.monthlyTokens}</SectionLabel>
            <Glass padding={18} radius={16}>
              {loading && allDates.length === 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <Skeleton width={116} height={30} radius={8} />
                  <Skeleton width="72%" height={13} />
                  <Skeleton width="100%" height={8} radius={999} />
                  <Skeleton width="100%" height={15} />
                  <Skeleton width="100%" height={15} />
                </div>
              ) : monthTokensTotal > 0 ? (
                <>
                  <div
                    style={{
                      fontSize: 28,
                      fontWeight: 600,
                      color: "var(--aurora-fg1)",
                      letterSpacing: "-0.03em",
                      lineHeight: 1.1,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {formatTokenReadable(monthTokensTotal, locale)}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--aurora-fg3)",
                      marginTop: 4,
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 6,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <span>{fmt(t.daily.tokenCalls, { count: monthTokenCalls.toLocaleString() })}</span>
                    {monthCacheHitPct !== null && (
                      <>
                        <span>·</span>
                        <span style={{ color: "var(--aurora-accent)", fontWeight: 500 }}>
                          {fmt(t.daily.cacheHitRate, { pct: monthCacheHitPct })}
                        </span>
                      </>
                    )}
                  </div>

                  {/* Solid-color stacked proportion bar (zero gradients) */}
                  <TokenCompositionBar
                    total={monthTokensTotal}
                    cacheRead={monthTokensCacheRead}
                    input={monthTokensInput}
                    cacheWrite={monthTokensCacheWrite}
                    output={monthTokensOutput}
                  />

                  <div style={{ height: 1, background: "var(--aurora-border)", margin: "12px 0 8px" }} />
                  <StatRow label={t.daily.dailyAvgTokens} value={formatTokenReadable(dailyAvgTokens, locale)} />
                  <StatRow
                    label={t.daily.peakTokenDay}
                    value={
                      peakTokenDay && peakTokenDay.tokensTotal > 0
                        ? `${peakTokenDay.day}${isZh ? "日" : ""} · ${formatTokenCompact(peakTokenDay.tokensTotal)}`
                        : "—"
                    }
                  />
                  <StatRow
                    label={t.daily.tokenCacheRead}
                    value={formatTokenReadable(monthTokensCacheRead, locale)}
                    dotColor="var(--aurora-send-bg)"
                  />
                  <StatRow
                    label={t.daily.tokenInput}
                    value={formatTokenReadable(monthTokensInput, locale)}
                    dotColor="var(--aurora-info)"
                  />
                  {monthTokensCacheWrite > 0 && (
                    <StatRow
                      label={t.daily.tokenCacheWrite}
                      value={formatTokenReadable(monthTokensCacheWrite, locale)}
                      dotColor="var(--aurora-warn)"
                    />
                  )}
                  <StatRow
                    label={t.daily.tokenOutput}
                    value={formatTokenReadable(monthTokensOutput, locale)}
                    dotColor="var(--aurora-success)"
                  />
                </>
              ) : (
                <p style={{ fontSize: 12, color: "var(--aurora-fg4)", margin: 0 }}>{t.daily.noTokenData}</p>
              )}
            </Glass>
          </div>
        </div>
      </div>
    </div>
  );
}

function TokenCompositionBar({
  total,
  cacheRead,
  input,
  cacheWrite,
  output,
}: {
  total: number;
  cacheRead: number;
  input: number;
  cacheWrite: number;
  output: number;
}) {
  if (total <= 0) return null;
  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / total) * 100)).toFixed(2)}%`;
  return (
    <div
      style={{
        display: "flex",
        height: 6,
        borderRadius: 999,
        overflow: "hidden",
        background: "var(--aurora-surface-mute)",
        marginTop: 12,
        gap: 1,
      }}
    >
      {cacheRead > 0 && <div style={{ width: pct(cacheRead), background: "var(--aurora-send-bg)" }} />}
      {input > 0 && <div style={{ width: pct(input), background: "var(--aurora-info)" }} />}
      {cacheWrite > 0 && <div style={{ width: pct(cacheWrite), background: "var(--aurora-warn)" }} />}
      {output > 0 && <div style={{ width: pct(output), background: "var(--aurora-success)" }} />}
    </div>
  );
}

function DayCell({
  cell,
  metric,
  intensity,
  isLast,
  isEndOfRow,
}: {
  cell: CalendarCell;
  metric: CalendarMetric;
  intensity: number;
  isLast: boolean;
  isEndOfRow: boolean;
}) {
  if (!cell.inMonth) {
    return (
      <div
        className="min-h-[60px] sm:min-h-[96px]"
        style={{
          background: "var(--aurora-surface-mute)",
          borderRight: isEndOfRow ? "none" : "1px solid var(--aurora-border)",
          borderBottom: isLast ? "none" : "1px solid var(--aurora-border)",
          opacity: 0.4,
        }}
      />
    );
  }

  const active = metric === "tokens" ? cell.tokensTotal > 0 : cell.count > 0;
  const anyActivity = cell.count > 0 || cell.tokensTotal > 0;
  const hot = intensity > 0.55;
  // Use --aurora-send-bg so hot cells keep WCAG AA >= 4.5:1 white-text contrast in both Light & Dark themes.
  const bg = active
    ? `color-mix(in srgb, var(--aurora-send-bg) ${Math.round(14 + intensity * 78)}%, var(--aurora-surface-solid))`
    : "var(--aurora-surface-solid)";
  const textColor = hot ? "#fff" : "var(--aurora-fg2)";
  const secondaryColor = hot ? "rgba(255,255,255,0.84)" : "var(--aurora-fg3)";
  const mobileTools = cell.tools.length > 3 ? cell.tools.slice(0, 2) : cell.tools.slice(0, 3);
  const mobileOverflow = cell.tools.length > 3 ? cell.tools.length - 2 : 0;

  const primaryLabel =
    metric === "tokens"
      ? cell.tokensTotal > 0
        ? formatTokenCompact(cell.tokensTotal)
        : "·"
      : cell.count > 0
        ? String(cell.count)
        : "·";

  const secondaryLabel =
    metric === "tokens"
      ? cell.count > 0
        ? `${cell.count}`
        : null
      : cell.tokensTotal > 0
        ? formatTokenCompact(cell.tokensTotal)
        : null;

  return (
    <Link
      href={`/daily/${cell.date}`}
      className="min-h-[60px] sm:min-h-[96px] p-1 sm:p-2.5 flex flex-col min-w-0 overflow-hidden transition-[transform,box-shadow] duration-150 [@media(hover:hover)]:hover:scale-[1.04] [@media(hover:hover)]:hover:z-10 [@media(hover:hover)]:hover:shadow-[0_8px_20px_-8px_color-mix(in_srgb,var(--aurora-accent)_40%,transparent)]"
      style={{
        position: "relative",
        borderRight: isEndOfRow ? "none" : "1px solid var(--aurora-border)",
        borderBottom: isLast ? "none" : "1px solid var(--aurora-border)",
        background: bg,
        textDecoration: "none",
      }}
      aria-label={
        cell.date
          ? `${cell.date}: ${cell.count}${cell.tokensTotal > 0 ? `, ${formatTokenCompact(cell.tokensTotal)} tokens` : ""}`
          : undefined
      }
    >
      {/* Top row: day + primary metric side-by-side */}
      <div className="flex items-baseline justify-between gap-0.5 sm:gap-1 min-w-0">
        <span
          className="text-[10px] sm:text-[11px] flex-shrink-0"
          style={{
            color: hot ? "rgba(255,255,255,0.85)" : "var(--aurora-fg3)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {String(cell.day).padStart(2, "0")}
        </span>
        <span
          className="text-[11px] sm:text-[18px] leading-tight truncate"
          style={{
            fontWeight: 500,
            letterSpacing: "-0.03em",
            color: active ? textColor : "var(--aurora-fg5)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {primaryLabel}
        </span>
      </div>

      {/* Co-displayed secondary metric (shown sm+ so mobile tiles stay legible) */}
      {secondaryLabel && (
        <div
          className="hidden sm:block text-[10.5px] font-mono text-right truncate leading-tight mt-0.5"
          style={{
            color: secondaryColor,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {secondaryLabel}
        </div>
      )}

      {/* Bottom row: tools */}
      {anyActivity && cell.tools.length > 0 && (
        <>
          <div
            className="flex sm:hidden items-center gap-0.5 mt-auto pt-1 min-w-0 overflow-hidden"
            style={{ opacity: hot ? 0.95 : 0.85 }}
          >
            {mobileTools.map((tid) => (
              <ToolGlyph key={tid} id={tid} size={11} />
            ))}
            {mobileOverflow > 0 && (
              <span
                className="text-[10px] font-mono font-medium leading-none shrink-0"
                style={{ color: hot ? "rgba(255,255,255,0.9)" : "var(--aurora-fg3)" }}
              >
                +{mobileOverflow}
              </span>
            )}
          </div>
          <div
            className="hidden sm:flex items-center gap-1 mt-auto pt-1 min-w-0"
            style={{ opacity: hot ? 0.95 : 0.85 }}
          >
            {cell.tools.slice(0, 4).map((tid) => (
              <ToolGlyph key={tid} id={tid} size={14} />
            ))}
            {cell.tools.length > 4 && (
              <span
                className="text-[10px] font-mono font-medium leading-none shrink-0"
                style={{ color: hot ? "rgba(255,255,255,0.9)" : "var(--aurora-fg3)" }}
              >
                +{cell.tools.length - 4}
              </span>
            )}
          </div>
        </>
      )}
    </Link>
  );
}

function StatRow({ label, value, dotColor }: { label: string; value: string; dotColor?: string }) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "baseline",
        padding: "5px 0",
        fontSize: 12,
      }}
    >
      <span style={{ color: "var(--aurora-fg3)", display: "inline-flex", alignItems: "center", gap: 6 }}>
        {dotColor && (
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: 999,
              background: dotColor,
              display: "inline-block",
              flexShrink: 0,
            }}
          />
        )}
        {label}
      </span>
      <span
        style={{
          color: "var(--aurora-fg1)",
          fontWeight: 500,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </span>
    </div>
  );
}
