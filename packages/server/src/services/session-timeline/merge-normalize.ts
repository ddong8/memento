// Pure timeline deduplication, run-vs-session merging, and chronological normalization helpers
// extracted from `session-timeline.ts`.
import { logServerDiagIfUnexpected } from "../../diag-log";
import { pgMs } from "../../pytime";
import { stripInjectedContext } from "../ingest-service";
import { isAgentInjectedMessage } from "../injected-context";
import { cleanText, isCompactSummaryText } from "../session-compactor";
import { slimOlderTurnsForStorage } from "../turn-slim";
import { turnStepCount, type TimelineTurn } from "./tool-parsing";

export const MERGE_MATCH_WINDOW_MS = 10 * 60 * 1000;
const MERGE_TEXT_SLICE = 80;
const HUNG_RUN_TS_SKEW_MS = 60_000;
const STOPPED_REPLY_RE = /^\s*⏹/;
export const EXACT_COPY_MS = 2000;

export function toMs(ts: string | null | undefined): number | null {
  return pgMs(ts);
}

function normKey(text: string): string {
  const cleaned = cleanText(stripInjectedContext(text || "")).replace(/\s+/g, " ").trim().toLowerCase();
  return cleaned.slice(0, MERGE_TEXT_SLICE);
}

const fullKey = (t: TimelineTurn | undefined) => cleanText(stripInjectedContext(String(t?.content ?? ""))).replace(/\s+/g, " ").trim();

function turnFingerprint(t: TimelineTurn): string {
  const role = t.role || "";
  const key = normKey(t.content || "");
  return `${role}:${key}`;
}

/**
 * The turns without the session's copy of the run being saved (the conversation continues the agent's session, so
 * the run is in the session file too, merged by a sync while it ran). Like drop_copies_of_run in the Python server:
 * only copies from the session go (a user line with a line number, its replies without a task), the whole exchange,
 * whatever the copy's reply says.
 */
export function dropCopiesOfRun(turns: TimelineTurn[], question: string, _answer: string, windowStartMs?: number | null): TimelineTurn[] {
  const qKey = fullKey({ role: "user", content: question } as TimelineTurn);
  if (!qKey) return turns;
  const out: TimelineTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const tMs = toMs(t.created_at);
    const inWindow = windowStartMs == null || tMs == null || Math.abs(tMs - windowStartMs) <= MERGE_MATCH_WINDOW_MS;
    const nextIsRunReply = i + 1 < turns.length && turns[i + 1]!.role !== "user" && Boolean(turns[i + 1]!.task_id);
    const fromSession = typeof t.line_number === "number" && !t.task_id && !nextIsRunReply;
    if (inWindow && fromSession && t.role === "user" && fullKey(t) === qKey) {
      // Its replies, as far as the next question: the session's, never a run's
      while (i + 1 < turns.length && turns[i + 1]!.role !== "user" && !turns[i + 1]!.task_id) i++;
      continue;
    }
    out.push(t);
  }
  return out;
}

/**
 * When a Memento run hangs after the agent already wrote the full reply to its session (e.g. background wait or
 * daemon restart stamping `created_at` hours later), prefer the session's actual completion timestamp.
 */
function shouldAdoptEarlierSessionTime(cur: TimelineTurn, inc: TimelineTurn): boolean {
  if (cur.role !== "assistant" || !cur.task_id || inc.task_id) return false;
  if (typeof inc.line_number !== "number") return false;
  const curMs = toMs(cur.created_at ?? null);
  const incMs = toMs(inc.created_at ?? null);
  if (curMs === null || incMs === null) return false;
  if (curMs - incMs <= HUNG_RUN_TS_SKEW_MS) return false;
  const curStartMs = toMs(cur.started_at ?? null);
  if (curStartMs !== null && incMs < curStartMs - 10_000) return false;
  if (!assistantContentMatches(cur, inc)) return false;
  return (inc.content?.length ?? 0) >= Math.floor((cur.content?.length ?? 0) * 0.9);
}

/**
 * Guard `existingByLine` matching against session compaction / transcript re-indexing reusing old line numbers for
 * brand-new messages hours or days later.
 */
function lineNumberMatchesExisting(cur: TimelineTurn, inc: TimelineTurn): boolean {
  if (cur.role !== inc.role) return false;
  const curAnchor = toMs(cur.started_at ?? cur.created_at ?? null);
  const incAnchor = toMs(inc.started_at ?? inc.created_at ?? null);
  if (curAnchor !== null && incAnchor !== null && Math.abs(curAnchor - incAnchor) > MERGE_MATCH_WINDOW_MS) {
    if (cur.role === "user") {
      const k = fullKey(cur);
      return Boolean(k) && k === fullKey(inc);
    }
    if (cur.role === "assistant") return assistantContentMatches(cur, inc);
    return false;
  }
  return true;
}

function mergeAssistantReply(cur: TimelineTurn, inc: TimelineTurn): { next: TimelineTurn; changed: boolean } {
  const betterContent = (inc.content?.length ?? 0) > (cur.content?.length ?? 0);
  const incSteps = turnStepCount(inc);
  const curSteps = turnStepCount(cur);
  const needsToolCallsUpgrade = Boolean(inc.toolCalls?.length) && !(Array.isArray(cur.toolCalls) && cur.toolCalls.length);
  const betterTools = incSteps > curSteps || needsToolCallsUpgrade;
  const betterThinking = Boolean(inc.thinking) && !cur.thinking;
  const needsLineNumber = cur.line_number === undefined && typeof inc.line_number === "number";
  const adoptEarlierTime = shouldAdoptEarlierSessionTime(cur, inc);
  if (!betterContent && !betterTools && !betterThinking && !needsLineNumber && !adoptEarlierTime) {
    return { next: cur, changed: false };
  }
  const next: TimelineTurn = {
    ...cur,
    ...(betterContent ? { content: inc.content } : {}),
    ...(betterTools && inc.toolCalls?.length ? { toolCalls: inc.toolCalls } : {}),
    ...(betterThinking ? { thinking: inc.thinking } : {}),
    ...(adoptEarlierTime && inc.created_at ? { created_at: inc.created_at } : {}),
    ...(needsLineNumber ? { line_number: inc.line_number } : cur.line_number !== undefined ? {} : inc.line_number !== undefined ? { line_number: inc.line_number } : {}),
  };
  if (next.toolCalls?.length) delete next.steps;
  return { next, changed: true };
}

function assistantContentMatches(a: TimelineTurn, b: TimelineTurn): boolean {
  const ka = normKey(a.content || "");
  const kb = normKey(b.content || "");
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const prefixLen = Math.min(40, ka.length, kb.length);
  if (prefixLen >= 20 && (ka.startsWith(kb.slice(0, prefixLen)) || kb.startsWith(ka.slice(0, prefixLen)))) {
    return true;
  }
  return false;
}

export function mergeSession(existingTurns: TimelineTurn[], incomingTurns: TimelineTurn[]): { turns: TimelineTurn[]; changed: boolean } {
  if (!incomingTurns.length) return { turns: existingTurns, changed: false };
  if (!existingTurns.length) return { turns: incomingTurns, changed: true };

  const existingByLine = new Map<number, number>();
  const existingUserKeys: { idx: number; key: string; full: string; ms: number | null }[] = [];
  existingTurns.forEach((t, idx) => {
    if (typeof t.line_number === "number") existingByLine.set(t.line_number, idx);
    if (t.role === "user") existingUserKeys.push({ idx, key: normKey(t.content), full: fullKey(t), ms: toMs(t.created_at) });
  });

  const merged = [...existingTurns];
  let changed = false;

  const tryPairFollowingAssistant = (userIdx: number, nextInc: TimelineTurn | undefined): boolean => {
    if (!nextInc || nextInc.role !== "assistant") return false;
    if (typeof nextInc.line_number === "number" && existingByLine.has(nextInc.line_number)) {
      const exIdx = existingByLine.get(nextInc.line_number)!;
      if (lineNumberMatchesExisting(merged[exIdx]!, nextInc)) {
        return false;
      }
    }
    const nextCur = merged[userIdx + 1];
    if (!nextCur || nextCur.role !== "assistant") return false;
    const sameExchange =
      nextCur.line_number === undefined ||
      (typeof nextInc.line_number === "number" && nextCur.line_number === nextInc.line_number) ||
      assistantContentMatches(nextCur, nextInc);
    if (!sameExchange) return false;
    const res = mergeAssistantReply(nextCur, nextInc);
    if (res.changed) {
      merged[userIdx + 1] = res.next;
      changed = true;
    }
    if (typeof nextInc.line_number === "number") {
      existingByLine.set(nextInc.line_number, userIdx + 1);
    }
    return true;
  };

  for (let i = 0; i < incomingTurns.length; i++) {
    const inc = incomingTurns[i]!;
    if (typeof inc.line_number === "number" && existingByLine.has(inc.line_number)) {
      const idx = existingByLine.get(inc.line_number)!;
      const cur = merged[idx]!;
      if (lineNumberMatchesExisting(cur, inc)) {
        const incSteps = turnStepCount(inc);
        const curSteps = turnStepCount(cur);
        const betterContent = (inc.content?.length ?? 0) > (cur.content?.length ?? 0);
        const needsToolCallsUpgrade = Boolean(inc.toolCalls?.length) && !(Array.isArray(cur.toolCalls) && cur.toolCalls.length);
        const betterTools = incSteps > curSteps || needsToolCallsUpgrade;
        const needsThinking = Boolean(inc.thinking) && !cur.thinking;
        const adoptEarlierTime = shouldAdoptEarlierSessionTime(cur, inc);
        if (betterContent || betterTools || needsThinking || adoptEarlierTime) {
          const curMs = toMs(cur.created_at ?? null);
          const incMs = toMs(inc.created_at ?? null);
          const nextCreatedAt = adoptEarlierTime
            ? (inc.created_at ?? cur.created_at)
            : cur.role === "user"
              ? (cur.created_at ?? inc.created_at)
              : cur.created_at && !(incMs !== null && curMs !== null && incMs > curMs && (betterContent || betterTools))
                ? cur.created_at
                : (inc.created_at ?? cur.created_at);
          const next: TimelineTurn = {
            ...cur,
            content: (inc.content?.length ?? 0) >= (cur.content?.length ?? 0) ? inc.content : cur.content,
            created_at: nextCreatedAt,
            started_at: cur.started_at ?? inc.started_at,
            thinking: cur.thinking || inc.thinking,
            toolCalls: Array.isArray(cur.toolCalls) && cur.toolCalls.length && curSteps >= incSteps ? cur.toolCalls : inc.toolCalls ?? cur.toolCalls,
            images: cur.images ?? inc.images,
            attachments: cur.attachments ?? inc.attachments,
            task_id: cur.task_id ?? inc.task_id,
            duration_ms: cur.duration_ms ?? inc.duration_ms,
            agent_session_id: cur.agent_session_id ?? inc.agent_session_id,
          };
          if (next.toolCalls?.length) delete next.steps;
          merged[idx] = next;
          changed = true;
        }
        if (inc.role === "user" && tryPairFollowingAssistant(idx, incomingTurns[i + 1])) {
          i++;
        }
        continue;
      }
    }

    if (inc.role === "user") {
      const key = normKey(inc.content);
      const full = fullKey(inc);
      const ms = toMs(inc.created_at);
      let match: (typeof existingUserKeys)[number] | undefined;
      let bestDist = Infinity;
      for (const e of existingUserKeys) {
        if (e.key !== key) continue;
        if (e.full && full && e.full !== full) continue;
        const dist = e.ms === null || ms === null ? 0 : Math.abs(e.ms - ms);
        if (dist > MERGE_MATCH_WINDOW_MS) continue;
        const curLn = merged[e.idx]?.line_number;
        if (dist > EXACT_COPY_MS && typeof inc.line_number === "number" && typeof curLn === "number" && curLn !== inc.line_number) continue;
        if (dist < bestDist) {
          bestDist = dist;
          match = e;
        }
      }
      if (match) {
        if (typeof inc.line_number === "number" && merged[match.idx]!.line_number === undefined) {
          merged[match.idx] = { ...merged[match.idx]!, line_number: inc.line_number };
          existingByLine.set(inc.line_number, match.idx);
          changed = true;
        }
        if (tryPairFollowingAssistant(match.idx, incomingTurns[i + 1])) {
          i++;
        }
        continue;
      }
    }

    // Avoid tail duplication by fingerprint, but NEVER suppress distinct line_number turns (e.g. generic
    // "已完成 1 步工具调用。" placeholders) or turns separated by more than MERGE_MATCH_WINDOW_MS.
    const fp = turnFingerprint(inc);
    const incMs = toMs(inc.created_at ?? null);
    const tailStart = Math.max(0, merged.length - 6);
    let tailDupIdx = -1;
    for (let k = tailStart; k < merged.length; k++) {
      const t = merged[k]!;
      if (turnFingerprint(t) !== fp) continue;
      if (typeof inc.line_number === "number" && typeof t.line_number === "number" && t.line_number !== inc.line_number) {
        continue;
      }
      const tMs = toMs(t.created_at ?? null);
      if (incMs !== null && tMs !== null && Math.abs(incMs - tMs) > MERGE_MATCH_WINDOW_MS) {
        continue;
      }
      tailDupIdx = k;
      break;
    }
    if (tailDupIdx >= 0) {
      const cur = merged[tailDupIdx]!;
      if (cur.role === "assistant" && inc.role === "assistant") {
        const res = mergeAssistantReply(cur, inc);
        if (res.changed) {
          merged[tailDupIdx] = res.next;
          changed = true;
        }
        if (typeof inc.line_number === "number" && !existingByLine.has(inc.line_number)) {
          existingByLine.set(inc.line_number, tailDupIdx);
        }
      }
      continue;
    }

    merged.push(inc);
    if (typeof inc.line_number === "number") {
      existingByLine.set(inc.line_number, merged.length - 1);
    }
    if (inc.role === "user") {
      existingUserKeys.push({ idx: merged.length - 1, key: normKey(inc.content), full: fullKey(inc), ms: incMs });
    }
    changed = true;
  }

  return { turns: merged, changed };
}

/**
 * The conversation as the user lived it: no compaction summaries in the user's name, and turns in time order.
 */
export function normalizeTimeline(input: TimelineTurn[]): { turns: TimelineTurn[]; changed: boolean } {
  let turns = input;
  const runTurnsByLine = new Map<number, TimelineTurn[]>();
  for (const t of turns) {
    if (t.role === "assistant" && t.task_id && typeof t.line_number === "number") {
      const list = runTurnsByLine.get(t.line_number);
      if (list) list.push(t);
      else runTurnsByLine.set(t.line_number, [t]);
    }
  }
  let cleanedCount = 0;
  const cleanedTurns: TimelineTurn[] = [];
  for (const t of turns) {
    if (t.role === "user" && typeof t.content === "string") {
      if (isAgentInjectedMessage(t.content)) {
        cleanedCount++;
        continue;
      }
      const stripped = stripInjectedContext(t.content).trim();
      if (isAgentInjectedMessage(stripped)) {
        cleanedCount++;
        continue;
      }
      if (stripped !== t.content.trim() || stripped !== t.content) {
        const strippedChanged = stripped !== t.content;
        if (strippedChanged) {
          const hasMedia =
            (Array.isArray(t.images) && t.images.length > 0) ||
            (Array.isArray(t.attachments) && t.attachments.length > 0);
          const rawWithoutWs = t.content.trim();
          if (stripped !== rawWithoutWs) {
            cleanedCount++;
            if (!stripped && !hasMedia) continue;
            cleanedTurns.push({ ...t, content: stripped });
            continue;
          }
        }
      }
    }
    cleanedTurns.push(t);
  }
  turns = cleanedTurns;
  const kept = turns.filter(
    (t) =>
      !(t.role === "user" && isCompactSummaryText(String(t.content ?? ""))) &&
      !(
        t.role === "assistant" &&
        !t.task_id &&
        typeof t.line_number === "number" &&
        (runTurnsByLine.get(t.line_number)?.some((rt) => lineNumberMatchesExisting(rt, t)) ?? false)
      ),
  );
  let changed = cleanedCount > 0 || kept.length !== turns.length;
  const groups: { ms: number; idx: number; turns: TimelineTurn[] }[] = [];
  const detachedAssistants: { turn: TimelineTurn; anchorMs: number; origIdx: number }[] = [];
  let lastMs = -Infinity;
  for (let origIdx = 0; origIdx < kept.length; origIdx++) {
    const t = kept[origIdx]!;
    if (t.role === "user" || !groups.length) {
      const ms = toMs(t.created_at ?? null) ?? lastMs;
      groups.push({ ms, idx: groups.length, turns: [t] });
      lastMs = ms;
    } else {
      const curGroup = groups[groups.length - 1]!;
      const startedMs = toMs(t.started_at ?? null);
      const createdMs = toMs(t.created_at ?? null);
      const curHeadLn = curGroup.turns[0]?.role === "user" && typeof curGroup.turns[0].line_number === "number" ? curGroup.turns[0].line_number : null;
      const startedMatchesCurGroup =
        startedMs !== null && Number.isFinite(curGroup.ms) && Math.abs(startedMs - curGroup.ms) <= EXACT_COPY_MS;
      const effectiveMs = Math.max(startedMs ?? -Infinity, createdMs ?? -Infinity);
      const earlierLineAndTime =
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        typeof t.line_number === "number" &&
        curHeadLn !== null &&
        t.line_number < curHeadLn;
      const earlierStartAndCreated =
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        startedMs !== null &&
        startedMs < curGroup.ms - MERGE_MATCH_WINDOW_MS;
      const bothSessionSameClock =
        groups.length > 1 &&
        !startedMatchesCurGroup &&
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        typeof t.line_number === "number" &&
        curHeadLn !== null &&
        !t.task_id &&
        !curGroup.turns[0]?.task_id &&
        !curGroup.turns.some((x) => Boolean(x.task_id) || Boolean(x.execution_mode));
      if (
        t.role === "assistant" &&
        Number.isFinite(curGroup.ms) &&
        Number.isFinite(effectiveMs) &&
        (effectiveMs < curGroup.ms - MERGE_MATCH_WINDOW_MS || earlierLineAndTime || earlierStartAndCreated || bothSessionSameClock)
      ) {
        const detachAnchor =
          bothSessionSameClock && (startedMs === null || startedMs > createdMs! + EXACT_COPY_MS)
            ? createdMs!
            : (startedMs ?? createdMs!);
        detachedAssistants.push({ turn: t, anchorMs: detachAnchor, origIdx });
        changed = true;
        continue;
      }
      curGroup.turns.push(t);
    }
  }
  const sorted = [...groups].sort((a, b) => a.ms - b.ms || a.idx - b.idx);
  if (sorted.some((g, i) => g !== groups[i])) changed = true;
  const deduped: typeof sorted = [];
  for (const g of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && sameQuestion(prev, g)) {
      deduped[deduped.length - 1] = combineGroups(prev, g);
      changed = true;
      continue;
    }
    deduped.push(g);
  }

  // Re-home any detached historical assistant turns back to their true historical group (or fold into an existing reply).
  if (detachedAssistants.length) {
    detachedAssistants.sort(
      (a, b) =>
        a.anchorMs - b.anchorMs ||
        (a.turn.line_number ?? Infinity) - (b.turn.line_number ?? Infinity) ||
        a.origIdx - b.origIdx,
    );
    for (const { turn, anchorMs } of detachedAssistants) {
      let target: (typeof deduped)[number] | null = null;
      if (typeof turn.line_number === "number") {
        let bestLn = -Infinity;
        for (const g of deduped) {
          const u = g.turns[0];
          const uLn = u?.role === "user" && typeof u.line_number === "number" ? u.line_number : null;
          if (
            uLn !== null &&
            uLn < turn.line_number &&
            Number.isFinite(g.ms) &&
            g.ms <= anchorMs + EXACT_COPY_MS &&
            anchorMs - g.ms <= MERGE_MATCH_WINDOW_MS
          ) {
            if (uLn > bestLn) {
              bestLn = uLn;
              target = g;
            }
          }
        }
      }
      if (!target) {
        for (const g of deduped) {
          if (Number.isFinite(g.ms) && g.ms <= anchorMs + 2000) {
            target = g;
          }
        }
      }
      if (!target) {
        let bestDist = Infinity;
        for (const g of deduped) {
          if (!Number.isFinite(g.ms)) continue;
          const dist = Math.abs(g.ms - anchorMs);
          if (dist <= MERGE_MATCH_WINDOW_MS && dist < bestDist) {
            bestDist = dist;
            target = g;
          }
        }
      }
      if (!target) {
        deduped.unshift({ ms: anchorMs, idx: -1, turns: [turn] });
        continue;
      }

      const existingIdx = target.turns.findIndex((ex) => {
        if (ex.role !== "assistant") return false;
        if (typeof turn.line_number === "number" && ex.line_number === turn.line_number) return true;
        if (assistantContentMatches(ex, turn)) return true;
        return false;
      });
      if (existingIdx >= 0) {
        const ex = target.turns[existingIdx]!;
        const preferTurnAsBase = !ex.task_id && Boolean(turn.task_id);
        const res = preferTurnAsBase ? mergeAssistantReply(turn, ex) : mergeAssistantReply(ex, turn);
        target.turns[existingIdx] = res.next;
      } else {
        const headIsUser = target.turns[0]?.role === "user";
        const startPos = headIsUser ? 1 : 0;
        let insertAt = target.turns.length;
        const turnCreatedMs = toMs(turn.created_at ?? null) ?? anchorMs;
        for (let k = startPos; k < target.turns.length; k++) {
          const cur = target.turns[k]!;
          if (typeof turn.line_number === "number" && typeof cur.line_number === "number") {
            if (turn.line_number < cur.line_number) {
              insertAt = k;
              break;
            }
            continue;
          }
          const curMs = toMs(cur.created_at ?? null);
          if (curMs !== null && turnCreatedMs < curMs) {
            insertAt = k;
            break;
          }
        }
        target.turns.splice(insertAt, 0, turn);
      }
    }
  }

  // Relocate late-finishing non-user turns whose completion timestamp crosses subsequent user turns.
  const lateTurns: { turn: TimelineTurn; ms: number; fromGroupIdx: number; origPos: number }[] = [];
  let lateSeq = 0;
  for (let gi = 0; gi < deduped.length - 1; gi++) {
    const g = deduped[gi]!;
    const nextGroupMs = deduped[gi + 1]!.ms;
    if (!Number.isFinite(nextGroupMs)) continue;
    const hasUserHead = g.turns[0]?.role === "user";
    const startPos = hasUserHead ? 1 : 0;
    if (g.turns.length <= startPos) continue;
    const stay: TimelineTurn[] = hasUserHead ? [g.turns[0]!] : [];
    for (let k = startPos; k < g.turns.length; k++) {
      const r = g.turns[k]!;
      const rMs = toMs(r.created_at ?? null);
      if (rMs !== null && rMs > nextGroupMs + EXACT_COPY_MS) {
        lateTurns.push({ turn: r, ms: rMs, fromGroupIdx: gi, origPos: lateSeq++ });
        changed = true;
      } else {
        stay.push(r);
      }
    }
    g.turns = stay;
  }

  if (lateTurns.length) {
    lateTurns.sort((a, b) => a.ms - b.ms || a.origPos - b.origPos);
    for (const { turn, ms, fromGroupIdx } of lateTurns) {
      let targetIdx = fromGroupIdx + 1;
      for (let k = fromGroupIdx + 1; k < deduped.length; k++) {
        const gMs = deduped[k]!.ms;
        if (Number.isFinite(gMs) && gMs <= ms + EXACT_COPY_MS) {
          targetIdx = k;
        }
      }

      let folded = false;
      if (turn.role === "assistant") {
        for (let k = fromGroupIdx + 1; k <= targetIdx && !folded; k++) {
          const g = deduped[k]!;
          const exIdx = g.turns.findIndex((ex) => {
            if (ex.role !== "assistant") return false;
            if (typeof turn.line_number === "number" && ex.line_number === turn.line_number) return true;
            if (!assistantContentMatches(ex, turn)) return false;
            const oneRunOneSession =
              (Boolean(ex.task_id) && !turn.task_id) ||
              (Boolean(turn.task_id) && !ex.task_id);
            return oneRunOneSession || (fullKey(ex) !== "" && fullKey(ex) === fullKey(turn));
          });
          if (exIdx >= 0) {
            const ex = g.turns[exIdx]!;
            const exMs = toMs(ex.created_at ?? null);
            const preferTurnAsBase = !ex.task_id && Boolean(turn.task_id);
            const mergedReply = preferTurnAsBase ? mergeAssistantReply(turn, ex).next : mergeAssistantReply(ex, turn).next;
            if (exMs !== null && exMs < ms && (!Number.isFinite(g.ms) || exMs >= g.ms - 10_000)) {
              mergedReply.created_at = ex.created_at;
            }
            g.turns[exIdx] = mergedReply;
            folded = true;
          }
        }
      }

      if (!folded) {
        deduped[targetIdx]!.turns.push(turn);
      }
    }
  }

  // Deduplicate duplicate assistant replies and ensure non-user turns within each group are ordered chronologically.
  for (const g of deduped) {
    const hasUserHead = g.turns[0]?.role === "user";
    const replies = hasUserHead ? g.turns.slice(1) : g.turns;
    if (replies.length < 2) continue;
    const outReplies: TimelineTurn[] = [];
    let groupChanged = false;
    for (const r of replies) {
      if (r.role !== "assistant") {
        outReplies.push(r);
        continue;
      }
      const dupIdx = outReplies.findIndex((ex) => {
        if (ex.role !== "assistant") return false;
        if (typeof r.line_number === "number" && ex.line_number === r.line_number) return true;
        const oneRunOneSession =
          (Boolean(ex.task_id) && !r.task_id && typeof r.line_number === "number") ||
          (Boolean(r.task_id) && !ex.task_id && typeof ex.line_number === "number");
        if (oneRunOneSession && assistantContentMatches(ex, r)) return true;
        return false;
      });
      if (dupIdx >= 0) {
        const ex = outReplies[dupIdx]!;
        const preferRAsBase = !ex.task_id && Boolean(r.task_id);
        outReplies[dupIdx] = preferRAsBase ? mergeAssistantReply(r, ex).next : mergeAssistantReply(ex, r).next;
        groupChanged = true;
      } else {
        outReplies.push(r);
      }
    }
    const indexed = outReplies.map((turn, idx) => ({
      turn,
      idx,
      ms: toMs(turn.created_at ?? null) ?? toMs(turn.started_at ?? null) ?? Infinity,
    }));
    const sortedReplies = [...indexed].sort((a, b) => a.ms - b.ms || a.idx - b.idx);
    if (sortedReplies.some((item, i) => item !== indexed[i])) {
      groupChanged = true;
    }
    if (groupChanged) {
      g.turns = hasUserHead ? [g.turns[0]!, ...sortedReplies.map((s) => s.turn)] : sortedReplies.map((s) => s.turn);
      changed = true;
    }
  }

  return { turns: changed ? deduped.flatMap((g) => g.turns) : input, changed };
}

function sameQuestion(a: { ms: number; turns: TimelineTurn[] }, b: { ms: number; turns: TimelineTurn[] }): boolean {
  const ua = a.turns[0];
  const ub = b.turns[0];
  if (ua?.role !== "user" || ub?.role !== "user") return false;
  const key = fullKey(ua);
  if (!key || key !== fullKey(ub)) return false;
  if (!Number.isFinite(a.ms) || !Number.isFinite(b.ms)) return false;
  const apart = Math.abs(a.ms - b.ms);
  if (apart <= EXACT_COPY_MS) return true;
  const fromRun = (g: { turns: TimelineTurn[] }) => typeof g.turns[0]?.line_number !== "number";
  const fromSession = (g: { turns: TimelineTurn[] }) =>
    typeof g.turns[0]?.line_number === "number" &&
    !g.turns[0]?.task_id &&
    !g.turns.slice(1).some((r) => Boolean(r.task_id));
  const runAndCopy = (fromRun(a) && fromSession(b)) || (fromRun(b) && fromSession(a));
  if (!runAndCopy || apart > MERGE_MATCH_WINDOW_MS) return false;
  if (apart > 30_000 && a.turns.length > 1 && b.turns.length > 1) {
    const ra = a.turns[1]!;
    const rb = b.turns[1]!;
    const aSubstantive = ra.role === "assistant" && !STOPPED_REPLY_RE.test(String(ra.content ?? "")) && String(ra.content ?? "").trim().length > 0;
    const bSubstantive = rb.role === "assistant" && !STOPPED_REPLY_RE.test(String(rb.content ?? "")) && String(rb.content ?? "").trim().length > 0;
    if (aSubstantive && bSubstantive && !assistantContentMatches(ra, rb)) return false;
  }
  return true;
}

function combineGroups(a: { ms: number; idx: number; turns: TimelineTurn[] }, b: { ms: number; idx: number; turns: TimelineTurn[] }) {
  const [ua, ...ra] = a.turns;
  const [ub, ...rb] = b.turns;
  const user: TimelineTurn = {
    ...ub!,
    ...ua!,
    line_number: ua!.line_number ?? ub!.line_number,
    task_id: ua!.task_id ?? ub!.task_id,
    images: ua!.images ?? ub!.images,
    attachments: ua!.attachments ?? ub!.attachments,
  };
  const worth = (rs: TimelineTurn[]) => rs.filter((r) => !STOPPED_REPLY_RE.test(String(r.content ?? ""))).reduce((n, r) => n + String(r.content ?? "").length + turnStepCount(r) * 50, 0);
  const replies = worth(rb) > worth(ra) ? [...rb] : [...ra];
  const other = worth(rb) > worth(ra) ? ra : rb;
  if (replies[0] && other[0]) {
    const preferEarlierTime = shouldAdoptEarlierSessionTime(replies[0], other[0]);
    replies[0] = {
      ...replies[0],
      line_number: replies[0].line_number ?? other[0].line_number,
      task_id: replies[0].task_id ?? other[0].task_id,
      duration_ms: replies[0].duration_ms ?? other[0].duration_ms,
      ...(preferEarlierTime && other[0].created_at ? { created_at: other[0].created_at } : {}),
    };
  }
  for (const extra of other.slice(1)) {
    if (extra.role === "assistant" && STOPPED_REPLY_RE.test(String(extra.content ?? ""))) continue;
    const dup = replies.some(
      (ex) =>
        ex.role === extra.role &&
        ((typeof extra.line_number === "number" && ex.line_number === extra.line_number) ||
          (extra.role === "assistant" && assistantContentMatches(ex, extra))),
    );
    if (!dup) replies.push(extra);
  }
  return { ms: Math.min(a.ms, b.ms), idx: a.idx, turns: [user, ...replies] };
}

export function firstTurnDiffIndex(prev: TimelineTurn[], next: TimelineTurn[]): number {
  const minLen = Math.min(prev.length, next.length);
  for (let i = 0; i < minLen; i++) {
    if (prev[i] === next[i]) continue;
    try {
      if (JSON.stringify(prev[i]) === JSON.stringify(next[i])) continue;
    } catch (diagErr) {
      logServerDiagIfUnexpected("session-timeline.firstTurnDiffIndex.L884", diagErr);
    }
    return i;
  }
  return minLen;
}

export function computeTimelineMerge(currentTurns: TimelineTurn[], incoming: TimelineTurn[]): {
  merged: TimelineTurn[];
  changed: boolean;
  diffStart: number;
} {
  if (!incoming.length) {
    return { merged: currentTurns, changed: false, diffStart: currentTurns.length };
  }
  const mergedRaw = mergeSession(currentTurns, incoming);
  const normalized = normalizeTimeline(mergedRaw.turns);
  const slimmed = slimOlderTurnsForStorage(normalized.turns);
  const merged = slimmed.turns;
  const rawChanged = mergedRaw.changed || normalized.changed || slimmed.changed;
  if (!rawChanged) {
    return { merged: currentTurns, changed: false, diffStart: currentTurns.length };
  }
  const diffStart = firstTurnDiffIndex(currentTurns, merged);
  const changed = diffStart < currentTurns.length || merged.length !== currentTurns.length;
  return { merged, changed, diffStart };
}
