// Unified Attention Center aggregation & cross-device dismissal persistence.
// Aggregates 4 user-scoped actionable categories:
//   1) waiting_input (active running/still_running tasks awaiting question answer or tool approval)
//   2) interrupted_task (failed tasks within 24h not superseded by a newer succeeded/running task on the same conversation)
//   3) pr_attention (active pr_watches with unread attention, CI failure, or merge conflict)
//   4) plan_attention (agent_plans in paused/failed/waiting_approval within 7 days)
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import {
  agentPlans,
  askConversations,
  attentionDismissals,
  deviceTasks,
  machines,
  prWatches,
} from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, normalizeUuid } from "../http";
import { pgMs, pgToIso } from "../pytime";

export type AttentionKind = "waiting_input" | "interrupted_task" | "pr_attention" | "plan_attention";
export type AttentionSeverity = "urgent" | "warn" | "info";

export interface AttentionItem {
  key: string;
  kind: AttentionKind;
  severity: AttentionSeverity;
  title: string;
  summary: string;
  device_name: string | null;
  conversation_id: string | null;
  task_id: string | null;
  pr_url: string | null;
  href: string;
  created_at: string;
  updated_at: string;
}

export interface AttentionFeedResponse {
  items: AttentionItem[];
  counts: {
    total: number;
    waiting_input: number;
    interrupted_task: number;
    pr_attention: number;
    plan_attention: number;
  };
}

export interface AttentionTaskInput {
  id: string;
  deviceId?: string | null;
  machineId?: string | null;
  action?: string | null;
  payload?: unknown;
  status: string;
  error?: string | null;
  events?: unknown;
  createdAt?: string | null;
  dispatchedAt?: string | null;
  finishedAt?: string | null;
}

export interface AttentionRecoveryTaskInput {
  id: string;
  status: string;
  payload?: unknown;
  createdAt?: string | null;
  finishedAt?: string | null;
}

export interface AttentionPrWatchInput {
  id: string;
  deviceId?: string | null;
  repo?: string | null;
  prNumber: number;
  prUrl?: string | null;
  prTitle?: string | null;
  headSha?: string | null;
  conversationId?: string | null;
  status: string;
  lastCheckState?: string | null;
  lastCheckSummary?: string | null;
  lastNotifiedMergeable?: string | null;
  hasUnreadAttention?: boolean | null;
  attentionKind?: string | null;
  attentionSummary?: string | null;
  lastCheckedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AttentionPlanInput {
  id: string;
  title?: string | null;
  goal?: string | null;
  status: string;
  sourceDeviceId?: string | null;
  planNote?: string | null;
  summary?: string | null;
  error?: string | null;
  finishedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface AttentionDismissalInput {
  itemKey: string;
  dismissedAt: string | Date;
}

export interface AttentionMachineInput {
  id: string;
  name: string;
  collectorTokenHash?: string | null;
}

export interface AttentionConversationInput {
  id: string;
  title: string;
}

export interface AssembleAttentionInput {
  activeTasks?: readonly AttentionTaskInput[];
  failedTasks?: readonly AttentionTaskInput[];
  recoveryTasks?: readonly AttentionRecoveryTaskInput[];
  prWatches?: readonly AttentionPrWatchInput[];
  plans?: readonly AttentionPlanInput[];
  dismissals?: readonly AttentionDismissalInput[];
  machines?: readonly AttentionMachineInput[];
  conversations?: readonly AttentionConversationInput[];
  nowMs?: number;
}

export const ATTENTION_KEY_MAX_LEN = 200;
export const MAX_ATTENTION_ITEMS = 50;

const ACTIVE_TASK_LIMIT = 30;
const FAILED_TASK_LIMIT = 40;
const PR_WATCH_LIMIT = 30;
const PLAN_ATTENTION_LIMIT = 15;
const DISMISSAL_FETCH_LIMIT = 500;
const INTERRUPTED_WINDOW_MS = 24 * 3600_000;
const PLAN_WINDOW_MS = 7 * 86400_000;

const WAITING_TASK_STATUSES = ["running", "still_running"] as const;
const RECOVERY_TASK_STATUSES = ["succeeded", "running", "still_running"] as const;
const PLAN_ATTENTION_STATUSES = ["paused", "failed", "waiting_approval"] as const;

const WAITING_TASK_STATUS_SET = new Set<string>(WAITING_TASK_STATUSES);
const RECOVERY_TASK_STATUS_SET = new Set<string>(RECOVERY_TASK_STATUSES);
const PLAN_ATTENTION_STATUS_SET = new Set<string>(PLAN_ATTENTION_STATUSES);
const URGENT_PR_ATTENTION_KINDS = new Set<string>(["merge_conflict", "ci_failure"]);

const SEVERITY_RANK: Record<AttentionSeverity, number> = {
  urgent: 0,
  warn: 1,
  info: 2,
};

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function normalizeTimestampIso(value: unknown, fallbackIso: string): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString().replace("Z", "+00:00");
    }
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().replace("Z", "+00:00");
  }
  if (typeof value === "string" && value.trim()) {
    const iso = pgToIso(value);
    if (iso && pgMs(iso) !== null) return iso;
  }
  return fallbackIso;
}

function extractConversationId(payload: unknown): string | null {
  const rec = asRecord(payload);
  const raw = nonEmptyString(rec.conversation_id);
  return raw || null;
}

function extractTaskPromptSummary(payload: unknown): string {
  const rec = asRecord(payload);
  let text = nonEmptyString(rec.user_question) || nonEmptyString(rec.prompt) || nonEmptyString(rec.command);
  const marker = "【当前用户指令】\n";
  const markerIdx = text.indexOf(marker);
  if (markerIdx >= 0) {
    text = text.slice(markerIdx + marker.length).trim();
  }
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine ? clipText(firstLine, 120) : "";
}

function hasTruthyAnswer(answer: unknown): boolean {
  if (answer === null || answer === undefined || answer === false) return false;
  if (typeof answer === "string") return answer.trim().length > 0;
  if (Array.isArray(answer)) return answer.length > 0;
  return true;
}

function buildMachineNameLookup(list: readonly AttentionMachineInput[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!list) return map;
  for (const m of list) {
    const name = nonEmptyString(m.name);
    if (!name) continue;
    if (m.id) map.set(m.id, name);
    if (m.collectorTokenHash) map.set(m.collectorTokenHash, name);
    map.set(name, name);
  }
  return map;
}

function resolveDeviceName(
  lookup: Map<string, string>,
  opts: { machineId?: string | null; deviceId?: string | null; payload?: unknown },
): string | null {
  if (opts.machineId) {
    const byMachine = lookup.get(opts.machineId);
    if (byMachine) return byMachine;
  }
  const devId = nonEmptyString(opts.deviceId);
  if (devId) {
    const byDev = lookup.get(devId);
    if (byDev) return byDev;
  }
  const payloadName = nonEmptyString(asRecord(opts.payload).device_name);
  if (payloadName) return payloadName;
  return devId || null;
}

function buildConversationTitleLookup(list: readonly AttentionConversationInput[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!list) return map;
  for (const conv of list) {
    const title = nonEmptyString(conv.title);
    if (!conv.id || !title) continue;
    map.set(conv.id, title);
    const norm = normalizeUuid(conv.id);
    if (norm) map.set(norm, title);
  }
  return map;
}

function lookupConversationTitle(map: Map<string, string>, convId: string | null): string {
  if (!convId) return "";
  const direct = map.get(convId);
  if (direct) return direct;
  const norm = normalizeUuid(convId);
  return norm ? (map.get(norm) ?? "") : "";
}

function taskHref(taskId: string, convId: string | null): string {
  return convId ? `/ask?conv=${encodeURIComponent(convId)}` : `/tasks/${taskId}`;
}

function boundedKey(raw: string): string {
  return raw.length <= ATTENTION_KEY_MAX_LEN ? raw : raw.slice(0, ATTENTION_KEY_MAX_LEN);
}

interface PendingWaitEntry {
  kind: "question" | "tool";
  keySuffix: string;
  event: Record<string, unknown>;
}

function extractWaitingEntries(events: unknown): PendingWaitEntry[] {
  if (!Array.isArray(events) || events.length === 0) return [];

  // Preserve chronological order while letting later events with the same id resolve earlier waiting prompts.
  const latestByKey = new Map<string, { kind: "question" | "tool"; keySuffix: string; event: Record<string, unknown>; active: boolean }>();
  const unkeyed: PendingWaitEntry[] = [];

  for (let idx = 0; idx < events.length; idx++) {
    const raw = events[idx];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ev = raw as Record<string, unknown>;

    if (ev.kind === "question") {
      const qid = nonEmptyString(ev.id) || nonEmptyString(ev.question_id);
      const status = nonEmptyString(ev.status);
      const isWaiting = (status === "waiting" || !status) && !hasTruthyAnswer(ev.answer);
      if (qid) {
        const mapKey = `q:${qid}`;
        const prev = latestByKey.get(mapKey);
        const merged = prev ? { ...prev.event, ...ev } : ev;
        latestByKey.set(mapKey, { kind: "question", keySuffix: qid, event: merged, active: isWaiting });
      } else if (isWaiting) {
        unkeyed.push({ kind: "question", keySuffix: String(idx), event: ev });
      }
    } else if (ev.kind === "tool") {
      const tid = nonEmptyString(ev.id) || nonEmptyString(ev.tool_use_id) || nonEmptyString(ev.call_id);
      const status = nonEmptyString(ev.status);
      const isWaitingApproval = status === "waiting_approval";
      if (tid) {
        const mapKey = `t:${tid}`;
        const prev = latestByKey.get(mapKey);
        const merged = prev ? { ...prev.event, ...ev } : ev;
        latestByKey.set(mapKey, { kind: "tool", keySuffix: tid, event: merged, active: isWaitingApproval });
      } else if (isWaitingApproval) {
        unkeyed.push({ kind: "tool", keySuffix: String(idx), event: ev });
      }
    }
  }

  const out: PendingWaitEntry[] = [];
  for (const entry of latestByKey.values()) {
    if (entry.active) {
      out.push({ kind: entry.kind, keySuffix: entry.keySuffix, event: entry.event });
    }
  }
  out.push(...unkeyed);
  return out;
}

function buildWaitingInputItems(
  activeTasks: readonly AttentionTaskInput[],
  machineLookup: Map<string, string>,
  convTitleLookup: Map<string, string>,
  fallbackIso: string,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const task of activeTasks) {
    if (!WAITING_TASK_STATUS_SET.has(task.status)) continue;
    const pending = extractWaitingEntries(task.events);
    if (pending.length === 0) continue;

    const convId = extractConversationId(task.payload);
    const convTitle = lookupConversationTitle(convTitleLookup, convId);
    const taskPrompt = extractTaskPromptSummary(task.payload);
    const deviceName = resolveDeviceName(machineLookup, {
      machineId: task.machineId,
      deviceId: task.deviceId,
      payload: task.payload,
    });
    const baseCreatedIso = normalizeTimestampIso(task.createdAt, fallbackIso);
    const baseUpdatedIso = normalizeTimestampIso(task.dispatchedAt || task.createdAt, baseCreatedIso);

    for (const entry of pending) {
      const ev = entry.event;
      const evCreated = normalizeTimestampIso(ev.created_at ?? ev.at ?? ev.ts, baseCreatedIso);
      const evUpdated = normalizeTimestampIso(ev.updated_at ?? ev.at ?? ev.ts, baseUpdatedIso);
      const key = boundedKey(`wait:${task.id}:${entry.keySuffix}`);

      if (entry.kind === "tool") {
        const toolName =
          nonEmptyString(ev.name) ||
          nonEmptyString(ev.tool) ||
          nonEmptyString(ev.tool_name) ||
          "工具操作";
        const detail =
          nonEmptyString(ev.summary) ||
          nonEmptyString(ev.command) ||
          nonEmptyString(ev.description) ||
          nonEmptyString(ev.question) ||
          (typeof ev.input === "string" ? ev.input.trim() : "");
        const title = `等待批准 · ${clipText(toolName, 48)}`;
        const summary = clipText(
          detail || (convTitle ? `会话「${convTitle}」请求执行 ${toolName}` : `请求执行 ${toolName}`),
          180,
        );
        items.push({
          key,
          kind: "waiting_input",
          severity: "urgent",
          title,
          summary,
          device_name: deviceName,
          conversation_id: convId,
          task_id: task.id,
          pr_url: null,
          href: taskHref(task.id, convId),
          created_at: evCreated,
          updated_at: evUpdated,
        });
      } else {
        const questionText =
          nonEmptyString(ev.question) ||
          nonEmptyString(ev.text) ||
          nonEmptyString(ev.prompt) ||
          nonEmptyString(ev.message) ||
          taskPrompt;
        const isApproval = Boolean(ev.approval);
        const title = isApproval
          ? convTitle
            ? `等待确认 · ${clipText(convTitle, 48)}`
            : "需要你批准操作"
          : convTitle
            ? `等待回复 · ${clipText(convTitle, 48)}`
            : "智能体正在等你回复";
        const summary = clipText(questionText || "请打开会话回复智能体提问", 180);
        items.push({
          key,
          kind: "waiting_input",
          severity: "urgent",
          title,
          summary,
          device_name: deviceName,
          conversation_id: convId,
          task_id: task.id,
          pr_url: null,
          href: taskHref(task.id, convId),
          created_at: evCreated,
          updated_at: evUpdated,
        });
      }
    }
  }
  return items;
}

function buildInterruptedTaskItems(
  failedTasks: readonly AttentionTaskInput[],
  recoveryCandidates: readonly AttentionRecoveryTaskInput[],
  machineLookup: Map<string, string>,
  convTitleLookup: Map<string, string>,
  fallbackIso: string,
): AttentionItem[] {
  const latestRecoveryByConv = new Map<string, number>();
  for (const t of recoveryCandidates) {
    if (!RECOVERY_TASK_STATUS_SET.has(t.status)) continue;
    const convId = extractConversationId(t.payload);
    if (!convId) continue;
    const ts = Math.max(pgMs(t.createdAt) ?? 0, pgMs(t.finishedAt) ?? 0);
    const prev = latestRecoveryByConv.get(convId);
    if (prev === undefined || ts > prev) {
      latestRecoveryByConv.set(convId, ts);
    }
  }

  const items: AttentionItem[] = [];
  for (const task of failedTasks) {
    if (task.status !== "failed") continue;
    const convId = extractConversationId(task.payload);
    const failedTs = pgMs(task.finishedAt) ?? pgMs(task.createdAt) ?? 0;
    if (convId) {
      const latestRecoveryTs = latestRecoveryByConv.get(convId);
      if (latestRecoveryTs !== undefined && latestRecoveryTs > failedTs) {
        continue;
      }
    }

    const convTitle = lookupConversationTitle(convTitleLookup, convId);
    const taskPrompt = extractTaskPromptSummary(task.payload);
    const deviceName = resolveDeviceName(machineLookup, {
      machineId: task.machineId,
      deviceId: task.deviceId,
      payload: task.payload,
    });
    const createdIso = normalizeTimestampIso(task.createdAt, fallbackIso);
    const updatedIso = normalizeTimestampIso(task.finishedAt || task.createdAt, createdIso);
    const errText = nonEmptyString(task.error);

    const title = convTitle
      ? `任务中断 · ${clipText(convTitle, 48)}`
      : taskPrompt
        ? `任务中断 · ${clipText(taskPrompt, 48)}`
        : "设备任务执行中断";
    const summary = clipText(errText || taskPrompt || "任务未能完成，可打开会话重试", 180);

    items.push({
      key: boundedKey(`interrupted:${task.id}`),
      kind: "interrupted_task",
      severity: "warn",
      title,
      summary,
      device_name: deviceName,
      conversation_id: convId,
      task_id: task.id,
      pr_url: null,
      href: taskHref(task.id, convId),
      created_at: createdIso,
      updated_at: updatedIso,
    });
  }
  return items;
}

function buildPrAttentionItems(
  watches: readonly AttentionPrWatchInput[],
  machineLookup: Map<string, string>,
  fallbackIso: string,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const watch of watches) {
    if (watch.status !== "watching") continue;
    const hasUnread = Boolean(watch.hasUnreadAttention);
    const checkState = nonEmptyString(watch.lastCheckState);
    const mergeable = nonEmptyString(watch.lastNotifiedMergeable);
    if (!hasUnread && checkState !== "failure" && mergeable !== "CONFLICTING") {
      continue;
    }

    const attentionKind = nonEmptyString(watch.attentionKind);
    const isUrgent =
      URGENT_PR_ATTENTION_KINDS.has(attentionKind) ||
      checkState === "failure" ||
      mergeable === "CONFLICTING";
    const severity: AttentionSeverity = isUrgent ? "urgent" : "warn";
    const headSha = nonEmptyString(watch.headSha) || "head";
    const reasonTag = attentionKind || checkState || "attention";
    const key = boundedKey(`pr:${watch.id}:${headSha}:${reasonTag}`);

    const repo = nonEmptyString(watch.repo);
    const prLabel = repo ? `${repo}#${watch.prNumber}` : `PR #${watch.prNumber}`;
    const prTitle = nonEmptyString(watch.prTitle);
    const title = prTitle ? `${prLabel} · ${clipText(prTitle, 64)}` : prLabel;

    const rawSummary =
      nonEmptyString(watch.attentionSummary) ||
      nonEmptyString(watch.lastCheckSummary) ||
      (attentionKind === "merge_conflict" || mergeable === "CONFLICTING"
        ? "存在合并冲突，需要处理"
        : attentionKind === "ci_failure" || checkState === "failure"
          ? "CI 检查失败，需要排查"
          : "PR 有新的待处理动态");

    const convId = nonEmptyString(watch.conversationId) || null;
    const prUrl = nonEmptyString(watch.prUrl) || null;
    const href = convId ? `/ask?conv=${encodeURIComponent(convId)}` : prUrl || "/ask";
    const createdIso = normalizeTimestampIso(watch.createdAt, fallbackIso);
    const updatedIso = normalizeTimestampIso(watch.updatedAt || watch.lastCheckedAt || watch.createdAt, createdIso);

    items.push({
      key,
      kind: "pr_attention",
      severity,
      title,
      summary: clipText(rawSummary, 180),
      device_name: resolveDeviceName(machineLookup, { deviceId: watch.deviceId }),
      conversation_id: convId,
      task_id: null,
      pr_url: prUrl,
      href,
      created_at: createdIso,
      updated_at: updatedIso,
    });
  }
  return items;
}

function buildPlanAttentionItems(
  plans: readonly AttentionPlanInput[],
  machineLookup: Map<string, string>,
  fallbackIso: string,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const plan of plans) {
    if (!PLAN_ATTENTION_STATUS_SET.has(plan.status)) continue;

    const severity: AttentionSeverity = plan.status === "paused" ? "info" : "warn";
    const key = boundedKey(`plan:${plan.id}:${plan.status}`);
    const planTitle = nonEmptyString(plan.title);
    const goalText = nonEmptyString(plan.goal);
    const title = planTitle ? clipText(planTitle, 72) : goalText ? clipText(goalText, 64) : "协作计划需要关注";

    const fallbackSummary =
      plan.status === "failed"
        ? "协作计划执行失败，请查看失败步骤"
        : plan.status === "waiting_approval"
          ? "协作计划等待审批确认"
          : "协作计划已暂停，等待继续";
    const summary = clipText(
      nonEmptyString(plan.error) || nonEmptyString(plan.summary) || nonEmptyString(plan.planNote) || fallbackSummary,
      180,
    );

    const createdIso = normalizeTimestampIso(plan.createdAt, fallbackIso);
    const updatedIso = normalizeTimestampIso(plan.updatedAt || plan.finishedAt || plan.createdAt, createdIso);

    items.push({
      key,
      kind: "plan_attention",
      severity,
      title,
      summary,
      device_name: resolveDeviceName(machineLookup, { deviceId: plan.sourceDeviceId }),
      conversation_id: null,
      task_id: null,
      pr_url: null,
      href: `/plans/${plan.id}`,
      created_at: createdIso,
      updated_at: updatedIso,
    });
  }
  return items;
}

function compareAttentionItems(a: AttentionItem, b: AttentionItem): number {
  const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (sevDiff !== 0) return sevDiff;
  const updDiff = (pgMs(b.updated_at) ?? 0) - (pgMs(a.updated_at) ?? 0);
  if (updDiff !== 0) return updDiff;
  const creDiff = (pgMs(b.created_at) ?? 0) - (pgMs(a.created_at) ?? 0);
  if (creDiff !== 0) return creDiff;
  return a.key.localeCompare(b.key);
}

/**
 * Pure aggregation helper combining all 4 attention sources, applying cross-device
 * dismissal timestamps (`dismissedAt >= updated_at`), deduplicating by `key`, sorting
 * by severity (`urgent` -> `warn` -> `info`) then `updated_at` descending, capping at 50,
 * and computing exact per-category counts.
 */
export function assembleAttentionFeed(input: AssembleAttentionInput): AttentionFeedResponse {
  const fallbackIso = new Date(input.nowMs ?? Date.now()).toISOString().replace("Z", "+00:00");
  const machineLookup = buildMachineNameLookup(input.machines);
  const convTitleLookup = buildConversationTitleLookup(input.conversations);

  const activeTasks = input.activeTasks ?? [];
  const failedTasks = input.failedTasks ?? [];
  const recoveryCandidates: AttentionRecoveryTaskInput[] = [
    ...(input.recoveryTasks ?? []),
    ...activeTasks,
  ];

  const rawItems: AttentionItem[] = [
    ...buildWaitingInputItems(activeTasks, machineLookup, convTitleLookup, fallbackIso),
    ...buildInterruptedTaskItems(failedTasks, recoveryCandidates, machineLookup, convTitleLookup, fallbackIso),
    ...buildPrAttentionItems(input.prWatches ?? [], machineLookup, fallbackIso),
    ...buildPlanAttentionItems(input.plans ?? [], machineLookup, fallbackIso),
  ];

  // Deduplicate by stable key, keeping highest-severity (then newest updated_at) entry.
  const deduped = new Map<string, AttentionItem>();
  for (const item of rawItems) {
    const existing = deduped.get(item.key);
    if (!existing || compareAttentionItems(item, existing) < 0) {
      deduped.set(item.key, item);
    }
  }

  // Filter out items dismissed at or after their latest updated_at.
  const dismissedMsByKey = new Map<string, number>();
  for (const d of input.dismissals ?? []) {
    const k = nonEmptyString(d.itemKey);
    const ms = pgMs(d.dismissedAt);
    if (!k || ms === null) continue;
    const prev = dismissedMsByKey.get(k);
    if (prev === undefined || ms > prev) {
      dismissedMsByKey.set(k, ms);
    }
  }

  const visible: AttentionItem[] = [];
  for (const item of deduped.values()) {
    const dismissedMs = dismissedMsByKey.get(item.key);
    if (dismissedMs !== undefined) {
      const updatedMs = pgMs(item.updated_at) ?? 0;
      if (dismissedMs >= updatedMs) continue;
    }
    visible.push(item);
  }

  visible.sort(compareAttentionItems);
  const items = visible.slice(0, MAX_ATTENTION_ITEMS);

  const counts = {
    total: items.length,
    waiting_input: 0,
    interrupted_task: 0,
    pr_attention: 0,
    plan_attention: 0,
  };
  for (const item of items) {
    counts[item.kind] += 1;
  }

  return { items, counts };
}

export function sanitizeAttentionKey(rawKey: string): string {
  const clean = rawKey.replace(/\0/g, "").trim();
  if (!clean || clean.length > ATTENTION_KEY_MAX_LEN) {
    throw new HttpError(400, `Attention key must be 1..${ATTENTION_KEY_MAX_LEN} characters`);
  }
  return clean;
}

async function safeQuery<T>(tag: string, run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    const res = await run();
    return res ?? fallback;
  } catch (err) {
    logServerDiagIfUnexpected(`attention.${tag}`, err);
    return fallback;
  }
}

/**
 * Fetches and aggregates the current user's actionable Attention Center feed.
 * Every single DB query is strictly isolated to `userId` and degrades gracefully on error.
 */
export async function getUserAttentionFeed(db: Db, userId: string): Promise<AttentionFeedResponse> {
  const nowMs = Date.now();
  const since24h = new Date(nowMs - INTERRUPTED_WINDOW_MS).toISOString();
  const since7d = new Date(nowMs - PLAN_WINDOW_MS).toISOString();

  const [activeTasks, failedTasks, watches, plans, dismissals, userMachines] = await Promise.all([
    safeQuery(
      "active_tasks",
      () =>
        db
          .select({
            id: deviceTasks.id,
            deviceId: deviceTasks.deviceId,
            machineId: deviceTasks.machineId,
            action: deviceTasks.action,
            payload: deviceTasks.payload,
            status: deviceTasks.status,
            events: deviceTasks.events,
            createdAt: deviceTasks.createdAt,
            dispatchedAt: deviceTasks.dispatchedAt,
            finishedAt: deviceTasks.finishedAt,
          })
          .from(deviceTasks)
          .where(
            and(
              eq(deviceTasks.userId, userId),
              inArray(deviceTasks.status, [...WAITING_TASK_STATUSES]),
            ),
          )
          .orderBy(desc(deviceTasks.createdAt))
          .limit(ACTIVE_TASK_LIMIT),
      [],
    ),
    safeQuery(
      "failed_tasks",
      () =>
        db
          .select({
            id: deviceTasks.id,
            deviceId: deviceTasks.deviceId,
            machineId: deviceTasks.machineId,
            action: deviceTasks.action,
            payload: deviceTasks.payload,
            status: deviceTasks.status,
            error: deviceTasks.error,
            createdAt: deviceTasks.createdAt,
            dispatchedAt: deviceTasks.dispatchedAt,
            finishedAt: deviceTasks.finishedAt,
          })
          .from(deviceTasks)
          .where(
            and(
              eq(deviceTasks.userId, userId),
              eq(deviceTasks.status, "failed"),
              gte(deviceTasks.createdAt, since24h),
            ),
          )
          .orderBy(desc(deviceTasks.createdAt))
          .limit(FAILED_TASK_LIMIT),
      [],
    ),
    safeQuery(
      "pr_watches",
      () =>
        db
          .select({
            id: prWatches.id,
            deviceId: prWatches.deviceId,
            repo: prWatches.repo,
            prNumber: prWatches.prNumber,
            prUrl: prWatches.prUrl,
            prTitle: prWatches.prTitle,
            headSha: prWatches.headSha,
            conversationId: prWatches.conversationId,
            status: prWatches.status,
            lastCheckState: prWatches.lastCheckState,
            lastCheckSummary: prWatches.lastCheckSummary,
            lastNotifiedMergeable: prWatches.lastNotifiedMergeable,
            hasUnreadAttention: prWatches.hasUnreadAttention,
            attentionKind: prWatches.attentionKind,
            attentionSummary: prWatches.attentionSummary,
            lastCheckedAt: prWatches.lastCheckedAt,
            createdAt: prWatches.createdAt,
            updatedAt: prWatches.updatedAt,
          })
          .from(prWatches)
          .where(
            and(
              eq(prWatches.userId, userId),
              eq(prWatches.status, "watching"),
              or(
                eq(prWatches.hasUnreadAttention, true),
                eq(prWatches.lastCheckState, "failure"),
                eq(prWatches.lastNotifiedMergeable, "CONFLICTING"),
              ),
            ),
          )
          .orderBy(desc(prWatches.updatedAt))
          .limit(PR_WATCH_LIMIT),
      [],
    ),
    safeQuery(
      "plans",
      () =>
        db
          .select({
            id: agentPlans.id,
            title: agentPlans.title,
            goal: agentPlans.goal,
            status: agentPlans.status,
            sourceDeviceId: agentPlans.sourceDeviceId,
            planNote: agentPlans.planNote,
            summary: agentPlans.summary,
            error: agentPlans.error,
            finishedAt: agentPlans.finishedAt,
            createdAt: agentPlans.createdAt,
            updatedAt: agentPlans.updatedAt,
          })
          .from(agentPlans)
          .where(
            and(
              eq(agentPlans.userId, userId),
              inArray(agentPlans.status, [...PLAN_ATTENTION_STATUSES]),
              gte(agentPlans.updatedAt, since7d),
            ),
          )
          .orderBy(desc(agentPlans.updatedAt))
          .limit(PLAN_ATTENTION_LIMIT),
      [],
    ),
    safeQuery(
      "dismissals",
      () =>
        db
          .select({
            itemKey: attentionDismissals.itemKey,
            dismissedAt: attentionDismissals.dismissedAt,
          })
          .from(attentionDismissals)
          .where(eq(attentionDismissals.userId, userId))
          .orderBy(desc(attentionDismissals.dismissedAt))
          .limit(DISMISSAL_FETCH_LIMIT),
      [],
    ),
    safeQuery(
      "machines",
      () =>
        db
          .select({
            id: machines.id,
            name: machines.name,
            collectorTokenHash: machines.collectorTokenHash,
          })
          .from(machines)
          .where(eq(machines.userId, userId)),
      [],
    ),
  ]);

  const failedConvIds = [
    ...new Set(
      failedTasks
        .map((t) => extractConversationId(t.payload))
        .filter((cid): cid is string => Boolean(cid)),
    ),
  ];

  const allTaskConvUuids = [
    ...new Set(
      [...activeTasks, ...failedTasks]
        .map((t) => normalizeUuid(extractConversationId(t.payload)))
        .filter((cid): cid is string => Boolean(cid)),
    ),
  ];

  const [recoveryTasks, conversations] = await Promise.all([
    failedConvIds.length > 0
      ? safeQuery(
          "recovery_tasks",
          () =>
            db
              .select({
                id: deviceTasks.id,
                status: deviceTasks.status,
                payload: deviceTasks.payload,
                createdAt: deviceTasks.createdAt,
                finishedAt: deviceTasks.finishedAt,
              })
              .from(deviceTasks)
              .where(
                and(
                  eq(deviceTasks.userId, userId),
                  inArray(deviceTasks.status, [...RECOVERY_TASK_STATUSES]),
                  inArray(sql`${deviceTasks.payload}->>'conversation_id'`, failedConvIds),
                ),
              ),
          [],
        )
      : Promise.resolve([]),
    allTaskConvUuids.length > 0
      ? safeQuery(
          "conversations",
          () =>
            db
              .select({
                id: askConversations.id,
                title: askConversations.title,
              })
              .from(askConversations)
              .where(
                and(
                  eq(askConversations.userId, userId),
                  inArray(askConversations.id, allTaskConvUuids),
                ),
              ),
          [],
        )
      : Promise.resolve([]),
  ]);

  return assembleAttentionFeed({
    activeTasks,
    failedTasks,
    recoveryTasks,
    prWatches: watches,
    plans,
    dismissals,
    machines: userMachines,
    conversations,
    nowMs,
  });
}

/** Persists a cross-device dismissal timestamp for the current user's attention item key. */
export async function dismissAttentionItem(db: Db, userId: string, itemKey: string): Promise<string> {
  const cleanKey = sanitizeAttentionKey(itemKey);
  await db
    .insert(attentionDismissals)
    .values({
      userId,
      itemKey: cleanKey,
      dismissedAt: sql`now()` as unknown as string,
    })
    .onConflictDoUpdate({
      target: [attentionDismissals.userId, attentionDismissals.itemKey],
      set: {
        dismissedAt: sql`now()` as unknown as string,
      },
    });
  return cleanKey;
}

/** Removes a dismissal entry for the current user so the attention item can reappear. */
export async function restoreAttentionItem(db: Db, userId: string, itemKey: string): Promise<string> {
  const cleanKey = sanitizeAttentionKey(itemKey);
  await db
    .delete(attentionDismissals)
    .where(and(eq(attentionDismissals.userId, userId), eq(attentionDismissals.itemKey, cleanKey)));
  return cleanKey;
}
