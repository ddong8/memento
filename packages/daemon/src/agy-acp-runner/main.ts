import { normalizeTimerCondition } from "../agy-background.js";
import { isSubagentLaunch } from "../agy-subagent.js";
// Memento's Antigravity ACP runner: drives Google's `agy acp --stdio` (JSON-RPC 2.0)
// instead of `agy -p --output-format stream-json`, giving:
//   - true token-by-token streaming (agent_message_chunk / agent_thought_chunk) with zero head-of-line blocking
//   - real-time mid-turn steering (concurrent session/prompt, even while background commands run)
//   - native ask_question interactive dialog bridging
//   - independent "background" tool status + background task wakeup continuation (R-TRACK-BACKGROUND)
//   - live nested subagent tool timeline via child transcript tailing
//   - clean session/cancel on SIGINT/SIGTERM
//
// Usage:
//   node agy_acp.mjs --agy BIN [--app-data-dir DIR] [-C DIR] [--conversation ID] [--model M] [--effort E] [--timeout S] [--] PROMPT
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { AskQuestionBridge } from "./ask-question-bridge.js";
import { BackgroundTaskTracker } from "./background-tracker.js";
import {
  acpToolDetail,
  AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX,
  AgyConversationStateReader,
  buildAgyAcpFlags,
  clip,
  detectStandaloneAgyModelCatalogBanner,
  detectStandaloneAgyQuotaBanner,
  detectStandaloneAgyTimeoutBanner,
  extractAcpToolOutput,
  formatAgyRetryNotice,
  HallucinatedSystemMessageFilter,
  hasBackgroundEndMarker,
  isCascadeIdle,
  isCascadeRunning,
  isObj,
  isTransientAgyError,
  JsonlTailer,
  parseAgyRetryableError,
  parseBackgroundStart,
  parseSubagentLaunch,
  readAgyConversationState,
  resolveAgyHome,
  str,
  unwrapTranscriptArgs,
  type AgyConversationState,
  type Json,
} from "./helpers.js";
import { AcpStdioClient, PermissionBridge } from "./rpc-client.js";
import { buildAcpSessionParams, configureAcpModel, extractResumedTurnDelta, openAcpSession } from "./session-setup.js";
import { SubagentTracker } from "./subagent-tracker.js";

const argv = process.argv.slice(2);
const args = {
  agy: process.env.MEMENTO_AGY_BIN || "agy",
  appDataDir: process.env.MEMENTO_AGY_APP_DATA_DIR || "antigravity-cli",
  cwd: "",
  conversation: "",
  model: "",
  effort: "",
  timeout: 0,
  systemAppend: process.env.MEMENTO_AGY_SYSTEM_APPEND || "",
  permission: "full",
  prompt: "",
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--agy") args.agy = argv[++i] ?? args.agy;
  else if (a === "--app-data-dir" || a === "--app_data_dir") args.appDataDir = argv[++i] ?? args.appDataDir;
  else if (a === "-C" || a === "--cwd") args.cwd = argv[++i] ?? "";
  else if (a === "--conversation" || a === "--resume") args.conversation = argv[++i] ?? "";
  else if (a === "--model") args.model = argv[++i] ?? "";
  else if (a === "--effort") args.effort = argv[++i] ?? "";
  else if (a === "--timeout") args.timeout = Number(argv[++i] ?? 0) || 0;
  else if (a === "--system-append") args.systemAppend = argv[++i] ?? "";
  else if (a === "--permission") args.permission = (argv[++i] ?? "").trim();
  else if (a === "--") {
    args.prompt = argv.slice(i + 1).join(" ");
    break;
  } else {
    args.prompt = args.prompt ? `${args.prompt} ${a}` : a;
  }
}

let lastStdoutEmitAt = Date.now();
const emit = (event: Json) => {
  lastStdoutEmitAt = Date.now();
  process.stdout.write(`${JSON.stringify({ type: "memento_event", event })}\n`);
};
const err = (msg: string) => process.stderr.write(msg);

const home = resolveAgyHome();
const safeAppDataDir = /^[\w.-]+$/.test(args.appDataDir) ? args.appDataDir : "antigravity-cli";
const cliDataDir = join(home, ".gemini", safeAppDataDir);
const cliBrainRoot = join(cliDataDir, "brain");
const cliSummariesDb = join(cliDataDir, "conversation_summaries.db");

// Authoritative wakeup/keepalive timings (env-overridable for deterministic tests)
const NO_WAKEUP_IDLE_MS = Number(process.env.MEMENTO_AGY_NO_WAKEUP_MS) || 5_000;
const CANCEL_NO_WAKEUP_IDLE_MS = Number(process.env.MEMENTO_AGY_CANCEL_NO_WAKEUP_MS) || 2_000;
const POST_RUNNING_TEXT_IDLE_MS = Number(process.env.MEMENTO_AGY_POST_RUNNING_TEXT_IDLE_MS) || 1_500;
const POST_RUNNING_IDLE_MS = Number(process.env.MEMENTO_AGY_POST_RUNNING_IDLE_MS) || 2_500;
const CONFIRMED_DB_SETTLE_MS = 150;
const CONFIRMED_NODB_SETTLE_MS = 500;
const POLL_INTERVAL_MS = 200;
// Must exceed POLL_INTERVAL_MS (200ms) so the SQLite read cache actually hits between ticks.
const DB_READ_CACHE_MS = 380;
const STARTUP_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_AGY_STARTUP_TIMEOUT_MS) || 60_000;
const FALLBACK_WAKEUP_QUIET_MS = Number(process.env.MEMENTO_AGY_WAKEUP_FALLBACK_MS) || 120_000;
const KEEPALIVE_INTERVAL_MS = Number(process.env.MEMENTO_AGY_KEEPALIVE_MS) || 30_000;
const TIMER_WAKE_GRACE_MS = 120_000;

let exiting = false;
let finished = false;
let sessionId = "";
let activeModel = "";
let replayingHistory = false;
const startedAt = Date.now();
let pollTimer: NodeJS.Timeout | undefined;
let timeoutTimer: NodeJS.Timeout | undefined;
let lastTimeoutArmedAt = 0;

let inFlightPrompts = 0;
let turns = 0;
let totalInputTokens = 0;
let totalCachedReadTokens = 0;
let totalOutputTokens = 0;
let hasEmittedText = false;
let textEndsWithNewline = true;
let currentTurnText = "";
const streamTextFilter = new HallucinatedSystemMessageFilter();

// Wakeup state machine (active after inFlightPrompts === 0 and background tasks/subagents finish)
let awaitingWakeup = false;
let wakeupStartedAt = 0;
let wakeupActivityAt = 0;
let wakeupStreamActivityAt = 0;
let wakeupConfirmedAt = 0;
let wakeupSeenRunning = false;
let wakeupDoneConfirmed = false;
let wakeupEmittedText = false;
let wakeupTriggerWasCancel = false;
let wakeupIdleSince = 0;
let wakeupStepIndex = -1;
let wakeupError = "";
let maxParentStepIndex = -1;
// Guards against the race where a background task's SYSTEM_MESSAGE lands right before session/prompt resolves end_turn
let pendingWakeupAfterStep = -1;
let pendingWakeupWasCancel = false;

const dbStateReader = new AgyConversationStateReader(cliSummariesDb, DB_READ_CACHE_MS, (dbPath, cid, cache) =>
  readAgyConversationState(dbPath, cid, cache),
);
let lastDbState: AgyConversationState | null = null;

let parentTailer: JsonlTailer | undefined;
const seenParentStepKeys = new Set<string>();
const seenErrorSteps = new Set<number>();
const seenErrorFallbackKeys = new Set<string>();
let consecutiveStreamTimeouts = 0;
let consecutiveTransientJitters = 0;
const earlyInputs: Array<{ qid?: string; text: string; displayText?: string }> = [];

// ── Sub-module instances (RPC transport, permissions, subagents, background tasks, ask_question) ──
const rpc = new AcpStdioClient({
  onServerRequest: (msg) => onServerRequest(msg),
  onNotification: (msg) => onNotification(msg),
  onStderr: (text) => err(text),
  onError: (e) => fail(`Antigravity ACP failed to start: ${e.message}`),
  onExit: (code) => {
    if (!finished && !exiting) fail(`Antigravity ACP exited (${code ?? "signal"}) before the turn finished`);
  },
});

const permissions = new PermissionBridge({
  permissionMode: args.permission,
  respond: (id, result) => rpc.respond(id, result),
  emit,
});

const askQuestions = new AskQuestionBridge(emit);

const subagents = new SubagentTracker({
  parentId: () => sessionId,
  onDeferredEnd: () => {
    if (!inFlightPrompts && !hasOpenNonDaemonAsync()) enterWakeup();
  },
  cliBrainRoot,
  emit,
  onSnapshotChange: () => emitBackgroundSnapshot(),
  onActivity: () => markActivity(),
  onRegistered: () => {
    leaveWakeupForAsync();
    markActivity();
  },
});

const bg = new BackgroundTaskTracker({
  cliBrainRoot,
  timerWakeGraceMs: TIMER_WAKE_GRACE_MS,
  emit,
  onSnapshotChange: () => emitBackgroundSnapshot(),
  onLeaveWakeup: () => leaveWakeupForAsync(),
  onActivity: () => markActivity(),
});

const acpFlags = buildAgyAcpFlags({ permission: args.permission, appDataDir: safeAppDataDir });
const agyEnv: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
rpc.spawn({ bin: args.agy, flags: acpFlags, cwd: args.cwd || undefined, env: agyEnv });

function cleanupTimers(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
    timeoutTimer = undefined;
  }
}

function shutdown(code: number): void {
  if (exiting) return;
  exiting = true;
  cleanupTimers();
  dbStateReader.close();
  rpc.shutdown(() => process.exit(code));
}

function fail(message: string, code = 1): void {
  emit({ kind: "error", message: clip(message, 2000) });
  err(`${message}\n`);
  shutdown(code);
}

function emitFilteredText(raw: string, isWakeupChunk = false): void {
  if (!raw) return;
  if (currentTurnText.length < 1024) {
    currentTurnText += raw.slice(0, 1024 - currentTurnText.length);
  }
  let chunk = raw;
  if (hasEmittedText && !textEndsWithNewline && isWakeupChunk && !wakeupEmittedText && !chunk.startsWith("\n")) {
    chunk = `\n\n${chunk}`;
  }
  hasEmittedText = true;
  textEndsWithNewline = chunk.endsWith("\n");
  consecutiveStreamTimeouts = 0;
  consecutiveTransientJitters = 0;
  emit({ kind: "text_delta", text: chunk });
  if (isWakeupChunk) {
    wakeupSeenRunning = true;
    wakeupEmittedText = true;
    wakeupIdleSince = 0;
  }
}

function flushStreamFilter(resetAfter = false): void {
  const tail = streamTextFilter.flush();
  if (tail) emitFilteredText(tail, awaitingWakeup);
  if (resetAfter) streamTextFilter.reset();
}

function readDbState(force = false): AgyConversationState | null {
  if (!sessionId) return null;
  lastDbState = dbStateReader.read(sessionId, force);
  return lastDbState;
}

function armActivityTimeout(force = false): void {
  if (args.timeout <= 0 || finished || exiting) return;
  const now = Date.now();
  if (!force && timeoutTimer && now - lastTimeoutArmedAt < 5_000) return;
  lastTimeoutArmedAt = now;
  if (timeoutTimer) clearTimeout(timeoutTimer);
  timeoutTimer = setTimeout(() => {
    if (finished || exiting) return;
    // Never time out while the user is reviewing an ask_question dialog or a schedule timer hasn't fired yet
    if (askQuestions.hasOpen || bg.hasPendingTimer()) {
      armActivityTimeout(true);
      return;
    }
    if (hasOpenNonDaemonAsync()) {
      // This is an inactivity deadline. Only the task's end event can release its tracker.
      emitBackgroundSnapshot();
      armActivityTimeout(true);
      return;
    }
    void cancelAndExit(124, `\n[Agent timeout: 任务执行已达到静默安全上限（${args.timeout}s）]\n`);
  }, args.timeout * 1000);
  timeoutTimer.unref();
}

function isCancelOutput(text: string): boolean {
  return /\bTimer cancelled\b|\bwas cancel(?:l)?ed\b|\bStatus:\s*CANCEL(?:L)?ED\b/i.test(text);
}

function markActivity(isStreamEvent = false): void {
  const now = Date.now();
  armActivityTimeout(false);
  if (awaitingWakeup) {
    wakeupActivityAt = now;
    if (isStreamEvent) wakeupStreamActivityAt = now;
    wakeupIdleSince = 0;
  }
}

function enterWakeup(triggerStepIdx?: number, wasCancel = false): void {
  flushStreamFilter(true);
  currentTurnText = "";
  const now = Date.now();
  awaitingWakeup = true;
  wakeupStartedAt = now;
  wakeupActivityAt = now;
  wakeupStreamActivityAt = now;
  wakeupConfirmedAt = 0;
  wakeupSeenRunning = false;
  wakeupDoneConfirmed = false;
  wakeupEmittedText = false;
  wakeupTriggerWasCancel = wasCancel;
  wakeupIdleSince = 0;
  wakeupError = "";
  const floor = triggerStepIdx !== undefined && triggerStepIdx >= 0 ? triggerStepIdx : maxParentStepIndex;
  if (floor > wakeupStepIndex) wakeupStepIndex = floor;
  armActivityTimeout(false);
}

function leaveWakeupForAsync(): void {
  awaitingWakeup = false;
  wakeupConfirmedAt = 0;
  wakeupSeenRunning = false;
  wakeupDoneConfirmed = false;
  wakeupEmittedText = false;
  wakeupTriggerWasCancel = false;
  wakeupIdleSince = 0;
  wakeupError = "";
}

function maybeEmitKeepalive(): void {
  if (finished || exiting) return;
  if (Date.now() - lastStdoutEmitAt < KEEPALIVE_INTERVAL_MS) return;
  const hasWork =
    hasOpenNonDaemonAsync() ||
    askQuestions.hasOpen ||
    (awaitingWakeup && (wakeupSeenRunning || isCascadeRunning(lastDbState) || Boolean(lastDbState?.notFullyIdle)));
  if (!hasWork) return;
  emit({ kind: "keepalive" });
}

function emitBackgroundSnapshot(): void {
  emit({ kind: "background", tasks: [...bg.activeSnapshots(), ...subagents.activeSnapshots()] });
}

function hasOpenNonDaemonAsync(): boolean {
  return bg.hasOpenNonDaemon() || subagents.size > 0;
}

function backgroundSummaryNames(): string {
  return bg.summaryNames(subagents.summaryNames());
}

function emitUsage(): void {
  const duration_ms = Math.max(0, Date.now() - startedAt);
  const usage: Json = { kind: "usage", duration_ms };
  if (totalInputTokens > 0) usage.input_tokens = totalInputTokens;
  if (totalCachedReadTokens > 0) usage.cache_read_tokens = totalCachedReadTokens;
  if (totalOutputTokens > 0) usage.output_tokens = totalOutputTokens;
  if (turns > 0) usage.turns = turns;
  emit(usage);
}

function finishCleanly(stillRunning = false): void {
  if (finished || exiting) return;
  flushStreamFilter(true);
  finished = true;
  emitUsage();
  if (stillRunning || bg.hasAnyDaemonRunning()) {
    err(`\n[STATUS_STILL_RUNNING: tasks=${backgroundSummaryNames()}]\n`);
  }
  shutdown(0);
}

// ── Transcript polling & wakeup completion state machine ────────────────────────
function pollParentTranscript(): void {
  if (!parentTailer) return;
  const steps = parentTailer.poll();
  for (const step of steps) {
    const idx = typeof step.step_index === "number" ? step.step_index : -1;
    const statusRaw = str(step.status).toUpperCase();
    const key = `${idx}:${statusRaw}`;
    if (idx >= 0 && seenParentStepKeys.has(key)) continue;
    const createdAt = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
    if (Number.isFinite(createdAt) && createdAt < startedAt - 2000) {
      if (idx >= 0) seenParentStepKeys.add(key);
      continue;
    }
    if (idx >= 0) {
      seenParentStepKeys.add(key);
      if (idx > maxParentStepIndex) maxParentStepIndex = idx;
    }

    const type = str(step.type).toUpperCase();
    const source = str(step.source).toUpperCase();
    const content = str(step.content);
    const isFinalPlanner =
      type === "PLANNER_RESPONSE" &&
      source === "MODEL" &&
      statusRaw === "DONE" &&
      (!Array.isArray(step.tool_calls) || step.tool_calls.filter(isObj).length === 0);
    // Avoid artificially resetting wakeupActivityAt when reading the confirming final PLANNER_RESPONSE itself
    if (!isFinalPlanner) markActivity();

    if (type === "GENERIC" && statusRaw === "RUNNING" && content.startsWith("Created At:")) {
      const startedBg = parseBackgroundStart(content);
      if (startedBg) bg.attachBackgroundTask(startedBg, content, createdAt);
    } else if (type === "GENERIC" && (statusRaw === "DONE" || statusRaw === "RUNNING")) {
      const launched = isSubagentLaunch(content, subagents.pendingSubagentMeta.length > 0) ? parseSubagentLaunch(content) : null;
      if (launched) subagents.registerFromTranscript(launched.conversationId, launched.logPath);
    }
    if ((type === "SYSTEM_MESSAGE" || (type === "GENERIC" && statusRaw !== "RUNNING")) && content) {
      const msgIsCancel = isCancelOutput(content);
      const bgRes = bg.completeFromSystemMessage(content, msgIsCancel, type === "SYSTEM_MESSAGE");
      let subEnded = 0;
      if (bgRes.serverRestart) {
        subEnded = subagents.size;
        if (subEnded > 0) subagents.killAll();
      } else if (type === "SYSTEM_MESSAGE") {
        subEnded = subagents.completeFromSystemMessage(content);
      }
      const asyncFinished = bgRes.asyncFinished || subEnded > 0;
      const endedCount = bgRes.endedCount + subEnded;
      const cancelledCount = bgRes.cancelledCount + (msgIsCancel || bgRes.serverRestart ? subEnded : 0);

      if (asyncFinished) {
        const allCancelled = endedCount > 0 && cancelledCount === endedCount;
        if (idx >= 0) {
          pendingWakeupAfterStep = Math.max(pendingWakeupAfterStep, idx);
          pendingWakeupWasCancel = allCancelled;
        }
        if (inFlightPrompts === 0 && !hasOpenNonDaemonAsync()) {
          enterWakeup(idx, allCancelled);
        }
      } else if (type === "SYSTEM_MESSAGE" && awaitingWakeup && idx >= 0 && /\bsender=/.test(content)) {
        // SYSTEM_MESSAGE landed slightly after tool_call_update already cleared activeBgTasks:
        // advance wakeupStepIndex so only a PLANNER_RESPONSE strictly after this SYSTEM_MESSAGE confirms completion.
        if (idx > wakeupStepIndex) wakeupStepIndex = idx;
        if (msgIsCancel) wakeupTriggerWasCancel = true;
        wakeupDoneConfirmed = false;
        wakeupConfirmedAt = 0;
        wakeupIdleSince = 0;
      }
    } else if (type === "ERROR_MESSAGE") {
      const errMsg =
        (isObj(step.error) ? str(step.error.message) || str(step.error.detail) : str(step.error)) ||
        str(step.message) ||
        content;
      if (errMsg) {
        const errFallbackKey = `${str(step.created_at)}|${errMsg}`;
        const alreadySeenError = idx >= 0 ? seenErrorSteps.has(idx) : seenErrorFallbackKeys.has(errFallbackKey);
        if (!alreadySeenError) {
          if (idx >= 0) seenErrorSteps.add(idx);
          else seenErrorFallbackKeys.add(errFallbackKey);
          // Emit structured transient reconnect metadata alongside `message: notice`
          // so UI/log consumers can group and recover retry notices cleanly.
          const parsed = parseAgyRetryableError(errMsg);
          if (parsed.isStreamTimeout) {
            consecutiveStreamTimeouts = Math.max(consecutiveStreamTimeouts + 1, parsed.attempt ?? 0);
            const notice = formatAgyRetryNotice(errMsg, consecutiveStreamTimeouts);
            const retryAttempt = Math.max(1, consecutiveStreamTimeouts, parsed.attempt ?? 1);
            emit({ kind: "thinking", text: `${notice}\n` });
            emit({
              kind: "error",
              message: notice,
              transient: true,
              retry_group: "reconnect",
              retry_attempt: retryAttempt,
            });
            markActivity();
          } else if (parsed.isTransient) {
            consecutiveTransientJitters = Math.max(consecutiveTransientJitters + 1, parsed.attempt ?? 0);
            markActivity();
            // Absorb single brief upstream blips (503/EOF/ECONNRESET on attempt 1) silently so
            // 1–3s self-healing retries don't spam error events; only surface sustained retries (>= 2).
            if (consecutiveTransientJitters >= 2) {
              const notice = formatAgyRetryNotice(errMsg, consecutiveTransientJitters);
              emit({
                kind: "error",
                message: notice,
                transient: true,
                retry_group: "reconnect",
                retry_attempt: consecutiveTransientJitters,
              });
            }
          }
        }
        if (!isTransientAgyError(errMsg) && awaitingWakeup) {
          wakeupError = errMsg;
        }
      }
    } else if (type === "PLANNER_RESPONSE" && source === "MODEL" && statusRaw === "DONE") {
      consecutiveStreamTimeouts = 0;
      consecutiveTransientJitters = 0;
      bg.resetPendingTimerConditions();
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls.filter(isObj) : [];
      for (const rawCall of calls) {
        const cname = str(rawCall.name);
        const cargs = unwrapTranscriptArgs(rawCall.args);
        if (cname === "invoke_subagent") {
          subagents.queuePendingMeta({
            name: str(cargs.Role) || str(cargs.TypeName) || undefined,
            role: str(cargs.TypeName) || undefined,
            detail: str(cargs.Prompt) || undefined,
          });
        } else if (cname === "schedule") {
          const isCron = Boolean(str(cargs.CronExpression).trim());
          const isDaemon = cargs.IsDaemon === true || str(cargs.IsDaemon).toLowerCase() === "true";
          if (!isCron && !isDaemon) bg.queueTimerCondition(cargs.TimerCondition);
        } else if (cname === "manage_task" && ["kill", "stop", "cancel"].includes(str(cargs.Action).toLowerCase())) {
          bg.removeByTarget(str(cargs.TaskId));
        } else if (cname === "manage_subagents") {
          const act = str(cargs.Action).toLowerCase();
          if (act === "kill_all") subagents.killAll();
          else if (act === "kill" && Array.isArray(cargs.ConversationIds)) subagents.killByIds(cargs.ConversationIds);
        }
      }
      if (calls.length > 0) {
        if (awaitingWakeup) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = false;
          wakeupConfirmedAt = 0;
          wakeupIdleSince = 0;
        }
      } else {
        if (pendingWakeupAfterStep >= 0 && (idx < 0 || idx > pendingWakeupAfterStep)) {
          pendingWakeupAfterStep = -1;
          pendingWakeupWasCancel = false;
        }
        if (
          awaitingWakeup &&
          !hasOpenNonDaemonAsync() &&
          !askQuestions.hasOpen &&
          inFlightPrompts === 0 &&
          (idx < 0 || idx > wakeupStepIndex)
        ) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = true;
          if (!wakeupConfirmedAt) wakeupConfirmedAt = Date.now();
        }
      }
    }
  }
}

/**
 * Authoritative completion check for autonomous post-background wakeups.
 * Never uses short fixed quiet timers (which killed real slow-thinking models mid-wakeup);
 * instead combines agy's own SQLite Cascade state (status + not_fully_idle) with transcript
 * PLANNER_RESPONSE confirmation.
 */
function evaluateWakeupCompletion(): void {
  if (finished || exiting) return;
  if (inFlightPrompts > 0 || askQuestions.hasOpen) return;
  if (hasOpenNonDaemonAsync()) return;
  if (!awaitingWakeup) return;

  const now = Date.now();
  // Force a fresh SQLite read once PLANNER_RESPONSE confirms done so idle transition is noticed immediately
  const db = readDbState(wakeupDoneConfirmed);

  // 1. Authoritative RUNNING signal from agy's Cascade engine: NEVER exit while thinking, retrying, or running tools!
  if (isCascadeRunning(db)) {
    wakeupSeenRunning = true;
    wakeupIdleSince = 0;
    markActivity();
    return;
  }

  // 2. Authoritative not_fully_idle signal: agy still tracks an internal async task / swarm worker / pending wakeup
  if (db?.notFullyIdle) {
    wakeupIdleSince = 0;
    markActivity();
    return;
  }

  // 3. Fatal non-transient error during wakeup once engine is no longer running
  if (wakeupError && now - wakeupActivityAt >= 3000) {
    fail(`Antigravity wakeup error: ${wakeupError}`, 1);
    return;
  }

  // 4. Confirmed post-wakeup final PLANNER_RESPONSE (no tool_calls) and engine is idle (or DB unavailable in mock tests)
  if (wakeupDoneConfirmed && (!db || isCascadeIdle(db))) {
    if (db && isCascadeIdle(db)) {
      const streamQuiet = now - wakeupStreamActivityAt >= CONFIRMED_DB_SETTLE_MS;
      const confirmQuiet = wakeupEmittedText || now - wakeupConfirmedAt >= CONFIRMED_DB_SETTLE_MS;
      if (streamQuiet && confirmQuiet) {
        finishCleanly(false);
      }
    } else if (now - Math.max(wakeupActivityAt, wakeupConfirmedAt) >= CONFIRMED_NODB_SETTLE_MS) {
      finishCleanly(false);
    }
    return;
  }

  // 5. DB-backed fallback when no PLANNER_RESPONSE arrived (e.g. cancelled task or silent no-op wakeup)
  if (db && isCascadeIdle(db)) {
    if (wakeupSeenRunning) {
      if (!wakeupIdleSince) wakeupIdleSince = now;
      const idleThreshold = wakeupEmittedText ? POST_RUNNING_TEXT_IDLE_MS : POST_RUNNING_IDLE_MS;
      const actThreshold = wakeupEmittedText ? POST_RUNNING_TEXT_IDLE_MS : 2_000;
      if (now - wakeupIdleSince >= idleThreshold && now - wakeupActivityAt >= actThreshold) {
        finishCleanly(false);
      }
    } else {
      const noWakeupMs = wakeupTriggerWasCancel ? CANCEL_NO_WAKEUP_IDLE_MS : NO_WAKEUP_IDLE_MS;
      if (now - wakeupStartedAt >= noWakeupMs && now - wakeupActivityAt >= noWakeupMs) {
        finishCleanly(false);
      }
    }
    return;
  }

  // 6. Fallback when conversation_summaries.db is absent/unreadable (e.g. test harness without SQLite)
  if (!db && now - wakeupActivityAt >= FALLBACK_WAKEUP_QUIET_MS) {
    finishCleanly(false);
  }
}

// ── ACP notification & server request handlers ──────────────────────────────────
function onServerRequest(msg: Json): void {
  const method = str(msg.method);
  const p = isObj(msg.params) ? msg.params : {};
  if (method === "session/request_permission") {
    permissions.handlePermissionRequest(msg.id, p);
    return;
  }
  rpc.respondError(msg.id, -32601, `Unsupported method: ${method}`);
}

function handleToolUpdate(upd: Json): void {
  const toolCallId = str(upd.toolCallId) || `acp_tool_${Date.now()}`;
  const name = str(upd.name) || "tool";
  const toolArgs = isObj(upd.args) ? upd.args : isObj(upd.rawInput) ? upd.rawInput : {};
  const title = str(upd.title);
  const status = str(upd.status).toLowerCase();
  const detail = acpToolDetail(name, toolArgs, title);

  // Interactive ask_question bridge
  if (name === "ask_question") {
    askQuestions.handleToolUpdate(toolCallId, status, toolArgs);
    return;
  }

  const isTerminal = status === "completed" || status === "failed" || status === "cancelled" || status === "canceled";
  const isCron = name === "schedule" && Boolean(str(toolArgs.CronExpression).trim());
  const isDaemon = toolArgs.IsDaemon === true || toolArgs.isDaemon === true;
  const timerCondition = name === "schedule" && !isCron && !isDaemon ? normalizeTimerCondition(toolArgs.TimerCondition) : undefined;
  markActivity(true);
  if (!isTerminal) {
    if (!bg.trackRunningTool(toolCallId, name, detail, isDaemon, timerCondition)) return;
    if (awaitingWakeup) {
      wakeupSeenRunning = true;
      wakeupDoneConfirmed = false;
      wakeupIdleSince = 0;
    }
    return;
  }

  // Tool reached terminal state (completed / failed / cancelled)
  const rawText = extractAcpToolOutput(upd.rawOutput, upd.content);

  // Guard: if a tool reports "completed" immediately upon returning a background task ID (without an end marker),
  // keep it tracked as a live background task instead of dropping it prematurely.
  if (status === "completed" && rawText && !hasBackgroundEndMarker(rawText)) {
    if (bg.tryAttachImmediateBgLaunch(toolCallId, name, detail, isDaemon, rawText, timerCondition)) return;
  }

  const { wasBackgrounded, wasDaemon, removedNonDaemonBg } = bg.completeTool(toolCallId, name, detail, status, rawText);

  // Clean up explicitly killed background tasks / subagents
  if (name === "manage_task" && ["kill", "stop", "cancel"].includes(str(toolArgs.Action).toLowerCase())) {
    bg.removeByTarget(str(toolArgs.TaskId));
  } else if (name === "manage_subagents") {
    const act = str(toolArgs.Action).toLowerCase();
    if (act === "kill_all") subagents.killAll();
    else if (act === "kill" && Array.isArray(toolArgs.ConversationIds)) subagents.killByIds(toolArgs.ConversationIds);
  }

  // Subagent launch detection from invoke_subagent rawOutput
  if (name === "invoke_subagent" && status === "completed") {
    const launched = parseSubagentLaunch(rawText);
    if (launched) {
      subagents.registerSubagent(launched.conversationId, {
        name: str(toolArgs.Role) || str(toolArgs.TypeName),
        role: str(toolArgs.TypeName) || undefined,
        detail: str(toolArgs.Prompt) || undefined,
        logPath: launched.logPath,
      });
    } else {
      // Fallback: check parent transcript immediately for subagent conversationId
      pollParentTranscript();
    }
  }

  if (wasBackgrounded || removedNonDaemonBg) {
    emitBackgroundSnapshot();
    if (inFlightPrompts === 0 && !wasDaemon && !hasOpenNonDaemonAsync()) {
      const wasCancel = status === "cancelled" || status === "canceled" || isCancelOutput(rawText);
      enterWakeup(undefined, wasCancel);
    }
  } else if (awaitingWakeup) {
    // Synchronous tool finished inside a wakeup turn: agent is still actively processing tool output
    wakeupSeenRunning = true;
    wakeupDoneConfirmed = false;
    wakeupConfirmedAt = 0;
    wakeupIdleSince = 0;
  }
}

function onNotification(msg: Json): void {
  if (replayingHistory) return;
  if (str(msg.method) !== "session/update") return;
  const params = isObj(msg.params) ? msg.params : {};
  const upd = isObj(params.update) ? params.update : {};
  const kind = str(upd.sessionUpdate);

  switch (kind) {
    case "agent_thought_chunk": {
      const content = isObj(upd.content) ? upd.content : {};
      const text = str(content.text);
      if (text) {
        markActivity(true);
        emit({ kind: "thinking", text });
        if (awaitingWakeup) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = false;
          wakeupConfirmedAt = 0;
          wakeupIdleSince = 0;
        }
      }
      break;
    }
    case "agent_message_chunk": {
      const content = isObj(upd.content) ? upd.content : {};
      const text = str(content.text);
      if (!text) break;
      if (askQuestions.shouldSuppressFallbackText) break;
      markActivity(true);
      // If a run_command/schedule/run_workflow is still open while the agent starts replying, it went async!
      bg.promoteOpenToolsToBackground();
      const cleaned = streamTextFilter.push(text);
      if (!cleaned) break;
      emitFilteredText(cleaned, awaitingWakeup);
      break;
    }
    case "tool_call":
    case "tool_call_update":
      handleToolUpdate(upd);
      break;
    case "usage_update": {
      // Note: agy emits usage_update right BEFORE tool calls too, never treat it as an end-of-turn signal!
      markActivity();
      break;
    }
    default:
      break;
  }
}

// ── Sending prompts & handling stdin steering / interactive answers ──────────────
function sendPrompt(text: string, isSteer = false, displayText?: string): void {
  const steerText = displayText || text;
  if (finished || exiting || !sessionId) {
    if (isSteer) emit({ kind: "steer", text: steerText, status: "late" });
    return;
  }
  flushStreamFilter(true);
  if (inFlightPrompts === 0) currentTurnText = "";
  if (hasEmittedText && !textEndsWithNewline) {
    emit({ kind: "text_delta", text: "\n\n" });
    textEndsWithNewline = true;
  }
  askQuestions.clearFallbackSuppression();
  leaveWakeupForAsync();
  markActivity();
  inFlightPrompts++;

  void rpc
    .request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    })
    .then((res) => {
      inFlightPrompts = Math.max(0, inFlightPrompts - 1);
      turns++;
      markActivity();
      const usage = isObj(res.usage) ? res.usage : undefined;
      if (usage) {
        if (typeof usage.inputTokens === "number") totalInputTokens += usage.inputTokens;
        if (typeof usage.cachedReadTokens === "number") totalCachedReadTokens += usage.cachedReadTokens;
        if (typeof usage.outputTokens === "number") totalOutputTokens += usage.outputTokens;
      }
      flushStreamFilter(false);
      const stopReason = str(res.stopReason).trim();
      const resErr = isObj(res.error)
        ? str(res.error.message) || JSON.stringify(res.error)
        : str(res.error) || str(res.message);
      const standaloneQuota = detectStandaloneAgyQuotaBanner(currentTurnText);
      const resQuota = resErr ? detectStandaloneAgyQuotaBanner(resErr) : undefined;
      const isQuotaStop =
        /quota|rate_?limit|resource_exhausted/i.test(stopReason) ||
        Boolean(
          stopReason &&
            !["end_turn", "max_tokens", "max_turn_requests", "cancelled", "canceled"].includes(stopReason.toLowerCase()) &&
            resQuota,
        );
      if (standaloneQuota || isQuotaStop) {
        const quotaMsg =
          standaloneQuota ||
          resQuota ||
          (resErr && !isTransientAgyError(resErr) ? resErr : "") ||
          `Antigravity quota exhausted (stopReason=${stopReason})`;
        fail(quotaMsg, 1);
        return;
      }
      const standaloneTimeout =
        detectStandaloneAgyTimeoutBanner(currentTurnText) || (resErr ? detectStandaloneAgyTimeoutBanner(resErr) : undefined);
      if (standaloneTimeout) {
        fail(standaloneTimeout, 1);
        return;
      }
      const standaloneCatalogErr =
        detectStandaloneAgyModelCatalogBanner(currentTurnText) ||
        (resErr ? detectStandaloneAgyModelCatalogBanner(resErr) : undefined);
      if (standaloneCatalogErr) {
        fail(`${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} ${standaloneCatalogErr}`, 1);
        return;
      }
      // Pull any transcript entries written just before end_turn (e.g. background task / subagent launch)
      pollParentTranscript();
      subagents.pollSubagents();
      bg.promoteOpenToolsToBackground();

      if (inFlightPrompts > 0) return;
      if (askQuestions.hasOpen) return;
      if (hasOpenNonDaemonAsync()) {
        emitBackgroundSnapshot();
        return;
      }
      // Guard: if a background task's SYSTEM_MESSAGE arrived right before end_turn and no post-SYSTEM_MESSAGE
      // PLANNER_RESPONSE has landed yet, wait for the wakeup turn instead of exiting early!
      if (pendingWakeupAfterStep >= 0) {
        enterWakeup(pendingWakeupAfterStep, pendingWakeupWasCancel);
        return;
      }
      finishCleanly(false);
    })
    .catch((e: unknown) => {
      inFlightPrompts = Math.max(0, inFlightPrompts - 1);
      const message = e instanceof Error ? e.message : String(e);
      if (isSteer && !finished && !exiting) {
        err(`Antigravity ACP steer failed: ${message}\n`);
        emit({ kind: "steer", text: steerText, status: "late" });
        return;
      }
      fail(message, 1);
    });
}

function handleUserInput(qid: string | undefined, text: string, displayText?: string): void {
  if (permissions.answerPermission(qid, text)) return;
  if (finished || exiting) {
    emit({ kind: "steer", text: displayText || text, status: "late" });
    return;
  }
  if (!sessionId) {
    earlyInputs.push({ qid, text, displayText });
    return;
  }
  const ans = askQuestions.tryAnswer(qid, text);
  if (ans.handled) {
    if (ans.reply !== undefined) sendPrompt(ans.reply, false);
    return;
  }
  // Mid-run steering (works both during active generation and while waiting on background tasks!)
  sendPrompt(text, true, displayText);
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  let qid: string | undefined;
  let text = raw;
  let steerDisplayText: string | undefined;
  if (raw.startsWith("{")) {
    try {
      const m = JSON.parse(raw) as unknown;
      if (isObj(m) && m.type === "memento_answer") {
        qid = str(m.question_id) || undefined;
        text = str(m.answer);
      } else if (isObj(m) && m.type === "memento_steer") {
        text = str(m.text);
        steerDisplayText = str(m.display_text) || undefined;
        if (!text.trim()) return;
      }
    } catch (diagErr) {
      logDaemonDiagIfUnexpected("agy-acp.main.parseStdin", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  handleUserInput(qid, text, steerDisplayText);
});

async function cancelAndExit(code: number, note: string): Promise<void> {
  if (note) err(note);
  if (sessionId && !finished) {
    try {
      rpc.notify("session/cancel", { sessionId });
    } catch (diagErr) {
      logDaemonDiagIfUnexpected("agy-acp.main.sessionCancel", diagErr, { sessionId });
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  shutdown(code);
}

process.on("SIGINT", () => void cancelAndExit(130, "\n⏹️ [收到终止信号 (SIGINT)，已主动停止 Antigravity 任务]\n"));
process.on("SIGTERM", () => void cancelAndExit(130, "\n⏹️ [收到终止信号 (SIGTERM)，已主动停止 Antigravity 任务]\n"));

async function main(): Promise<void> {
  if (!args.prompt) {
    fail("Error: no prompt given");
    return;
  }

  const rpcReq = (method: string, params?: Json, timeoutMs?: number) => rpc.request(method, params, timeoutMs);

  await rpcReq(
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" },
    },
    STARTUP_RPC_TIMEOUT_MS,
  );

  const isResume = Boolean(args.conversation);
  const baseParams = buildAcpSessionParams(args.cwd || process.cwd(), args.systemAppend, isResume);

  if (args.conversation) {
    // Snapshot transcript EOF before resuming so older turns are never replayed by parentTailer
    const prePath = join(cliBrainRoot, args.conversation, ".system_generated", "logs", "transcript.jsonl");
    parentTailer = new JsonlTailer(prePath, existsSync(prePath));
    parentTailer.snapshotEof();
  }

  const opened = await openAcpSession({
    request: rpcReq,
    conversation: args.conversation,
    baseParams,
    startupTimeoutMs: STARTUP_RPC_TIMEOUT_MS,
    setReplayingHistory: (v) => {
      replayingHistory = v;
    },
  });
  if (opened.error || !opened.sessionRes) {
    fail(opened.error || "Error: Antigravity ACP failed to open session", 1);
    return;
  }

  sessionId = str(opened.sessionRes.sessionId) || args.conversation;
  if (!sessionId) {
    fail("Error: Antigravity ACP returned no sessionId", 1);
    return;
  }
  err(`session id: ${sessionId}\n`);

  const expectedTranscriptPath = join(cliBrainRoot, sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (!parentTailer || parentTailer.path !== expectedTranscriptPath) {
    parentTailer = new JsonlTailer(expectedTranscriptPath, false);
  }

  const modelRes = await configureAcpModel({
    request: rpcReq,
    sessionId,
    sessionRes: opened.sessionRes,
    requestedModel: args.model,
    requestedEffort: args.effort,
    startupTimeoutMs: STARTUP_RPC_TIMEOUT_MS,
  });
  if (modelRes.error) {
    fail(modelRes.error, 1);
    return;
  }
  activeModel = modelRes.activeModel ?? "";

  emit({ kind: "session", session_id: sessionId, ...(activeModel ? { model: activeModel } : {}) });

  // Background transcript/subagent/wakeup watcher (200ms poll for background task IDs, log growth, subagents, DB state & keepalive).
  // Runs continuously while inFlightPrompts > 0 as well so ERROR_MESSAGE retry entries written to transcript.jsonl
  // during long silent waits are picked up and emitted within milliseconds instead of being held until turn end.
  pollTimer = setInterval(() => {
    if (finished || exiting) return;
    pollParentTranscript();
    subagents.pollSubagents();
    bg.pollLogs(sessionId);
    evaluateWakeupCompletion();
    maybeEmitKeepalive();
  }, POLL_INTERVAL_MS);
  pollTimer.unref();

  armActivityTimeout(true);

  const resumedDelta = isResume ? extractResumedTurnDelta(args.systemAppend) : "";
  const effectivePrompt = resumedDelta ? `${resumedDelta}\n\n${args.prompt}` : args.prompt;
  sendPrompt(effectivePrompt, false);
  for (const early of earlyInputs.splice(0)) {
    handleUserInput(early.qid, early.text, early.displayText);
  }
}

main().catch((e: unknown) => fail(`Antigravity ACP error: ${e instanceof Error ? e.message : String(e)}`, 1));
