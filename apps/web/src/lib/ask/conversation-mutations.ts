import type { AskConversationSummary } from "@/lib/api-client";

interface PendingSlot<T> {
  value: T;
  seq: number;
  settled: boolean;
}

export interface ConversationMutationTracker {
  currentSeq: () => number;
  beginPin: (id: string, pinned: boolean) => number;
  finishPin: (id: string, seq: number) => void;
  rollbackPin: (id: string, seq: number) => boolean;
  beginTitle: (id: string, title: string) => number;
  finishTitle: (id: string, seq: number) => void;
  rollbackTitle: (id: string, seq: number) => boolean;
  reconcileList: (list: AskConversationSummary[], fetchStartSeq: number) => AskConversationSummary[];
  pendingPinOf: (id: string) => boolean | undefined;
  pendingTitleOf: (id: string) => string | undefined;
  clear: () => void;
}

/**
 * Guards optimistic conversation list mutations (pin/unpin, rename) against concurrent
 * `GET /api/ask/conversations` responses that were initiated before the PATCH settled.
 *
 * Ordering invariant:
 * - `begin*` reserves a sequence number `seq` and marks the slot unsettled.
 * - `finish*` marks the slot settled and advances its `seq` to a new `settleSeq`.
 *   Any list fetch whose `fetchStartSeq < settleSeq` started before the server finished
 *   committing the PATCH + busting cache, so it yields to the mutated field.
 * - Once a list fetch with `fetchStartSeq >= settleSeq` completes, the settled slot is
 *   retired and server truth becomes authoritative (allowing updates from other devices).
 */
export function createConversationMutationTracker(): ConversationMutationTracker {
  let seq = 0;
  const pinSlots = new Map<string, PendingSlot<boolean>>();
  const titleSlots = new Map<string, PendingSlot<string>>();

  const beginSlot = <T,>(slots: Map<string, PendingSlot<T>>, id: string, value: T): number => {
    seq += 1;
    slots.set(id, { value, seq, settled: false });
    return seq;
  };

  const finishSlot = <T,>(slots: Map<string, PendingSlot<T>>, id: string, opSeq: number): void => {
    const cur = slots.get(id);
    if (!cur || cur.seq !== opSeq) return;
    seq += 1;
    slots.set(id, { value: cur.value, seq, settled: true });
  };

  const rollbackSlot = <T,>(slots: Map<string, PendingSlot<T>>, id: string, opSeq: number): boolean => {
    const cur = slots.get(id);
    if (!cur || cur.settled || cur.seq !== opSeq) return false;
    slots.delete(id);
    return true;
  };

  return {
    currentSeq: () => seq,
    beginPin: (id, pinned) => beginSlot(pinSlots, id, pinned),
    finishPin: (id, opSeq) => finishSlot(pinSlots, id, opSeq),
    rollbackPin: (id, opSeq) => rollbackSlot(pinSlots, id, opSeq),
    beginTitle: (id, title) => beginSlot(titleSlots, id, title),
    finishTitle: (id, opSeq) => finishSlot(titleSlots, id, opSeq),
    rollbackTitle: (id, opSeq) => rollbackSlot(titleSlots, id, opSeq),
    reconcileList: (list, fetchStartSeq) => {
      const seen = new Set<string>();
      const out = list.map((item) => {
        seen.add(item.id);
        let nextItem = item;

        const pinSlot = pinSlots.get(item.id);
        if (pinSlot) {
          if (!pinSlot.settled || fetchStartSeq < pinSlot.seq) {
            if (Boolean(nextItem.config?.pinned) !== pinSlot.value) {
              nextItem = {
                ...nextItem,
                config: { ...(nextItem.config || {}), pinned: pinSlot.value },
              };
            }
          } else {
            pinSlots.delete(item.id);
          }
        }

        const titleSlot = titleSlots.get(item.id);
        if (titleSlot) {
          if (!titleSlot.settled || fetchStartSeq < titleSlot.seq) {
            if (nextItem.title !== titleSlot.value) {
              nextItem = { ...nextItem, title: titleSlot.value };
            }
          } else {
            titleSlots.delete(item.id);
          }
        }

        return nextItem;
      });

      // Prune settled entries for items no longer returned in this fresh list
      for (const [id, slot] of pinSlots) {
        if (!seen.has(id) && slot.settled && fetchStartSeq >= slot.seq) pinSlots.delete(id);
      }
      for (const [id, slot] of titleSlots) {
        if (!seen.has(id) && slot.settled && fetchStartSeq >= slot.seq) titleSlots.delete(id);
      }

      return out;
    },
    pendingPinOf: (id) => {
      const slot = pinSlots.get(id);
      return slot && !slot.settled ? slot.value : undefined;
    },
    pendingTitleOf: (id) => {
      const slot = titleSlots.get(id);
      return slot && !slot.settled ? slot.value : undefined;
    },
    clear: () => {
      pinSlots.clear();
      titleSlots.clear();
    },
  };
}
