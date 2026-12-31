"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Icon } from "./aurora/Icon";
import { BrandMark } from "./aurora/BrandMark";
import MarkdownViewer from "./viewers/MarkdownViewer";
import { useI18n } from "@/lib/i18n";
import type { TaskEvent } from "@memento/core";
import TaskTimeline from "./TaskTimeline";
import { useMediaInspector, extractMediaFromMarkdown } from "./viewers/MediaInspectorContext";
import { deviceOfCall } from "@/lib/file-devices";
import { buildRemoteDesktopHref, getCurrentRelativeHref } from "@/lib/remote-desktop/navigation";
import {
  formatToolArgsSummary,
  formatToolResultMarkdown,
  getToolMeta,
  isNonDeviceTool,
} from "@/lib/ask/tool-meta";
import { detectSessionTimeoutOverload } from "./execution-timeout";
import { ExecutionTimeoutLiveBanner, ExecutionTimeoutRecoveryBanner } from "./ExecutionTimeoutBanner";

export {
  detectSessionTimeoutOverload,
  type SessionTimeoutOverloadInput,
  type SessionTimeoutOverloadResult,
} from "./execution-timeout";

export interface ToolCallItem {
  id?: string;
  name: string;
  /** Older stored calls carry their state and agent on the call itself */
  status?: string;
  binary?: string;
  args: Record<string, unknown>;
  device_id?: string;
  device_name?: string;
  result?: {
    task_id?: string;
    device_id?: string;
    device_name?: string;
    action?: string;
    status?: "queued" | "running" | "succeeded" | "failed" | "timeout" | "still_running" | string;
    exit_code?: number | null;
    stdout?: string;
    stderr?: string;
    error?: string;
    /** "usage_limit": the agent's account ran out of quota; "prompt_too_long", "agent_login_required" */
    error_type?: string | null;
    note?: string;
    devices?: Array<{ device_id: string; name: string; collector_version?: string; online: boolean }>;
    /** Steps of a structured agent run (Claude Code / Codex), live and after it ends. */
    events?: TaskEvent[];
    session_id?: string;
    /** The device's session for this conversation is gone: the next question starts a new one. */
    session_reset?: boolean;
    alerts?: Array<{ label: string; detail?: string; tool?: string; level?: string }>;
    binary?: string;
  };
}

interface ExecutionCardProps {
  call: ToolCallItem;
  parentContent?: string;
  /** The user's message for this round: an agent card doesn't echo it back as its 提示词 */
  userPrompt?: string;
  onSmartCompactAndRetry?: (sessionId?: string) => void;
}

export function formatShortPath(pathStr?: string): string {
  if (!pathStr) return "";
  const p = pathStr.trim();
  return p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

export function cleanPromptText(text?: string): string {
  if (!text) return "";
  return text
    .replace(/^【用户上传了图片[\s\S]*?提示:[^\n]*\n*/g, "")
    .replace(/【用户上传了图片[\s\S]*?】/g, "")
    .replace(/^【用户附加文件:[\s\S]*?```[\s\S]*?```\n*/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
}

/** The agent was sent what the user typed (the bubble right above shows it): no need to print it again in the card.
 *  An orchestrator-written brief, or a prompt that only shares a few words with the question, is still shown. */
export function promptRepeatsUser(prompt?: string, userText?: string): boolean {
  const norm = (v?: string) => cleanPromptText(v).replace(/\s+/g, " ").trim();
  const p = norm(prompt);
  const u = norm(userText);
  if (!p || !u) return false;
  return p === u || (p.includes(u) && u.length >= p.length * 0.6);
}

/** Last folder of a working directory, for the card header ("~/dev/memento" -> "memento"). */
function shortDirName(pathStr: string): string {
  const parts = pathStr.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || pathStr;
}

const EXECUTION_SCAN_THROTTLE_MS = 1_500;

const AUTH_EXPIRED_ERROR_RE =
  /oauth\s+session\s+expired|登录已失效|登录失效|重新登录|manual\s+authorization\s+is\s+required|please\s+set\s+an\s+auth\s+method|not\s+authenticated|authentication\s+(?:required|expired|failed)|agent_login_required/i;

export function isAuthExpiredExecutionError(result?: ToolCallItem["result"]): boolean {
  if (!result) return false;
  if (result.error_type === "agent_login_required") return true;
  const haystack = [result.error, result.stderr, result.stdout, result.note].filter(Boolean).join("\n");
  return Boolean(haystack && AUTH_EXPIRED_ERROR_RE.test(haystack));
}

const STDERR_NOISE_PATTERNS = [
  /^\s*session id:\s*[0-9a-fA-F-]+\s*$/i,
  /Tool is running as a background task/i,
  /The command was sent to the background as a task/i,
  /running as a background task with task id/i,
  /Command running in background/i,
  /Task running in background/i,
  /Task logs are available at:/i,
  /Task timed out after/i,
  /\b(?:timed?\s*out|timeout)\b/i,
  /\bbackground task\b/i,
  /(?:已转入|仍在|正在|已置于|提交至)后台(?:运行|执行|持续执行)/i,
  /(?:后台任务|后台进程)(?:已启动|正在执行|仍在运行|未完成)/i,
  /⏳\s*\[(?:等待后台任务|后台任务启动|后台任务运行中)/i,
  /⚡\s*\[(?:环境自愈|模型容灾降级|自动重试|自动自愈)\]/i,
  /STATUS_STILL_RUNNING/i,
  /No capacity available/i,
];

const ExecutionCard = memo(function ExecutionCard({
  call,
  parentContent,
  userPrompt,
  onSmartCompactAndRetry,
}: ExecutionCardProps) {
  const { t, locale } = useI18n();
  const isZh = locale?.startsWith("zh") ?? true;
  const inspector = useMediaInspector?.() || null;
  const rawDevice = deviceOfCall(call);
  const rawDeviceId = rawDevice?.id;
  const rawDeviceName = rawDevice?.name;
  const device = useMemo(
    () => (rawDeviceId || rawDeviceName ? { id: rawDeviceId, name: rawDeviceName } : undefined),
    [rawDeviceId, rawDeviceName],
  );

  const { name, args, device_name, result } = call;
  const action = (result?.action || (args?.action as string) || (name === "run_on_device" ? "shell" : name));
  const machineName = result?.device_name || device_name || (args?.device_id as string) || "";
  const targetDeviceId = useMemo(() => {
    const candidates = [
      result?.device_id,
      call.device_id,
      typeof args?.device_id === "string" ? args.device_id : undefined,
      rawDeviceId,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (trimmed && !["auto", "all", "ask_only"].includes(trimmed)) {
          return trimmed;
        }
      }
    }
    return null;
  }, [result?.device_id, call.device_id, args?.device_id, rawDeviceId]);
  const isAuthExpiredError = useMemo(() => isAuthExpiredExecutionError(result), [result]);
  const command = (args?.command as string) || (args?.prompt as string) || "";
  const cwd = (args?.cwd as string) || "";

  const binary = (
    (args?.binary as string) ||
    call.binary ||
    result?.binary ||
    ""
  ).toLowerCase();

  const isAgent = action === "agent" || binary.length > 0;
  const isNonDevice = !isAgent && action !== "shell" && isNonDeviceTool(name);
  const toolMeta = useMemo(() => getToolMeta(name, locale === "zh-CN"), [name, locale]);
  const nonDeviceArgSummary = useMemo(
    () => (isNonDevice ? formatToolArgsSummary(name, args) : ""),
    [isNonDevice, name, args],
  );
  const nonDeviceResultMarkdown = useMemo(
    () => (isNonDevice && result ? formatToolResultMarkdown(name, result as Record<string, unknown>) : ""),
    [isNonDevice, name, result],
  );

  let agentLabel = action === "shell" ? "Shell" : isAgent ? "Agent" : name;
  let agentBrandId: string | null = null;
  let agentColor = "var(--aurora-accent)";

  if (isAgent) {
    if (binary.includes("claude")) {
      agentLabel = "Claude Code";
      agentBrandId = "claude_code";
      agentColor = "#D97757";
    } else if (binary.includes("codex")) {
      agentLabel = "Codex";
      agentBrandId = "codex";
      agentColor = "#10A37F";
    } else if (binary.includes("agy") || binary.includes("antigravity")) {
      agentLabel = "Antigravity";
      agentBrandId = "antigravity";
      agentColor = "#3186FF";
    } else if (binary.includes("workbuddy")) {
      agentLabel = "WorkBuddy";
      agentBrandId = "workbuddy";
      agentColor = "#0EC7A8";
    } else {
      agentLabel = "Agent";
      agentColor = "var(--aurora-accent)";
    }
  } else if (action === "shell") {
    agentLabel = "Shell";
    agentColor = "var(--aurora-info)";
  } else if (name === "list_devices") {
    agentLabel = t.ask.deviceDiscovery || "设备发现";
  } else if (isNonDevice) {
    agentLabel = toolMeta.label;
    agentColor = toolMeta.color;
  }

  const callStatus = call.status;
  const hasParentContent = Boolean(parentContent && parentContent.trim().length > 0);
  const nonDeviceDone = isNonDevice && Boolean(result);
  const isTerminal =
    nonDeviceDone ||
    (name === "list_devices" && Boolean(result)) ||
    result?.status === "succeeded" ||
    result?.status === "failed" ||
    result?.status === "timeout" ||
    callStatus === "executed" ||
    callStatus === "succeeded" ||
    callStatus === "failed";
  const isStillRunning = result?.status === "still_running";

  // The agent asked something (AskUserQuestion) and waits for the answer: the task goes on, whatever it
  // wrote before asking ("here are the drafts first:"), so its options stay clickable
  const awaitingAnswer =
    !isTerminal &&
    (!result || result.status === "running" || result.status === "queued" || isStillRunning) &&
    (result?.events || []).some((e) => {
      const q = e as { kind?: string; status?: string; answer?: string };
      return q.kind === "question" && q.status !== "answered" && !q.answer;
    });

  const hasActiveBackground =
    !isTerminal &&
    (result?.events || []).some(
      (e) =>
        (e.kind === "background" && Array.isArray(e.tasks) && e.tasks.length > 0) ||
        (e.kind === "tool" && e.status === "background"),
    );

  // While the underlying device task is still running/queued or tracking active background work, keep the
  // card in running state even after live text has started streaming. Only once a run has terminated with
  // still_running AND already produced its answer does it switch to the "留有后台任务" badge.
  const isRunning =
    !isTerminal &&
    (awaitingAnswer ||
      result?.status === "running" ||
      result?.status === "queued" ||
      hasActiveBackground ||
      (!hasParentContent && (isStillRunning || !result)));

  // Throttle full-text media extraction & stderr noise regex scans (~1500ms) while running;
  // evaluate immediately once `!isRunning` terminal state is reached.
  const [throttledScanInputs, setThrottledScanInputs] = useState<{
    stdout?: string;
    note?: string;
    stderr?: string;
  }>(() => ({
    stdout: result?.stdout,
    note: result?.note,
    stderr: result?.stderr,
  }));
  const pendingScanRef = useRef<{ stdout?: string; note?: string; stderr?: string }>({
    stdout: result?.stdout,
    note: result?.note,
    stderr: result?.stderr,
  });
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    pendingScanRef.current = {
      stdout: result?.stdout,
      note: result?.note,
      stderr: result?.stderr,
    };
    if (!isRunning) {
      if (scanTimerRef.current) {
        clearTimeout(scanTimerRef.current);
        scanTimerRef.current = null;
      }
      return;
    }
    if (!scanTimerRef.current) {
      scanTimerRef.current = setTimeout(() => {
        scanTimerRef.current = null;
        setThrottledScanInputs(pendingScanRef.current);
      }, EXECUTION_SCAN_THROTTLE_MS);
    }
  }, [isRunning, result?.stdout, result?.note, result?.stderr]);

  useEffect(() => {
    return () => {
      if (scanTimerRef.current) {
        clearTimeout(scanTimerRef.current);
        scanTimerRef.current = null;
      }
    };
  }, []);

  const scanStdout = isRunning ? throttledScanInputs.stdout : result?.stdout;
  const scanNote = isRunning ? throttledScanInputs.note : result?.note;
  const scanStderr = isRunning ? throttledScanInputs.stderr : result?.stderr;

  const discoveredMedia = useMemo(() => {
    // Only scan actual execution output (stdout, note, stderr), NEVER user input prompts or commands
    const textToScan = [scanStdout, scanNote, scanStderr].filter(Boolean).join("\n");
    if (!textToScan) return [];
    const extracted = extractMediaFromMarkdown(textToScan);
    if (extracted.length === 0) return extracted;

    // Filter out temporary user-uploaded paths or items directly present in prompt arguments
    const promptRef =
      (typeof args?.prompt === "string" ? args.prompt : "") +
      " " +
      (typeof args?.command === "string" ? args.command : "");
    return extracted.filter((item) => {
      if (
        item.url.includes("/tmp/memento_images/") ||
        item.url.includes("/memento/images/") ||
        item.url.startsWith("blob:")
      ) {
        return false;
      }
      if (promptRef && promptRef.includes(item.url)) {
        return false;
      }
      return true;
    });
  }, [scanStdout, scanNote, scanStderr, args?.prompt, args?.command]);

  // 过滤内部遥测噪音（例如 agy_cli 写入 stderr 的 session id: <uuid>，用于服务端进程关联，并非实际报错）
  const cleanStderr = useMemo(() => {
    if (!scanStderr) return "";
    return scanStderr
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        return !STDERR_NOISE_PATTERNS.some((pattern) => pattern.test(trimmed));
      })
      .join("\n")
      .trim();
  }, [scanStderr]);

  const isMatchFilter = Boolean(
    command && /(grep|findstr|lsof|pgrep|which)\b/i.test(command)
  );
  const isExit1NoMatch = result?.exit_code === 1 && isMatchFilter && (!cleanStderr || cleanStderr.length === 0);
  const isPromptTooLong = Boolean(
    result?.error_type === "prompt_too_long" ||
    (result?.stdout && result.stdout.includes("Prompt is too long")) ||
    (cleanStderr && cleanStderr.includes("Prompt is too long"))
  );
  const timeoutOverload = useMemo(
    () =>
      detectSessionTimeoutOverload({
        stdout: result?.stdout,
        stderr: result?.stderr,
        error: result?.error,
        parentContent,
        events: result?.events,
        isRunning,
      }),
    [result?.stdout, result?.stderr, result?.error, parentContent, result?.events, isRunning],
  );
  const showLiveTimeoutBanner = Boolean(isRunning && timeoutOverload.isLiveRetrying && !isPromptTooLong);
  const showTerminalTimeoutBanner = Boolean(!isRunning && timeoutOverload.matched && !isPromptTooLong);
  // The session's latest copy is on another device and couldn't be fetched from it (the device says why)
  const sessionUnavailable = String(result?.error || "").includes("没能取到原会话");

  const isFailed = !isExit1NoMatch && !isStillRunning && (
    result?.status === "failed" ||
    callStatus === "failed" ||
    (isNonDevice && Boolean(result?.error)) ||
    (result && typeof result.exit_code === "number" && result.exit_code !== 0)
  );
  const isSuccess = !isRunning && !isStillRunning && !isFailed && !awaitingAnswer && result?.status !== "timeout" && (
    isTerminal ||
    result?.status === "succeeded" ||
    callStatus === "executed" ||
    callStatus === "succeeded" ||
    (result && result.exit_code === 0 && !result.error) ||
    hasParentContent
  );

  // 当已有主回复内容 (hasParentContent)、或属于 Agent 回复场景、或任务正常成功时，彻底屏蔽 stderr 输出
  // 仅在任务真正彻底失败且无主回复内容时才展示实质性错误信息
  const shouldShowStderr = Boolean(
    cleanStderr &&
    !hasParentContent &&
    !isSuccess &&
    isFailed
  );

  // 严格比对：当父级主回复已包含或实时呈现卡片 stdout 时，避免在卡片内重复渲染窄框
  const isOutputInParentContent = Boolean(
    hasParentContent &&
    result?.stdout &&
    result.stdout.trim().length > 0 &&
    (
      isAgent ||
      parentContent!.trim() === result.stdout.trim() ||
      (parentContent!.length >= result.stdout.length * 0.85 && parentContent!.includes(result.stdout.trim()))
    )
  );

  const waitingQuestion = useMemo(() => {
    return result?.events?.find(
      (e) => e.kind === "question" && (e.status === "waiting" || !e.status)
    );
  }, [result?.events]);

  // Agent 流式/完成输出已在主回复区全宽渲染时，默认折叠为单行状态条，消除框套框与宽度收缩
  const [userToggled, setUserToggled] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(() => {
    if (waitingQuestion) return true;
    if (isNonDevice && isSuccess) return false;
    if (hasParentContent && (isSuccess || (isAgent && !isFailed))) {
      return false;
    }
    return true;
  });

  useEffect(() => {
    if (waitingQuestion) {
      setExpanded(true);
      return;
    }
    if (userToggled) return;
    if ((isNonDevice && isSuccess) || (hasParentContent && (isSuccess || (isAgent && !isFailed)))) {
      setExpanded(false);
    }
  }, [userToggled, isNonDevice, isSuccess, hasParentContent, isAgent, isFailed, waitingQuestion]);

  const [showAllLogs, setShowAllLogs] = useState(false);

  return (
    <div
      style={{
        margin: "8px 0",
        borderRadius: 11,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-thinking-bg)",
        overflow: "hidden",
        maxWidth: "100%",
        minWidth: 0,
      }}
    >
      {/* Header bar */}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          setUserToggled(true);
          setExpanded(!expanded);
        }}
        className="w-full text-left border-0 px-2.5 sm:px-3 py-1.5 sm:py-2 transition-[background-color,transform] duration-150 hover:bg-[var(--aurora-chip)] active:scale-[0.995] focus-visible:outline-2 focus-visible:outline-[var(--aurora-accent)] focus-visible:outline-offset-[-2px]"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          background: "var(--aurora-thinking-header)",
          borderBottom: expanded || showLiveTimeoutBanner || showTerminalTimeoutBanner ? "1px solid var(--aurora-border)" : "none",
          cursor: "pointer",
          userSelect: "none",
          gap: 8,
          flexWrap: "nowrap",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 7, flex: 1, minWidth: 0, overflow: "hidden" }}>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              borderRadius: 6,
              flexShrink: 0,
              background: isSuccess
                ? "var(--aurora-success-soft)"
                : isFailed
                ? "var(--aurora-danger-soft)"
                : "var(--aurora-accent-soft)",
              color: isSuccess ? "var(--aurora-success)" : isFailed ? "var(--aurora-danger)" : agentColor,
            }}
          >
            {agentBrandId ? (
              <BrandMark id={agentBrandId} size={14} colored={!isFailed && !isSuccess} tint={isSuccess ? "var(--aurora-success)" : isFailed ? "var(--aurora-danger)" : undefined} />
            ) : (
              <Icon name={isAgent ? "sparkles" : name === "list_devices" ? "devices" : isNonDevice ? toolMeta.icon : "terminal"} size={13} />
            )}
          </span>

          {machineName && (
            <span
              className="hidden sm:inline-flex"
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                color: "var(--aurora-fg2)",
                alignItems: "center",
                gap: 4,
                maxWidth: "min(130px, 28vw)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              <Icon name="devices" size={11.5} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{machineName.replace(/\.local\b/i, "")}</span>
            </span>
          )}

          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              padding: "1.5px 6.5px",
              borderRadius: 5,
              background: "var(--aurora-surface-solid)",
              border: `1px solid ${agentBrandId ? `color-mix(in srgb, ${agentColor} 22%, transparent)` : "var(--aurora-border)"}`,
              color: agentBrandId ? agentColor : "var(--aurora-fg2)",
              letterSpacing: "0.01em",
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            {agentLabel}
          </span>

          {/* Agents: the working folder sits in the header (full path on hover) instead of its own row */}
          {isAgent && cwd && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "var(--aurora-fg3)",
                overflow: "hidden",
                whiteSpace: "nowrap",
                minWidth: 0,
                flexShrink: 1,
              }}
            >
              <Icon name="folder" size={11} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{shortDirName(cwd)}</span>
            </span>
          )}

          {command ? (
            <span
              className={isAgent ? "hidden md:inline" : "inline"}
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                color: "var(--aurora-fg2)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: "min(280px, 45vw)",
                flexShrink: 2,
                minWidth: 0,
              }}
            >
              $ {command}
            </span>
          ) : nonDeviceArgSummary ? (
            <span
              style={{
                fontSize: 12,
                color: "var(--aurora-fg2)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: "min(300px, 46vw)",
                flexShrink: 2,
                minWidth: 0,
              }}
            >
              {nonDeviceArgSummary}
            </span>
          ) : null}
        </span>

        {/* Right side status badge & toggles */}
        <span style={{ display: "flex", alignItems: "center", gap: 7, flexShrink: 0, marginLeft: "auto" }}>
          {isRunning && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 11,
                padding: "3px 9px",
                borderRadius: 9999,
                flexShrink: 0,
                whiteSpace: "nowrap",
                background:
                  waitingQuestion || hasActiveBackground || showLiveTimeoutBanner || result?.status === "queued"
                    ? "var(--aurora-warn-soft)"
                    : "var(--aurora-accent-soft)",
                color:
                  waitingQuestion || hasActiveBackground || showLiveTimeoutBanner || result?.status === "queued"
                    ? "var(--aurora-warn)"
                    : "var(--aurora-accent)",
                fontWeight: 600,
                border: `1px solid ${
                  waitingQuestion
                    ? "color-mix(in srgb, var(--aurora-warn) 42%, transparent)"
                    : hasActiveBackground || showLiveTimeoutBanner
                    ? "color-mix(in srgb, var(--aurora-warn) 34%, transparent)"
                    : result?.status === "queued"
                    ? "color-mix(in srgb, var(--aurora-warn) 26%, transparent)"
                    : "var(--aurora-border)"
                }`,
              }}
            >
              <span
                className="animate-pulse"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  background:
                    waitingQuestion || hasActiveBackground || showLiveTimeoutBanner || result?.status === "queued"
                      ? "var(--aurora-warn)"
                      : "var(--aurora-accent)",
                }}
              />
              {waitingQuestion
                ? (isZh ? "等待回复选择..." : "Waiting for response...")
                : hasActiveBackground
                ? (isZh ? "后台运行中..." : "Running in background...")
                : showLiveTimeoutBanner
                ? (isZh ? "超时重试中..." : "Retrying...")
                : result?.status === "queued"
                ? (t.ask.statusWaitingPoll || "等待设备拉取...")
                : (result?.stdout || result?.stderr) && isRunning
                ? (t.ask.statusStreaming || "实时输出中...")
                : result?.status === "running"
                ? (t.ask.statusDeviceRunning || "设备运行中...")
                : result?.status === "still_running"
                ? (t.ask.statusStillRunning || "后台仍在执行...")
                : (t.ask.executing || "执行中...")}
            </span>
          )}

          {isExit1NoMatch && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 9999,
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border-strong)",
                color: "var(--aurora-fg3)",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full border border-current shrink-0" aria-hidden="true" />
              <span>无匹配 (exit 1)</span>
            </span>
          )}

          {isStillRunning && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 9999,
                background: "var(--aurora-warn-soft)",
                border: "1px solid transparent",
                color: "var(--aurora-warn)",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              <Icon name="clock" size={11} strokeWidth={2.2} />
              {hasParentContent ? (t.ask.statusBackgroundLeft || "留有后台任务") : (t.ask.statusStillRunning || "后台执行中")}
            </span>
          )}

          {isSuccess && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 9999,
                background: "var(--aurora-success-soft)",
                border: "1px solid transparent",
                color: "var(--aurora-success)",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              <Icon name="check" size={11} strokeWidth={2.4} />
              {result?.exit_code !== undefined ? `exit ${result.exit_code}` : (t.ask.statusSucceeded || "完成")}
            </span>
          )}

          {isFailed && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 9999,
                background: "var(--aurora-danger-soft)",
                border: "1px solid transparent",
                color: "var(--aurora-danger)",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              <Icon name="close" size={11} strokeWidth={2.4} />
              {result?.error_type === "usage_limit"
                ? (t.ask.statusUsageLimit || "额度已用完")
                : result?.exit_code !== undefined ? `exit ${result.exit_code}` : (t.ask.statusFailed || "失败")}
            </span>
          )}

          {result?.status === "timeout" && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 9999,
                background: "var(--aurora-warn-soft)",
                border: "1px solid transparent",
                color: "var(--aurora-warn)",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              <Icon name="clock" size={11} strokeWidth={2.2} />
              {t.ask.statusTimeout || "超时"}
            </span>
          )}

          <Icon
            name={expanded ? "chevron_up" : "chevron_down"}
            size={14}
            style={{ color: "var(--aurora-fg3)" }}
          />
        </span>
      </button>

      {/* Live stream-timeout retry notice (always visible right beneath header, even when collapsed) */}
      {showLiveTimeoutBanner && (
        <ExecutionTimeoutLiveBanner
          retryCount={timeoutOverload.retryCount}
          isZh={isZh}
          hasExpandedBody={expanded}
        />
      )}

      {/* Content Box */}
      {expanded && (
        <div style={{ padding: "10px 12px" }}>
          {/* Safety Alerts Banner */}
          {result?.alerts && result.alerts.length > 0 && (
            <div style={{ marginBottom: 10, display: "flex", flexDirection: "column", gap: 6 }}>
              {result.alerts.map((alt, idx: number) => {
                const isCrit = alt.level === "critical";
                const isDanger = alt.level === "danger" || !alt.level;
                const bg = isCrit ? "var(--aurora-danger-soft)" : "var(--aurora-warn-soft)";
                const border = isCrit
                  ? "color-mix(in srgb, var(--aurora-danger) 48%, transparent)"
                  : isDanger
                  ? "color-mix(in srgb, var(--aurora-warn) 48%, transparent)"
                  : "color-mix(in srgb, var(--aurora-warn) 36%, transparent)";
                const fg = isCrit ? "var(--aurora-danger)" : "var(--aurora-warn)";
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      padding: "8px 12px",
                      borderRadius: 8,
                      background: bg,
                      border: `1px solid ${border}`,
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <Icon name={isCrit ? "close" : isDanger ? "activity" : "sparkles"} size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: fg }}>
                        {isCrit ? "【核心高危指令】" : isDanger ? "【高危操作风险】" : "【操作提醒】"} {alt.label}
                      </div>
                      {alt.detail && (
                        <div style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--aurora-fg2)", wordBreak: "break-all", marginTop: 2 }}>
                          {alt.detail}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Sub-bar: cwd for shell commands (agents already show it in the header) */}
          {!isAgent && cwd && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 8,
              fontSize: 11,
              color: "var(--aurora-fg3)",
              gap: 6,
              minWidth: 0,
              width: "100%",
            }}
          >
            <div style={{ minWidth: 0, flex: "1 1 auto", overflow: "hidden", display: "flex", alignItems: "center" }}>
              <span
                style={{
                  fontFamily: "var(--font-mono)",
                  color: "var(--aurora-fg3)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: "100%",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <Icon name="folder" size={11.5} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{formatShortPath(cwd)}</span>
              </span>
            </div>
          </div>
          )}

          {result?.events && result.events.length > 0 && (
            <TaskTimeline
              events={result.events}
              running={isRunning}
              taskId={result?.task_id}
              device={device}
              onUserInteract={() => setUserToggled(true)}
            />
          )}
          {/* Follow-ups go in from the main input below: it steers the running agent or queues for the next message */}

          <div
              className="max-w-none w-full"
              style={{
                color: "var(--aurora-fg1)",
                fontSize: 14,
              }}
            >
              {/* 生成产物快速唤起横幅 */}
              {discoveredMedia.length > 0 && inspector && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "8px 12px",
                    borderRadius: 10,
                    background: "var(--aurora-info-soft)",
                    border: "1px solid color-mix(in srgb, var(--aurora-info) 32%, transparent)",
                    marginBottom: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <Icon name={discoveredMedia[0].type === "presentation" ? "layers" : discoveredMedia[0].type === "spreadsheet" ? "grid" : "book"} size={16} style={{ flexShrink: 0 }} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        已生成产物：{discoveredMedia[0].title}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                        点击在 Memento 应用内直接打开视窗预览
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      inspector.openMediaByUrl(discoveredMedia[0].url, discoveredMedia[0].title, null, device);
                    }}
                    className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "4px 12px",
                      borderRadius: 8,
                      fontSize: 11.5,
                      fontWeight: 600,
                      border: "none",
                      cursor: "pointer",
                      flexShrink: 0,
                      boxShadow: "var(--aurora-btn-shadow)",
                    }}
                  >
                    <span>应用内打开</span>
                    <Icon name="external_link" size={11} />
                  </button>
                </div>
              )}
              {command && (
                isAgent ? (
                  // 当外层主对话已包含用户提问气泡（hasParentContent）时，不在此卡片内重复展示提示词；仅当独立卡片且净化后非空时展示
                  !hasParentContent && cleanPromptText(command) && !promptRepeatsUser(command, userPrompt) ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "8px 12px",
                        borderRadius: 8,
                        background: "var(--aurora-chip)",
                        border: "1px solid var(--aurora-border)",
                        marginBottom: 10,
                        fontSize: 12.5,
                        lineHeight: 1.5,
                        color: "var(--aurora-fg1)",
                      }}
                    >
                      <span style={{ color: agentColor, fontWeight: 600, flexShrink: 0 }}>
                        {t.ask.promptLabel || "提示词"}:
                      </span>
                      <span style={{ wordBreak: "break-word" }}>{cleanPromptText(command)}</span>
                    </div>
                  ) : null
                ) : (
                  <div style={{ color: "var(--aurora-info)", marginBottom: 10, fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600, wordBreak: "break-all" }}>
                    $ {command}
                  </div>
                )
              )}

              {/* No "设备运行中…" line here: the badge in the header already says it */}

              {name === "list_devices" && result?.devices && (
                <div style={{ fontSize: 12.5, color: "var(--aurora-fg2)" }}>
                  {result.devices.length === 0
                    ? "没有可用设备。"
                    : result.devices.map((d, i) => (
                        <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", margin: "2px 0" }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: d.online ? "var(--aurora-success)" : "var(--aurora-danger)" }}>
                            <span
                              className={d.online ? "inline-block h-1.5 w-1.5 rounded-full bg-current shrink-0" : "inline-block h-1.5 w-1.5 rounded-full border border-current shrink-0"}
                              aria-hidden="true"
                            />
                            <span>{d.online ? "在线" : "离线"}</span>
                          </span>
                          <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{d.name}</span>
                          <span style={{ color: "var(--aurora-fg3)" }}>({d.device_id.slice(0, 8)})</span>
                        </div>
                      ))}
                </div>
              )}

              {isNonDevice && nonDeviceResultMarkdown && (
                <div style={{ fontSize: 14, lineHeight: 1.6 }}>
                  <MarkdownViewer
                    content={nonDeviceResultMarkdown.length > 20_000 && !showAllLogs ? nonDeviceResultMarkdown.slice(0, 20_000) : nonDeviceResultMarkdown}
                  />
                  {nonDeviceResultMarkdown.length > 20_000 && !showAllLogs && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowAllLogs(true);
                      }}
                      style={{ background: "transparent", border: "none", color: "var(--aurora-accent)", fontSize: 11.5, cursor: "pointer", padding: "4px 0" }}
                    >
                      展开全部 ({nonDeviceResultMarkdown.length.toLocaleString()} 字符)
                    </button>
                  )}
                </div>
              )}

              {result?.stdout ? (
                isOutputInParentContent ? (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "6px 10px",
                      borderRadius: 7,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                      fontSize: 11.5,
                      color: "var(--aurora-fg3)",
                      marginTop: 4,
                      marginBottom: 6,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <Icon name="check" size={12} style={{ color: "var(--aurora-success)" }} />
                      <span style={{ color: "var(--aurora-fg2)", fontWeight: 500 }}>
                        执行产物与回复已在下方主回复区呈现
                      </span>
                    </div>
                  </div>
                ) : (
                  <>
                    <MarkdownViewer
                      content={result.stdout.length > 60_000 && !showAllLogs ? result.stdout.slice(-40_000) : result.stdout}
                      compactMedia={true}
                      isStreaming={isRunning}
                    />
                    {result.stdout.length > 60_000 && !showAllLogs && (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8, fontSize: 11.5, color: "var(--aurora-fg3)" }}>
                        <span>输出共 {result.stdout.length.toLocaleString()} 字符，为保持流畅只显示最近 40,000 字符</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowAllLogs(true);
                          }}
                          style={{ background: "transparent", border: "none", color: "var(--aurora-accent)", fontSize: 11.5, cursor: "pointer", padding: "2px 4px", flexShrink: 0 }}
                        >
                          展开全部
                        </button>
                      </div>
                    )}
                  </>
                )
              ) : null}

              {shouldShowStderr && (
                <div style={{ color: "var(--aurora-danger)", marginTop: 12, borderTop: "1px solid var(--aurora-border)", paddingTop: 8, fontFamily: "var(--font-mono)", fontSize: 12 }}>
                  <span style={{ opacity: 0.7 }}>[stderr]</span>
                  <br />
                  {cleanStderr}
                </div>
              )}

              {result?.error && !isExit1NoMatch && (
                <div style={{ color: "var(--aurora-danger)", marginTop: 8, fontFamily: "var(--font-mono)", fontSize: 12 }}>
                  [error] {result.error}
                </div>
              )}

              {result?.note && (
                <div className="mt-2 flex items-start gap-1.5 text-[12px]" style={{ color: "var(--aurora-warn)" }}>
                  <Icon name="info" size={13} className="shrink-0 mt-0.5" />
                  <span>{result.note}</span>
                </div>
              )}
            </div>

          {isPromptTooLong && (
            <div
              style={{
                marginTop: 10,
                padding: "12px 14px",
                borderRadius: 8,
                background: "var(--aurora-warn-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-warn) 36%, transparent)",
                color: "var(--aurora-fg1)",
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600, color: "var(--aurora-warn)", marginBottom: 4 }}>
                Claude Code 历史会话超出上下文上限
              </div>
              <div style={{ color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
                “Prompt is too long” 并非指您输入的提问过长，而是当前续接的历史会话已累计大量消息与工具记录（超过了 200,000 Token 上下文限制）。
                <br />
                推荐解决办法：点击下方按钮在<b>当前对话内就地智能提炼</b>并无缝轻装重试（保持当前对话连贯，无需新开会话）；或在下方下拉框中切换为<b>「新建独立会话」</b>。
              </div>
              {onSmartCompactAndRetry && (
                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const sid = result?.session_id || (args?.session_id as string) || "";
                      onSmartCompactAndRetry(sid);
                    }}
                    className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      border: "none",
                      borderRadius: 6,
                      padding: "6px 14px",
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <Icon name="sparkles" size={13} />
                    <span>压缩上下文后重试</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {sessionUnavailable && onSmartCompactAndRetry && (
            <div
              style={{
                marginTop: 10,
                padding: "10px 14px",
                borderRadius: 8,
                background: "var(--aurora-warn-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-warn) 36%, transparent)",
                fontSize: 12,
                color: "var(--aurora-fg2)",
                lineHeight: 1.5,
              }}
            >
              原会话在另一台设备上，这次没能取过来。打开那台设备上的 Memento 后重发，会在原会话里原样接着做；
              也可以用它的核心记忆快照在这台设备上新开一个会话接着做。
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSmartCompactAndRetry((args?.session_id as string) || "");
                  }}
                  className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    border: "none",
                    borderRadius: 6,
                    padding: "5px 12px",
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <Icon name="sparkles" size={12} />
                  <span>用快照接着做</span>
                </button>
              </div>
            </div>
          )}

          {isFailed && !isPromptTooLong && !sessionUnavailable && !timeoutOverload.matched && (
            <div
              style={{
                marginTop: 10,
                padding: "8px 12px",
                borderRadius: 8,
                background: "var(--aurora-danger-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12, color: "var(--aurora-danger)", display: "flex", alignItems: "center", gap: 6 }}>
                <span>任务执行遇到错误 {result?.exit_code !== undefined ? `(exit ${result.exit_code})` : ""}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {isAuthExpiredError && targetDeviceId && (
                  <Link
                    href={buildRemoteDesktopHref(targetDeviceId, {
                      name: machineName && machineName !== targetDeviceId ? machineName : undefined,
                      from: getCurrentRelativeHref(),
                    })}
                    data-testid="execution-open-remote-desktop"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      borderRadius: 6,
                      padding: "5px 12px",
                      fontSize: 11.5,
                      fontWeight: 600,
                      textDecoration: "none",
                      background: "var(--aurora-accent-soft)",
                      color: "var(--aurora-accent)",
                      border: "1px solid var(--aurora-accent-border)",
                    }}
                  >
                    <Icon name="devices" size={12} />
                    <span>{isZh ? "打开远程桌面处理" : "Open Remote Desktop"}</span>
                  </Link>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const errMsg = (result?.error || result?.stderr || result?.stdout || "").trim().slice(-600);
                    const cmd = (command || (args?.command as string) || "").trim();
                    const fixPrompt = `我在执行以下命令/任务时遇到了报错：\n\`\`\`bash\n${cmd || name}\n\`\`\`\n报错信息如下：\n\`\`\`text\n${errMsg || "执行失败，未返回具体 stderr"}\n\`\`\`\n请帮我深入分析该错误根因，并提供修复方案或直接代我执行修复操作。`;
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(
                        new CustomEvent("memento_fill_input", {
                          detail: { text: fixPrompt, autoSubmit: true },
                        })
                      );
                    }
                  }}
                  className="aurora-btn-danger text-white transition-colors"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    border: "none",
                    borderRadius: 6,
                    padding: "5px 12px",
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                  aria-label="自动将此报错交给执事分析并尝试自动修复"
                >
                  <Icon name="sparkles" size={12} />
                  <span>请求执事分析并修复</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Terminal stream-timeout overload recovery banner (always visible outside collapsed details) */}
      {showTerminalTimeoutBanner && (
        <ExecutionTimeoutRecoveryBanner
          retryCount={timeoutOverload.retryCount}
          isZh={isZh}
          hasExpandedBody={expanded}
          onCompactAndRetry={
            onSmartCompactAndRetry
              ? () => {
                  const sid = result?.session_id || (args?.session_id as string) || "";
                  onSmartCompactAndRetry(sid);
                }
              : undefined
          }
        />
      )}
    </div>
  );
});

export default ExecutionCard;
export { default as ExecutionTabs } from "./ExecutionTabs";
