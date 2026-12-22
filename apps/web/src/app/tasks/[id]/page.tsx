"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { api, type DeviceTask, getApiBase, invalidateApiCache } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, Skeleton, TopBar } from "@/components/aurora/primitives";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";

const TERMINAL = new Set(["succeeded", "failed", "timeout", "cancelled"]);
const POLL_MS = 4000;
const OUTPUT_TAIL = 4000;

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

export default function TaskPage() {
  const { t, locale } = useI18n();
  const tk = t.tasks;
  const params = useParams();
  const router = useRouter();
  const taskId = params.id as string;
  const [task, setTask] = useState<DeviceTask | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  const load = useCallback(async () => {
    invalidateApiCache(`${getApiBase()}/api/tasks/${taskId}`);
    try {
      const loaded = await api.getDeviceTask(taskId);
      const convId = String(
        (loaded?.payload as Record<string, unknown> | undefined)?.conversation_id || "",
      ).trim();
      if (convId) {
        if (typeof window !== "undefined" && typeof window.__memento_navigate === "function") {
          window.__memento_navigate(`/ask?id=${encodeURIComponent(convId)}&scroll=bottom`);
        } else {
          router.replace(`/ask?id=${encodeURIComponent(convId)}&scroll=bottom`);
        }
        return;
      }
      setTask(loaded);
      setError(null);
    } catch (e) {
      setError((e as Error).message.includes("404") ? tk.notFound : (e as Error).message);
    }
  }, [taskId, router, tk.notFound]);

  useEffect(() => {
    let token: string | null = null;
    try {
      token = localStorage.getItem("dr_token");
    } catch (err) {
      logWebDiag("tasks.detail_read_auth_token_failed", err);
    }
    if (!token) {
      router.replace(`/auth/login?next=${encodeURIComponent(`/tasks/${taskId}`)}`);
      return;
    }
    let cancelled = false;
    invalidateApiCache(`${getApiBase()}/api/tasks/${taskId}`);
    api
      .getDeviceTask(taskId)
      .then((loaded) => {
        if (cancelled) return;
        const convId = String(
          (loaded?.payload as Record<string, unknown> | undefined)?.conversation_id || "",
        ).trim();
        if (convId) {
          if (typeof window !== "undefined" && typeof window.__memento_navigate === "function") {
            window.__memento_navigate(`/ask?id=${encodeURIComponent(convId)}&scroll=bottom`);
          } else {
            router.replace(`/ask?id=${encodeURIComponent(convId)}&scroll=bottom`);
          }
          return;
        }
        setTask(loaded);
        setError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = (e as Error).message;
        setError(msg.includes("404") ? tk.notFound : msg);
      });
    return () => {
      cancelled = true;
    };
  }, [router, taskId, tk.notFound]);

  const isPolling = Boolean(task && !TERMINAL.has(task.status));
  useVisibilityPoll(
    async () => {
      await load();
    },
    {
      intervalMs: POLL_MS,
      enabled: isPolling,
      routePrefix: "/tasks",
    },
  );

  const stop = async () => {
    setStopping(true);
    try {
      await api.cancelDeviceTask(taskId);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
    }
  };

  const statusMap: Record<
    string,
    { text: string; tone: "neutral" | "accent" | "success" | "warn" | "danger" }
  > = {
    queued: { text: tk.statusQueued, tone: "neutral" },
    running: { text: tk.statusRunning, tone: "accent" },
    succeeded: { text: tk.statusDetailDone, tone: "success" },
    failed: { text: tk.statusFailed, tone: "danger" },
    timeout: { text: tk.statusTimeout, tone: "danger" },
    cancelled: { text: tk.statusDetailStopped, tone: "warn" },
  };

  const payload = (task?.payload || {}) as Record<string, unknown>;
  const what = String(payload.prompt || payload.command || "");
  const agent = String(payload.binary || (task?.action === "shell" ? "shell" : "agent"));
  const status = task ? statusMap[task.status] || { text: task.status, tone: "neutral" as const } : null;
  const output = [task?.stdout, task?.stderr, task?.error].filter(Boolean).join("\n").trim();
  const alerts = task?.alerts || [];

  return (
    <div className="w-full max-w-4xl mx-auto pb-16 min-w-0">
      <TopBar
        keepMobileTitle
        title={tk.detailTitle}
        subtitle={
          task ? fmt(tk.createdAt, { agent, time: formatTime(task.created_at, locale) }) : undefined
        }
        right={
          task && !TERMINAL.has(task.status) ? (
            <Btn variant="danger" size="sm" icon="close" onClick={stop} disabled={stopping}>
              {stopping ? tk.stoppingTask : tk.stopTask}
            </Btn>
          ) : undefined
        }
      />

      {error && (
        <Glass padding={14} radius={14} style={{ marginBottom: 14, color: "var(--aurora-danger)", fontSize: 13 }}>
          {error}
        </Glass>
      )}
      {!task && !error && (
        <div className="space-y-3.5" aria-busy="true" aria-label={t.loading}>
          <Glass padding={18} radius={16} className="space-y-3">
            <div className="flex items-center gap-2">
              <Skeleton width={72} height={22} radius={999} />
              <Skeleton width={96} height={22} radius={999} />
            </div>
            <Skeleton width="90%" height={14} radius={6} />
            <Skeleton width="68%" height={14} radius={6} />
          </Glass>
          <Glass padding={18} radius={16} className="space-y-2.5">
            <Skeleton width={110} height={15} radius={6} />
            <Skeleton height={160} radius={12} />
          </Glass>
        </div>
      )}

      {task && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Glass padding="clamp(14px, 3vw, 20px)" radius={16}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
              {status && <Chip tone={status.tone}>{status.text}</Chip>}
              {task.exit_code != null && <Chip>{fmt(tk.exitCode, { code: task.exit_code })}</Chip>}
              {task.finished_at && (
                <span style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>
                  {fmt(tk.finishedAt, { time: formatTime(task.finished_at, locale) })}
                </span>
              )}
            </div>
            <div style={{ fontSize: 14, lineHeight: 1.6, color: "var(--aurora-fg1)" }}>
              {what ? <MarkdownViewer content={what} /> : tk.noDescription}
            </div>
          </Glass>

          {alerts.length > 0 && (
            <Glass
              padding="clamp(14px, 3vw, 20px)"
              radius={16}
              style={{ border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)" }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  marginBottom: 10,
                  fontSize: 14,
                }}
              >
                <Icon name="lock" size={14} style={{ color: "var(--aurora-warn)" }} />{" "}
                {fmt(tk.alertsHeader, { count: alerts.length })}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {alerts.map((a, i) => {
                  const isCritical = a.level === "critical";
                  const isWarn = a.level === "warn";
                  const toneColor = isCritical ? "var(--aurora-danger)" : isWarn ? "var(--aurora-info)" : "var(--aurora-warn)";
                  const bgTone = isCritical
                    ? "var(--aurora-danger-soft)"
                    : isWarn
                      ? "var(--aurora-info-soft)"
                      : "var(--aurora-warn-soft)";
                  const borderTone = isCritical
                    ? "color-mix(in srgb, var(--aurora-danger) 28%, transparent)"
                    : isWarn
                      ? "color-mix(in srgb, var(--aurora-info) 28%, transparent)"
                      : "color-mix(in srgb, var(--aurora-warn) 28%, transparent)";
                  const levelTag = isCritical
                    ? tk.levelCritical
                    : isWarn
                      ? tk.levelWarn
                      : tk.levelDanger;
                  return (
                    <div
                      key={i}
                      style={{
                        padding: "8px 12px",
                        borderRadius: 10,
                        background: bgTone,
                        border: `1px solid ${borderTone}`,
                        fontSize: 13,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              color: toneColor,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: "rgba(0,0,0,0.12)",
                            }}
                          >
                            {levelTag}
                          </span>
                          <span style={{ fontWeight: 600, color: "var(--aurora-fg1)" }}>{a.label}</span>
                        </div>
                        {a.at && (
                          <span style={{ color: "var(--aurora-fg4)", fontSize: 11.5 }}>
                            {formatTime(a.at, locale)}
                          </span>
                        )}
                      </div>
                      <code
                        style={{
                          display: "block",
                          marginTop: 4,
                          color: "var(--aurora-fg2)",
                          fontSize: 11.5,
                          wordBreak: "break-all",
                          fontFamily: "var(--font-mono)",
                        }}
                      >
                        {a.detail}
                      </code>
                    </div>
                  );
                })}
              </div>
            </Glass>
          )}

          <Glass padding="clamp(14px, 3vw, 20px)" radius={16}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <div style={{ fontWeight: 600, color: "var(--aurora-fg1)", fontSize: 13 }}>
                {tk.outputTitle}
                {output.length > OUTPUT_TAIL ? tk.outputTailSuffix : ""}
              </div>
            </div>
            {output ? (
              <div className="prose max-w-none" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                <MarkdownViewer content={output.slice(-OUTPUT_TAIL)} />
              </div>
            ) : (
              <div style={{ color: "var(--aurora-fg4)", fontSize: 12.5, fontStyle: "italic", padding: "8px 0" }}>
                {TERMINAL.has(task.status) ? tk.noOutput : tk.outputRunningHint}
              </div>
            )}
          </Glass>
        </div>
      )}
    </div>
  );
}
