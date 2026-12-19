import type { Turn } from "@/lib/ask/turns";

/** Only activate off-screen DOM recycling once the active slice reaches this turn count. */
export const VIRTUALIZE_TURN_THRESHOLD = 24;
/** Extra vertical buffer above and below the viewport kept mounted for smooth scrolling. */
export const DEFAULT_OVERSCAN_PX = 900;
/** Trailing turns kept mounted to protect live streaming, image decode, and auto-stick-to-bottom. */
export const DEFAULT_KEEP_ALIVE_TAIL = 4;

const MIN_TURN_HEIGHT = 56;
const MAX_ESTIMATED_TURN_HEIGHT = 960;

/**
 * Estimate a turn's rendered block height before ResizeObserver measures it.
 * Used as the initial placeholder height for never-mounted off-screen turns so
 * scrollbar proportions and jump-to-turn offsets stay close to reality.
 */
export function estimateTurnHeight(turn: Turn): number {
  const textLen = turn.content ? turn.content.length : 0;
  const lineBreaks = turn.content ? Math.min(30, (turn.content.match(/\n/g) || []).length) : 0;
  const imageRows = turn.images?.length ? Math.ceil(turn.images.length / 2) * 140 : 0;
  const attachmentRows = turn.attachments?.length ? Math.min(4, turn.attachments.length) * 44 : 0;

  if (turn.role === "user") {
    const textLines = Math.max(1, Math.ceil(textLen / 56) + Math.floor(lineBreaks * 0.6));
    const est = 46 + textLines * 22 + imageRows + attachmentRows;
    return Math.max(MIN_TURN_HEIGHT, Math.min(MAX_ESTIMATED_TURN_HEIGHT, est));
  }

  const textLines = Math.max(1, Math.ceil(textLen / 64) + Math.floor(lineBreaks * 0.75));
  const toolCallsHeight = turn.toolCalls?.length ? Math.min(6, turn.toolCalls.length) * 46 : 0;
  const thinkingHeight = turn.thinking ? Math.min(180, 48 + Math.ceil(turn.thinking.length / 180) * 20) : 0;
  const est = 84 + textLines * 23 + toolCallsHeight + thinkingHeight + imageRows + attachmentRows;
  return Math.max(88, Math.min(MAX_ESTIMATED_TURN_HEIGHT, est));
}

/**
 * Returns true if a static turn contains an unanswered QuestionPrompt tool call.
 * Such turns stay mounted so WaitingQuestionBanner can always scroll directly to them.
 */
export function hasPendingQuestionInTurn(turn: Turn): boolean {
  if (turn.role !== "assistant" || !turn.toolCalls?.length) return false;
  for (const tc of turn.toolCalls) {
    const events = tc.result?.events;
    if (!events?.length) continue;
    for (const ev of events) {
      if (ev.kind === "question" && (ev.status === "waiting" || !ev.status) && !ev.answer) {
        return true;
      }
    }
  }
  return false;
}

export interface VirtualWindowInput {
  heights: readonly number[];
  gapPx: number;
  scrollTop: number;
  viewportHeight: number;
  listOffsetTop?: number;
  overscanPx?: number;
  keepAliveTailCount?: number;
  pinnedLocalIndices?: readonly number[];
  virtualizeThreshold?: number;
}

export interface VirtualWindowResult {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  mountedIndices: Set<number>;
  offsets: number[];
  totalHeight: number;
}

/**
 * Binary-search prefix offsets to compute the bidirectional visible window + overscan
 * plus mandatory keep-alive turns (tail/streaming turns and pinned anchor turns).
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindowResult {
  const {
    heights,
    gapPx,
    scrollTop,
    viewportHeight,
    listOffsetTop = 0,
    overscanPx = DEFAULT_OVERSCAN_PX,
    keepAliveTailCount = DEFAULT_KEEP_ALIVE_TAIL,
    pinnedLocalIndices,
    virtualizeThreshold = VIRTUALIZE_TURN_THRESHOLD,
  } = input;

  const count = heights.length;
  const offsets = new Array<number>(count);
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    offsets[i] = cursor;
    cursor += Math.max(MIN_TURN_HEIGHT, heights[i] || MIN_TURN_HEIGHT);
    if (i < count - 1) cursor += gapPx;
  }
  const totalHeight = cursor;

  if (count === 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: -1,
      mountedIndices: new Set<number>(),
      offsets,
      totalHeight: 0,
    };
  }

  // Below threshold or no measurable viewport yet -> mount all rows directly.
  if (count < virtualizeThreshold || viewportHeight <= 0) {
    const all = new Set<number>();
    for (let i = 0; i < count; i++) all.add(i);
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: count - 1,
      mountedIndices: all,
      offsets,
      totalHeight,
    };
  }

  const relTop = Math.max(0, scrollTop - listOffsetTop - overscanPx);
  const relBottom = Math.max(0, scrollTop - listOffsetTop + viewportHeight + overscanPx);

  // First index whose bottom edge >= relTop
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midBottom = offsets[mid]! + Math.max(MIN_TURN_HEIGHT, heights[mid] || MIN_TURN_HEIGHT);
    if (midBottom < relTop) lo = mid + 1;
    else hi = mid;
  }
  const startIndex = lo;

  // Last index whose top edge <= relBottom
  lo = startIndex;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! <= relBottom) lo = mid;
    else hi = mid - 1;
  }
  const endIndex = Math.max(startIndex, lo);

  const mountedIndices = new Set<number>();
  for (let i = startIndex; i <= endIndex; i++) {
    mountedIndices.add(i);
  }

  // Always keep trailing turns alive to protect streaming bubble, images & stick-to-bottom.
  const tailStart = Math.max(0, count - Math.max(0, keepAliveTailCount));
  for (let i = tailStart; i < count; i++) {
    mountedIndices.add(i);
  }

  // Always keep explicitly pinned anchor turns alive (e.g., jumped-to message, waiting question).
  if (pinnedLocalIndices) {
    for (const idx of pinnedLocalIndices) {
      if (idx >= 0 && idx < count) mountedIndices.add(idx);
    }
  }

  return {
    virtualized: true,
    startIndex,
    endIndex,
    mountedIndices,
    offsets,
    totalHeight,
  };
}

/**
 * Compute target scrollTop that vertically centers a given local turn index inside the scroll viewport.
 */
export function resolveTurnScrollOffset(
  offsets: readonly number[],
  heights: readonly number[],
  localIndex: number,
  listOffsetTop: number,
  viewportHeight: number,
): number {
  if (localIndex < 0 || localIndex >= offsets.length) return 0;
  const itemTop = listOffsetTop + offsets[localIndex]!;
  const itemHeight = heights[localIndex] ?? MIN_TURN_HEIGHT;
  const centered = itemTop - Math.max(0, (viewportHeight - itemHeight) / 2);
  return Math.max(0, Math.round(centered));
}
