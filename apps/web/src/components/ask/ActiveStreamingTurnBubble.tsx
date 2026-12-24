"use client";

import type { Translations } from "@/lib/i18n/zh-CN";
import { memo, useEffect, useState } from "react";
import { AssistantBubble } from "@/components/ask/bubbles";
import type { PendingFollowUpInput } from "@/lib/ask/followups";
import type { Source, Turn } from "@/lib/ask/turns";
import {
  ActiveStreamingTurnStore,
  findWaitingQuestionInTurn,
  findWaitingQuestionInTurns,
  type ActiveWaitingQuestion,
} from "@/lib/ask/streaming-turn-store";

export {
  ActiveStreamingTurnStore,
  findWaitingQuestionInTurn,
  findWaitingQuestionInTurns,
  type ActiveWaitingQuestion,
};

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
