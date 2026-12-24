"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { api, type AgentPlan, type PlanExcludedModel, type PlanStep } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { fmt, useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, Skeleton, TopBar } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);
import {
  AGENTS,
  agentName,
  duration,
  OPEN_PLAN,
  PLAN_STATUS,
  planProgress,
  planStages,
  STEP_STATUS,
  workspaceNote,
} from "@/lib/plans/display";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";

const POLL_MS = 3000;

function StepCard({
  step,
  editing,
  onEdit,
  onStop,
  onRetry,
  busy,
}: {
  step: PlanStep;
  editing: boolean;
  onEdit: (patch: Partial<PlanStep>) => void;
  onStop: () => void;
  onRetry: () => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const pl = t.plans;
  const [open, setOpen] = useState(false);
  const st = STEP_STATUS[step.status] || { text: step.status, tone: "neutral" as const };
  const agent = AGENTS.find((a) => a.id === step.agent);
  const ws = workspaceNote(step.workspace);
  const took = duration(step.started_at, step.finished_at);
  const field = {
    width: "100%",
    background: "var(--aurora-chip)",
    border: "1px solid var(--aurora-border)",
    borderRadius: 8,
    padding: "6px 8px",
    color: "var(--aurora-fg1)",
    fontSize: 12.5,
    outline: "none",
  } as const;

  const stepIconColor =
    step.status === "succeeded"
      ? "var(--aurora-success)"
      : step.status === "failed"
        ? "var(--aurora-danger)"
        : step.status === "running"
          ? "var(--aurora-fg1)"
          : "var(--aurora-fg3)";

  return (
    <Glass
      padding="12px 14px"
      radius={14}
      style={{
        flex: "1 1 260px",
        minWidth: 0,
        border:
          step.status === "running"
            ? "1px solid var(--aurora-border-strong)"
            : step.status === "succeeded"
              ? "1px solid color-mix(in srgb, var(--aurora-success) 32%, var(--aurora-border))"
              : step.status === "failed"
                ? "1px solid color-mix(in srgb, var(--aurora-danger) 42%, var(--aurora-border))"
                : undefined,
        boxShadow:
          step.status === "running"
            ? "0 0 0 1px var(--aurora-border-strong), 0 6px 18px -8px rgba(0, 0, 0, 0.14)"
            : undefined,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <Icon
          name={step.kind === "review" ? "check" : agent?.icon || "sparkles"}
          size={14}
          style={{ color: stepIconColor, flexShrink: 0 }}
        />
        {editing ? (
          <input
            value={step.title}
            onChange={(e) => onEdit({ title: e.target.value })}
            style={{ ...field, fontWeight: 600 }}
          />
        ) : (
          <div
            className="truncate"
            style={{ fontWeight: 600, fontSize: 13.5, color: "var(--aurora-fg1)", flex: 1, minWidth: 0 }}
          >
            {step.title}
          </div>
        )}
        <Chip
          tone={step.status === "running" ? "neutral" : st.tone}
          style={
            step.status === "running"
              ? {
                  background: "var(--aurora-nav-active-bg)",
                  color: "var(--aurora-nav-active-fg)",
                  border: "1px solid var(--aurora-border-strong)",
                  fontWeight: 600,
                }
              : undefined
          }
        >
          {step.status === "running" && (
            <span
              className="inline-block w-1.5 h-1.5 rounded-full animate-pulse"
              style={{ background: "var(--aurora-fg1)" }}
            />
          )}
          {st.text}
        </Chip>
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          marginTop: 8,
          fontSize: 11.5,
          color: "var(--aurora-fg3)",
        }}
      >
        {editing && step.kind !== "review" ? (
          <CustomSelect
            value={step.agent}
            onChange={(v) => onEdit({ agent: v, model: "" })}
            options={[
              { value: "", label: pl.autoAssignAgent },
              ...AGENTS.map((a) => ({ value: a.id, label: a.name })),
            ]}
            variant="field"
            size="xs"
            maxWidthClass="w-auto min-w-[130px]"
            ariaLabel={pl.selectAgent}
            menuTitle={pl.selectAgent}
          />
        ) : (
          <span>{agentName(step.agent)}</span>
        )}
        {step.device_name && <span>· {step.device_name}</span>}
        {step.model && <span>· {step.model}</span>}
        {step.attempts > 1 && <span>· {fmt(pl.attemptCount, { n: step.attempts })}</span>}
        {took && <span>· {took}</span>}
      </div>

      {editing && step.kind !== "review" && (
        <>
          <textarea
            value={step.prompt}
            onChange={(e) => onEdit({ prompt: e.target.value })}
            rows={4}
            style={{ ...field, marginTop: 8, lineHeight: 1.5, resize: "vertical" }}
          />
          <input
            value={step.acceptance}
            onChange={(e) => onEdit({ acceptance: e.target.value })}
            placeholder={pl.acceptancePlaceholder}
            style={{ ...field, marginTop: 6 }}
          />
        </>
      )}

      {!editing && step.acceptance && (
        <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 8, lineHeight: 1.5 }}>
          {fmt(pl.acceptanceLabel, { text: step.acceptance })}
        </div>
      )}
      {ws && (
        <div
          style={{
            fontSize: 12,
            marginTop: 6,
            color:
              step.workspace?.status === "applied" || step.workspace?.status === "unchanged"
                ? "var(--aurora-success)"
                : "var(--aurora-warn)",
          }}
        >
          {ws}
        </div>
      )}
      {step.error && step.status !== "succeeded" && (
        <div
          style={{
            fontSize: 12,
            marginTop: 6,
            color: step.status === "pending" ? "var(--aurora-fg3)" : "var(--aurora-danger)",
            lineHeight: 1.5,
            wordBreak: "break-word",
          }}
        >
          {step.error}
        </div>
      )}
      {step.history?.length > 0 && (
        <div style={{ fontSize: 11.5, marginTop: 6, color: "var(--aurora-fg4)", lineHeight: 1.5 }}>
          {step.history.map((h) => (
            <div key={`${h.attempt}-${h.at}`} className="truncate">
              {fmt(pl.historyAttemptPrefix, { n: h.attempt, agent: agentName(h.agent) })}
              {h.model ? ` (${h.model})` : ""}
              {h.device_name ? `@${h.device_name}` : ""} {pl.historyFailedPrefix}
              {h.error_type === "usage_limit"
                ? pl.reasonUsageLimit
                : h.status === "timeout"
                  ? pl.reasonTimeout
                  : h.error}
            </div>
          ))}
        </div>
      )}

      {!editing && (
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
          {(step.result || step.prompt) && (
            <Btn variant="ghost" size="sm" icon={open ? "minus" : "plus"} onClick={() => setOpen(!open)}>
              {open ? pl.collapse : step.result ? pl.viewResult : pl.viewPrompt}
            </Btn>
          )}
          {step.task_id && (
            <Link
              href={`/tasks/${step.task_id}`}
              className="hover:underline transition-colors"
              style={{ fontSize: 12, fontWeight: 500, color: "var(--aurora-fg2)" }}
            >
              {pl.fullOutput}
            </Link>
          )}
          <span style={{ flex: 1 }} />
          {(step.status === "running" || step.status === "pending") && (
            <Btn variant="ghost" size="sm" icon="close" onClick={onStop} disabled={busy}>
              {pl.stop}
            </Btn>
          )}
          {(step.status === "failed" || step.status === "cancelled" || step.status === "skipped") && (
            <Btn variant="glass" size="sm" icon="refresh" onClick={onRetry} disabled={busy}>
              {pl.retry}
            </Btn>
          )}
        </div>
      )}
      {open && !editing && (
        <div
          className="prose max-w-none"
          style={{
            fontSize: 13,
            lineHeight: 1.6,
            marginTop: 8,
            borderTop: "1px solid var(--aurora-border)",
            paddingTop: 8,
          }}
        >
          <MarkdownViewer content={step.result || step.prompt} />
        </div>
      )}
    </Glass>
  );
}

export default function PlanPage() {
  const { t } = useI18n();
  const pl = t.plans;
  const { token, loading: authLoading } = useAuth();
  const params = useParams();
  const router = useRouter();
  const planId = params.id as string;
  const [plan, setPlan] = useState<AgentPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<PlanStep[] | null>(null);

  const load = useCallback(async () => {
    try {
      setPlan(await api.getPlan(planId));
      setError(null);
    } catch (e) {
      setError((e as Error).message.includes("404") ? pl.notFound : (e as Error).message);
    }
  }, [planId, pl.notFound]);

  useEffect(() => {
    if (authLoading) return;
    if (!token) {
      router.replace(`/auth/login?next=${encodeURIComponent(`/plans/${planId}`)}`);
      return;
    }
    let cancelled = false;
    api
      .getPlan(planId)
      .then((next) => {
        if (cancelled) return;
        setPlan(next);
        setError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = (e as Error).message;
        setError(msg.includes("404") ? pl.notFound : msg);
      });
    return () => {
      cancelled = true;
    };
  }, [authLoading, token, router, planId, pl.notFound]);

  const open = !!plan && OPEN_PLAN.has(plan.status);
  useVisibilityPoll(
    async () => {
      await load();
    },
    {
      intervalMs: POLL_MS,
      enabled: open,
      routePrefix: "/plans",
    },
  );

  const act = async (fn: () => Promise<AgentPlan>) => {
    setBusy(true);
    try {
      setPlan(await fn());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    await act(() => api.editPlanSteps(planId, draft.filter((s) => s.kind !== "review")));
    setDraft(null);
  };

  const steps = draft || plan?.steps || [];
  const stages = planStages(steps);
  const st = plan ? PLAN_STATUS[plan.status] || { text: plan.status, tone: "neutral" as const } : null;
  const prog = plan ? planProgress(plan) : null;
  const excluded = (Array.isArray(plan?.options?.excluded_models)
    ? plan.options.excluded_models
    : []) as PlanExcludedModel[];

  return (
    <div className="w-full max-w-4xl mx-auto pb-16 min-w-0">
      <TopBar
        keepMobileTitle
        title={plan?.title || pl.title}
        subtitle={
          plan
            ? `${fmt(pl.subtasksProgress, { done: prog?.done ?? 0, total: prog?.total ?? 0 })} · ${duration(plan.started_at, plan.finished_at) || pl.notStarted}`
            : undefined
        }
        right={
          plan ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {plan.status === "ready" && !draft && (
                <>
                  <Btn
                    variant="glass"
                    size="sm"
                    icon="edit"
                    onClick={() => setDraft(JSON.parse(JSON.stringify(plan.steps || [])))}
                  >
                    {pl.edit}
                  </Btn>
                  <Btn
                    variant="glass"
                    size="sm"
                    icon="refresh"
                    onClick={() => act(() => api.replan(planId))}
                    disabled={busy}
                  >
                    {pl.replan}
                  </Btn>
                  <Btn
                    size="sm"
                    icon="rocket"
                    onClick={() => act(() => api.startPlan(planId))}
                    disabled={busy}
                    style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                  >
                    {pl.startRun}
                  </Btn>
                </>
              )}
              {draft && (
                <>
                  <Btn variant="ghost" size="sm" onClick={() => setDraft(null)}>
                    {pl.cancelEdit}
                  </Btn>
                  <Btn
                    size="sm"
                    icon="check"
                    onClick={saveDraft}
                    disabled={busy}
                    style={{ background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)" }}
                  >
                    {pl.save}
                  </Btn>
                </>
              )}
              {(plan.status === "failed" || plan.status === "cancelled") && (
                <Btn
                  variant="glass"
                  size="sm"
                  icon="refresh"
                  onClick={() => act(() => api.replan(planId))}
                  disabled={busy}
                >
                  {pl.replan}
                </Btn>
              )}
              {(open || plan.status === "ready") && (
                <Btn
                  variant="danger"
                  size="sm"
                  icon="close"
                  onClick={() => act(() => api.cancelPlan(planId))}
                  disabled={busy}
                >
                  {pl.stopAll}
                </Btn>
              )}
            </div>
          ) : undefined
        }
      />

      {error && (
        <Glass padding={14} radius={14} style={{ marginBottom: 14, color: "var(--aurora-danger)", fontSize: 13 }}>
          {error}
        </Glass>
      )}
      {!plan && !error && (
        <div className="space-y-3.5" aria-busy="true" aria-label={t.loading}>
          <Glass padding={18} radius={16} className="space-y-3">
            <div className="flex items-center gap-2">
              <Skeleton width={68} height={22} radius={999} />
              <Skeleton width={180} height={14} radius={6} />
            </div>
            <Skeleton width="92%" height={14} radius={6} />
            <Skeleton width="76%" height={14} radius={6} />
          </Glass>
          <Glass padding={18} radius={16} className="space-y-3">
            <Skeleton width={120} height={16} radius={6} />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Skeleton height={64} radius={12} />
              <Skeleton height={64} radius={12} />
            </div>
          </Glass>
          <Glass padding={18} radius={16} className="space-y-2.5">
            <Skeleton width={96} height={14} radius={6} />
            <Skeleton height={88} radius={14} />
          </Glass>
        </div>
      )}

      {plan && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Glass padding="clamp(14px, 3vw, 20px)" radius={16}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
              {st && (
                <Chip
                  tone={st.tone === "accent" ? "neutral" : st.tone}
                  style={
                    st.tone === "accent"
                      ? {
                          background: "var(--aurora-nav-active-bg)",
                          color: "var(--aurora-nav-active-fg)",
                          border: "1px solid var(--aurora-border-strong)",
                          fontWeight: 600,
                        }
                      : undefined
                  }
                >
                  {st.text}
                </Chip>
              )}
              {plan.cwd && (
                <span
                  style={{ fontSize: 12, color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)" }}
                  className="truncate"
                >
                  {plan.cwd}
                </span>
              )}
            </div>
            <div className="prose max-w-none" style={{ fontSize: 14, lineHeight: 1.6, color: "var(--aurora-fg1)" }}>
              <MarkdownViewer content={plan.goal} compactText />
            </div>
            {plan.plan_note && (
              <div style={{ fontSize: 12.5, color: "var(--aurora-fg3)", marginTop: 10 }}>
                {fmt(pl.planNoteLabel, { note: plan.plan_note })}
              </div>
            )}
            {plan.status === "planning" && (
              <div
                style={{
                  fontSize: 13,
                  color: "var(--aurora-fg2)",
                  marginTop: 12,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Icon name="activity" size={14} /> {pl.planningHint}
              </div>
            )}
          </Glass>

          {!!plan.roster?.length && plan.status !== "planning" && (
            <Glass padding="clamp(14px, 3vw, 20px)" radius={16}>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--aurora-fg1)", marginBottom: 10 }}>
                {pl.rosterTitle}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {plan.roster.map((r) => {
                  const agent = AGENTS.find((a) => a.id === r.agent);
                  return (
                    <div
                      key={`${r.device_id}/${r.agent}/${r.model}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "8px 12px",
                        borderRadius: 12,
                        background: "var(--aurora-chip)",
                        border: "1px solid var(--aurora-border)",
                        minWidth: 0,
                      }}
                    >
                      <Icon
                        name={agent?.icon || "sparkles"}
                        size={14}
                        style={{ color: "var(--aurora-fg2)", flexShrink: 0 }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, color: "var(--aurora-fg1)" }} className="truncate">
                          {r.device_name || pl.pendingDevice} · {agentName(r.agent)}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)" }} className="truncate">
                          {r.model || pl.defaultModel} · {fmt(pl.rosterSteps, { count: r.steps.length })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {excluded.length > 0 && (
                <div style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 10, lineHeight: 1.7 }}>
                  {pl.excludedModelsLabel}
                  {excluded.map((e, i) => (
                    <span key={`${e.agent}/${e.model}`}>
                      {i > 0 ? pl.listSep : ""}
                      {fmt(pl.excludedItem, {
                        agent: agentName(e.agent),
                        model: e.model,
                        reason: e.reason,
                        devices: e.devices.join(pl.deviceSep),
                      })}
                    </span>
                  ))}
                </div>
              )}
            </Glass>
          )}

          {(plan.summary || plan.error) && (
            <Glass
              padding="clamp(14px, 3vw, 20px)"
              radius={16}
              style={{
                border: `1px solid ${
                  plan.status === "succeeded"
                    ? "color-mix(in srgb, var(--aurora-success) 35%, transparent)"
                    : "color-mix(in srgb, var(--aurora-warn) 35%, transparent)"
                }`,
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--aurora-fg1)", marginBottom: 8 }}>
                {pl.finalResult}
              </div>
              {plan.summary && (
                <div className="prose max-w-none" style={{ fontSize: 13.5, lineHeight: 1.65 }}>
                  <MarkdownViewer content={plan.summary} />
                </div>
              )}
              {plan.error && (
                <div style={{ fontSize: 12.5, color: "var(--aurora-warn)", marginTop: 8 }}>{plan.error}</div>
              )}
            </Glass>
          )}

          {stages.map((stage, i) => (
            <div key={i}>
              <div
                style={{
                  fontSize: 12,
                  color: "var(--aurora-fg4)",
                  margin: "2px 4px 8px",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <span style={{ fontWeight: 600, color: "var(--aurora-fg3)" }}>
                  {fmt(pl.stageLabel, { n: i + 1 })}
                </span>
                {stage.length > 1 ? fmt(pl.stageParallel, { count: stage.length }) : ""}
                {i > 0 ? pl.stageWaitPrev : ""}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {stage.map((s) => (
                  <StepCard
                    key={s.id}
                    step={s}
                    editing={!!draft}
                    busy={busy}
                    onEdit={(patch) =>
                      setDraft((d) =>
                        d ? d.map((x) => (x.id === s.id ? { ...x, ...patch } : x)) : d,
                      )
                    }
                    onStop={() => act(() => api.cancelPlanStep(planId, s.id))}
                    onRetry={() => act(() => api.retryPlanStep(planId, s.id))}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
