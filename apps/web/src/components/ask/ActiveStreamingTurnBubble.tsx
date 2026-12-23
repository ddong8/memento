"use client";

import type { Translations } from "@/lib/i18n/zh-CN";
import { memo, useEffect, useState } from "react";
import { AssistantBubble } from "@/components/ask/bubbles";
import type { PendingFollowUpInput } from "@/lib/ask/followups";
import type { Source, Turn } from "@/lib/ask/turns";

export interface ActiveWaitingQuestion {
  question: {
    id?: string;
    question?: string;
    status?: string;
    answer?: string;
  };
  taskId?: string;
  device: string;
}

export function findWaitingQuestionInTurn(turn: Turn | null | undefined): ActiveWaitingQuestion | null {
  if (!turn?.toolCalls) return null;
  for (const tc of turn.toolCalls) {
    const events = tc.result?.events;
    if (events && Array.isArray(events)) {
      const q = events.find(
        (e) => e.kind === "question" && (e.status === "waiting" || !e.status) && !e.answer,
      );
      if (q) {
        return {
          question: q as ActiveWaitingQuestion["question"],
          taskId: tc.result?.task_id || tc.id,
          device: tc.result?.device_name || tc.device_name || "",
        };
      }
    }
  }
  return null;
}

export function findWaitingQuestionInTurns(turns: readonly Turn[]): ActiveWaitingQuestion | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const found = findWaitingQuestionInTurn(turns[i]);
    if (found) return found;
  }
  return null;
}

function sameWaitingQuestion(a: ActiveWaitingQuestion | null, b: ActiveWaitingQuestion | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.taskId === b.taskId &&
    a.device === b.device &&
    a.question.id === b.question.id &&
    a.question.question === b.question.question &&
    a.question.status === b.question.status &&
    a.question.answer === b.question.answer
  );
}

/** Isolated external store for the active streaming turn so token deltas don't re-render the whole page. */
export class ActiveStreamingTurnStore {
  private current: Turn | null = null;
  private waitingQuestion: ActiveWaitingQuestion | null = null;
  private listeners = new Set<(turn: Turn | null) => void>();

  get(): Turn | null {
    return this.current;
  }

  getWaitingQuestion(): ActiveWaitingQuestion | null {
    return this.waitingQuestion;
  }

  set(turn: Turn | null) {
    this.current = turn;
    const nextWaiting = findWaitingQuestionInTurn(turn);
    if (!sameWaitingQuestion(this.waitingQuestion, nextWaiting)) {
      this.waitingQuestion = nextWaiting;
    }
    for (const l of this.listeners) {
      l(turn);
    }
  }

  subscribe(listener: (turn: Turn | null) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const ActiveStreamingTurnBubble = memo(function ActiveStreamingTurnBubble({
  store,
  index,
  isReconnecting,
  prevUserCreatedAt,
  prevUserContent,
  onSourcesClick,
  onSmartCompactAndRetry,
  onShareTurn,
  pendingFollowUps,
  t,
}: {
  store: ActiveStreamingTurnStore;
  index: number;
  isReconnecting: boolean;
  prevUserCreatedAt?: string;
  prevUserContent?: string;
  onSourcesClick: (sources: Source[]) => void;
  onSmartCompactAndRetry: (sid?: string) => void;
  onShareTurn?: (index: number) => void;
  pendingFollowUps?: readonly PendingFollowUpInput[];
  t: Translations;
}) {
  const [turn, setTurn] = useState<Turn | null>(() => store.get());

  useEffect(() => {
    return store.subscribe((newTurn) => {
      setTurn(newTurn ? { ...newTurn } : null);
    });
  }, [store]);

  if (!turn) return null;

  return (
    <div className="flex-1 min-w-0">
      <AssistantBubble
        index={index}
        turn={turn}
        isLast={true}
        streaming={true}
        isReconnecting={isReconnecting}
        prevUserCreatedAt={prevUserCreatedAt}
        prevUserContent={prevUserContent}
        onSourcesClick={onSourcesClick}
        onSmartCompactAndRetry={onSmartCompactAndRetry}
        onShareTurn={onShareTurn}
        pendingFollowUps={pendingFollowUps}
        t={t}
      />
    </div>
  );
});
