import { useEffect, useRef, useState } from "react";
import { api, type DailyLifeRhythm } from "@/lib/api-client";
import { Glass, Btn, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { alertDialog, confirmDialog } from "@/components/ui/ConfirmDialog";

export function LifeRhythmView() {
  const [rhythms, setRhythms] = useState<DailyLifeRhythm[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [generatingAdvice, setGeneratingAdvice] = useState(false);
  const [populating, setPopulating] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [parsingImage, setParsingImage] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [selectedDayIndex, setSelectedDayIndex] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadData = async () => {
    try {
      setLoading(true);
      const data = await api.getLifeRhythm(7);
      setRhythms(data);
    } catch (e) {
      console.error("Failed to load life rhythms", e);
    } finally {
      setLoading(false);
    }
  };

  const handleSyncCollector = async () => {
    try {
      setSyncing(true);
      setFeedback(null);
      const res = await api.syncLifeRhythm(7);
      await loadData();
      setFeedback({
        text: `采集器同步完成！已基于全终端事件流推导 ${res.synced_days} 天真实作息与工具精力分布。`,
      });
      setTimeout(() => setFeedback(null), 4000);
    } catch (e) {
      setFeedback({
        text: `同步失败: ${(e instanceof Error && e.message) || "请确认后端服务连接"}`,
        error: true,
      });
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    let alive = true;
    api
      .getLifeRhythm(7)
      .then((data) => {
        if (alive) setRhythms(data);
      })
      .catch((e) => {
        console.error("Failed to load life rhythms", e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleGenerateAdvice = async (dateStr?: string) => {
    try {
      setGeneratingAdvice(true);
      await api.getLifeAdvice(dateStr);
      await loadData();
    } catch {
      await alertDialog({ title: "生成建议失败", message: "AI 决策建议生成失败，请确认后端 AI 服务配置。", tone: "danger" });
    } finally {
      setGeneratingAdvice(false);
    }
  };

  const handlePopulateSample = async () => {
    try {
      setPopulating(true);
      await api.populateSampleLifeRhythm();
      await loadData();
      setFeedback({ text: "已载入示例作息与时间分配数据！" });
      setTimeout(() => setFeedback(null), 3000);
    } catch {
      await alertDialog({ title: "生成失败", message: "生成示例数据失败，请稍后重试。", tone: "danger" });
    } finally {
      setPopulating(false);
    }
  };

  const handleClearData = async () => {
    const ok = await confirmDialog({
      title: "清空作息数据",
      message: "确定要清空当前的作息与 App 耗时数据吗？清空后将从真实设备全新采集。",
      tone: "danger",
      confirmLabel: "确认清空",
    });
    if (!ok) return;
    try {
      setClearing(true);
      await api.clearLifeRhythms();
      await loadData();
      setFeedback({ text: "已清空作息数据，等待设备真实数据同步..." });
      setTimeout(() => setFeedback(null), 3000);
    } catch {
      await alertDialog({ title: "清空失败", message: "清空数据失败，请稍后重试。", tone: "danger" });
    } finally {
      setClearing(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setParsingImage(true);
      setFeedback(null);
      const reader = new FileReader();
      const base64Promise = new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
      });
      reader.readAsDataURL(file);
      const base64 = await base64Promise;

      const res = await api.parseScreenTimeImage(base64);
      await loadData();
      setFeedback({
        text: `成功解析屏幕时间截图！已识别 ${res.apps_count} 个应用，总屏幕时长 ${Math.floor(res.total_screen_minutes / 60)}h ${res.total_screen_minutes % 60}m。`,
      });
      setTimeout(() => setFeedback(null), 5000);
    } catch (err) {
      setFeedback({
        text: `截图解析失败: ${(err instanceof Error && err.message) || "请确保截图中清晰展示了应用时长"}`,
        error: true,
      });
    } finally {
      setParsingImage(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };


  if (loading) {
    return (
      <div className="space-y-6">
        <Glass className="p-6 space-y-3">
          <div className="flex items-center gap-3.5">
            <Skeleton width={44} height={44} radius={14} />
            <div className="flex-1 space-y-2">
              <Skeleton width="40%" height={18} />
              <Skeleton width="76%" height={12} />
            </div>
          </div>
        </Glass>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} width="100%" height={72} radius={16} />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7">
            <Skeleton width="100%" height={240} radius={18} />
          </div>
          <div className="lg:col-span-5">
            <Skeleton width="100%" height={240} radius={18} />
          </div>
        </div>
      </div>
    );
  }

  const currentDay = rhythms[selectedDayIndex] || null;

  return (
    <div className="space-y-6">
      {/* Top Banner & Quick Actions */}
      <Glass className="p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: 14,
                background: "var(--aurora-nav-active-bg)",
                border: "1px solid var(--aurora-border-strong)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--aurora-fg1)",
                flexShrink: 0,
              }}
            >
              <Icon name="clock" size={22} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-[var(--aurora-fg1)]">
                  生活作息与时间精力分配
                </h3>
                <span className="text-[10px] bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border-strong)] px-2 py-0.5 rounded-full font-semibold">
                  AI 决策顾问
                </span>
              </div>
              <p className="text-xs text-[var(--aurora-fg3)] mt-1.5 leading-relaxed max-w-xl">
                基于全终端 AI 助手（Claude Code、Cursor、VS Code、Antigravity 等）采集器的真实交互事件流，自动精准统计每日开工起床、深夜收工、离线睡眠及各开发工具实际精力分布，无需手动打卡。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Btn
              variant="primary"
              onClick={handleSyncCollector}
              disabled={syncing}
              className="text-xs py-1.5"
              style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
            >
              {syncing ? "正在计算采集数据..." : "从采集器同步作息"}
            </Btn>

            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileChange}
              accept="image/*"
              style={{ display: "none" }}
            />

            <Btn
              variant="glass"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsingImage}
              className="text-xs py-1.5"
            >
              {parsingImage ? "AI 视觉解析中..." : "手机截图解析"}
            </Btn>

            {rhythms.length > 0 && (
              <Btn
                variant="glass"
                onClick={handleClearData}
                disabled={clearing}
                className="text-xs py-1.5 text-[var(--aurora-danger)] hover:opacity-85"
              >
                {clearing ? "清空中..." : "清空数据"}
              </Btn>
            )}

            {rhythms.length === 0 && (
              <Btn
                variant="glass"
                onClick={handlePopulateSample}
                disabled={populating}
                className="text-xs py-1.5"
              >
                {populating ? "生成中..." : "体验示例作息数据"}
              </Btn>
            )}

            {currentDay && (
              <Btn
                variant="glass"
                onClick={() => handleGenerateAdvice(currentDay.date)}
                disabled={generatingAdvice}
                className="text-xs py-1.5"
              >
                {generatingAdvice ? "AI 深度推演中..." : "重新推演决策建议"}
              </Btn>
            )}
          </div>
        </div>

        {feedback && (
          <div
            className="mt-4 p-3 rounded-xl text-xs font-medium transition-[background-color,border-color,color,opacity] duration-200 memento-fade-in"
            style={{
              background: feedback.error ? "var(--aurora-danger-soft)" : "var(--aurora-success-soft)",
              color: feedback.error ? "var(--aurora-danger)" : "var(--aurora-success)",
              border: `1px solid ${feedback.error ? "color-mix(in srgb, var(--aurora-danger) 25%, transparent)" : "color-mix(in srgb, var(--aurora-success) 25%, transparent)"}`,
            }}
          >
            {feedback.text}
          </div>
        )}
      </Glass>


      {/* Days Selector Tabs */}
      {rhythms.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
          {rhythms.map((r, idx) => {
            const active = idx === selectedDayIndex;
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => setSelectedDayIndex(idx)}
                className="px-3.5 py-2 rounded-xl text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] cursor-pointer whitespace-nowrap"
                style={{
                  background: active ? "var(--aurora-nav-active-bg)" : "transparent",
                  color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                  border: active
                    ? "1px solid var(--aurora-border-strong)"
                    : "1px solid var(--aurora-border)",
                  fontWeight: active ? 600 : 450,
                }}
              >
                {r.date} {idx === 0 ? "（今天）" : ""}
              </button>
            );
          })}
        </div>
      )}

      {currentDay ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left Column: Sleep & Time Stat Metrics (7 cols) */}
          <div className="lg:col-span-7 space-y-6">
            {/* Sleep Rhythm Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                <div className="text-[11px] text-[var(--aurora-fg4)] mb-1">起床时间</div>
                <div className="text-base font-bold text-[var(--aurora-fg1)] font-mono">
                  {currentDay.wakeup_time || "未记录"}
                </div>
              </div>

              <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                <div className="text-[11px] text-[var(--aurora-fg4)] mb-1">入睡时间</div>
                <div className="text-base font-bold text-[var(--aurora-fg1)] font-mono">
                  {currentDay.bedtime || "未记录"}
                </div>
              </div>

              <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                <div className="text-[11px] text-[var(--aurora-fg4)] mb-1">睡眠时长</div>
                <div className="text-base font-bold text-[var(--aurora-info)] font-mono">
                  {currentDay.sleep_hours ? `${currentDay.sleep_hours} 小时` : "未知"}
                </div>
              </div>

              <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
                <div className="text-[11px] text-[var(--aurora-fg4)] mb-1">总屏幕时长</div>
                <div className="text-base font-bold text-[var(--aurora-fg1)] font-mono">
                  {Math.floor(currentDay.total_screen_minutes / 60)}h {currentDay.total_screen_minutes % 60}m
                </div>
              </div>
            </div>

            {/* Time Allocation (Work vs Distraction vs Social) */}
            <Glass className="p-5">
              <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
                <SectionLabel>精力分配结构 (专注 vs 娱乐分心)</SectionLabel>
                <div className="flex items-center gap-3 flex-wrap text-xs">
                  <span className="flex items-center gap-1.5 text-[var(--aurora-fg1)]">
                    <span className="w-2.5 h-2.5 rounded-full bg-[var(--aurora-send-bg)] inline-block" /> 生产力工作 (
                    {currentDay.productive_minutes}m)
                  </span>
                  <span className="flex items-center gap-1.5 text-[var(--aurora-warn)]">
                    <span className="w-2.5 h-2.5 rounded-full bg-[var(--aurora-warn)] inline-block" /> 社交娱乐 (
                    {currentDay.distraction_minutes}m)
                  </span>
                </div>
              </div>

              {/* Progress Ratio Bar */}
              {currentDay.total_screen_minutes > 0 && (
                <div className="w-full h-3 rounded-full bg-[var(--aurora-chip)] overflow-hidden flex mb-5 border border-[var(--aurora-border)]">
                  <div
                    style={{
                      width: `${(currentDay.productive_minutes / currentDay.total_screen_minutes) * 100}%`,
                      background: "var(--aurora-send-bg)",
                    }}
                  />
                  <div
                    style={{
                      width: `${(currentDay.distraction_minutes / currentDay.total_screen_minutes) * 100}%`,
                      background: "var(--aurora-warn)",
                    }}
                  />
                </div>
              )}

              {/* Detailed App Usage Breakdown */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-[var(--aurora-fg2)] mb-2">
                  各 App 停留耗时排行 (Top Applications)
                </div>
                {currentDay.app_usages.length === 0 ? (
                  <div className="py-4 text-center text-xs text-[var(--aurora-fg4)]">暂无具体 App 耗时明细</div>
                ) : (
                  currentDay.app_usages.map((app, i) => {
                    const pct = currentDay.total_screen_minutes
                      ? Math.round((app.minutes / currentDay.total_screen_minutes) * 100)
                      : 0;
                    const isWork = app.category === "work" || app.category === "reading";
                    return (
                      <div
                        key={i}
                        className="flex items-center justify-between text-xs p-2.5 rounded-xl bg-[var(--aurora-chip)] border border-[var(--aurora-border)]"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Icon name={isWork ? "code" : app.category === "social" ? "message" : "image"} size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                          <span className="font-medium text-[var(--aurora-fg1)] truncate max-w-[140px] sm:max-w-[200px]">
                            {app.name}
                          </span>
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: isWork ? "var(--aurora-info-soft)" : "var(--aurora-warn-soft)",
                              color: isWork ? "var(--aurora-info)" : "var(--aurora-warn)",
                            }}
                          >
                            {isWork ? "生产力" : app.category === "social" ? "社交" : "娱乐"}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 text-right">
                          <span className="text-[var(--aurora-fg4)] text-[11px]">{pct}%</span>
                          <span className="font-mono font-semibold text-[var(--aurora-fg1)] min-w-[55px]">
                            {Math.floor(app.minutes / 60) > 0 ? `${Math.floor(app.minutes / 60)}h ` : ""}
                            {app.minutes % 60}m
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </Glass>
          </div>

          {/* Right Column: AI Professional Life Advisor (5 cols) */}
          <div className="lg:col-span-5">
            <Glass className="p-5 h-full flex flex-col justify-between">
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Icon name="brain" size={15} />
                  <SectionLabel>AI 生活与精力决策导师 (Advisor)</SectionLabel>
                </div>

                {currentDay.ai_advice ? (
                  <div
                    className="text-xs leading-relaxed text-[var(--aurora-fg2)] p-4 rounded-xl font-sans"
                    style={{
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                    }}
                  >
                    <MarkdownViewer content={currentDay.ai_advice} compactText={true} />
                  </div>
                ) : (
                  <div className="py-12 text-center text-xs text-[var(--aurora-fg4)] border border-dashed border-[var(--aurora-border)] rounded-xl">
                    <p className="mb-3">尚未对当天作息与时间分配进行推演分析。</p>
                    <Btn
                      variant="primary"
                      onClick={() => handleGenerateAdvice(currentDay.date)}
                      disabled={generatingAdvice}
                      className="text-xs py-1.5"
                      style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                    >
                      {generatingAdvice ? "正在分析中..." : "立即生成 AI 决策建议"}
                    </Btn>
                  </div>
                )}
              </div>

              {/* Data Sync Channels Info */}
              <div className="mt-6 pt-4 border-t border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg4)] space-y-2">
                <div className="font-semibold text-[var(--aurora-fg2)]">作息节律与精力分配推算原理</div>
                <div className="leading-relaxed">
                  • <b className="text-[var(--aurora-fg2)]">全终端采集器真实事件流</b>：实时基于 Claude Code、Cursor、VS Code、Antigravity 等终端采集器收集的真实会话交互与代码保存事件，无需前台监控后台常驻或截屏打卡。
                </div>
                <div className="leading-relaxed">
                  • <b className="text-[var(--aurora-fg2)]">开发者日切与真实作息</b>：以凌晨 04:00 作为每日自然周期日切点（深夜编程至凌晨 2~3 点自动归属前日），精准推导每日清晨开工（起床）与深夜末次对话（就寝），并计算连续休息睡眠时长。
                </div>
                <div className="leading-relaxed">
                  • <b className="text-[var(--aurora-fg2)]">连续会话滑动窗口切片</b>：根据真实的交互活跃频次（20分钟滑动切片）计算纯专注工时，客观呈现精力在各工具与项目上的真实分配。
                </div>
                <div className="leading-relaxed">
                  • <b className="text-[var(--aurora-fg2)]">移动端数据补充</b>：支持点击顶部「手机截图解析」上传系统屏幕使用时间截图，或在手机端通过 Apple 健康补充离线睡眠与移动端应用时长。
                </div>
              </div>
            </Glass>
          </div>
        </div>
      ) : (
        <div className="py-16 text-center text-sm text-[var(--aurora-fg4)] border border-dashed border-[var(--aurora-border)] rounded-2xl space-y-4">
          <div className="flex items-center justify-center gap-3 text-[var(--aurora-fg2)]">
            <span className="w-10 h-10 rounded-xl bg-[var(--aurora-nav-active-bg)] border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] flex items-center justify-center"><Icon name="zap" size={18} /></span>
            <span className="w-10 h-10 rounded-xl bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] flex items-center justify-center"><Icon name="devices" size={18} /></span>
            <span className="w-10 h-10 rounded-xl bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] flex items-center justify-center"><Icon name="moon" size={18} /></span>
          </div>
          <p className="max-w-md mx-auto text-xs text-[var(--aurora-fg3)] leading-relaxed">
            暂无作息数据。如果您已在使用 Claude Code、Cursor、VS Code 或已接入采集器，点击下方按钮即可一键根据历史事件流自动推算作息与专注分布！
          </p>
          <div className="flex items-center justify-center gap-3 flex-wrap">
            <Btn
              variant="primary"
              onClick={handleSyncCollector}
              disabled={syncing}
              className="text-xs py-2 px-4"
              style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
            >
              {syncing ? "正在计算采集数据..." : "立即从采集器同步作息"}
            </Btn>
            <Btn
              variant="glass"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsingImage}
              className="text-xs py-2 px-3"
            >
              {parsingImage ? "AI 视觉解析中..." : "手机截图解析"}
            </Btn>
            <Btn
              variant="glass"
              onClick={handlePopulateSample}
              disabled={populating}
              className="text-xs py-2 px-3"
            >
              {populating ? "生成中..." : "体验示例作息数据"}
            </Btn>
          </div>
        </div>
      )}

    </div>
  );
}
