"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, type AgentPlan, type DeviceSummary } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, TopBar, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { OPEN_PLAN, PLAN_STATUS, planProgress } from "@/lib/plans/display";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";

const POLL_MS = 5000;

function formatTime(iso: string | null | undefined, locale: string): string {
  return iso
    ? new Date(iso).toLocaleString(locale, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}

export default function PlansPage() {
  const { t, locale } = useI18n();
  const pl = t.plans;
  const isZh = locale === "zh-CN";
  const router = useRouter();
  const goalInputRef = useRef<HTMLTextAreaElement>(null);
  const [plans, setPlans] = useState<AgentPlan[] | null>(null);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [goal, setGoal] = useState("");
  const [cwd, setCwd] = useState("");
  const [source, setSource] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      setPlans(await api.listPlans());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listPlans()
      .then((list) => {
        if (cancelled) return;
        setPlans(list);
        setError(null);
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    api
      .getDevices()
      .then((list) => {
        if (!cancelled) setDevices(list);
      })
      .catch((err) => {
        logWebDiag("plans.list_devices_failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const anyOpen = (plans || []).some((p) => OPEN_PLAN.has(p.status));
  useVisibilityPoll(
    async () => {
      await load();
    },
    {
      intervalMs: POLL_MS,
      enabled: anyOpen,
      routePrefix: "/plans",
    },
  );

  const create = async () => {
    if (!goal.trim()) return;
    setCreating(true);
    try {
      const plan = await api.createPlan({
        goal: goal.trim(),
        cwd: cwd.trim() || null,
        source_device_id: cwd.trim() && source ? source : null,
        auto_start: autoStart,
      });
      setGoal("");
      router.push(`/plans/${plan.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const fieldStyle = {
    width: "100%",
    background: "var(--aurora-surface-mute)",
    border: "1px solid var(--aurora-border)",
    borderRadius: 10,
    padding: "8px 11px",
    color: "var(--aurora-fg1)",
    fontSize: 13,
    boxShadow: "var(--aurora-inset-shadow)",
    outline: "none",
    transition: "border-color 150ms ease, box-shadow 150ms ease",
  } as const;

  return (
    <div className="w-full max-w-6xl mx-auto pb-16 min-w-0">
      <TopBar title={pl.title} subtitle={pl.subtitle} />

      <Glass padding="clamp(14px, 3vw, 20px)" style={{ marginBottom: 16, borderRadius: "var(--aurora-radius-card)" }}>
        <textarea
          ref={goalInputRef}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder={pl.goalPlaceholder}
          rows={4}
          style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.6, fontSize: 14 }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void create();
          }}
        />
        <div className="grid grid-cols-1 sm:grid-cols-[1fr_200px] gap-2" style={{ marginTop: 10 }}>
          <input
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={pl.cwdPlaceholder}
            style={fieldStyle}
          />
          <CustomSelect
            value={source}
            onChange={setSource}
            disabled={!cwd.trim()}
            options={[
              { value: "", label: pl.sourceDevice },
              ...devices.map((d) => ({
                value: d.device_id,
                label: `${d.name}${d.online === false ? pl.offlineTag : ""}`,
                dot:
                  d.online === false
                    ? ("offline" as const)
                    : d.online === true
                      ? ("online" as const)
                      : undefined,
              })),
            ]}
            variant="field"
            size="sm"
            searchable={devices.length > 8}
            maxWidthClass="w-full"
            style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
            ariaLabel={pl.selectSourceDevice}
            menuTitle={pl.selectSourceDevice}
          />
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            marginTop: 14,
            paddingTop: 12,
            borderTop: "1px solid var(--aurora-border)",
            flexWrap: "wrap",
          }}
        >
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12.5,
              color: "var(--aurora-fg3)",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={autoStart}
              onChange={(e) => setAutoStart(e.target.checked)}
            />
            {pl.autoStartLabel}
          </label>
          <Btn
            icon="rocket"
            onClick={create}
            disabled={creating || !goal.trim() || (!!cwd.trim() && !source)}
            style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
          >
            {creating ? pl.creating : pl.createAndRun}
          </Btn>
        </div>
      </Glass>

      {error && (
        <Glass
          padding={14}
          radius={14}
          style={{
            marginBottom: 14,
            background: "var(--aurora-danger-soft)",
            borderColor: "color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
            color: "var(--aurora-danger)",
            fontSize: 13,
          }}
        >
          {error}
        </Glass>
      )}
      {plans === null && !error && (
        <div className="space-y-2.5 mt-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Glass key={i} padding="14px 16px" radius={14} className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Skeleton width="52%" height={16} />
                <Skeleton width={64} height={22} radius={999} />
              </div>
              <Skeleton width="100%" height={6} radius={4} />
            </Glass>
          ))}
        </div>
      )}
      {plans && plans.length === 0 && (
        <Glass
          padding="36px 24px"
          className="memento-fade-in"
          style={{
            marginTop: 12,
            textAlign: "center",
            borderRadius: "var(--aurora-radius-card)",
          }}
        >
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 14,
              margin: "0 auto 14px",
              background: "var(--aurora-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-accent) 26%, transparent)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--aurora-accent)",
            }}
          >
            <Icon name="layers" size={22} strokeWidth={2} />
          </div>
          <p
            style={{
              margin: "0 0 6px",
              fontSize: 15,
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.015em",
            }}
          >
            {isZh ? "还没有协作任务" : "No collaborative plans yet"}
          </p>
          <p
            style={{
              margin: "0 auto 18px",
              maxWidth: 420,
              fontSize: 13,
              lineHeight: 1.6,
              color: "var(--aurora-fg3)",
            }}
          >
            {pl.empty}
          </p>
          <div style={{ display: "flex", justifyContent: "center" }}>
            <Btn
              type="button"
              size="sm"
              variant="glass"
              icon="rocket"
              onClick={() => {
                goalInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                goalInputRef.current?.focus();
              }}
            >
              {isZh ? "开始填写任务目标" : "Describe your first task"}
            </Btn>
          </div>
        </Glass>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {(plans || []).map((p) => {
          const st = PLAN_STATUS[p.status] || { text: p.status, tone: "neutral" as const };
          const prog = planProgress(p);
          const isCompleted =
            p.status === "succeeded" ||
            (p.status as string) === "done" ||
            (p.status as string) === "completed";
          const progressBarBg = isCompleted
            ? "var(--aurora-success)"
            : p.status === "failed"
              ? "var(--aurora-danger)"
              : "var(--aurora-send-bg)";
          return (
            <Link key={p.id} href={`/plans/${p.id}`} style={{ textDecoration: "none" }}>
              <Glass padding="14px 16px" className="active:scale-[0.99]" style={{ borderRadius: "var(--aurora-radius-card)" }} hover>
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Icon
                    name="layers"
                    size={15}
                    style={{ color: "var(--aurora-fg2)", flexShrink: 0 }}
                  />
                  <div
                    style={{ fontWeight: 600, color: "var(--aurora-fg1)", fontSize: 14, flex: 1, minWidth: 0 }}
                    className="truncate"
                  >
                    {p.title}
                  </div>
                  <Chip
                    tone={st.tone === "accent" ? "neutral" : st.tone}
                    style={
                      st.tone === "accent"
                        ? {
                            background: "var(--aurora-nav-active-bg)",
                            color: "var(--aurora-nav-active-fg)",
                            fontWeight: 600,
                          }
                        : undefined
                    }
                  >
                    {st.text}
                  </Chip>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 11 }}>
                  <div
                    style={{
                      flex: 1,
                      height: 5,
                      borderRadius: 9999,
                      background: "var(--aurora-surface-mute)",
                      boxShadow: "var(--aurora-inset-shadow)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: `${prog.percent}%`,
                        height: "100%",
                        borderRadius: 9999,
                        background: progressBarBg,
                        transition: "width 0.4s ease",
                      }}
                    />
                  </div>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: 11.5,
                      color: "var(--aurora-fg4)",
                      whiteSpace: "nowrap",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {p.status === "planning"
                      ? pl.planning
                      : fmt(pl.subtasksProgress, { done: prog.done, total: prog.total })}{" "}
                    · {formatTime(p.created_at, locale)}
                  </span>
                </div>
              </Glass>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
