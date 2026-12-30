"use client";

import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { formatTokenCount, steerNote, taskRunSummary, taskToolKind, taskToolLabel, type TaskEvent, type TaskToolKind } from "@memento/core";
import type { FileDevice } from "@/lib/file-devices";
import { fmt, useI18n } from "@/lib/i18n";
import { Icon } from "./aurora/Icon";
import { QuestionPrompt, type QuestionPromptProps } from "./QuestionPrompt";
import { useMediaInspector } from "./viewers/MediaInspectorContext";
import { detectMediaType, isLocalFilePath } from "./viewers/media-utils";
import { dispatchOpenGitDiff } from "@/lib/ask/git-review";

type IconName = Parameters<typeof Icon>[0]["name"];

const COLLAPSED = 6;
const mono: CSSProperties = { fontFamily: "var(--font-mono)", fontSize: 12 };

/** Pure CSS 3-dot geometric pulse indicator replacing raw Unicode bullets. */
function RunningDotsIndicator({ active }: { active: boolean }) {
  const dotColor = active ? "var(--aurora-accent)" : "var(--aurora-fg4)";
  return (
    <span aria-hidden="true" className="inline-flex items-center gap-[3px]" style={{ height: 13 }}>
      <span
        className={active ? "inline-block h-1 w-1 rounded-full animate-pulse" : "inline-block h-1 w-1 rounded-full"}
        style={{ background: dotColor }}
      />
      <span
        className={active ? "inline-block h-1 w-1 rounded-full animate-pulse" : "inline-block h-1 w-1 rounded-full"}
        style={{ background: dotColor, animationDelay: active ? "150ms" : undefined }}
      />
      <span
        className={active ? "inline-block h-1 w-1 rounded-full animate-pulse" : "inline-block h-1 w-1 rounded-full"}
        style={{ background: dotColor, animationDelay: active ? "300ms" : undefined }}
      />
    </span>
  );
}

const KIND_ICON: Record<TaskToolKind, IconName> = {
  command: "terminal",
  read: "book",
  edit: "edit",
  write: "file_text",
  list: "folder",
  search: "search",
  web: "link",
  agent: "layers",
  todo: "check",
  task: "activity",
  question: "message",
  mcp: "server",
  other: "cube",
};

export interface StepFile {
  path: string;
  /** The lines it read ("10-40"), when the agent says. */
  range: string;
  name: string;
  dir: string;
}

/**
 * The files a read / edit / write step names, from its detail: one path (Claude's file_path), several
 * ("a.ts, b.ts" from Codex) or a path with the lines read ("src/x.ts:10-40" from Antigravity). Empty
 * when the detail isn't paths (a description, or a list cut short), so it shows as plain text.
 */
export function stepFiles(detail: string): StepFile[] {
  const parts = detail.split(/,\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return [];
  const files: StepFile[] = [];
  for (const part of parts) {
    // A list cut short ("…"), or words rather than a path ("Reading the config"); a path may have spaces
    // in it ("/Users/me/My Docs/a.md") but then starts like one.
    if (part.endsWith("…") || (/\s/.test(part) && !/^(?:[/~.]|[A-Za-z]:[/\\]|file:)/.test(part))) return [];
    const m = /^(.+?):(\d+(?:-\d+)?)$/.exec(part);
    const path = m?.[1] ?? part;
    const range = m?.[2] ?? "";
    const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const name = path.slice(cut + 1);
    if (!name || (cut < 0 && !/\.[A-Za-z0-9]{1,12}$/.test(name))) return [];
    files.push({ path, range, name, dir: cut > 0 ? path.slice(0, cut) : "" });
  }
  return files;
}

const str = (v: unknown) => (v == null ? "" : String(v));

const TRANSIENT_RECONNECT_RE =
  /Codex 请求暂忙或超时，正在自动重试|Antigravity 接口暂时波动|Antigravity 模型首字响应超时|Antigravity 已?连续\s*\d+\s*次首字响应超时|云端目录重试|Reconnecting\.\.\.\s*\d+\/\d+/i;

const RECOVERY_ACTIVITY_KINDS = new Set<TaskEvent["kind"]>([
  "tool",
  "subagent",
  "text_delta",
  "text",
  "usage",
  "compact",
  "source_exec",
  "steer",
  "session_sync",
  "question",
]);

const RETRY_BURST_BRIDGE_KINDS = new Set<TaskEvent["kind"]>(["thinking", "session", "background"]);

export interface ReconnectSummaryEvent {
  kind: "reconnect_summary";
  count: number;
  recovered: boolean;
  latestMessage: string;
  firstAt?: string;
  lastAt?: string;
}

export type CollapsedTimelineItem = TaskEvent | ReconnectSummaryEvent;

/**
 * Identifies transient network/upstream reconnect retry errors that should be
 * collapsed into a calm single-row status rather than stacked as red fatal errors.
 */
export function isTransientReconnectError(ev: TaskEvent): boolean {
  if (ev.kind !== "error") return false;
  const raw = ev as TaskEvent & Record<string, unknown>;
  if (raw.transient === true || raw.retry_group === "reconnect") return true;
  return TRANSIENT_RECONNECT_RE.test(str(raw.message));
}

function formatReconnectDetail(message: string): string | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/Reconnecting\.\.\.\s*\d+\/\d+/i);
  if (match) return match[0];
  return trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed;
}

/**
 * Collapses consecutive (or same-burst) transient reconnect `error` events into one
 * summary item and derives whether the connection subsequently recovered.
 */
export function collapseTransientReconnectEvents(
  events: readonly TaskEvent[],
  running: boolean,
): CollapsedTimelineItem[] {
  const out: CollapsedTimelineItem[] = [];
  let i = 0;

  while (i < events.length) {
    const current = events[i]!;
    if (!isTransientReconnectError(current)) {
      out.push(current);
      i += 1;
      continue;
    }

    let count = 0;
    let latestMessage = "";
    let firstAt: string | undefined;
    let lastAt: string | undefined;
    let burstEnd = i;
    const bridgedTelemetry: TaskEvent[] = [];

    let k = i;
    while (k < events.length) {
      const candidate = events[k]!;
      if (isTransientReconnectError(candidate)) {
        count += 1;
        const msg = str((candidate as TaskEvent & Record<string, unknown>).message).trim();
        if (msg) latestMessage = msg;
        if (!firstAt && candidate.at) firstAt = candidate.at;
        if (candidate.at) lastAt = candidate.at;
        burstEnd = k;
        k += 1;
        continue;
      }
      if (RETRY_BURST_BRIDGE_KINDS.has(candidate.kind)) {
        let look = k + 1;
        while (look < events.length && RETRY_BURST_BRIDGE_KINDS.has(events[look]!.kind)) {
          look += 1;
        }
        if (look < events.length && isTransientReconnectError(events[look]!)) {
          for (let m = k; m < look; m++) bridgedTelemetry.push(events[m]!);
          k = look;
          continue;
        }
      }
      break;
    }

    let hasRecoveryActivity = false;
    let followedByTerminalError = false;
    for (let j = burstEnd + 1; j < events.length; j++) {
      const after = events[j]!;
      if (RECOVERY_ACTIVITY_KINDS.has(after.kind)) {
        hasRecoveryActivity = true;
        break;
      }
      if (after.kind === "error" && !isTransientReconnectError(after)) {
        followedByTerminalError = true;
        break;
      }
    }

    const recovered = hasRecoveryActivity || (!running && !followedByTerminalError);
    out.push({
      kind: "reconnect_summary",
      count,
      recovered,
      latestMessage,
      ...(firstAt ? { firstAt } : {}),
      ...(lastAt ? { lastAt } : {}),
    });
    for (const telemetry of bridgedTelemetry) {
      out.push(telemetry);
    }

    i = burstEnd + 1;
  }

  return out;
}

const WORKSPACE_VISIBLE_STATUSES = new Set([
  "syncing",
  "synced",
  "applied",
  "conflict",
  "saved",
  "pending",
  "unchanged",
  "failed",
]);

const WORKTREE_VISIBLE_STATUSES = new Set(["created", "removed", "skipped"]);

/**
 * Only events that actually render a visible row in TaskTimeline belong in `rows`.
 * Streaming telemetry/text events (`thinking`, `text`, `text_delta`, `background`, `usage`, `session`,
 * `worktree(kept)`, non-created `checkpoint`, or unknown kinds) return null in `row()` and must never
 * inflate "全部 N 条" / "前面还有 M 条" or occupy slots in the collapsed recent-6 window.
 */
export function isRenderableTimelineEvent(e: TaskEvent): boolean {
  const ev = e as TaskEvent & Record<string, unknown>;
  switch (e.kind) {
    case "tool":
    case "subagent":
    case "steer":
    case "error":
    case "compact":
    case "source_exec":
    case "session_sync":
    case "question":
      return true;
    case "worktree":
      return WORKTREE_VISIBLE_STATUSES.has(str(ev.status));
    case "checkpoint":
      return ev.status === "created";
    case "workspace": {
      const commits = Array.isArray(ev.commits)
        ? (ev.commits as Array<{ sha?: string }>).some((c) => Boolean(c && c.sha))
        : false;
      const push = Boolean(ev.push && typeof ev.push === "object");
      return WORKSPACE_VISIBLE_STATUSES.has(str(ev.status)) || commits || Boolean(str(ev.commits_error)) || push;
    }
    default:
      return false;
  }
}

interface TaskTimelineProps {
  events: readonly TaskEvent[];
  running: boolean;
  taskId?: string;
  /** The device the task ran on, so a file it read or edited opens from that device. */
  device?: FileDevice;
  /** Called when the user interacts with timeline controls so parent ExecutionCard does not auto-collapse mid-stream. */
  onUserInteract?: () => void;
}

function areTaskTimelinePropsEqual(prev: TaskTimelineProps, next: TaskTimelineProps): boolean {
  return (
    prev.events === next.events &&
    prev.running === next.running &&
    prev.taskId === next.taskId &&
    prev.device?.id === next.device?.id &&
    prev.device?.name === next.device?.name
  );
}

/**
 * The steps of a structured agent run (Claude Code, Codex): tool calls as they
 * happen, follow-ups, the worktree it ran in, and what it cost.
 */
const TaskTimeline = memo(function TaskTimeline({
  events,
  running,
  taskId,
  device,
  onUserInteract,
}: TaskTimelineProps) {
  const onUserInteractRef = useRef(onUserInteract);
  useLayoutEffect(() => {
    onUserInteractRef.current = onUserInteract;
  });
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const tl = t.taskRun;
  const inspector = useMediaInspector();
  const [showAll, setShowAll] = useState(false);
  const [openTool, setOpenTool] = useState<string | null>(null);
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState(false);

  const { rows, subagentChildren } = useMemo(() => {
    const collapsed = collapseTransientReconnectEvents(events, running);
    const knownSubagents = new Set<string>();
    for (const e of events) {
      if (e.kind === "subagent" && e.id) knownSubagents.add(e.id);
    }
    const childrenMap = new Map<string, TaskEvent[]>();
    const synthesized = new Set<string>();
    const rawTopRows: CollapsedTimelineItem[] = [];

    for (const e of collapsed) {
      if (e.kind === "reconnect_summary") {
        rawTopRows.push(e);
        continue;
      }
      if (e.kind === "tool" && e.subagent_id) {
        const sid = e.subagent_id;
        const list = childrenMap.get(sid) ?? [];
        list.push(e);
        childrenMap.set(sid, list);
        if (!knownSubagents.has(sid) && !synthesized.has(sid)) {
          synthesized.add(sid);
          rawTopRows.push({
            kind: "subagent",
            id: sid,
            name: e.subagent_name || sid,
            agent_type: "subagent",
            status: e.status === "failed" ? "failed" : e.status === "running" ? "running" : "done",
          });
        }
        continue;
      }
      if (!isRenderableTimelineEvent(e)) continue;
      rawTopRows.push(e);
    }

    // Filter out running `source_exec` entries that already have a later finished entry for the same command
    // in O(N) via a single reverse scan so they don't inflate `rows.length` or occupy collapsed slots.
    const latestFinishedSourceExec = new Map<string, number>();
    for (let i = rawTopRows.length - 1; i >= 0; i--) {
      const e = rawTopRows[i]!;
      if (e.kind === "source_exec" && e.status !== "running") {
        const cmd = str((e as { command?: string }).command);
        if (!latestFinishedSourceExec.has(cmd)) {
          latestFinishedSourceExec.set(cmd, i);
        }
      }
    }
    const topRows =
      latestFinishedSourceExec.size === 0
        ? rawTopRows
        : rawTopRows.filter((e, idx) => {
            if (e.kind !== "source_exec" || e.status !== "running") return true;
            const cmd = str((e as { command?: string }).command);
            const finishedIdx = latestFinishedSourceExec.get(cmd);
            return finishedIdx === undefined || finishedIdx <= idx;
          });

    return { rows: topRows, subagentChildren: childrenMap };
  }, [events, running]);

  const kept = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e && e.kind === "worktree" && e.status === "kept") {
        return e as TaskEvent & Record<string, unknown>;
      }
    }
    return undefined;
  }, [events]);
  const hasUsageSummary = useMemo(
    () =>
      events.some(
        (e) =>
          e.kind === "usage" &&
          ((typeof e.input_tokens === "number" && e.input_tokens > 0) ||
            (typeof e.cost_usd === "number" && e.cost_usd > 0) ||
            (typeof e.duration_ms === "number" && e.duration_ms > 0)),
      ),
    [events],
  );

  // Guaranteed unhide protection: any active question, active reconnect, or running subagent is never hidden
  const visible = useMemo(() => {
    if (showAll || rows.length <= COLLAPSED) return rows;
    const isPinnedRow = (e: CollapsedTimelineItem) =>
      (e.kind === "reconnect_summary" && !e.recovered && running) ||
      (e.kind === "question" && (e.status === "waiting" || !e.status)) ||
      (e.kind === "subagent" && (e.status === "running" || !e.status)) ||
      (e.kind === "tool" && e.status === "background") ||
      e.kind === "checkpoint";
    const recent = rows.slice(-COLLAPSED);
    const olderPinned = rows.slice(0, rows.length - COLLAPSED).filter(isPinnedRow);
    if (olderPinned.length === 0) return recent;
    return [...olderPinned, ...recent];
  }, [showAll, rows, running]);

  const hidden = rows.length - visible.length;

  const plain = (icon: IconName, text: string, note: string | null, color = "var(--aurora-fg3)") => (
    <div style={{ display: "flex", gap: 8, padding: "4px 0", fontSize: 12.5, lineHeight: 1.45, minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
      <Icon name={icon} size={13} style={{ color, flexShrink: 0, marginTop: 2 }} />
      <span style={{ color: "var(--aurora-fg2)", minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {text}
        {note && <span style={{ color: "var(--aurora-fg3)" }}>{`  ${note}`}</span>}
      </span>
    </div>
  );

  // Code synced from another device before the run, and what the agent changed sent back after it
  const workspaceRow = (ev: Record<string, unknown>) => {
    const source = str(ev.source) || tl.wsSourceDevice;
    const files = Array.isArray(ev.files) ? (ev.files as Array<{ path?: string; status?: string }>).filter((f) => f && f.path) : [];
    const error = str(ev.error) || null;
    const patch = str(ev.patch_path);
    const fileList = files.length > 0 && (
      <div style={{ ...mono, fontSize: 11.5, color: "var(--aurora-fg3)", margin: "0 0 2px 21px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {files.slice(0, 6).map((f) => f.path).join(", ")}
        {files.length > 6 && `  ${fmt(tl.wsMoreFiles, { n: files.length - 6 })}`}
      </div>
    );
    // The agent's commits and its push, done from the device the code is on
    const commits = Array.isArray(ev.commits) ? (ev.commits as Array<{ sha?: string; subject?: string }>).filter((c) => c && c.sha) : [];
    const push = ev.push && typeof ev.push === "object" ? (ev.push as Record<string, unknown>) : null;
    const commitsError = str(ev.commits_error) || null;
    const commitRows = (
      <>
        {commits.length > 0 &&
          plain(
            "code",
            ev.committed === "branch"
              ? fmt(tl.wsCommitted, { source, n: commits.length, branch: str(ev.commit_branch) || "HEAD" })
              : fmt(tl.wsCommitsKept, { source, n: commits.length, branch: str(ev.commit_branch) }),
            commits
              .slice(0, 3)
              .map((c) => `${str(c.sha).slice(0, 8)} ${str(c.subject)}`)
              .join(" · "),
            ev.committed === "branch" ? "var(--aurora-success)" : "var(--aurora-warn)",
          )}
        {commitsError && plain("code", tl.wsCommitsNot, commitsError, "var(--aurora-warn)")}
        {push &&
          (push.status === "pushed"
            ? plain(
                "arrow_up",
                fmt(tl.wsPushed, { source, remote: str(push.remote) || "origin", branch: str(push.branch) }),
                Number(push.rebased) > 0 ? fmt(tl.wsPushRebased, { n: Number(push.rebased) }) : null,
                "var(--aurora-success)",
              )
            : plain("arrow_up", tl.wsPushFailed, str(push.detail) || str(push.status), push.status === "skipped" ? "var(--aurora-warn)" : "var(--aurora-danger)"))}
      </>
    );
    const body = workspaceStatus(ev, source, files, error, patch, fileList);
    return (
      <>
        {body}
        {commitRows}
      </>
    );
  };

  const workspaceStatus = (
    ev: Record<string, unknown>,
    source: string,
    files: Array<{ path?: string; status?: string }>,
    error: string | null,
    patch: string,
    fileList: ReactNode,
  ) => {
    switch (ev.status) {
      case "syncing":
        return plain("refresh", fmt(tl.wsSyncing, { source }), str(ev.path) || null, "var(--aurora-accent)");
      case "synced": {
        const bytes = Number(ev.bytes) || 0;
        const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : bytes > 0 ? `${Math.max(1, Math.round(bytes / 1024))}KB` : "";
        // Straight from the source over a direct channel (all of it, or the part before it broke off)
        const direct = Number(ev.direct_bytes) > 0 ? (Number(ev.direct_bytes) >= bytes ? tl.wsDirect : tl.wsPartlyDirect) : "";
        const note = [str(ev.branch), size, Number(ev.seconds) > 0 ? `${ev.seconds}s` : "", direct].filter(Boolean).join(" · ");
        const left = Array.isArray(ev.left_behind) ? (ev.left_behind as Array<{ path?: unknown; size?: unknown }>) : [];
        if (!left.length) return plain("refresh", fmt(tl.wsSynced, { source }), note || null, "var(--aurora-success)");
        const files = left.map((f) => `${str(f.path)}（${Math.max(1, Math.round((Number(f.size) || 0) / 1048576))}MB）`).join("、");
        return (
          <>
            {plain("refresh", fmt(tl.wsSynced, { source }), note || null, "var(--aurora-success)")}
            {plain("box", fmt(tl.wsLeftBehind, { source, files }), null, "var(--aurora-warn)")}
          </>
        );
      }
      case "applied":
        return (
          <>
            {plain("check", fmt(tl.wsApplied, { source, n: files.length }), null, "var(--aurora-success)")}
            {fileList}
          </>
        );
      case "conflict":
        return (
          <>
            {plain("layers", fmt(tl.wsConflict, { source, branch: str(ev.branch) }), error, "var(--aurora-warn)")}
            {fileList}
          </>
        );
      case "saved":
        return (
          <>
            {plain("file_text", fmt(tl.wsSaved, { source }), patch || error, "var(--aurora-warn)")}
            {fileList}
          </>
        );
      case "pending":
        return plain("clock", fmt(tl.wsPending, { source }), error, "var(--aurora-warn)");
      case "unchanged":
        return plain("check", tl.wsUnchanged, null);
      case "failed":
        return plain("close", fmt(tl.wsFailed, { source }), error, "var(--aurora-danger)");
      default:
        return null;
    }
  };

  const renderToolRow = (ev: TaskEvent & Record<string, unknown>, fallbackKey: string) => {
    const id = str(ev.id) || fallbackKey;
    const output = str(ev.output);
    const open = openTool === id && !!output;
    const status = str(ev.status);
    const rawName = str(ev.name);
    const rawDetail = str(ev.detail);

    // Parse tool name and detail if rawName or rawDetail contains "ToolName: detail"
    let toolName = rawName;
    let detail = rawDetail;
    if (rawName && rawName.includes(":") && (!rawDetail || rawDetail === rawName)) {
      const colonIdx = rawName.indexOf(":");
      if (colonIdx > 0 && colonIdx < 30) {
        toolName = rawName.slice(0, colonIdx).trim();
        detail = rawName.slice(colonIdx + 1).trim();
      }
    } else if (rawDetail && rawName && rawDetail.startsWith(`${rawName}:`)) {
      detail = rawDetail.slice(rawName.length + 1).trim();
    }

    const label = taskToolLabel(toolName || undefined, locale);
    const showDetail = Boolean(detail && detail !== label && detail !== toolName);
    const kind = taskToolKind(toolName || rawName || undefined);
    const files = showDetail && (kind === "read" || kind === "edit" || kind === "write") ? stepFiles(detail) : [];

    return (
      <div key={id} style={{ minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
        <button
          type="button"
          // Not `disabled`: a disabled button swallows clicks on the file names inside it.
          aria-disabled={!output || undefined}
          onClick={() => {
            if (!output) return;
            onUserInteractRef.current?.();
            setOpenTool(open ? null : id);
          }}
          style={{
            display: "flex",
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
            alignItems: "center",
            gap: 8,
            padding: "4px 0",
            background: "none",
            border: 0,
            cursor: output ? "pointer" : "default",
            textAlign: "left",
            overflow: "hidden",
          }}
        >
          <Icon name={KIND_ICON[kind]} size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
          <span
            style={{
              fontSize: 12.5,
              color: "var(--aurora-fg2)",
              flexShrink: 0,
              maxWidth: showDetail ? "36%" : "calc(100% - 46px)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {label}
          </span>
          {files.length > 0 && (
            <span
              data-full-path={files.map((f) => f.path).join("\n")}
              style={{ ...mono, flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {files.map((f, n) => {
                const openable = !!inspector && isLocalFilePath(f.path) && detectMediaType(f.path) !== "unknown";
                const openFile = () => inspector?.openMediaByUrl(f.path, f.name, null, device);
                return (
                  <span key={`${f.path}:${n}`}>
                    {n > 0 && <span style={{ color: "var(--aurora-fg4)" }}>{", "}</span>}
                    <span
                      role={openable ? "link" : undefined}
                      tabIndex={openable ? 0 : undefined}
                      onClick={
                        openable
                          ? (clickEv) => {
                              clickEv.stopPropagation();
                              openFile();
                            }
                          : undefined
                      }
                      onKeyDown={
                        openable
                          ? (keyEv) => {
                              if (keyEv.key !== "Enter" && keyEv.key !== " ") return;
                              keyEv.preventDefault();
                              keyEv.stopPropagation();
                              openFile();
                            }
                          : undefined
                      }
                      style={{
                        color: openable ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                        fontWeight: 600,
                        cursor: openable ? "pointer" : undefined,
                        textDecoration: openable ? "underline" : undefined,
                        textDecorationColor: openable ? "color-mix(in srgb, var(--aurora-accent) 40%, transparent)" : undefined,
                        textUnderlineOffset: 2,
                      }}
                    >
                      {f.name}
                    </span>
                    {f.range && <span style={{ color: "var(--aurora-fg3)" }}>{`:${f.range}`}</span>}
                    {f.dir && files.length === 1 && <span style={{ color: "var(--aurora-fg4)" }}>{`  ${f.dir}`}</span>}
                  </span>
                );
              })}
            </span>
          )}
          {showDetail && files.length === 0 && (
            <span
              style={{
                ...mono,
                flex: 1,
                minWidth: 0,
                color: "var(--aurora-fg1)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {detail}
            </span>
          )}
          <span style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", marginLeft: "auto", paddingLeft: 4 }}>
            {status === "failed" ? (
              <Icon name="close" size={13} style={{ color: "var(--aurora-danger)" }} />
            ) : status === "background" ? (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 10.5,
                  fontWeight: 600,
                  padding: "1px 6px",
                  borderRadius: 9999,
                  background: "var(--aurora-warn-soft)",
                  border: "1px solid color-mix(in srgb, var(--aurora-warn) 34%, transparent)",
                  color: "var(--aurora-warn)",
                  whiteSpace: "nowrap",
                  lineHeight: 1.4,
                }}
              >
                <span
                  className={running ? "animate-pulse" : undefined}
                  style={{
                    width: 5,
                    height: 5,
                    borderRadius: "50%",
                    background: "var(--aurora-warn)",
                    flexShrink: 0,
                  }}
                />
                {isZh ? "后台运行中" : "Background"}
              </span>
            ) : status === "running" ? (
              <RunningDotsIndicator active={running} />
            ) : (
              <Icon name="check" size={13} style={{ color: "var(--aurora-success)" }} />
            )}
          </span>
        </button>
        {open && (
          <pre
            style={{
              ...mono,
              fontSize: 11.5,
              margin: "4px 0 4px 21px",
              padding: 8,
              borderRadius: 6,
              background: "var(--aurora-surface-solid)",
              color: "var(--aurora-fg2)",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxWidth: "calc(100% - 21px)",
              overflowX: "auto",
            }}
          >
            {output}
          </pre>
        )}
      </div>
    );
  };

  const row = (e: CollapsedTimelineItem, i: number) => {
    if (e.kind === "reconnect_summary") {
      const detail = formatReconnectDetail(e.latestMessage);
      const retryUnit = e.count === 1 ? "retry" : "retries";
      if (e.recovered) {
        const label = isZh
          ? `网络短暂波动，已自动重连恢复（共重试 ${e.count} 次）`
          : `Brief network hiccup, reconnected automatically (${e.count} ${retryUnit})`;
        return (
          <div
            key={`reconnect:${i}`}
            data-testid="reconnect-summary"
            data-reconnect-state="recovered"
            data-reconnect-count={e.count}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "5px 8px",
              margin: "3px 0",
              borderRadius: 8,
              background: "var(--aurora-success-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-success) 26%, transparent)",
              fontSize: 12,
              lineHeight: 1.45,
              minWidth: 0,
              maxWidth: "100%",
              overflow: "hidden",
            }}
          >
            <Icon name="check" size={13} style={{ color: "var(--aurora-success)", flexShrink: 0 }} />
            <span style={{ color: "var(--aurora-success)", fontWeight: 500, minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
              {label}
            </span>
          </div>
        );
      }

      const active = running;
      const label = active
        ? isZh
          ? `网络波动，正在自动重连（已重试 ${e.count} 次）`
          : `Network hiccup, reconnecting automatically (${e.count} ${retryUnit})`
        : isZh
          ? `网络波动，自动重连未恢复（共重试 ${e.count} 次）`
          : `Network hiccup, reconnect did not recover (${e.count} ${retryUnit})`;
      return (
        <div
          key={`reconnect:${i}`}
          data-testid="reconnect-summary"
          data-reconnect-state={active ? "retrying" : "unrecovered"}
          data-reconnect-count={e.count}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "5px 8px",
            margin: "3px 0",
            borderRadius: 8,
            background: "var(--aurora-warn-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
            fontSize: 12,
            lineHeight: 1.45,
            minWidth: 0,
            maxWidth: "100%",
            overflow: "hidden",
            flexWrap: "wrap",
          }}
        >
          <Icon
            name={active ? "refresh" : "clock"}
            size={13}
            className={active ? "animate-spin" : undefined}
            style={{ color: "var(--aurora-warn)", flexShrink: 0 }}
          />
          <span style={{ color: "var(--aurora-warn)", fontWeight: 500, minWidth: 0, overflowWrap: "anywhere" }}>
            {label}
          </span>
          {detail && (
            <span style={{ ...mono, fontSize: 11.5, color: "var(--aurora-fg3)", minWidth: 0, overflowWrap: "anywhere" }}>
              {detail}
            </span>
          )}
        </div>
      );
    }

    const ev = e as TaskEvent & Record<string, unknown>;
    switch (e.kind) {
      case "tool":
        return renderToolRow(ev, String(i));
      case "subagent": {
        const subId = str(ev.id) || `sub_${i}`;
        const children = subagentChildren.get(subId) ?? [];
        const status = str(ev.status) || "running";
        const output = str(ev.output);
        const agentType = str(ev.agent_type) || "subagent";
        const typeLabel =
          agentType === "swarm"
            ? "Swarm"
            : agentType === "team"
              ? "团队"
              : agentType === "workflow"
                ? "工作流"
                : "子智能体";
        const titleText = str(ev.name) || str(ev.role) || subId.slice(0, 12);
        const roleText = str(ev.role);
        const detail = str(ev.detail);
        const lastChild = children.at(-1);
        const lastAt = lastChild?.at || ev.at;
        const updated = lastAt && Number.isFinite(Date.parse(lastAt))
          ? new Date(lastAt).toLocaleTimeString(locale, { hour12: false }) : "";
        const latestTool = lastChild?.kind === "tool" && lastChild.name ? taskToolLabel(lastChild.name, locale) : "";
        const hasBody = children.length > 0 || Boolean(output);
        const isExpanded = expandedSubagents[subId] ?? (status === "running" && hasBody);
        const toggle = () => {
          if (!hasBody) return;
          onUserInteractRef.current?.();
          setExpandedSubagents((prev) => ({ ...prev, [subId]: !isExpanded }));
        };

        return (
          <div
            key={`subagent:${subId}`}
            style={{
              margin: "5px 0",
              padding: "6px 8px",
              borderRadius: 8,
              border: `1px solid ${status === "running" ? "color-mix(in srgb, var(--aurora-accent) 36%, var(--aurora-border))" : "var(--aurora-border)"}`,
              background: "color-mix(in srgb, var(--aurora-surface-solid) 65%, transparent)",
              minWidth: 0,
              maxWidth: "100%",
              overflow: "hidden",
            }}
          >
            <button
              type="button"
              aria-expanded={hasBody ? isExpanded : undefined}
              aria-disabled={!hasBody || undefined}
              onClick={toggle}
              style={{
                display: "flex",
                width: "100%",
                maxWidth: "100%",
                minWidth: 0,
                alignItems: "center",
                gap: 6,
                padding: 0,
                background: "none",
                border: 0,
                cursor: hasBody ? "pointer" : "default",
                textAlign: "left",
                overflow: "hidden",
              }}
            >
              {hasBody ? (
                <Icon
                  name={isExpanded ? "chevron_down" : "chevron_right"}
                  size={12}
                  style={{ color: "var(--aurora-fg3)", flexShrink: 0 }}
                />
              ) : (
                <Icon name="layers" size={12} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
              )}
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  padding: "1px 5px",
                  borderRadius: 4,
                  background: "var(--aurora-accent-soft)",
                  color: "var(--aurora-accent)",
                  flexShrink: 0,
                  lineHeight: 1.4,
                }}
              >
                {typeLabel}
              </span>
              <span
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  flexShrink: 0,
                  maxWidth: detail ? "38%" : "calc(100% - 120px)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {titleText}
              </span>
              {roleText && roleText !== titleText && !detail && (
                <span
                  style={{
                    fontSize: 11.5,
                    color: "var(--aurora-fg3)",
                    flex: 1,
                    minWidth: 0,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {roleText}
                </span>
              )}
              {detail && (
                <span
                  style={{
                    ...mono,
                    fontSize: 11.5,
                    flex: 1,
                    minWidth: 0,
                    color: "var(--aurora-fg3)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {detail}
                </span>
              )}
              {children.length > 0 && (
                <span
                  style={{
                    fontSize: 11,
                    color: "var(--aurora-fg3)",
                    flexShrink: 0,
                    marginLeft: detail ? 4 : "auto",
                    whiteSpace: "nowrap",
                  }}
                >
                  {isZh ? `${children.length} 步` : `${children.length} steps`}
                </span>
              )}
              <span
                style={{
                  flexShrink: 0,
                  display: "inline-flex",
                  alignItems: "center",
                  marginLeft: children.length > 0 ? 4 : "auto",
                  paddingLeft: 2,
                }}
              >
                {status === "failed" ? (
                  <Icon name="close" size={13} style={{ color: "var(--aurora-danger)" }} />
                ) : status === "running" ? (
                  <RunningDotsIndicator active={running} />
                ) : (
                  <Icon name="check" size={13} style={{ color: "var(--aurora-success)" }} />
                )}
              </span>
            </button>
            {running && status === "running" && (
              <div style={{ fontSize: 12, lineHeight: 1.6, color: "var(--aurora-accent)", overflowWrap: "anywhere" }}>
                {isZh ? "子任务执行中" : "Subtask running"}
                {latestTool && ` · ${latestTool}`}
                {updated && <time suppressHydrationWarning dateTime={lastAt}> · {isZh ? "最近更新" : "Updated"} {updated}</time>}
              </div>
            )}
            {isExpanded && hasBody && (
              <div
                style={{
                  marginTop: 6,
                  marginLeft: 6,
                  paddingLeft: 10,
                  borderLeft: "2px solid color-mix(in srgb, var(--aurora-accent) 30%, transparent)",
                  minWidth: 0,
                  maxWidth: "calc(100% - 6px)",
                  overflow: "hidden",
                }}
              >
                {children.map((child, ci) =>
                  renderToolRow(child as TaskEvent & Record<string, unknown>, `${subId}_${ci}`),
                )}
                {output && (
                  <pre
                    style={{
                      ...mono,
                      fontSize: 11.5,
                      margin: children.length > 0 ? "6px 0 2px" : "2px 0",
                      padding: 8,
                      borderRadius: 6,
                      background: "var(--aurora-surface-mute)",
                      color: "var(--aurora-fg2)",
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      maxWidth: "100%",
                      overflowX: "auto",
                    }}
                  >
                    {output}
                  </pre>
                )}
              </div>
            )}
          </div>
        );
      }
      case "steer":
        return (
          <div key={i}>
            {plain("message", fmt(tl.youAdded, { text: str(ev.text) }), steerNote(str(ev.status) || undefined, locale), ev.status === "sent" ? "var(--aurora-accent)" : "var(--aurora-warn)")}
          </div>
        );
      case "worktree":
        if (ev.status === "created") return <div key={i}>{plain("layers", fmt(tl.onBranch, { branch: str(ev.branch) }), null)}</div>;
        if (ev.status === "removed") return <div key={i}>{plain("layers", tl.branchRemoved, null)}</div>;
        if (ev.status === "skipped") return <div key={i}>{plain("layers", tl.noBranch, str(ev.reason) || null, "var(--aurora-warn)")}</div>;
        return null;
      case "checkpoint": {
        if (ev.status !== "created") return null;
        const cpFiles = Array.isArray(ev.files)
          ? (ev.files as Array<{ path?: string; status?: string; additions?: number; deletions?: number }>).filter((f) => f && f.path)
          : [];
        const fileCount = Number(ev.files_changed) || cpFiles.length;
        const ins = Number(ev.insertions) || 0;
        const del = Number(ev.deletions) || 0;
        const branch = str(ev.branch) || "HEAD";
        const repoRoot = str(ev.repo_root);
        const beforeRef = str(ev.before_ref);
        const afterRef = str(ev.after_ref);
        const cpId = str(ev.id);
        return (
          <div
            key={cpId || i}
            style={{
              marginTop: 6,
              padding: "8px 10px",
              borderRadius: 8,
              background: "var(--aurora-surface-solid)",
              border: "1px solid var(--aurora-border)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                <Icon name="code" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                  {isZh ? "本轮代码检查点" : "Turn Checkpoint"}
                </span>
                <span
                  style={{
                    ...mono,
                    fontSize: 11,
                    padding: "1px 6px",
                    borderRadius: 999,
                    background: "var(--aurora-chip)",
                    color: "var(--aurora-fg2)",
                  }}
                >
                  {branch}
                </span>
                <span style={{ ...mono, fontSize: 11.5, color: "var(--aurora-fg3)" }}>
                  {isZh ? `${fileCount} 个文件` : `${fileCount} files`}
                </span>
                {ins > 0 && <span style={{ ...mono, fontSize: 11.5, color: "var(--aurora-success)", fontWeight: 600 }}>+{ins}</span>}
                {del > 0 && <span style={{ ...mono, fontSize: 11.5, color: "var(--aurora-danger)", fontWeight: 600 }}>-{del}</span>}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={() =>
                    dispatchOpenGitDiff({
                      repoRoot,
                      baseRef: beforeRef,
                      targetRef: afterRef,
                      checkpointId: cpId,
                      branch,
                      mode: "diff",
                    })
                  }
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "3px 8px",
                    borderRadius: 7,
                    border: "1px solid color-mix(in srgb, var(--aurora-accent) 32%, transparent)",
                    background: "var(--aurora-accent-soft)",
                    color: "var(--aurora-accent)",
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <Icon name="code" size={11} />
                  <span>{isZh ? "查看 Diff" : "View Diff"}</span>
                </button>
                {beforeRef && (
                  <button
                    type="button"
                    onClick={() =>
                      dispatchOpenGitDiff({
                        repoRoot,
                        baseRef: beforeRef,
                        targetRef: afterRef,
                        checkpointId: cpId,
                        branch,
                        mode: "restore",
                      })
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "3px 8px",
                      borderRadius: 7,
                      border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)",
                      background: "var(--aurora-warn-soft)",
                      color: "var(--aurora-warn)",
                      fontSize: 11.5,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <Icon name="refresh" size={11} />
                    <span>{isZh ? "回滚此回合" : "Revert Turn"}</span>
                  </button>
                )}
              </div>
            </div>
            {cpFiles.length > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                {cpFiles.slice(0, 4).map((f) => (
                  <span
                    key={f.path}
                    style={{
                      ...mono,
                      fontSize: 11,
                      padding: "1px 6px",
                      borderRadius: 6,
                      background: "var(--aurora-surface-mute)",
                      border: "1px solid var(--aurora-border)",
                      color: "var(--aurora-fg2)",
                      maxWidth: "100%",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {f.path}
                  </span>
                ))}
                {cpFiles.length > 4 && (
                  <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                    {isZh ? `等 ${cpFiles.length} 个文件` : `+${cpFiles.length - 4} more`}
                  </span>
                )}
              </div>
            )}
          </div>
        );
      }
      case "workspace":
        return <div key={i}>{workspaceRow(ev)}</div>;
      case "error":
        return <div key={i}>{plain("close", str(ev.message) || tl.error, null, "var(--aurora-danger)")}</div>;
      case "compact": {
        const pre = Number(ev.pre_tokens);
        const text = pre > 0 ? fmt(tl.compacted, { n: formatTokenCount(pre, locale) }) : tl.compactedPlain;
        return <div key={i}>{plain("sparkles", text, null, "var(--aurora-success)")}</div>;
      }
      case "source_exec": {
        // Shown once it's over; the running one only while nothing came back yet
        const later = visible.slice(i + 1).some((e) => e.kind === "source_exec" && (e as { command?: string }).command === ev.command && e.status !== "running");
        if (ev.status === "running" && later) return null;
        const where = fmt(tl.onSource, { source: str(ev.source) || tl.sourceDevice });
        // A commit made there (memento-source commit): its id instead of the exit code
        const sha = str(ev.commit).slice(0, 8);
        const note = ev.status === "failed" ? str(ev.error) : ev.status === "done" ? [sha || `exit ${Number(ev.exit_code)}`, Number(ev.seconds) > 0 ? `${ev.seconds}s` : ""].filter(Boolean).join(" · ") : tl.running;
        const color = ev.status === "failed" || (ev.status === "done" && Number(ev.exit_code) !== 0) ? "var(--aurora-warn)" : undefined;
        return <div key={i}>{plain("terminal", `${where}: ${str(ev.command)}`, note || null, color)}</div>;
      }
      case "session_sync": {
        const bytes = Number(ev.bytes);
        const size = bytes > 0 ? (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`) : "";
        // Came straight from that device (WebRTC), all of it or part
        const direct = Number(ev.direct_bytes) > 0 ? ` · ${tl.wsDirect}` : "";
        return <div key={i}>{plain("clock", ev.status === "fetched" ? fmt(tl.sessionFetched, { n: size + direct }) : tl.sessionCurrent, null)}</div>;
      }
      case "question":
        return (
          <QuestionPrompt
            key={str(ev.id) || i}
            questionEvent={ev as QuestionPromptProps["questionEvent"]}
            taskId={taskId}
            disabled={!running}
          />
        );
      default:
        return null;
    }
  };

  const merge = kept ? `git merge ${str(kept.branch)}` : "";

  if (rows.length === 0 && !kept && !hasUsageSummary) {
    return null;
  }

  return (
    <div
      style={{
        marginBottom: 10,
        padding: "10px 12px",
        borderRadius: 10,
        background: "var(--aurora-surface-mute)",
        border: "1px solid var(--aurora-border)",
        minWidth: 0,
        maxWidth: "100%",
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg2)", flexShrink: 0 }}>{tl.title}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--aurora-fg3)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{taskRunSummary(events, locale)}</span>
        {rows.length > COLLAPSED && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onUserInteractRef.current?.();
              setShowAll((v) => !v);
            }}
            style={{ background: "none", border: 0, cursor: "pointer", fontSize: 12, color: "var(--aurora-accent)", flexShrink: 0 }}
          >
            {showAll ? tl.recentOnly : fmt(tl.showAll, { n: rows.length })}
          </button>
        )}
      </div>
      {hidden > 0 && <div style={{ fontSize: 11.5, color: "var(--aurora-fg4)", marginTop: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{fmt(tl.hiddenBefore, { n: hidden })}</div>}
      {visible.length > 0 && (
        <div style={{ marginTop: 4, minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>{visible.map(row)}</div>
      )}
      {kept && (
        <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 8, background: "var(--aurora-accent-soft)" }}>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--aurora-fg1)" }}>
            {fmt(Number(kept.commits) > 0 ? tl.keptCommits : tl.keptUncommitted, {
              branch: str(kept.branch),
              files: Number(kept.file_count) || 0,
              commits: Number(kept.commits) || 0,
            })}
          </div>
          <div style={{ ...mono, fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 2, overflowWrap: "anywhere" }}>{fmt(tl.dir, { path: str(kept.path) })}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
            <span style={{ flex: 1, fontSize: 12, color: "var(--aurora-fg2)" }}>{fmt(tl.mergeHint, { cmd: merge })}</span>
            <button
              type="button"
              aria-label={tl.copyMerge}
              onClick={() => {
                navigator.clipboard?.writeText(merge).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
              style={{ background: "none", border: 0, cursor: "pointer", color: "var(--aurora-accent)", display: "flex" }}
            >
              <Icon name={copied ? "check" : "copy"} size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}, areTaskTimelinePropsEqual);

export default TaskTimeline;

