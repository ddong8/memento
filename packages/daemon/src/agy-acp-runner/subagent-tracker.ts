// Nested subagent lifecycle and child transcript tailing for Memento's Antigravity ACP runner.
import { subagentMessage, childFinalStep, type ChildStatus } from "../agy-subagent.js";
import { join } from "node:path";

import {
  acpToolDetail,
  cleanToolOutput,
  clip,
  isObj,
  JsonlTailer,
  str,
  unwrapTranscriptArgs,
  type Json,
} from "./helpers.js";

export interface SubagentMeta {
  name?: string;
  role?: string;
  detail?: string;
  logPath?: string;
}

export interface SubagentTrack {
  id: string;
  name: string;
  role?: string;
  detail?: string;
  tailer: JsonlTailer;
  stepTools: Map<number, string>;
  pendingTools: string[];
  stepSeq: number;
  reply?: string;
  finalStep?: ChildStatus;
}

export interface SubagentTrackerDeps {
  cliBrainRoot: string;
  emit: (event: Json) => void;
  onSnapshotChange?: () => void;
  onActivity?: () => void;
  parentId?: () => string;
  onDeferredEnd?: () => void;
  onRegistered?: () => void;
}

/**
 * Tracks active Antigravity subagents, enriches fallback ID-only labels when `invoke_subagent`
 * metadata arrives after transcript discovery, tails each subagent's `transcript.jsonl` into
 * nested tool events, and closes/cleans up finished or killed subagents.
 */
export class SubagentTracker {
  readonly activeSubagents = new Map<string, SubagentTrack>();
  readonly pendingSubagentMeta: Array<{ name?: string; role?: string; detail?: string }> = [];

  constructor(private readonly deps: SubagentTrackerDeps) {}

  get size(): number {
    return this.activeSubagents.size;
  }

  has(subCid: string): boolean {
    return this.activeSubagents.has(subCid);
  }

  queuePendingMeta(meta: { name?: string; role?: string; detail?: string }): void {
    this.pendingSubagentMeta.push(meta);
  }

  registerFromTranscript(subCid: string, logPath?: string): void {
    if (subCid === this.deps.parentId?.()) return;
    const queuedMeta = !this.activeSubagents.has(subCid) ? this.pendingSubagentMeta.shift() : undefined;
    this.registerSubagent(subCid, { ...queuedMeta, logPath });
  }

  registerSubagent(subCid: string, meta: SubagentMeta): void {
    if (subCid === this.deps.parentId?.()) return;
    const existing = this.activeSubagents.get(subCid);
    if (existing) {
      // Enrich fallback ID-only name when handleToolUpdate arrives after pollParentTranscript
      const fallbackPrefix = `子智能体 ${subCid.slice(0, 8)}`;
      const betterName = meta.name || meta.role;
      if (betterName && existing.name === fallbackPrefix) {
        existing.name = clip(betterName, 80);
        if (meta.role) existing.role = clip(meta.role, 60);
        if (meta.detail) existing.detail = clip(meta.detail, 200);
        this.deps.emit({
          kind: "subagent",
          id: existing.id,
          name: existing.name,
          ...(existing.role ? { role: existing.role } : {}),
          agent_type: "subagent",
          ...(existing.detail ? { detail: existing.detail } : {}),
          status: "running",
        });
        this.deps.onSnapshotChange?.();
      }
      return;
    }
    const logPath =
      meta.logPath || join(this.deps.cliBrainRoot, subCid, ".system_generated", "logs", "transcript.jsonl");
    const name = clip(meta.name || meta.role || `子智能体 ${subCid.slice(0, 8)}`, 80);
    const sub: SubagentTrack = {
      id: subCid,
      name,
      role: meta.role ? clip(meta.role, 60) : undefined,
      detail: meta.detail ? clip(meta.detail, 200) : undefined,
      tailer: new JsonlTailer(logPath, false),
      stepTools: new Map(),
      pendingTools: [],
      stepSeq: 0,
    };
    this.activeSubagents.set(subCid, sub);
    this.deps.onRegistered?.();
    this.deps.emit({
      kind: "subagent",
      id: sub.id,
      name: sub.name,
      ...(sub.role ? { role: sub.role } : {}),
      agent_type: "subagent",
      ...(sub.detail ? { detail: sub.detail } : {}),
      status: "running",
    });
    this.deps.onSnapshotChange?.();
  }

  closeSubagent(subCid: string, status: "done" | "failed", output?: string): void {
    const sub = this.activeSubagents.get(subCid);
    if (!sub) return;
    for (const tid of sub.pendingTools) {
      this.deps.emit({
        kind: "tool",
        id: tid,
        status: status === "failed" ? "failed" : "done",
        subagent_id: sub.id,
        subagent_name: sub.name,
      });
    }
    sub.pendingTools.length = 0;
    this.activeSubagents.delete(subCid);
    this.deps.emit({
      kind: "subagent",
      id: sub.id,
      status,
      ...(output ? { output: cleanToolOutput(output) } : {}),
    });
    this.deps.onSnapshotChange?.();
  }

  killAll(): void {
    for (const sid of [...this.activeSubagents.keys()]) {
      this.closeSubagent(sid, "done");
    }
  }

  killByIds(ids: readonly unknown[]): void {
    for (const rawSid of ids) {
      this.closeSubagent(str(rawSid), "done");
    }
  }

  completeFromSystemMessage(content: string): number {
    const message = subagentMessage(content);
    if (!message) return 0;
    const sub = this.activeSubagents.get(message.sender);
    if (!sub) return 0;
    const status = message.status ?? sub.finalStep;
    if (!status) {
      sub.reply = content;
      return 0;
    }
    this.closeSubagent(sub.id, status, content);
    return 1;
  }

  pollSubagents(): boolean {
    let activity = false;
    for (const sub of this.activeSubagents.values()) {
      const steps = sub.tailer.poll();
      for (const step of steps) {
        activity = true;
        sub.finalStep = childFinalStep(step);
        const stype = str(step.type).toUpperCase();
        const sstatus = str(step.status).toUpperCase();
        const scontent = str(step.content);
        const stepIdx = typeof step.step_index === "number" ? step.step_index : -1;

        if (str(step.source).toUpperCase() === "MODEL" && stype === "PLANNER_RESPONSE") {
          const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
          for (const rawCall of calls) {
            if (!isObj(rawCall)) continue;
            const name = str(rawCall.name) || "tool";
            const tcArgs = unwrapTranscriptArgs(rawCall.args);
            const tid = `agy_sub_${sub.id.slice(0, 8)}_${++sub.stepSeq}`;
            sub.pendingTools.push(tid);
            this.deps.emit({
              kind: "tool",
              id: tid,
              name,
              detail: acpToolDetail(name, tcArgs),
              status: "running",
              subagent_id: sub.id,
              subagent_name: sub.name,
            });
          }
        } else if (stype === "GENERIC" && (sstatus === "DONE" || sstatus === "ERROR" || sstatus === "FAILED")) {
          let tid = stepIdx >= 0 ? sub.stepTools.get(stepIdx) : undefined;
          if (!tid && sub.pendingTools.length > 0) {
            tid = sub.pendingTools.shift();
            if (tid && stepIdx >= 0) sub.stepTools.set(stepIdx, tid);
          }
          if (tid) {
            this.deps.emit({
              kind: "tool",
              id: tid,
              status: sstatus === "ERROR" || sstatus === "FAILED" ? "failed" : "done",
              ...(scontent.trim() ? { output: cleanToolOutput(scontent) } : {}),
              subagent_id: sub.id,
              subagent_name: sub.name,
            });
          }
        }
      }
      if (sub.reply && sub.finalStep) {
        this.closeSubagent(sub.id, sub.finalStep, sub.reply);
        this.deps.onDeferredEnd?.();
      }
    }
    if (activity) this.deps.onActivity?.();
    return activity;
  }

  activeSnapshots(): Array<{ id: string; description: string }> {
    const tasks: Array<{ id: string; description: string }> = [];
    for (const sub of this.activeSubagents.values()) {
      tasks.push({ id: sub.id, description: `子智能体 · ${sub.name}` });
    }
    return tasks;
  }

  summaryNames(): string[] {
    const names: string[] = [];
    for (const sub of this.activeSubagents.values()) {
      names.push(sub.name || sub.id.slice(0, 8));
    }
    return names;
  }
}
