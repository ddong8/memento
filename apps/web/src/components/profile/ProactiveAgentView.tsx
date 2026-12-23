"use client";

import { useEffect, useRef, useState } from "react";
import { api, type ProactiveSettings, type AgentMissionItem } from "@/lib/api-client";
import { Glass, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { SmoothToggle } from "@/components/aurora/SmoothToggle";
import { alertDialog } from "@/components/ui/ConfirmDialog";
import { sendLocalNotification } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

// Module-level in-memory cache to ensure zero-latency tab switching
let _cachedSettingsSnapshot: ProactiveSettings | null = null;
let _cachedMissionsSnapshot: AgentMissionItem[] | null = null;

// Modern time-picker badge that triggers native system clock wheel on tap
function TimePickerBadge({
  value,
  onChange,
  label = "触发时间",
}: {
  value: string;
  onChange: (val: string) => void;
  label?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  const openPicker = () => {
    if (inputRef.current) {
      if (inputRef.current && typeof inputRef.current.showPicker === "function") {
        try {
          inputRef.current.showPicker();
          return;
        } catch (err) { logWebDiagIfUnexpected("ProactiveAgentView:openPicker", err); }
      }
      inputRef.current.focus();
      inputRef.current.click();
    }
  };

  return (
    <div
      onClick={openPicker}
      className="flex items-center justify-between px-3.5 py-2.5 rounded-xl cursor-pointer transition-[border-color,box-shadow,background-color] duration-200 group"
      style={{
        background: "var(--aurora-surface)",
        border: "1px solid var(--aurora-border)",
        boxShadow: "var(--aurora-card-shadow)",
      }}
    >
      <div className="flex items-center gap-2 text-xs text-[var(--aurora-fg2)]">
        <Icon name="clock" size={13} style={{ color: "var(--aurora-fg3)" }} />
        <span className="font-medium">{label}</span>
      </div>
      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-xs font-mono font-semibold text-[var(--aurora-fg1)] group-hover:border-[var(--aurora-border-strong)] transition-colors">
        <span>{value || "--:--"}</span>
        <span className="text-[10px] text-[var(--aurora-fg4)]">▼</span>
        <input
          ref={inputRef}
          type="time"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="sr-only"
        />
      </div>
    </div>
  );
}

export function ProactiveAgentView() {
  const [settings, setSettings] = useState<ProactiveSettings | null>(() => _cachedSettingsSnapshot);
  const [loading, setLoading] = useState<boolean>(() => !_cachedSettingsSnapshot);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const autoSaveTimerRef = useRef<NodeJS.Timeout | null>(null);

  const [testingBrief, setTestingBrief] = useState(false);
  const [testingReflection, setTestingReflection] = useState(false);
  const [testMessage, setTestMessage] = useState<string | null>(null);

  const [missions, setMissions] = useState<AgentMissionItem[]>(() => _cachedMissionsSnapshot || []);
  const [missionsLoading, setMissionsLoading] = useState<boolean>(() => !_cachedMissionsSnapshot);
  const [approvingId, setApprovingId] = useState<string | null>(null);

  const loadData = async (silent: boolean = false) => {
    if (!silent && !_cachedSettingsSnapshot) {
      setLoading(true);
      setMissionsLoading(true);
    }
    try {
      const [settingsRes, missionsRes] = await Promise.allSettled([
        api.getProactiveSettings(),
        api.getMissions(),
      ]);
      if (settingsRes.status === "fulfilled") {
        setSettings(settingsRes.value);
        _cachedSettingsSnapshot = settingsRes.value;
      } else {
        console.error("Failed to load proactive settings", settingsRes.reason);
      }
      if (missionsRes.status === "fulfilled") {
        setMissions(missionsRes.value);
        _cachedMissionsSnapshot = missionsRes.value;
      } else {
        console.error("Failed to load missions", missionsRes.reason);
      }
    } finally {
      setLoading(false);
      setMissionsLoading(false);
    }
  };

  useEffect(() => {
    let alive = true;
    Promise.allSettled([api.getProactiveSettings(), api.getMissions()])
      .then(([settingsRes, missionsRes]) => {
        if (!alive) return;
        if (settingsRes.status === "fulfilled") {
          setSettings(settingsRes.value);
          _cachedSettingsSnapshot = settingsRes.value;
        } else {
          console.error("Failed to load proactive settings", settingsRes.reason);
        }
        if (missionsRes.status === "fulfilled") {
          setMissions(missionsRes.value);
          _cachedMissionsSnapshot = missionsRes.value;
        } else {
          console.error("Failed to load missions", missionsRes.reason);
        }
      })
      .finally(() => {
        if (alive) {
          setLoading(false);
          setMissionsLoading(false);
        }
      });
    return () => {
      alive = false;
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    };
  }, []);

  const persistSettings = async (newSettings: ProactiveSettings) => {
    try {
      setSaving(true);
      _cachedSettingsSnapshot = newSettings;
      await api.updateProactiveSettings(newSettings);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2000);
    } catch {
      console.error("Auto-sync proactive settings failed");
    } finally {
      setSaving(false);
    }
  };

  const scheduleAutoSave = (newSettings: ProactiveSettings) => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      persistSettings(newSettings);
    }, 400);
  };

  const handleToggle = (key: keyof ProactiveSettings) => {
    if (!settings) return;
    const next = { ...settings, [key]: !settings[key] };
    setSettings(next);
    scheduleAutoSave(next);
  };

  const handleChange = (key: keyof ProactiveSettings, val: unknown) => {
    if (!settings) return;
    const next = { ...settings, [key]: val };
    setSettings(next);
    scheduleAutoSave(next);
  };

  const handleSave = async () => {
    if (!settings) return;
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    await persistSettings(settings);
  };

  const handleTestBrief = async () => {
    try {
      setTestingBrief(true);
      setTestMessage(null);
      // Immediately trigger local native notification popup on this computer / device
      await sendLocalNotification(
        "早上好！今日晨间简报",
        "今日待办与在线设备状态已同步，AI 执事全天候为您就绪！",
        "/profile?tab=proactive"
      );
      await api.testMorningBrief();
      setTestMessage("晨间简报已成功合成并触发推送！");
      setTimeout(() => setTestMessage(null), 4000);
    } catch (e: unknown) {
      console.error("Test brief failed:", e);
      const msg = e instanceof Error ? e.message : String(e);
      setTestMessage(`推送异常: ${msg || "请检查网络连接"}`);
    } finally {
      setTestingBrief(false);
    }
  };

  const handleTestReflection = async () => {
    try {
      setTestingReflection(true);
      setTestMessage(null);
      const res = await api.testEveningReflection();
      if (res.status === "ok") {
        await sendLocalNotification("今日复盘", res.message, "/daily");
        setTestMessage(`已推送：${res.message}`);
      } else {
        setTestMessage(res.message);
      }
      setTimeout(() => setTestMessage(null), 8000);
    } catch (e: unknown) {
      console.error("Test reflection failed:", e);
      const msg = e instanceof Error ? e.message : String(e);
      setTestMessage(`复盘执行异常: ${msg || "网络错误"}`);
    } finally {
      setTestingReflection(false);
    }
  };

  const handleApprove = async (id: string) => {
    try {
      setApprovingId(id);
      await api.approveMission(id);
      await loadData();
    } catch {
      await alertDialog({ title: "审批失败", message: "无法放行该后台任务，请稍后重试。", tone: "danger" });
    } finally {
      setApprovingId(null);
    }
  };

  const handleReject = async (id: string) => {
    try {
      await api.rejectMission(id, "用户在控制台驳回");
      await loadData();
    } catch {
      await alertDialog({ title: "驳回失败", message: "无法驳回该后台任务，请稍后重试。", tone: "danger" });
    }
  };

  if (loading || !settings) {
    return (
      <div className="space-y-6">
        <Glass className="p-6 space-y-4" style={{ borderRadius: 22 }}>
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 flex-1">
              <Skeleton width={48} height={48} radius={16} />
              <div className="space-y-2 flex-1">
                <Skeleton width="45%" height={18} />
                <Skeleton width="30%" height={12} />
              </div>
            </div>
            <Skeleton width={46} height={26} radius={999} />
          </div>
          <Skeleton width="85%" height={13} />
          <div className="flex gap-2">
            <Skeleton width={96} height={28} radius={8} />
            <Skeleton width={96} height={28} radius={8} />
            <Skeleton width={96} height={28} radius={8} />
          </div>
        </Glass>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Glass className="p-5 space-y-3" style={{ borderRadius: 18 }}>
            <Skeleton width="55%" height={16} />
            <Skeleton width="100%" height={36} radius={10} />
            <Skeleton width="100%" height={44} radius={12} />
          </Glass>
          <Glass className="p-5 space-y-3" style={{ borderRadius: 18 }}>
            <Skeleton width="55%" height={16} />
            <Skeleton width="100%" height={36} radius={10} />
            <Skeleton width="100%" height={44} radius={12} />
          </Glass>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Overview Banner - Modern Executive Hero Card */}
      <Glass
        className="p-6 relative overflow-hidden transition-[border-color,box-shadow] duration-300"
        style={{
          borderRadius: 22,
          boxShadow: settings.enabled
            ? "var(--aurora-card-shadow-hover)"
            : "var(--aurora-card-shadow)",
          border: settings.enabled
            ? "1px solid var(--aurora-border-strong)"
            : "1px solid var(--aurora-border)",
        }}
      >
        <div className="flex flex-col gap-5">
          {/* Top row: Brand Icon + Title & Live Badge + Action Switch */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3.5 min-w-0">
              <div
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: 16,
                  background: settings.enabled ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
                  border: settings.enabled
                    ? "1px solid var(--aurora-border-strong)"
                    : "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: settings.enabled ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                  flexShrink: 0,
                  transition: "background-color 300ms ease, border-color 300ms ease, color 300ms ease",
                }}
              >
                <Icon name="sparkles" size={22} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base sm:text-lg font-semibold text-[var(--aurora-fg1)] tracking-tight">
                    24/7 全天候个人智能执事
                  </h3>
                  <span
                    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold transition-colors"
                    style={{
                      background: settings.enabled
                        ? "var(--aurora-success-soft)"
                        : "var(--aurora-chip)",
                      color: settings.enabled ? "var(--aurora-success)" : "var(--aurora-fg4)",
                      border: settings.enabled
                        ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                        : "1px solid var(--aurora-border)",
                    }}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${settings.enabled ? "bg-[var(--aurora-success)] animate-pulse" : "bg-[var(--aurora-fg4)]"}`}
                    />
                    {settings.enabled ? "全天候实时守护中" : "已休眠待命"}
                  </span>
                </div>
              </div>
            </div>

            {/* Main Toggle Switch always pinned neatly at the top right */}
            <SmoothToggle
              checked={settings.enabled}
              onChange={() => handleToggle("enabled")}
              size="md"
            />
          </div>

          {/* Description text */}
          <p className="text-xs text-[var(--aurora-fg3)] leading-relaxed max-w-2xl">
            脱离浏览器窗口限制，在云端与设备端常驻跳动。自动执行晨间日程简报、夜间认知进化与梦境整理，并在设备异常或临时待办出现时主动向您的电脑与移动终端智能汇报。
          </p>

          {/* Feature Highlight Tags */}
          <div className="flex items-center gap-2 flex-wrap">
            {([
              { icon: "sun" as const, label: "晨间主动简报" },
              { icon: "moon" as const, label: "夜间认知整理" },
              { icon: "zap" as const, label: "零延迟自保活" },
              { icon: "alert" as const, label: "跨设备掉线告警" },
            ]).map((tag, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-[background-color,border-color,color] duration-150"
                style={{
                  background: "var(--aurora-surface)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg2)",
                }}
              >
                <Icon name={tag.icon} size={12} style={{ color: "var(--aurora-fg2)" }} />
                <span>{tag.label}</span>
              </span>
            ))}
          </div>

          {/* Status micro-bar */}
          <div
            className="pt-3.5 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] flex-wrap gap-2"
          >
            <div className="flex items-center gap-2">
              <Icon name="lightning" size={15} className="text-[var(--aurora-fg2)]" />
              <span>长程保活机制已就绪 · 云端会话与长期记忆持续在线</span>
            </div>
            <div>
              {saving ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--aurora-info)] font-medium animate-pulse">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-info)]" />
                  配置同步中...
                </span>
              ) : saveSuccess ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--aurora-success)] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
                  已实时保存生效
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[var(--aurora-fg4)]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
                  零延迟云端同步
                </span>
              )}
            </div>
          </div>
        </div>
      </Glass>

      {/* Proactive Routine Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Morning Briefing Card */}
        <Glass
          className="p-5 flex flex-col justify-between transition-[border-color,opacity,box-shadow] duration-300"
          style={{
            borderRadius: 18,
            border: settings.morning_brief_enabled
              ? "1px solid color-mix(in srgb, var(--aurora-warn) 28%, var(--aurora-border))"
              : "1px solid var(--aurora-border)",
            opacity: settings.morning_brief_enabled ? 1 : 0.76,
          }}
        >
          <div>
            <div className="flex items-center justify-between mb-3.5">
              <div className="flex items-center gap-2.5">
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 10,
                    background: "var(--aurora-warn-soft)",
                    border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--aurora-warn)",
                  }}
                >
                  <Icon name="sun" size={17} />
                </div>
                <div>
                  <h4 className="text-sm font-semibold text-[var(--aurora-fg1)]">晨间主动简报</h4>
                  <span className="text-[10px] text-[var(--aurora-fg4)]">定时生成今日待办与全局研发全景</span>
                </div>
              </div>
              <SmoothToggle
                checked={settings.morning_brief_enabled}
                onChange={() => handleToggle("morning_brief_enabled")}
                size="sm"
              />
            </div>

            <p className="text-xs text-[var(--aurora-fg3)] leading-relaxed mb-4">
              每天早晨自动拉取今日待办、研发项目进度与在线设备状态，由 AI 生成提纲挈领的早报推送，让您一天工作胸有成竹。
            </p>

            {/* Time Picker Badge */}
            <div className="mb-4">
              <TimePickerBadge
                label="每日早报触发时间"
                value={settings.morning_brief_time}
                onChange={(val) => handleChange("morning_brief_time", val)}
              />
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--aurora-border)] flex items-center justify-between">
            <span className="text-[11px] text-[var(--aurora-fg4)]">支持多终端即时通告</span>
            <button
              type="button"
              onClick={handleTestBrief}
              disabled={testingBrief}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-[background-color,border-color,color,transform] duration-200 active:scale-[0.98] cursor-pointer select-none"
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, var(--aurora-border))",
                color: "var(--aurora-fg1)",
              }}
            >
              <Icon name={testingBrief ? "refresh" : "devices"} size={13} className={testingBrief ? "animate-spin" : ""} />
              <span>{testingBrief ? "合成并推送中..." : "立即测试推送"}</span>
            </button>
          </div>
        </Glass>

        {/* Evening Reflection Card */}
        <Glass
          className="p-5 flex flex-col justify-between transition-[border-color,opacity,box-shadow] duration-300"
          style={{
            borderRadius: 18,
            border: settings.evening_reflection_enabled
              ? "1px solid var(--aurora-border-strong)"
              : "1px solid var(--aurora-border)",
            opacity: settings.evening_reflection_enabled ? 1 : 0.76,
          }}
        >
          <div>
            <div className="flex items-center justify-between mb-3.5">
              <div className="flex items-center gap-2.5">
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 10,
                    background: "var(--aurora-nav-active-bg)",
                    border: "1px solid var(--aurora-border-strong)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--aurora-fg1)",
                  }}
                >
                  <Icon name="moon" size={17} />
                </div>
                <div>
                  <h4 className="text-sm font-semibold text-[var(--aurora-fg1)]">晚间认知复盘</h4>
                  <span className="text-[10px] text-[var(--aurora-fg4)]">沉淀一日所得、提炼避坑经验</span>
                </div>
              </div>
              <SmoothToggle
                checked={settings.evening_reflection_enabled}
                onChange={() => handleToggle("evening_reflection_enabled")}
                size="sm"
              />
            </div>

            <p className="text-xs text-[var(--aurora-fg3)] leading-relaxed mb-4">
              按设定时间推送今天的会话沉淀、新记忆、避坑反思与明日待办；凌晨自动梳理长效记忆，更新心智画像。
            </p>

            {/* Time Picker Badge */}
            <div className="mb-4">
              <TimePickerBadge
                label="每日晚间复盘时间"
                value={settings.evening_reflection_time}
                onChange={(val) => handleChange("evening_reflection_time", val)}
              />
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--aurora-border)] flex items-center justify-between">
            <span className="text-[11px] text-[var(--aurora-fg4)]">自动沉淀至认知大脑</span>
            <button
              type="button"
              onClick={handleTestReflection}
              disabled={testingReflection}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-[background-color,border-color,color,transform] duration-200 active:scale-[0.98] cursor-pointer select-none"
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border-strong)",
                color: "var(--aurora-fg1)",
              }}
            >
              <Icon name={testingReflection ? "refresh" : "sparkles"} size={13} className={testingReflection ? "animate-spin" : ""} />
              <span>{testingReflection ? "整理沉淀中..." : "立即测试复盘"}</span>
            </button>
          </div>
        </Glass>
      </div>

      {testMessage && (
        <div
          className="p-3.5 text-xs rounded-xl text-center font-medium transition-[background-color,border-color,color,opacity] duration-300 memento-fade-in shadow-sm"
          style={{
            background: testMessage.includes("异常")
              ? "var(--aurora-danger-soft)"
              : testMessage.includes("已")
                ? "var(--aurora-success-soft)"
                : "var(--aurora-chip)",
            color: testMessage.includes("异常")
              ? "var(--aurora-danger)"
              : testMessage.includes("已")
                ? "var(--aurora-success)"
                : "var(--aurora-fg2)",
            border: `1px solid ${
              testMessage.includes("异常")
                ? "color-mix(in srgb, var(--aurora-danger) 28%, transparent)"
                : testMessage.includes("已")
                  ? "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                  : "var(--aurora-border)"
            }`,
          }}
        >
          {testMessage}
        </div>
      )}

      {/* Safety & Quiet Hours Preferences */}
      <Glass className="p-6" style={{ borderRadius: 20 }}>
        <div className="flex items-center gap-2 mb-1">
          <Icon name="lock" size={17} style={{ color: "var(--aurora-fg2)" }} />
          <SectionLabel>安全策略与免打扰时间</SectionLabel>
        </div>
        <p className="text-xs text-[var(--aurora-fg4)] mb-4">
          细粒度守护设备执行安全性，保障您的作息不受非紧急通告打扰
        </p>

        <div className="space-y-3 mt-3">
          <div
            className="flex items-center justify-between p-3.5 rounded-xl transition-[background-color,border-color] duration-200"
            style={{
              background: "var(--aurora-surface)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <div className="pr-4 min-w-0">
              <div className="text-xs font-semibold text-[var(--aurora-fg1)]">低风险指令自动放行</div>
              <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5 leading-relaxed">
                对查询、状态拉取、只读检测等安全指令自动执行；高危指令（删除、代码强制推送）自动挂起并弹出审批提醒
              </div>
            </div>
            <SmoothToggle
              checked={settings.auto_approve_safe}
              onChange={() => handleToggle("auto_approve_safe")}
              size="sm"
            />
          </div>

          <div
            className="p-3.5 rounded-xl space-y-3"
            style={{
              background: "var(--aurora-surface)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <div>
              <div className="text-xs font-semibold text-[var(--aurora-fg1)]">自进化自治策略</div>
              <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5 leading-relaxed">
                控制纠错、高频技能、常驻画像草稿与检索权重的自动转正与回归回滚，所有自动发布均可随时回滚
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--aurora-border)]">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--aurora-fg1)]">高置信纠错自动采纳</div>
                <div className="text-[11px] text-[var(--aurora-fg3)]">重复纠正 ≥ 2 次且跨度 ≥ 6 小时自动写入长期记忆与画像草稿</div>
              </div>
              <SmoothToggle
                checked={settings.auto_accept_corrections !== false}
                onChange={() => handleChange("auto_accept_corrections", settings.auto_accept_corrections === false)}
                size="sm"
              />
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2 border-t border-[var(--aurora-border)]">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--aurora-fg1)]">高频跨会话技能自动发布</div>
                <div className="text-[11px] text-[var(--aurora-fg3)]">跨会话验证达标后自动发布至技能库，单次噪音草稿不误转正</div>
              </div>
              <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                {settings.auto_publish_skills !== false && (
                  <div className="inline-flex items-center rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)] p-0.5 text-[11px] font-mono">
                    {[2, 3, 4, 5].map((n) => {
                      const active = (settings.auto_publish_skills_min_seen ?? 3) === n;
                      return (
                        <button
                          key={n}
                          type="button"
                          onClick={() => handleChange("auto_publish_skills_min_seen", n)}
                          className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                            active
                              ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-semibold"
                              : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                          }`}
                        >
                          {n}次
                        </button>
                      );
                    })}
                  </div>
                )}
                <SmoothToggle
                  checked={settings.auto_publish_skills !== false}
                  onChange={() => handleChange("auto_publish_skills", settings.auto_publish_skills === false)}
                  size="sm"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--aurora-border)]">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--aurora-fg1)]">常驻画像草稿冷静期自动发布</div>
                <div className="text-[11px] text-[var(--aurora-fg3)]">未人工编辑且稳定满 24 小时自动发布并保留历史版本供一键回滚</div>
              </div>
              <SmoothToggle
                checked={settings.auto_publish_profile !== false}
                onChange={() => handleChange("auto_publish_profile", settings.auto_publish_profile === false)}
                size="sm"
              />
            </div>

            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--aurora-border)]">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--aurora-fg1)]">检索权重自动调优与回归回滚</div>
                <div className="text-[11px] text-[var(--aurora-fg3)]">按评测集 MRR 自动微调关键词/语义权重，指标下滑时自动回退</div>
              </div>
              <SmoothToggle
                checked={settings.auto_tune_retrieval !== false}
                onChange={() => handleChange("auto_tune_retrieval", settings.auto_tune_retrieval === false)}
                size="sm"
              />
            </div>
          </div>

          <div
            className="flex items-center justify-between p-3.5 rounded-xl transition-[background-color,border-color] duration-200"
            style={{
              background: "var(--aurora-surface)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <div className="pr-4 min-w-0">
              <div className="text-xs font-semibold text-[var(--aurora-fg1)]">终端设备掉线预警</div>
              <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5 leading-relaxed">
                当常驻执行的某台电脑或服务器意外离线超过 5 分钟，及时向本机电脑与移动终端推送告警
              </div>
            </div>
            <SmoothToggle
              checked={settings.device_alert_enabled}
              onChange={() => handleToggle("device_alert_enabled")}
              size="sm"
            />
          </div>

          <div
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl transition-[background-color,border-color] duration-200"
            style={{
              background: "var(--aurora-surface)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <div>
              <div className="text-xs font-semibold text-[var(--aurora-fg1)]">夜间免打扰时段 (Quiet Hours)</div>
              <div className="text-[11px] text-[var(--aurora-fg3)] mt-0.5 leading-relaxed">
                该时段内后台静默维护与沉淀，严禁向任何终端发送弹窗或声音打扰
              </div>
            </div>
            <div
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl self-start sm:self-auto"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <input
                type="time"
                value={settings.quiet_hours_start}
                onChange={(e) => handleChange("quiet_hours_start", e.target.value)}
                className="bg-transparent text-xs font-mono font-semibold text-[var(--aurora-fg1)] outline-none cursor-pointer text-center"
              />
              <span className="text-[11px] text-[var(--aurora-fg4)]">至</span>
              <input
                type="time"
                value={settings.quiet_hours_end}
                onChange={(e) => handleChange("quiet_hours_end", e.target.value)}
                className="bg-transparent text-xs font-mono font-semibold text-[var(--aurora-fg1)] outline-none cursor-pointer text-center"
              />
            </div>
          </div>
        </div>

        <div className="mt-5 flex justify-end">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold transition-[opacity,transform,box-shadow] duration-200 active:scale-[0.98] cursor-pointer shadow-sm hover:opacity-90 disabled:opacity-50"
            style={{
              background: "var(--aurora-send-bg)",
              color: "var(--aurora-send-fg)",
              boxShadow: "var(--aurora-btn-shadow)",
            }}
          >
            <Icon name={saving ? "refresh" : "check"} size={13} className={saving ? "animate-spin" : ""} />
            <span>{saving ? "实时同步中..." : saveSuccess ? "设置已生效" : "立即手动保存"}</span>
          </button>
        </div>
      </Glass>

      {/* Autonomous Background Missions (Active Jobs) */}
      <Glass className="p-6" style={{ borderRadius: 20 }}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Icon name="terminal" size={17} style={{ color: "var(--aurora-fg2)" }} />
            <SectionLabel>全天候后台守护任务 (Active Missions)</SectionLabel>
          </div>
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
            共 {missions.length} 个任务
          </span>
        </div>

        {missionsLoading ? (
          <div className="space-y-2.5 py-2">
            <Skeleton width="100%" height={64} radius={12} />
            <Skeleton width="100%" height={64} radius={12} />
          </div>
        ) : missions.length === 0 ? (
          <div
            className="py-10 px-4 text-center rounded-2xl flex flex-col items-center justify-center gap-2"
            style={{
              background: "var(--aurora-surface)",
              border: "1px dashed var(--aurora-border)",
            }}
          >
            <Icon name="lock" size={15} className="mb-1" />
            <span className="text-xs font-semibold text-[var(--aurora-fg2)]">暂无进行中的长周期后台任务</span>
            <p className="text-[11px] text-[var(--aurora-fg4)] max-w-md">
              当您在 AI 执事（/ask）中发起长时间运行的大型任务或跨设备排查时，可委托给执事在后台持续守护执行。
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {missions.map((m) => (
              <div
                key={m.id}
                className="p-4 rounded-xl border transition-[background-color,border-color,box-shadow] duration-200 text-xs"
                style={{
                  background: m.status === "waiting_approval"
                    ? "var(--aurora-warn-soft)"
                    : "var(--aurora-surface)",
                  borderColor: m.status === "waiting_approval"
                    ? "color-mix(in srgb, var(--aurora-warn) 28%, transparent)"
                    : "var(--aurora-border)",
                  boxShadow: "var(--aurora-card-shadow)",
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-[var(--aurora-fg1)]">{m.title}</span>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                        style={{
                          background:
                            m.status === "waiting_approval"
                              ? "var(--aurora-warn-soft)"
                              : m.status === "running"
                              ? "var(--aurora-success-soft)"
                              : "var(--aurora-chip)",
                          color:
                            m.status === "waiting_approval"
                              ? "var(--aurora-warn)"
                              : m.status === "running"
                              ? "var(--aurora-success)"
                              : "var(--aurora-fg3)",
                          border:
                            m.status === "waiting_approval"
                              ? "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)"
                              : m.status === "running"
                              ? "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                              : "1px solid var(--aurora-border)",
                        }}
                      >
                        {m.status === "waiting_approval"
                          ? "待您授权"
                          : m.status === "running"
                          ? "● 正在执行"
                          : m.status === "succeeded"
                          ? "已完成"
                          : m.status}
                      </span>
                    </div>
                    <div className="text-[11.5px] text-[var(--aurora-fg3)] mt-1.5 leading-relaxed">{m.goal}</div>
                  </div>

                  <div className="text-[11px] font-mono text-[var(--aurora-fg4)] shrink-0">
                    步数: {m.current_step} 步
                  </div>
                </div>

                {/* If waiting for approval, show quick actions */}
                {m.status === "waiting_approval" && m.pending_action && (
                  <div className="mt-3.5 pt-3.5 border-t border-[var(--aurora-border)] flex items-center justify-between flex-wrap gap-2">
                    <div className="text-[11px] text-[var(--aurora-warn)] font-mono">
                      {m.pending_action.action === "run_agent" ? (
                        <>拟交给智能体: <code>{String(m.pending_action.prompt || "").slice(0, 160)}</code></>
                      ) : (
                        <>拟执行命令: <code>{m.pending_action.command}</code></>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleReject(m.id)}
                        className="px-3 py-1 rounded-lg text-xs font-medium text-[var(--aurora-danger)] bg-[var(--aurora-danger-soft)] border border-[color-mix(in_srgb,var(--aurora-danger)_28%,transparent)] hover:opacity-85 transition-opacity cursor-pointer"
                      >
                        驳回
                      </button>
                      <button
                        type="button"
                        onClick={() => handleApprove(m.id)}
                        disabled={approvingId === m.id}
                        className="px-3.5 py-1 rounded-lg text-xs font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:opacity-90 shadow-sm transition-[opacity,transform] duration-150 active:scale-[0.98] cursor-pointer"
                      >
                        {approvingId === m.id ? "放行中..." : "允许放行"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Glass>
    </div>
  );
}
