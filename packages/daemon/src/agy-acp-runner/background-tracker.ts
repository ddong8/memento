// Open tool and background task lifecycle tracking for Memento's Antigravity ACP runner.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  AGY_SERVER_RESTART_NOTICE,
  backgroundEnd,
  extractSystemMessageSender,
  matchesTimerCondition,
  normalizeTimerCondition,
  sameBackgroundTask,
} from "../agy-background.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import {
  cleanToolOutput,

  isAsyncToolName,
  isFailedToolOutput,
  parseBackgroundStart,
  timerSeconds,
  type Json,
} from "./helpers.js";

export interface OpenTool {
  id: string;
  name: string;
  detail: string;
  isDaemon: boolean;
  timerCondition?: string;
  backgrounded: boolean;
  taskId?: string;
  startedAt: number;
}

export interface ActiveBgTask {
  shortId: string;
  description: string;
  toolCallId?: string;
  isDaemon?: boolean;
  timerDue?: number;
  timerCondition?: string;
}

export interface BackgroundTrackerDeps {
  cliBrainRoot: string;
  timerWakeGraceMs: number;
  emit: (event: Json) => void;
  onSnapshotChange: () => void;
  onLeaveWakeup: () => void;
  onActivity: () => void;
}

/**
 * Tracks in-progress ACP tool calls, async background task bindings, timer deadlines,
 * and background task log growth.
 */
export class BackgroundTaskTracker {
  readonly inProgressTools = new Map<string, OpenTool>();
  readonly emittedTools = new Set<string>();
  readonly completedTools = new Set<string>();
  readonly activeBgTasks = new Map<string, ActiveBgTask>();
  readonly taskLogSizes = new Map<string, number>();
  private readonly pendingTimerConditions: Array<string | undefined> = [];

  constructor(private readonly deps: BackgroundTrackerDeps) {}

  resetPendingTimerConditions(): void {
    this.pendingTimerConditions.length = 0;
  }

  queueTimerCondition(raw: unknown): void {
    this.pendingTimerConditions.push(normalizeTimerCondition(raw));
  }

  hasPendingTimer(now = Date.now()): boolean {
    for (const bg of this.activeBgTasks.values()) {
      if (!bg.isDaemon && bg.timerDue !== undefined && now < bg.timerDue + this.deps.timerWakeGraceMs) {
        return true;
      }
    }
    return false;
  }

  hasOpenNonDaemon(): boolean {
    for (const bg of this.activeBgTasks.values()) {
      if (!bg.isDaemon) return true;
    }
    for (const tool of this.inProgressTools.values()) {
      if (!tool.isDaemon) return true;
    }
    return false;
  }

  hasAnyDaemonRunning(): boolean {
    for (const bg of this.activeBgTasks.values()) if (bg.isDaemon) return true;
    for (const tool of this.inProgressTools.values()) if (tool.isDaemon) return true;
    return false;
  }

  activeSnapshots(): Array<{ id: string; description?: string }> {
    const tasks: Array<{ id: string; description?: string }> = [];
    for (const [, bg] of this.activeBgTasks) {
      if (bg.isDaemon) continue;
      tasks.push({ id: bg.shortId, description: bg.description || `后台任务 ${bg.shortId}` });
    }
    for (const tool of this.inProgressTools.values()) {
      if (tool.isDaemon || !tool.backgrounded || tool.taskId) continue;
      tasks.push({ id: tool.id, description: tool.detail || tool.name });
    }
    return tasks;
  }

  summaryNames(subagentNames: readonly string[]): string {
    const names: string[] = [];
    for (const bg of this.activeBgTasks.values()) names.push(bg.shortId);
    for (const subName of subagentNames) names.push(subName);
    for (const tool of this.inProgressTools.values()) if (!tool.taskId) names.push(tool.detail || tool.name);
    return names.join(", ") || "background";
  }

  removeByTarget(target: string): boolean {
    if (!target) return false;

    let removed = false;
    for (const [fullId, bg] of [...this.activeBgTasks]) {
      if (sameBackgroundTask(fullId, target)) {
        this.activeBgTasks.delete(fullId);
        if (bg.toolCallId) {
          const open = this.inProgressTools.get(bg.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg.toolCallId);
            this.completedTools.add(bg.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "done",
              output: "后台任务已终止。",
            });
          }
        }
        removed = true;
      }
    }
    if (removed) this.deps.onSnapshotChange();
    return removed;
  }

  promoteOpenToolsToBackground(): boolean {
    let changed = false;
    for (const tool of this.inProgressTools.values()) {
      if (tool.backgrounded) continue;
      if (!isAsyncToolName(tool.name)) continue;
      tool.backgrounded = true;
      changed = true;
      this.deps.emit({
        kind: "tool",
        id: tool.id,
        name: tool.name,
        detail: tool.detail,
        status: "background",
        output: tool.isDaemon
          ? "已作为后台常驻进程启动（IsDaemon）。"
          : "已转入后台持续运行，完成后将自动通知智能体继续。",
      });
    }
    if (changed) {
      this.deps.onLeaveWakeup();
      this.deps.onSnapshotChange();
    }
    return changed;
  }

  attachBackgroundTask(
    bg: { fullId: string; shortId: string; description?: string },
    content: string,
    createdAt: number,
    explicitTool?: OpenTool,
  ): void {
    if (this.activeBgTasks.has(bg.fullId)) return;
    let matchedTool = explicitTool;
    if (!matchedTool) {
      for (const t of this.inProgressTools.values()) {
        if (!t.taskId && isAsyncToolName(t.name)) {
          matchedTool = t;
          break;
        }
      }
    }
    const secs = timerSeconds(content);
    const due = secs !== undefined ? (Number.isFinite(createdAt) ? createdAt : Date.now()) + secs * 1000 : undefined;
    const isTimer = Boolean(bg.description && /^Timer:/i.test(bg.description)) || secs !== undefined;
    const pendingCond = isTimer ? this.pendingTimerConditions.shift() : undefined;
    const timerCondition = matchedTool?.timerCondition ?? pendingCond;
    this.activeBgTasks.set(bg.fullId, {
      shortId: bg.shortId,
      description: bg.description || matchedTool?.detail || bg.shortId,
      toolCallId: matchedTool?.id,
      isDaemon: matchedTool?.isDaemon,
      timerDue: due,
      ...(timerCondition ? { timerCondition } : {}),
    });
    if (matchedTool) {
      matchedTool.backgrounded = true;
      matchedTool.taskId = bg.fullId;
      this.deps.emit({
        kind: "tool",
        id: matchedTool.id,
        name: matchedTool.name,
        detail: matchedTool.detail,
        status: "background",
        output: matchedTool.isDaemon
          ? `已作为后台常驻进程启动（${bg.shortId}）。\n${cleanToolOutput(content)}`
          : `已转入后台持续运行（${bg.shortId}），完成后将自动通知智能体继续。\n${cleanToolOutput(content)}`,
      });
    }
    if (!matchedTool?.isDaemon) this.deps.onLeaveWakeup();
    this.deps.onActivity();
    this.deps.onSnapshotChange();
  }

  /**
   * Records a non-terminal tool update. Returns `false` if the tool is already backgrounded
   * so the caller preserves its background state without reverting to `"running"`.
   */
  trackRunningTool(toolCallId: string, name: string, detail: string, isDaemon: boolean, timerCondition?: string): boolean {
    const existing = this.inProgressTools.get(toolCallId);
    if (existing?.backgrounded) return false;
    if (!existing) {
      this.inProgressTools.set(toolCallId, {
        id: toolCallId,
        name,
        detail,
        isDaemon,
        ...(timerCondition ? { timerCondition } : {}),
        backgrounded: false,
        startedAt: Date.now(),
      });
    } else if (timerCondition && !existing.timerCondition) {
      existing.timerCondition = timerCondition;
    }
    if (!this.emittedTools.has(toolCallId)) {
      this.emittedTools.add(toolCallId);
      this.deps.emit({ kind: "tool", id: toolCallId, name, detail, status: "running" });
    }
    return true;
  }

  /**
   * Guard for async tools that report `status="completed"` immediately upon returning a
   * background task ID (without an end marker): keeps them tracked as live background tasks.
   */
  tryAttachImmediateBgLaunch(
    toolCallId: string,
    name: string,
    detail: string,
    isDaemon: boolean,
    rawText: string,
    timerCondition?: string,
  ): boolean {
    let open = this.inProgressTools.get(toolCallId);
    const effectiveName = open?.name || name;
    if (!isAsyncToolName(effectiveName)) return false;
    const bgStart = parseBackgroundStart(rawText);
    if (!bgStart) return false;
    if (!open) {
      open = {
        id: toolCallId,
        name: effectiveName,
        detail,
        isDaemon,
        ...(timerCondition ? { timerCondition } : {}),
        backgrounded: false,
        startedAt: Date.now(),
      };
      this.inProgressTools.set(toolCallId, open);
    } else if (timerCondition && !open.timerCondition) {
      open.timerCondition = timerCondition;
    }
    this.attachBackgroundTask(bgStart, rawText, Date.now(), open);
    return true;
  }

  completeTool(
    toolCallId: string,
    name: string,
    detail: string,
    status: string,
    rawText: string,
  ): { wasBackgrounded: boolean; wasDaemon: boolean; removedNonDaemonBg: boolean } {
    const prev = this.inProgressTools.get(toolCallId);
    const wasBackgrounded = Boolean(prev?.backgrounded);
    const wasDaemon = Boolean(prev?.isDaemon);
    let removedNonDaemonBg = false;
    this.inProgressTools.delete(toolCallId);
    this.completedTools.add(toolCallId);

    for (const [fullId, bg] of [...this.activeBgTasks]) {
      if (bg.toolCallId === toolCallId) {
        if (!bg.isDaemon) removedNonDaemonBg = true;
        this.activeBgTasks.delete(fullId);
      }
    }

    const cleanedOutput = rawText ? cleanToolOutput(rawText) : "";
    const finalStatus = status === "completed" && !isFailedToolOutput(rawText) ? "done" : "failed";

    this.deps.emit({
      kind: "tool",
      id: toolCallId,
      name: prev?.name || name,
      detail: prev?.detail || detail,
      status: finalStatus,
      ...(cleanedOutput ? { output: cleanedOutput } : {}),
    });

    return { wasBackgrounded, wasDaemon, removedNonDaemonBg };
  }

  completeFromSystemMessage(
    content: string,
    msgIsCancel: boolean,
    system = true,
  ): { asyncFinished: boolean; endedCount: number; cancelledCount: number; serverRestart?: boolean } {
    let asyncFinished = false;
    let endedCount = 0;
    let cancelledCount = 0;
    const sender = system ? extractSystemMessageSender(content) : undefined;
    if (system && sender?.toLowerCase() === "system" && AGY_SERVER_RESTART_NOTICE.test(content)) {
      let changed = false;
      for (const [fullId, bg] of [...this.activeBgTasks]) {
        this.activeBgTasks.delete(fullId);
        changed = true;
        if (!bg.isDaemon) {
          asyncFinished = true;
          endedCount++;
          cancelledCount++;
        }
        if (bg.toolCallId) {
          const open = this.inProgressTools.get(bg.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg.toolCallId);
            this.completedTools.add(bg.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "failed",
              output: cleanToolOutput(content),
            });
          }
        }
      }
      for (const [tid, open] of [...this.inProgressTools]) {
        if (!open.backgrounded) continue;
        this.inProgressTools.delete(tid);
        this.completedTools.add(tid);
        changed = true;
        if (!open.isDaemon) {
          asyncFinished = true;
          endedCount++;
          cancelledCount++;
        }
        this.deps.emit({
          kind: "tool",
          id: open.id,
          name: open.name,
          detail: open.detail,
          status: "failed",
          output: cleanToolOutput(content),
        });
      }
      this.pendingTimerConditions.length = 0;
      if (changed) this.deps.onSnapshotChange();
      return { asyncFinished, endedCount, cancelledCount, serverRestart: true };
    }
    for (const [fullId, bg] of [...this.activeBgTasks]) {
      const result = backgroundEnd(content, fullId, system);
      if (result) {
        this.activeBgTasks.delete(fullId);
        if (!bg.isDaemon) {
          asyncFinished = true;
          endedCount++;
          if (msgIsCancel) cancelledCount++;
        }
        if (bg.toolCallId) {
          const open = this.inProgressTools.get(bg.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg.toolCallId);
            this.completedTools.add(bg.toolCallId);
            const failed = result === "failed" || isFailedToolOutput(content);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: failed ? "failed" : "done",
              output: cleanToolOutput(content),
            });
          }
        }
        this.deps.onSnapshotChange();
      }
    }
    if (system && sender && sender.toLowerCase() !== "system") {
      let timerCancelled = false;
      for (const [fullId, bg] of [...this.activeBgTasks]) {
        if (!matchesTimerCondition(bg.timerCondition, sender, fullId)) continue;
        this.activeBgTasks.delete(fullId);
        timerCancelled = true;
        if (bg.toolCallId) {
          const open = this.inProgressTools.get(bg.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg.toolCallId);
            this.completedTools.add(bg.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "done",
              output: "定时器因收到匹配消息已提前取消。",
            });
          }
        }
      }
      if (timerCancelled) this.deps.onSnapshotChange();
    }
    return { asyncFinished, endedCount, cancelledCount };
  }

  pollLogs(sessionId: string): void {
    if (!sessionId || this.activeBgTasks.size === 0) return;
    const tasksDir = join(this.deps.cliBrainRoot, sessionId, ".system_generated", "tasks");
    if (!existsSync(tasksDir)) return;
    for (const bg of this.activeBgTasks.values()) {
      const p = join(tasksDir, `${bg.shortId}.log`);
      try {
        const sz = statSync(p).size;
        const prev = this.taskLogSizes.get(bg.shortId);
        if (prev !== undefined && sz > prev) {
          this.deps.onActivity();
        }
        this.taskLogSizes.set(bg.shortId, sz);
      } catch (err) {
        logDaemonDiagIfUnexpected("agy-acp.bgTracker.statLog", err, { shortId: bg.shortId });
      }
    }
  }
}
