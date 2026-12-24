"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { fmt, useI18n } from "@/lib/i18n";
import { getApiBase, authFetch } from "@/lib/api-client";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { onLiveEvent } from "@/lib/live-events";
import { useNow } from "@/lib/use-now";
import { timeAgo } from "@/lib/constants";
import { Icon, ToolGlyph, PlatformGlyph, TOOL_HUE } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { Btn, Glass, Chip, TopBar, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";

const QUICK_PROMPT_KEYS: {
  icon: Parameters<typeof Icon>[0]["name"];
  labelKey: "qpYesterdayLabel" | "qpDevicesLabel" | "qpArchLabel" | "qpDebugLabel";
  promptKey: "qpYesterdayPrompt" | "qpDevicesPrompt" | "qpArchPrompt" | "qpDebugPrompt";
}[] = [
  { icon: "calendar", labelKey: "qpYesterdayLabel", promptKey: "qpYesterdayPrompt" },
  { icon: "devices", labelKey: "qpDevicesLabel", promptKey: "qpDevicesPrompt" },
  { icon: "search", labelKey: "qpArchLabel", promptKey: "qpArchPrompt" },
  { icon: "terminal", labelKey: "qpDebugLabel", promptKey: "qpDebugPrompt" },
];

interface DashboardData {
  tools: {
    id: string;
    display_name: string;
    total_files: number;
    last_sync_at: string | null;
    categories: Record<string, number>;
    today_count: number;
    conversation_count: number;
  }[];
  recent_conversations: {
    id: string;
    tool_id: string;
    title: string;
    synced_at: string;
    project_title: string | null;
    message_count: number;
  }[];
  daily: { date: string; count: number }[];
  tool_daily: Record<string, { date: string; count: number }[]>;
  devices: {
    id: string;
    device_id: string;
    name: string;
    last_heartbeat: string | null;
    collector_version: string | null;
    total_files: number;
  }[];
  stats: {
    total_documents: number;
    total_projects: number;
    total_tools: number;
    total_devices: number;
    today_total: number;
    today_conversations: number;
  };
}

let cachedDashboardData: DashboardData | null = null;

/** Clear module-level dashboard cache on logout, account switch, or API base switch. */
export function clearAppDashboardCache(): void {
  cachedDashboardData = null;
}

registerAskCacheCleanup(clearAppDashboardCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearAppDashboardCache);
}

export default function Dashboard() {
  const router = useRouter();
  const [data, setData] = useState<DashboardData | null>(() => cachedDashboardData);
  const [loading, setLoading] = useState(() => !cachedDashboardData);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastEvent, setLastEvent] = useState("");
  const [askPrompt, setAskPrompt] = useState("");
  const [askDevice, setAskDevice] = useState("auto");
  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  const handleAskSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = askPrompt.trim();
    if (!q) return;
    const params = new URLSearchParams({ q });
    if (askDevice && askDevice !== "auto") params.set("device", askDevice);
    router.push(`/ask?${params.toString()}`);
  };

  const fetchData = useCallback(() => {
    const tz = new Date().getTimezoneOffset();
    authFetch(`${getApiBase()}/api/dashboard?tz_offset=${tz}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((res: DashboardData) => {
        cachedDashboardData = res;
        setData(res);
        setLoadError(null);
      })
      .catch((err) => {
        console.error(err);
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoading(false));
  }, []);

  const sseDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (sseDebounceTimerRef.current) {
        clearTimeout(sseDebounceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);
  // Files synced are pushed over the page's one live connection (at most every 5 s while a collector
  // uploads), not a second EventSource with the token in its URL
  useEffect(
    () =>
      onLiveEvent("file_synced", (event) => {
        const d = event.data as { tool_id?: string; title?: string; relative_path?: string };
        // Readable: the tool's name and what was synced; a bare session id or path says nothing to a person
        const tool = cachedDashboardData?.tools.find((x) => x.id === d.tool_id)?.display_name || d.tool_id || "";
        const raw = (d.title || "").trim();
        const meaningless = !raw || /^[0-9a-f]{8}-[0-9a-f-]{20,}/i.test(raw) || /[\\/]/.test(raw) || /\.(jsonl?|md|db|pb)$/i.test(raw);
        setLastEvent(
          meaningless
            ? fmt(t.dashboard.syncedNewContent, { tool })
            : fmt(t.dashboard.syncedWithTitle, { tool, title: raw }),
        );
        if (sseDebounceTimerRef.current) {
          clearTimeout(sseDebounceTimerRef.current);
        }
        sseDebounceTimerRef.current = setTimeout(() => {
          fetchData();
        }, 800);
      }),
    [fetchData, t.dashboard.syncedNewContent, t.dashboard.syncedWithTitle]
  );

  if (loading)
    return (
      <div className="max-w-6xl mx-auto" aria-busy="true" aria-label={t.loading}>
        <Skeleton width={160} height={26} style={{ margin: "10px 0 8px" }} />
        <Skeleton width={260} height={14} style={{ marginBottom: 24 }} />
        <Skeleton height={150} radius={16} style={{ marginBottom: 16 }} />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4" style={{ marginBottom: 16 }}>
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} height={104} radius={16} />)}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2">
            <Skeleton height={220} radius={16} />
          </div>
          <Skeleton height={220} radius={16} />
        </div>
      </div>
    );
  if (!data) {
    return (
      <div className="max-w-6xl mx-auto py-10">
        <Glass padding={28} radius={20} className="max-w-md mx-auto text-center space-y-3">
          <div
            className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
            style={{ background: "var(--aurora-danger-soft)", color: "var(--aurora-danger)" }}
          >
            <Icon name="alert" size={20} />
          </div>
          <div className="text-[15px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {isZh ? "全景总览加载失败" : "Unable to load dashboard"}
          </div>
          <p className="text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {isZh
              ? "请检查网络连接或服务状态后重试。"
              : "Please check your network connection or server status and try again."}
            {loadError ? ` (${loadError})` : ""}
          </p>
          <div className="pt-1 flex justify-center">
            <Btn
              size="sm"
              icon="refresh"
              onClick={() => {
                setLoading(true);
                setLoadError(null);
                fetchData();
              }}
            >
              {isZh ? "重新加载" : "Retry"}
            </Btn>
          </div>
        </Glass>
      </div>
    );
  }

  const stats = data.stats ?? {
    today_total: 0,
    today_conversations: 0,
    total_documents: 0,
    total_tools: 0,
    total_projects: 0,
    total_devices: 0,
  };
  const tools = Array.isArray(data.tools) ? data.tools : [];
  const recent_conversations = Array.isArray(data.recent_conversations) ? data.recent_conversations : [];
  const daily = Array.isArray(data.daily) ? data.daily : [];
  const devices = Array.isArray(data.devices) ? data.devices : [];
  const maxDaily = Math.max(...daily.map((d) => d.count), 1);

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar
        title={t.nav.dashboard}
        subtitle={
          <span className="tabular-nums">
            {`${stats.total_documents.toLocaleString()} ${t.files} · ${stats.total_tools} ${t.nav.tools} · ${stats.total_devices} ${t.nav.devices}`}
          </span>
        }
        right={lastEvent && (
          <Chip tone="success" icon="activity">
            {lastEvent.length > 48 ? lastEvent.slice(0, 48) + "…" : lastEvent}
          </Chip>
        )}
      />

      {/* Ask AI Command Bar Card */}
      <div style={{ position: "relative", marginBottom: 16 }}>
        <Glass padding="18px 20px" radius={16} style={{ overflow: "hidden", position: "relative" }}>
          <div style={{ position: "relative" }}>
            <div className="flex items-center justify-between gap-4 mb-2.5">
              <div className="flex items-center gap-2.5">
                <MementoMark size={30} radius={8} />
                <div>
                  <h2 style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.015em", lineHeight: 1.2 }}>
                    {t.nav.ask} · {t.dashboard.crossDeviceDispatch}
                  </h2>
                  <p style={{ fontSize: 12.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                    {t.dashboard.dispatchDesc}
                  </p>
                </div>
              </div>
              <div className="hidden sm:flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full" style={{ background: "var(--aurora-chip)", color: "var(--aurora-fg2)" }}>
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--aurora-success)" }} />
                <span className="tabular-nums" style={{ fontSize: 12, fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>{fmt(t.dashboard.devicesReady, { count: devices.length })}</span>
              </div>
            </div>

            {/* Prompt Input Box */}
            <form onSubmit={handleAskSubmit} className="relative mt-3">
              <div
                className="flex items-center rounded-[11px] border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-mute)] pl-3 pr-1.5 py-1 shadow-[var(--aurora-inset-shadow)] focus-within:border-[var(--aurora-accent)] focus-within:shadow-[var(--aurora-inset-shadow),0_0_0_3px_var(--aurora-accent-soft)] transition-[border-color,box-shadow] duration-150"
              >
                <Icon name="search" size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                <input
                  type="text"
                  value={askPrompt}
                  onChange={(e) => setAskPrompt(e.target.value)}
                  placeholder={t.dashboard.askPlaceholder}
                  className="flex-1 bg-transparent border-0 outline-none text-[13.5px] px-2 sm:px-2.5 py-1.5 text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)] min-w-0"
                />

                {/* Target device selector — clean 1px hairline divider instead of double nested box */}
                {devices.length > 0 && (
                  <div
                    className="hidden sm:flex items-center gap-1.5 pl-2.5 pr-1.5 mr-1.5 border-l border-[var(--aurora-border)] text-xs"
                    style={{ color: "var(--aurora-fg2)" }}
                  >
                    <Icon name="devices" size={12} style={{ color: "var(--aurora-fg3)" }} />
                    <CustomSelect
                      value={askDevice}
                      onChange={setAskDevice}
                      options={[
                        { value: "auto", label: t.dashboard.autoSchedule },
                        ...devices.map((d) => ({
                          value: d.device_id,
                          label: d.name.replace(/ \(\w+\)$/, ""),
                        })),
                        { value: "ask_only", label: t.dashboard.askOnly },
                      ]}
                      variant="inline"
                      searchable={devices.length > 6}
                      maxWidthClass="max-w-[140px]"
                      className="text-xs"
                      style={{ color: "var(--aurora-fg2)" }}
                      ariaLabel={t.dashboard.selectDevice}
                      menuTitle={t.dashboard.selectDevice}
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={!askPrompt.trim()}
                  className="aurora-btn aurora-btn-sm disabled:cursor-not-allowed active:scale-[0.98]"
                  style={
                    askPrompt.trim()
                      ? undefined
                      : {
                          background: "var(--aurora-chip)",
                          color: "var(--aurora-fg4)",
                          boxShadow: "none",
                        }
                  }
                >
                  <span>{t.dashboard.send}</span>
                  <Icon name="arrow_right" size={12.5} />
                </button>
              </div>
            </form>

            {/* Quick Prompt Chips */}
            <div className="flex items-center gap-1.5 mt-3 pt-2.5 border-t border-[var(--aurora-border)] flex-wrap">
              <span style={{ fontSize: 12, color: "var(--aurora-fg4)", marginRight: 2 }}>{t.dashboard.quickActions}</span>
              {QUICK_PROMPT_KEYS.map((qp) => (
                <button
                  key={qp.labelKey}
                  type="button"
                  onClick={() => router.push(`/ask?q=${encodeURIComponent(t.dashboard[qp.promptKey])}`)}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition-[background-color,border-color,color,transform] duration-150 hover:border-[var(--aurora-border-strong)] hover:text-[var(--aurora-fg1)] active:scale-[0.98]"
                  style={{
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    color: "var(--aurora-fg2)",
                    cursor: "pointer",
                  }}
                >
                  <Icon name={qp.icon} size={12} style={{ color: "var(--aurora-accent)" }} />
                  <span>{t.dashboard[qp.labelKey]}</span>
                </button>
              ))}
            </div>
          </div>
        </Glass>
      </div>

      {/* Stat cards row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
        <DashboardStatCard label={t.dashboard.todayFiles} value={stats.today_total} sub={`${stats.today_conversations} ${t.dashboard.conversations}`} />
        <DashboardStatCard label={t.dashboard.totalFiles} value={stats.total_documents} sub={`${stats.total_tools} ${t.nav.tools}`} />
        <DashboardStatCard label={t.nav.projects} value={stats.total_projects} />
        <DashboardStatCard label={t.nav.devices} value={stats.total_devices} />
      </div>

      {/* Main grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-6">
        {/* Left col */}
        <div className="lg:col-span-2 space-y-6">
          {/* 7-day activity bars */}
          <Glass padding={20} radius={16}>
            <SectionLabel style={{ margin: "0 0 16px" }}>{t.dashboard.weeklyActivity}</SectionLabel>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 8, height: 120 }}>
              {daily.map((d) => {
                const h = Math.max((d.count / maxDaily) * 100, 4);
                return (
                  <div key={d.date} style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                    <span className="tabular-nums" style={{ fontSize: 11, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>{d.count}</span>
                    {/* The bar's % height needs a parent with a height: this box takes what the labels leave */}
                    <div style={{ flex: 1, minHeight: 0, width: "100%", display: "flex", alignItems: "flex-end" }}>
                    <div
                      style={{
                        width: "100%",
                        height: `${h}%`,
                        borderRadius: "5px 5px 2px 2px",
                        background: "var(--aurora-accent)",
                        opacity: d.count > 0 ? 0.88 : 0.2,
                      }}
                    />
                    </div>
                    <span className="tabular-nums" style={{ fontSize: 11, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>{d.date.slice(5)}</span>
                  </div>
                );
              })}
            </div>
          </Glass>

          {/* Tools grid */}
          <div>
            <SectionLabel>{t.dashboard.toolOverview}</SectionLabel>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 gap-3">
              {tools.map((tool) => {
                const tg = TOOL_HUE[tool.id] ?? TOOL_HUE.claude_code;
                const toolDaily = data.tool_daily?.[tool.id] ?? [];
                const trend = toolDaily.map((d) => d.count);
                const maxT = Math.max(...trend, 1);
                return (
                  <Link key={tool.id} href={`/tools/${tool.id}`} style={{ textDecoration: "none" }}>
                    <Glass hover padding={18} radius={16} className="active:scale-[0.985]" accent={`hsla(${tg.h},80%,55%,0.25)`}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
                        <ToolGlyph id={tool.id} size={36} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 14,
                              fontWeight: 600,
                              color: "var(--aurora-fg1)",
                              textTransform: "capitalize",
                              letterSpacing: "-0.01em",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {tool.display_name}
                          </div>
                          <div className="tabular-nums" style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                            <RelativeTimeText iso={tool.last_sync_at} fallback={t.never} />
                          </div>
                        </div>
                        {tool.today_count > 0 && <Chip tone="accent" className="tabular-nums">+{tool.today_count}</Chip>}
                      </div>
                      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", paddingTop: 10, borderTop: "1px solid var(--aurora-border)" }}>
                        <div>
                          <div className="tabular-nums" style={{ fontSize: 26, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.03em", lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>
                            {tool.total_files.toLocaleString()}
                          </div>
                          <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 4 }}>{t.files}</div>
                        </div>
                        {trend.length > 1 && (
                          <svg width="80" height="32" viewBox="0 0 80 32">
                            <path
                              d={
                                trend
                                  .map((v, i) => `${i === 0 ? "M" : "L"}${(i / (trend.length - 1)) * 78 + 1},${30 - (v / maxT) * 26}`)
                                  .join(" ") + ` L79,32 L1,32 Z`
                              }
                              fill={`hsla(${tg.h},70%,52%,0.10)`}
                            />
                            <path
                              d={trend
                                .map((v, i) => `${i === 0 ? "M" : "L"}${(i / (trend.length - 1)) * 78 + 1},${30 - (v / maxT) * 26}`)
                                .join(" ")}
                              fill="none"
                              stroke={`hsl(${tg.h},70%,50%)`}
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </div>
                    </Glass>
                  </Link>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right col */}
        <div className="space-y-6">
          <div>
            <SectionLabel>{t.dashboard.recentConversations}</SectionLabel>
            <Glass padding={6} radius={16}>
              {recent_conversations.length === 0 ? (
                <p style={{ padding: 14, fontSize: 13, color: "var(--aurora-fg4)" }}>{t.noData}</p>
              ) : (
                <div className="divide-y divide-[var(--aurora-border)]">
                  {recent_conversations.map((conv) => (
                    <RecentRow
                      key={conv.id}
                      toolId={conv.tool_id}
                      title={conv.title || "Untitled"}
                      prefixParts={[conv.project_title, fmt(t.dashboard.messagesCount, { count: conv.message_count })].filter(Boolean) as string[]}
                      syncedAt={conv.synced_at}
                      href={`/conversations/${conv.id}`}
                    />
                  ))}
                </div>
              )}
            </Glass>
          </div>

          {/* Devices */}
          <div>
            <SectionLabel>{t.nav.devices}</SectionLabel>
            <Glass padding={6} radius={16}>
              {devices.length === 0 ? (
                <p style={{ padding: 14, fontSize: 13, color: "var(--aurora-fg4)" }}>{t.devices.noDevices}</p>
              ) : (
                <div className="divide-y divide-[var(--aurora-border)]">
                  {devices.map((device) => {
                    const shortName = device.name.replace(/ \(\w+\)$/, "");
                    return (
                      <div
                        key={device.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 12,
                          padding: "10px 12px",
                        }}
                      >
                        <PlatformGlyph name={device.name} size={32} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--aurora-fg1)", letterSpacing: "-0.01em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {shortName}
                          </div>
                          <div className="tabular-nums" style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 1, fontVariantNumeric: "tabular-nums" }}>
                            {device.total_files.toLocaleString()} {t.files}
                            {device.collector_version && ` · v${device.collector_version}`}
                          </div>
                        </div>
                        <DeviceOnlineBadge
                          lastHeartbeat={device.last_heartbeat}
                          onlineLabel={t.online}
                          neverLabel={t.never}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </Glass>
          </div>
        </div>
      </div>

      {devices.length === 0 && (
        <Glass padding={40} radius={22} style={{ marginTop: 24, textAlign: "center" }}>
          <div
            style={{
              width: 48, height: 48, borderRadius: 14, margin: "0 auto 16px",
              background: "var(--aurora-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-accent) 26%, transparent)",
              display: "flex", alignItems: "center", justifyContent: "center",
            }}
          >
            <Icon name="devices" size={22} style={{ color: "var(--aurora-accent)" }} strokeWidth={2} />
          </div>
          <p style={{ fontSize: 15, fontWeight: 500, color: "var(--aurora-fg1)", marginBottom: 4, letterSpacing: "-0.02em" }}>
            {t.devices.noDevices}
          </p>
          <p style={{ fontSize: 13, color: "var(--aurora-fg4)", marginBottom: 14 }}>{t.devices.installHint}</p>
          <pre
            style={{
              display: "block",
              background: "var(--aurora-code-bg)",
              color: "var(--aurora-code-fg)",
              border: "1px solid var(--aurora-border)",
              boxShadow: "var(--aurora-code-shadow)",
              borderRadius: 12,
              padding: 14,
              fontSize: 12,
              lineHeight: 1.6,
              maxWidth: 580,
              margin: "0 auto",
              fontFamily: "var(--font-mono)",
              textAlign: "left",
              whiteSpace: "pre-wrap",
              overflow: "auto",
            }}
          >
            {t.dashboard.onboardingSnippet}
          </pre>
        </Glass>
      )}
    </div>
  );
}

/** 仅订阅时钟的叶子组件：隔离每秒重渲染，避免拖慢整个总览页 */
function RelativeTimeText({ iso, fallback = "" }: { iso: string | null; fallback?: string }) {
  useNow();
  return <>{iso ? timeAgo(iso) : fallback}</>;
}

/** 仅订阅时钟的设备在线状态胶囊 */
function DeviceOnlineBadge({
  lastHeartbeat,
  onlineLabel,
  neverLabel,
}: {
  lastHeartbeat: string | null;
  onlineLabel: string;
  neverLabel: string;
}) {
  const now = useNow();
  const isOnline = !!lastHeartbeat && now - new Date(lastHeartbeat).getTime() < 300000;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        fontSize: 10.5,
        fontWeight: 500,
        padding: "2px 8px",
        borderRadius: 9999,
        background: isOnline ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
        color: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
      }}
    >
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: 9999,
          background: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
        }}
      />
      {isOnline ? onlineLabel : neverLabel}
    </span>
  );
}

function DashboardStatCard({ label, value, sub }: { label: string; value: number | string; sub?: string }) {
  const num = typeof value === "number" ? value.toLocaleString() : value;
  return (
    <Glass
      padding="15px 17px"
      radius={14}
    >
      <p style={{ fontSize: 12, color: "var(--aurora-fg3)", marginBottom: 8, fontWeight: 500, letterSpacing: "-0.005em", lineHeight: 1.3 }}>
        {label}
      </p>
      <p className="tabular-nums" style={{ fontSize: 24, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.03em", lineHeight: 1.08, fontVariantNumeric: "tabular-nums" }}>
        {num}
      </p>
      {sub && (
        <p className="tabular-nums" style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 4, fontVariantNumeric: "tabular-nums" }}>{sub}</p>
      )}
    </Glass>
  );
}

function RecentRow({
  toolId, title, prefixParts, syncedAt, href,
}: { toolId: string; title: string; prefixParts: string[]; syncedAt: string; href: string }) {
  return (
    <Link
      href={href}
      className="flex items-center gap-3 px-3 py-2.5 rounded-[10px] transition-[background-color,transform] duration-150 hover:bg-[var(--aurora-chip)] active:scale-[0.99]"
      style={{ textDecoration: "none" }}
    >
      <ToolGlyph id={toolId} size={28} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.01em",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </div>
        <div
          className="tabular-nums"
          style={{
            fontSize: 11,
            color: "var(--aurora-fg4)",
            marginTop: 1,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {prefixParts.length > 0 ? `${prefixParts.join(" · ")} · ` : ""}
          <RelativeTimeText iso={syncedAt} />
        </div>
      </div>
      <Icon name="chevron_right" size={14} style={{ color: "var(--aurora-fg4)" }} />
    </Link>
  );
}
