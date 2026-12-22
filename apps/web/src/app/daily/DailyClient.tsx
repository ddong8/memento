"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api, DailyDate } from "@/lib/api-client";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { useI18n } from "@/lib/i18n";
import { Btn, Glass, Skeleton, TopBar, SectionLabel } from "@/components/aurora/primitives";
import { ToolGlyph } from "@/components/aurora/Icon";

/** Return YYYY-MM key for a Date (local). */
function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(key: string, locale: string): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString(locale, { year: "numeric", month: "long" });
}

/** Fills a 6-row (42-cell) month grid: Mon→Sun, with day numbers and counts. */
interface CalendarCell {
  date: string | null;
  day: number | null;
  count: number;
  tools: string[];
  inMonth: boolean;
}

function buildMonthGrid(
  monthKey: string,
  data: Map<string, { count: number; tools: string[] }>,
): CalendarCell[] {
  const [y, m] = monthKey.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const lastDay = new Date(y, m, 0).getDate();
  const firstWeekday = (first.getDay() + 6) % 7;

  const cells: CalendarCell[] = [];
  for (let i = 0; i < firstWeekday; i++) {
    cells.push({ date: null, day: null, count: 0, tools: [], inMonth: false });
  }
  for (let d = 1; d <= lastDay; d++) {
    const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const entry = data.get(iso);
    cells.push({
      date: iso,
      day: d,
      count: entry?.count ?? 0,
      tools: entry?.tools ?? [],
      inMonth: true,
    });
  }
  while (cells.length % 7 !== 0) {
    cells.push({ date: null, day: null, count: 0, tools: [], inMonth: false });
  }
  return cells;
}

let cachedDailyDates: DailyDate[] | null = null;

/** Clear module-level daily dates cache on logout, account switch, or API base switch. */
export function clearDailyClientCache(): void {
  cachedDailyDates = null;
}

registerAskCacheCleanup(clearDailyClientCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearDailyClientCache);
}

export default function DailyPage() {
  const [allDates, setAllDates] = useState<DailyDate[]>(() => cachedDailyDates || []);
  const [days, setDays] = useState(120);
  // Start as true only when there is no memory cache, eliminating page switch flicker
  const [loading, setLoading] = useState(() => !cachedDailyDates);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => monthKey(new Date()));
  const { t, locale } = useI18n();

  useEffect(() => {
    let cancelled = false;
    api
      .getDailyDates(days)
      .then((d) => {
        if (!cancelled) {
          const rows = Array.isArray(d) ? d : [];
          cachedDailyDates = rows;
          setAllDates(rows);
        }
      })
      .catch(console.error)
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [days]);

  // Map: YYYY-MM-DD → {count, tools}
  const countMap = useMemo(() => {
    const m = new Map<string, { count: number; tools: string[] }>();
    for (const d of allDates) m.set(d.date, { count: d.document_count, tools: d.tools ?? [] });
    return m;
  }, [allDates]);

  // Current month cells
  const cells = useMemo(() => buildMonthGrid(selectedMonth, countMap), [selectedMonth, countMap]);
  const monthCells = cells.filter((c) => c.inMonth);
  const monthTotal = monthCells.reduce((s, c) => s + c.count, 0);
  const activeDays = monthCells.filter((c) => c.count > 0).length;
  const busiestDay = monthCells.reduce<CalendarCell | null>(
    (best, c) => (c.count > (best?.count ?? 0) ? c : best),
    null
  );
  const dailyAvg = activeDays ? Math.round(monthTotal / activeDays) : 0;
  const maxCount = Math.max(1, ...monthCells.map((c) => c.count));

  // Month navigation
  const goMonth = (delta: number) => {
    const [y, m] = selectedMonth.split("-").map(Number);
    const next = new Date(y, m - 1 + delta, 1);
    const nextKey = monthKey(next);
    setSelectedMonth(nextKey);
    // Auto-extend history window if going way back
    const cutoff = Date.now() - days * 86400000;
    if (next.getTime() < cutoff) setDays(Math.min(365, days + 120));
  };

  const isCurrentMonth = selectedMonth === monthKey(new Date());
  const isZh = locale.startsWith("zh");
  const weekLabels = isZh ? ["一", "二", "三", "四", "五", "六", "日"] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar
        title={t.daily.title}
        subtitle={isZh ? "跨设备、跨工具每日沉淀的编程对话与记忆日历" : "Memory captured per day across all tools"}
        right={
          <>
            <Btn variant="glass" size="sm" icon="chevron_left" onClick={() => goMonth(-1)}>
              {isZh ? "上月" : "Prev"}
            </Btn>
            <Btn
              variant="glass"
              size="sm"
              iconRight="chevron_right"
              onClick={() => goMonth(1)}
              disabled={isCurrentMonth}
            >
              {isZh ? "下月" : "Next"}
            </Btn>
          </>
        }
      />

      <div
        className="grid gap-5 lg:[grid-template-columns:minmax(0,1fr)_300px] grid-cols-1"
      >
        {/* Calendar */}
        <div className="min-w-0">
          <SectionLabel>{monthLabel(selectedMonth, locale)}</SectionLabel>
          <Glass padding={0} radius={16} style={{ overflow: "hidden" }}>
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
                  <Skeleton key={i} width="100%" height={68} radius={10} />
                ))}
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))" }}>
                {cells.map((c, i) => (
                  <DayCell
                    key={i}
                    cell={c}
                    intensity={maxCount ? c.count / maxCount : 0}
                    isLast={i >= cells.length - 7}
                    isEndOfRow={(i + 1) % 7 === 0}
                  />
                ))}
              </div>
            )}
          </Glass>
        </div>

        {/* Right stats panel */}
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
                    fontSize: 32,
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
                <div style={{ height: 1, background: "var(--aurora-border)", margin: "14px 0" }} />

                <StatRow label={isZh ? "日均沉淀" : "Daily average"} value={dailyAvg.toLocaleString()} />
                <StatRow
                  label={isZh ? "峰值单日" : "Busiest day"}
                  value={
                    busiestDay && busiestDay.count > 0
                      ? `${busiestDay.day}${isZh ? "日" : ""} · ${busiestDay.count}`
                      : "—"
                  }
                />
                <StatRow label={isZh ? "活跃天数" : "Active days"} value={`${activeDays} / ${monthCells.length}`} />

                {allDates.length === 0 && (
                  <p style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 14 }}>
                    {t.daily.noActivity}
                  </p>
                )}
              </>
            )}
          </Glass>
        </div>
      </div>
    </div>
  );
}

function DayCell({
  cell, intensity, isLast, isEndOfRow,
}: {
  cell: CalendarCell; intensity: number; isLast: boolean; isEndOfRow: boolean;
}) {
  if (!cell.inMonth) {
    return (
      <div
        className="min-h-[54px] sm:min-h-[88px]"
        style={{
          background: "var(--aurora-surface-mute)",
          borderRight: isEndOfRow ? "none" : "1px solid var(--aurora-border)",
          borderBottom: isLast ? "none" : "1px solid var(--aurora-border)",
          opacity: 0.4,
        }}
      />
    );
  }

  const active = cell.count > 0;
  const hot = intensity > 0.55;
  // Use --aurora-send-bg (solid Apple Blue / Arc Amber / Baseline Emerald) so hot cells keep WCAG AA >= 4.5:1
  // white-text contrast in both Light and Dark themes (dark --aurora-accent #70BCFF is too light for white text).
  const bg = active
    ? `color-mix(in srgb, var(--aurora-send-bg) ${Math.round(14 + intensity * 78)}%, var(--aurora-surface-solid))`
    : "var(--aurora-surface-solid)";
  const textColor = hot ? "#fff" : "var(--aurora-fg2)";
  const mobileTools = cell.tools.length > 3 ? cell.tools.slice(0, 2) : cell.tools.slice(0, 3);
  const mobileOverflow = cell.tools.length > 3 ? cell.tools.length - 2 : 0;

  return (
    <Link
      href={`/daily/${cell.date}`}
      className="min-h-[54px] sm:min-h-[88px] p-1 sm:p-2.5 flex flex-col min-w-0 overflow-hidden transition-[transform,box-shadow] duration-150 [@media(hover:hover)]:hover:scale-[1.04] [@media(hover:hover)]:hover:z-10 [@media(hover:hover)]:hover:shadow-[0_8px_20px_-8px_color-mix(in_srgb,var(--aurora-accent)_40%,transparent)]"
      style={{
        position: "relative",
        borderRight: isEndOfRow ? "none" : "1px solid var(--aurora-border)",
        borderBottom: isLast ? "none" : "1px solid var(--aurora-border)",
        background: bg,
        textDecoration: "none",
      }}
      aria-label={cell.date ? `${cell.date}: ${cell.count}` : undefined}
    >
      {/* Top row: day + count side-by-side, always in flow */}
      <div className="flex items-baseline justify-between gap-0.5 sm:gap-1 min-w-0">
        <span
          className="text-[9px] sm:text-[11px] flex-shrink-0"
          style={{
            color: hot ? "rgba(255,255,255,0.85)" : "var(--aurora-fg3)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {String(cell.day).padStart(2, "0")}
        </span>
        <span
          className="text-[11px] sm:text-xl truncate"
          style={{
            fontWeight: 500,
            letterSpacing: "-0.03em",
            color: active ? textColor : "var(--aurora-fg5)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {active ? cell.count : "·"}
        </span>
      </div>

      {/* Bottom row: tools — separate row, max 3 glyphs (or 2 + +N) on narrow mobile cells */}
      {active && cell.tools.length > 0 && (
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
                className="text-[9px] font-mono font-medium leading-none shrink-0"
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

function StatRow({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "baseline",
        padding: "6px 0",
        fontSize: 12,
      }}
    >
      <span style={{ color: "var(--aurora-fg3)" }}>{label}</span>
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
