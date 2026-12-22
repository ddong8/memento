"use client";

// 工作待办 → 定时任务: an agent (or a shell command) run on one of the user's devices every hour / day / week.
// Each result goes into memory and to the phone (server: services/scheduled_tasks.py).
import { useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { Glass } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { InlineMarkdown } from "@/components/ui/InlineMarkdown";
import { api, authFetch, getApiBase, type DeviceSummary } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { showInAppToast } from "@/lib/native-notify";

export interface ScheduledTask {
  id: string;
  title: string;
  device: string;
  agent: string;
  prompt: string;
  cwd: string | null;
  permission_mode: string;
  schedule: string;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
}

const AGENTS_ZH = [
  ["claude", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["workbuddy", "WorkBuddy"],
  ["opencode", "OpenCode"], ["gemini", "Gemini CLI"], ["cursor", "Cursor"], ["kiro", "Kiro"], ["copilot", "Copilot CLI"], ["shell", "Shell 命令"],
] as const;
const AGENTS_EN = [
  ["claude", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["workbuddy", "WorkBuddy"],
  ["opencode", "OpenCode"], ["gemini", "Gemini CLI"], ["cursor", "Cursor"], ["kiro", "Kiro"], ["copilot", "Copilot CLI"], ["shell", "Shell Command"],
] as const;
const WEEKDAYS_ZH = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const WEEKDAYS_EN = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "daily:09:00" -> "每天 09:00" (zh) / "Daily 09:00" (en) */
export function describeSchedule(s: string, isZh = true): string {
  const pad = (n: string) => n.padStart(2, "0");
  let m = /^hourly:(\d+)$/.exec(s);
  if (m) return isZh ? `每小时第 ${m[1]} 分` : `Hourly :${pad(m[1]!)}`;
  m = /^daily:(\d+):(\d+)$/.exec(s);
  if (m) return isZh ? `每天 ${pad(m[1]!)}:${pad(m[2]!)}` : `Daily ${pad(m[1]!)}:${pad(m[2]!)}`;
  m = /^weekly:(\d):(\d+):(\d+)$/.exec(s);
  if (m) {
    const idx = Number(m[1]);
    return isZh
      ? `每${WEEKDAYS_ZH[idx]} ${pad(m[2]!)}:${pad(m[3]!)}`
      : `Every ${WEEKDAYS_EN[idx]} ${pad(m[2]!)}:${pad(m[3]!)}`;
  }
  return s;
}

/** The form's choice back to the server's schedule string. */
export function buildSchedule(kind: "hourly" | "daily" | "weekly", time: string, weekday: number): string {
  const [hh = "9", mm = "0"] = time.split(":");
  if (kind === "hourly") return `hourly:${Number(mm)}`;
  if (kind === "daily") return `daily:${Number(hh)}:${Number(mm)}`;
  return `weekly:${weekday}:${Number(hh)}:${Number(mm)}`;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await authFetch(`${getApiBase()}${path}`, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { detail?: string }).detail || res.statusText);
  return data as T;
}

const fmtDate = (iso: string | null, locale: string) =>
  iso ? new Date(iso).toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

export default function ScheduledTasksPanel() {
  const { locale } = useI18n();
  const isZh = locale.startsWith("zh");
  const dateLocale = isZh ? "zh-CN" : "en-US";
  const agents = isZh ? AGENTS_ZH : AGENTS_EN;
  const weekdays = isZh ? WEEKDAYS_ZH : WEEKDAYS_EN;
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ title: "", device: "", agent: "claude", prompt: "", cwd: "", kind: "daily" as "hourly" | "daily" | "weekly", time: "09:00", weekday: 0 });

  const load = useCallback(async () => {
    try {
      const res = await call<{ tasks?: ScheduledTask[] }>("/api/scheduled-tasks");
      setTasks(Array.isArray(res?.tasks) ? res.tasks : []);
    } catch {
      setTasks([]);
    }
  }, []);

  useEffect(() => {
    // load() sets the list when the request answers, after an await, not during the effect
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    void api.getDevices().then((d: DeviceSummary[]) => setDevices((Array.isArray(d) ? d : []).filter((x) => !(x as { is_archived?: boolean }).is_archived)));
  }, [load]);

  const save = async () => {
    if (!form.title.trim() || !form.prompt.trim() || !form.device) {
      showInAppToast(
        isZh ? "还差一点" : "Missing fields",
        isZh ? "名称、设备和要做的事都要填" : "Please fill in title, device, and instructions",
      );
      return;
    }
    try {
      await call("/api/scheduled-tasks", {
        method: "POST",
        body: JSON.stringify({
          title: form.title, device: form.device, agent: form.agent, prompt: form.prompt, cwd: form.cwd || null,
          schedule: buildSchedule(form.kind, form.time, form.weekday), tz_offset_min: -new Date().getTimezoneOffset(),
        }),
      });
      setAdding(false);
      setForm((f) => ({ ...f, title: "", prompt: "" }));
      void load();
    } catch (e) {
      showInAppToast(isZh ? "没建成" : "Failed to create", (e as Error).message);
    }
  };

  const act = async (t: ScheduledTask, what: "toggle" | "run" | "delete") => {
    try {
      if (what === "toggle") await call(`/api/scheduled-tasks/${t.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !t.enabled }) });
      else if (what === "run") {
        await call(`/api/scheduled-tasks/${t.id}/run`, { method: "POST" });
        showInAppToast(
          isZh ? "已开始运行" : "Task started",
          isZh ? `${t.title}，跑完会推送并记进记忆` : `${t.title} — results will be saved to memory and pushed`,
        );
      } else await call(`/api/scheduled-tasks/${t.id}`, { method: "DELETE" });
      void load();
    } catch (e) {
      showInAppToast(isZh ? "操作失败" : "Action failed", (e as Error).message);
    }
  };

  const statusText = (status: string) => {
    if (status === "succeeded") return isZh ? "成功" : "Succeeded";
    if (status === "running") return isZh ? "运行中" : "Running";
    return isZh ? "失败" : "Failed";
  };

  const input = "w-full rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] px-3 py-2 text-[13px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]";

  return (
    <div className="pt-2" data-testid="scheduled-tasks">
      <div className="flex items-end justify-between gap-3 mb-3">
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)", marginBottom: 4 }}>
            {isZh ? "定时任务" : "Scheduled Tasks"}
          </h3>
          <p style={{ fontSize: 13, color: "var(--aurora-fg3)" }}>
            {isZh
              ? "让智能体按时在你的设备上做事，结果记进记忆并推送到手机。"
              : "Run agents on your devices on a schedule, save outcomes to memory, and notify your phone."}
          </p>
        </div>
        <button type="button" onClick={() => setAdding((v) => !v)} className="memento-touch-target shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[12.5px] font-medium text-[var(--aurora-accent)] border border-[var(--aurora-accent)]/40 bg-[var(--aurora-accent-soft)] cursor-pointer">
          <Icon name={adding ? "close" : "plus"} size={13} />
          {adding ? (isZh ? "取消" : "Cancel") : (isZh ? "新建" : "New")}
        </button>
      </div>

      <Glass padding={6} radius={20}>
        {adding && (
          <div className="flex flex-col gap-2.5 p-3 border-b border-[var(--aurora-border)]">
            <input className={input} placeholder={isZh ? "名称，如「每日依赖检查」" : "Title, e.g. Daily dependency audit"} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <textarea className={input} rows={3} placeholder={isZh ? "要做的事，如「检查依赖有没有安全更新，有就列出来」" : "Instructions, e.g. Check dependencies for security advisories and summarize"} value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <CustomSelect
                value={form.device}
                onChange={(v) => setForm({ ...form, device: v })}
                options={[
                  { value: "", label: isZh ? "选择设备" : "Select device" },
                  ...devices.map((d) => ({ value: d.name, label: d.name.replace(/\.local\b/, "") })),
                ]}
                variant="field"
                size="md"
                searchable={devices.length > 8}
                className="text-[13px]"
                ariaLabel={isZh ? "选择执行设备" : "Select device"}
                menuTitle={isZh ? "选择执行设备" : "Select device"}
              />
              <CustomSelect
                value={form.agent}
                onChange={(v) => setForm({ ...form, agent: v })}
                options={agents.map(([id, label]) => ({ value: id, label }))}
                variant="field"
                size="md"
                searchable
                className="text-[13px]"
                ariaLabel={isZh ? "选择智能体" : "Select agent"}
                menuTitle={isZh ? "选择智能体" : "Select agent"}
              />
              <input className={input} placeholder={isZh ? "项目目录（可选）" : "Project directory (optional)"} value={form.cwd} onChange={(e) => setForm({ ...form, cwd: e.target.value })} />
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <CustomSelect
                value={form.kind}
                onChange={(v) => setForm({ ...form, kind: v as "hourly" | "daily" | "weekly" })}
                options={[
                  { value: "hourly", label: isZh ? "每小时" : "Hourly" },
                  { value: "daily", label: isZh ? "每天" : "Daily" },
                  { value: "weekly", label: isZh ? "每周" : "Weekly" },
                ]}
                variant="field"
                size="md"
                maxWidthClass="w-auto min-w-[96px]"
                className="text-[13px]"
                ariaLabel={isZh ? "选择执行频率" : "Select frequency"}
                menuTitle={isZh ? "选择执行频率" : "Select frequency"}
              />
              {form.kind === "weekly" && (
                <CustomSelect
                  value={String(form.weekday)}
                  onChange={(v) => setForm({ ...form, weekday: Number(v) })}
                  options={weekdays.map((w, i) => ({ value: String(i), label: w }))}
                  variant="field"
                  size="md"
                  maxWidthClass="w-auto min-w-[84px]"
                  className="text-[13px]"
                  ariaLabel={isZh ? "选择星期" : "Select weekday"}
                  menuTitle={isZh ? "选择星期" : "Select weekday"}
                />
              )}
              <input type="time" className={`${input} !w-auto`} value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} />
              <button type="button" onClick={() => void save()} className="ml-auto px-4 py-2 rounded-xl text-[13px] font-semibold text-white bg-[var(--aurora-primary-grad)] cursor-pointer">
                {isZh ? "保存" : "Save"}
              </button>
            </div>
          </div>
        )}
        {tasks.length === 0 && !adding && (
          <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 28 }}>
            {isZh ? "还没有定时任务" : "No scheduled tasks yet"}
          </div>
        )}
        {tasks.map((t, i) => (
          <div key={t.id} className="flex items-start gap-3 px-4 py-3 flex-wrap" style={{ borderTop: i === 0 && !adding ? "none" : "1px solid var(--aurora-border)", opacity: t.enabled ? 1 : 0.6 }}>
            <div className="flex-1 min-w-[200px]">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[14px] font-medium text-[var(--aurora-fg1)]"><InlineMarkdown text={t.title} /></span>
                <span className="text-[11.5px] px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg2)]">{describeSchedule(t.schedule, isZh)}</span>
                <span className="text-[11.5px] text-[var(--aurora-fg3)]">{agents.find(([id]) => id === t.agent)?.[1] ?? t.agent} · {t.device.replace(/\.local\b/, "")}</span>
              </div>
              <div className="text-[12.5px] text-[var(--aurora-fg2)] mt-1 line-clamp-2 break-words">
                <InlineMarkdown text={t.prompt} stripBlockSyntax />
              </div>
              <div className="text-[11.5px] text-[var(--aurora-fg3)] mt-1">
                {t.enabled
                  ? `${isZh ? "下次" : "Next"} ${fmtDate(t.next_run_at, dateLocale)}`
                  : isZh
                    ? "已暂停"
                    : "Paused"}
                {t.last_run_at
                  ? ` · ${isZh ? "上次" : "Last"} ${fmtDate(t.last_run_at, dateLocale)}${t.last_status ? (isZh ? `（${statusText(t.last_status)}）` : ` (${statusText(t.last_status)})`) : ""}`
                  : ""}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button type="button" onClick={() => void act(t, "run")} className="memento-touch-target px-2 py-1 rounded-md text-[12px] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] cursor-pointer">
                {isZh ? "立即运行" : "Run now"}
              </button>
              <button type="button" onClick={() => void act(t, "toggle")} className="memento-touch-target px-2 py-1 rounded-md text-[12px] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] cursor-pointer">
                {t.enabled ? (isZh ? "暂停" : "Pause") : (isZh ? "启用" : "Resume")}
              </button>
              <button type="button" onClick={() => void act(t, "delete")} className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] px-2 py-1 rounded-md text-[12px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-danger)] cursor-pointer" aria-label={isZh ? "删除" : "Delete"}>
                <Icon name="trash" size={13} />
              </button>
            </div>
          </div>
        ))}
      </Glass>
    </div>
  );
}
