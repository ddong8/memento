"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { api, DeviceTask, DeviceSummary } from "@/lib/api-client";
import { useDevice } from "@/lib/device-context";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, GhostInput, Skeleton, TopBar } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";

const MarkdownViewer = dynamic(() => import("@/components/viewers/MarkdownViewer"), { ssr: false });

const TERMINAL = new Set(["succeeded", "failed", "timeout", "cancelled"]);
// Poll while anything is still in flight. The device reports back over its
// WebSocket and the result lands in the task row; every 4s is quick enough.
const POLL_MS = 4000;

function statusTone(s: string): "neutral" | "accent" | "success" | "warn" | "danger" {
  if (s === "succeeded") return "success";
  if (s === "failed" || s === "timeout") return "danger";
  if (s === "running") return "accent";
  if (s === "cancelled") return "warn";
  return "neutral";
}

export default function TasksPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/ask");
  }, [router]);

  const { t } = useI18n();
  const { devices: contextDevices } = useDevice();
  const [fetchedDevices, setFetchedDevices] = useState<DeviceSummary[]>([]);
  const devices = contextDevices.length > 0 ? (contextDevices as DeviceSummary[]) : fetchedDevices;
  const [selectedDeviceId, setDeviceId] = useState("");
  const deviceId = selectedDeviceId || devices[0]?.device_id || "";
  const [action, setAction] = useState<"shell" | "agent">("shell");
  const [command, setCommand] = useState("");
  const [cwd, setCwd] = useState("");
  const [timeout, setTimeoutSec] = useState(7200);
  const [tasks, setTasks] = useState<DeviceTask[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (contextDevices.length > 0) return;
    let cancelled = false;
    api
      .getDevices()
      .then((d) => {
        if (!cancelled) setFetchedDevices(Array.isArray(d) ? d : []);
      })
      .catch(() => {
        if (!cancelled) setFetchedDevices([]);
      });
    return () => {
      cancelled = true;
    };
  }, [contextDevices.length]);

  const refresh = useCallback(async () => {
    try {
      setTasks(await api.listDeviceTasks(undefined, undefined, 30));
    } catch (err) {
      logWebDiag("tasks.refresh_failed", err);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listDeviceTasks(undefined, undefined, 30)
      .then((list) => {
        if (!cancelled) setTasks(list);
      })
      .catch((err) => {
        logWebDiag("tasks.initial_load_failed", err);
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Re-poll only while something is unfinished; stop once everything settles
  // so an idle page isn't hitting the API forever.
  useEffect(() => {
    const pending = tasks.some((x) => !TERMINAL.has(x.status));
    if (!pending) return;
    timerRef.current = setTimeout(refresh, POLL_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [tasks, refresh]);

  const dispatch = async () => {
    if (!deviceId || !command.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const payload: Record<string, unknown> =
        action === "shell" ? { command } : { prompt: command };
      if (cwd.trim()) payload.cwd = cwd.trim();
      await api.dispatchDeviceTask(deviceId, action, payload, timeout);
      setCommand("");
      await refresh();
    } catch (e) {
      // 403 here almost always means the remote-exec switch is off.
      const msg = (e as Error)?.message || "";
      setErr(msg.includes("403") || /disabled|key/i.test(msg) ? t.tasks.disabled : msg);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    try {
      await api.cancelDeviceTask(id);
      await refresh();
    } catch (err) {
      logWebDiag("tasks.cancel_failed", err, { id });
    }
  };

  const statusLabel = (s: string) =>
    ({
      queued: t.tasks.statusQueued,
      running: t.tasks.statusRunning,
      succeeded: t.tasks.statusSucceeded,
      failed: t.tasks.statusFailed,
      timeout: t.tasks.statusTimeout,
      cancelled: t.tasks.statusCancelled,
    }[s] || s);

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar title={t.tasks.title} subtitle={t.tasks.subtitle} />

      <Glass padding={18} radius={18} style={{ marginBottom: 18 }}>
        <div className="grid grid-cols-1 sm:flex gap-2.5 mb-2.5">
          <div className="aurora-input w-full sm:flex-1 sm:min-w-[200px]">
            <Icon name="devices" size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <CustomSelect
              value={deviceId}
              onChange={setDeviceId}
              options={
                devices.length === 0
                  ? [{ value: "", label: t.tasks.noDevices }]
                  : devices.map((d) => ({ value: d.device_id, label: d.name }))
              }
              variant="inline"
              searchable={devices.length > 8}
              maxWidthClass="flex-1 w-full max-w-none"
              className="text-[14px]"
              ariaLabel={t.tasks.selectTargetDevice}
              menuTitle={t.tasks.selectTargetDevice}
            />
          </div>

          <div className="grid grid-cols-2 sm:flex gap-2.5">
            <div className="aurora-input w-full sm:min-w-[140px]">
              <Icon name="command" size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <CustomSelect
                value={action}
                onChange={(v) => setAction(v as "shell" | "agent")}
                options={[
                  { value: "shell", label: t.tasks.shell },
                  { value: "agent", label: t.tasks.agent },
                ]}
                variant="inline"
                maxWidthClass="flex-1 w-full max-w-none"
                className="text-[14px]"
                ariaLabel={t.tasks.selectExecMode}
                menuTitle={t.tasks.selectExecMode}
              />
            </div>

            <label className="aurora-input w-full sm:w-[130px]">
              <Icon name="clock" size={15} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <input
                type="number"
                min={0}
                max={86400}
                value={timeout}
                placeholder={t.tasks.timeoutZeroPlaceholder}
                onChange={(e) => setTimeoutSec(Number(e.target.value) >= 0 ? Number(e.target.value) : 7200)}
                style={{ width: "100%", background: "transparent", border: "none", outline: "none", color: "var(--aurora-fg1)" }}
              />
            </label>
          </div>
        </div>

        <GhostInput
          type="text"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              dispatch();
            }
          }}
          placeholder={action === "shell" ? t.tasks.commandPlaceholder : t.tasks.promptPlaceholder}
          icon={action === "shell" ? "code" : "sparkles"}
          wrapStyle={{ marginBottom: 10 }}
        />

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <GhostInput
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={t.tasks.cwd}
            icon="folder"
            wrapStyle={{ flex: 1, minWidth: 200 }}
          />
          <Btn onClick={dispatch} disabled={busy || !command.trim() || !deviceId} icon="rocket">
            {t.tasks.dispatch}
          </Btn>
        </div>

        {err && (
          <div style={{ marginTop: 10, fontSize: 12.5, color: "var(--aurora-danger, #d33)", lineHeight: 1.5 }}>
            {err}
          </div>
        )}
      </Glass>

      <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginBottom: 8 }}>
        {t.tasks.history}
      </div>

      {!loaded && tasks.length === 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {[0, 1, 2].map((i) => (
            <Glass key={i} padding={14} radius={16}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Skeleton width={56} height={20} radius={999} />
                <Skeleton width={48} height={20} radius={999} />
                <Skeleton width={`${44 + i * 12}%`} height={14} />
              </div>
            </Glass>
          ))}
        </div>
      )}

      {loaded && tasks.length === 0 && (
        <Glass padding={30} radius={18} style={{ textAlign: "center" }}>
          <p style={{ color: "var(--aurora-fg4)", fontSize: 13 }}>{t.tasks.empty}</p>
        </Glass>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {tasks.map((task) => {
          const dev = devices.find((d) => d.device_id === task.device_id);
          const open = expanded === task.id;
          const body = (task.stdout || "") + (task.stderr ? `\n[stderr]\n${task.stderr}` : "");
          return (
            <Glass key={task.id} padding={14} radius={16}>
              <div
                onClick={() => setExpanded(open ? null : task.id)}
                style={{ display: "flex", alignItems: "center", gap: 9, cursor: "pointer", flexWrap: "wrap" }}
              >
                <Chip tone={statusTone(task.status)}>{statusLabel(task.status)}</Chip>
                <Chip>{task.action}</Chip>
                <span style={{ fontSize: 12, color: "var(--aurora-fg3)" }}>
                  {dev?.name || task.device_id.slice(0, 8)}
                </span>
                <span
                  style={{
                    fontSize: 12,
                    color: "var(--aurora-fg2)",
                    fontFamily: "var(--font-mono)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1,
                    minWidth: 120,
                  }}
                >
                  {String(task.payload?.command || task.payload?.prompt || "")}
                </span>
                {!TERMINAL.has(task.status) && (
                  <Btn
                    onClick={(e) => {
                      e.stopPropagation();
                      cancel(task.id);
                    }}
                  >
                    {t.tasks.cancel}
                  </Btn>
                )}
              </div>

              {open && (
                <div style={{ marginTop: 10 }}>
                  {task.error && (
                    <div style={{ fontSize: 12.5, color: "var(--aurora-danger, #d33)", marginBottom: 8 }}>
                      {task.error}
                    </div>
                  )}
                  {body ? (
                    task.action === "agent" || /^(?:#{1,4}\s|[-*]\s|\d+\.\s|```|\|)/m.test(body) ? (
                      <div
                        style={{
                          margin: 0,
                          padding: "12px 14px",
                          borderRadius: 10,
                          background: "var(--aurora-bg2, rgba(0,0,0,0.25))",
                          fontSize: 12.5,
                          lineHeight: 1.6,
                          maxHeight: 400,
                          overflow: "auto",
                        }}
                      >
                        <MarkdownViewer content={body} />
                      </div>
                    ) : (
                      <pre
                        style={{
                          margin: 0,
                          padding: 12,
                          borderRadius: 10,
                          background: "var(--aurora-bg2, rgba(0,0,0,0.25))",
                          color: "var(--aurora-fg2)",
                          fontSize: 12,
                          lineHeight: 1.5,
                          maxHeight: 340,
                          overflow: "auto",
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {body}
                      </pre>
                    )
                  ) : (
                    <span style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>—</span>
                  )}
                  {task.exit_code !== null && (
                    <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 6 }}>
                      exit {task.exit_code}
                    </div>
                  )}
                </div>
              )}
            </Glass>
          );
        })}
      </div>
    </div>
  );
}
