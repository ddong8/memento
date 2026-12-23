"use client";

import { useCallback, useMemo, useRef, useState, type MutableRefObject } from "react";
import { api, authFetch, getApiBase } from "@/lib/api-client";
import { formatMediaFollowUpPlaceholder, steerableTaskId, type FollowUp } from "@/lib/ask/followups";
import type { ChatAttachment, Turn } from "@/lib/ask/turns";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskFollowUpQueueParams {
  activeConversationIdRef: MutableRefObject<string | null>;
  turnsRef: MutableRefObject<Turn[]>;
}

/**
 * Manages mid-run follow-ups: steering directly into a running task when supported
 * (including images and file attachments), queueing locally and on the server when not steerable,
 * and withdrawing queued items.
 */
export function useAskFollowUpQueue({
  activeConversationIdRef,
  turnsRef,
}: UseAskFollowUpQueueParams) {
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const followUpsRef = useRef<FollowUp[]>([]);
  const flushingFollowUpsRef = useRef(false);
  const followUpConvRef = useRef<string | null>(null);

  const waitingFollowUps = useMemo(
    () => followUps.filter((f) => f.status !== "sent"),
    [followUps],
  );
  const sentFollowUps = useMemo(
    () => followUps.filter((f) => f.status === "sent"),
    [followUps],
  );
  const sentFollowUpTexts = useMemo(
    () => sentFollowUps.map((f) => f.text),
    [sentFollowUps],
  );

  const updateFollowUps = useCallback((fn: (items: FollowUp[]) => FollowUp[]) => {
    followUpsRef.current = fn(followUpsRef.current);
    setFollowUps(followUpsRef.current);
  }, []);

  const dispatchFollowUp = useCallback(
    (text: string, images: string[], attachments: ChatAttachment[] = []) => {
      const at = Date.now();
      const id = `fu-${at}-${Math.random().toString(36).slice(2, 8)}`;
      const convId = activeConversationIdRef.current;
      followUpConvRef.current = convId;
      const hasMedia = images.length > 0 || attachments.length > 0;
      const displayText = text.trim() || formatMediaFollowUpPlaceholder(images.length, attachments);
      const taskId = steerableTaskId(turnsRef.current);
      if (!taskId) {
        updateFollowUps((items) => [
          ...items,
          {
            id,
            text,
            at,
            ...(images.length ? { images } : {}),
            ...(attachments.length ? { attachments } : {}),
            status: "queued",
          },
        ]);
        if (convId && text.trim() && !hasMedia) {
          api
            .queueAskFollowUp(convId, text)
            .then(
              (r) =>
                r?.queued &&
                updateFollowUps((items) => items.map((f) => (f.id === id ? { ...f, held: true } : f))),
            )
            .catch((err) => { logWebDiagIfUnexpected("useAskFollowUpQueue:useAskFollowUpQueue", err); });
        }
        return;
      }
      updateFollowUps((items) => [
        ...items,
        {
          id,
          text: text.trim() || displayText,
          at,
          ...(images.length ? { images } : {}),
          ...(attachments.length ? { attachments } : {}),
          status: "sending",
        },
      ]);
      const settle = (
        ok: boolean,
        held = false,
        serverImages?: string[],
        serverAttachments?: ChatAttachment[],
      ) =>
        updateFollowUps((items) =>
          items.map((f) => {
            if (f.id !== id || f.status !== "sending") return f;
            const nextImages = ok && Array.isArray(serverImages) && serverImages.length > 0 ? serverImages : f.images;
            const nextAttachments =
              ok && Array.isArray(serverAttachments) && serverAttachments.length > 0 ? serverAttachments : f.attachments;
            return {
              ...f,
              status: ok ? "sent" : "queued",
              held,
              ...(nextImages?.length ? { images: nextImages } : {}),
              ...(nextAttachments?.length ? { attachments: nextAttachments } : {}),
            };
          }),
        );
      authFetch(`${getApiBase()}/api/tasks/${taskId}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          input: text,
          ...(images.length ? { images } : {}),
          ...(attachments.length ? { attachments } : {}),
        }),
      })
        .then((res) => res.json().catch(() => ({})))
        .then((data: { ok?: boolean; queued?: boolean; images?: string[]; attachments?: ChatAttachment[] }) =>
          settle(Boolean(data?.ok), Boolean(data?.queued), data?.images, data?.attachments),
        )
        .catch(() => settle(false));
    },
    [activeConversationIdRef, turnsRef, updateFollowUps],
  );

  const removeWaitingFollowUp = useCallback(
    (item: FollowUp) => {
      updateFollowUps((items) => items.filter((x) => x.id !== item.id));
      const convId = followUpConvRef.current;
      if (item.held && convId) {
        void api.withdrawAskFollowUp(convId, item.text).catch((err) => { logWebDiagIfUnexpected("useAskFollowUpQueue:useAskFollowUpQueue:L86", err); });
      }
    },
    [updateFollowUps],
  );

  return {
    followUps,
    followUpsRef,
    flushingFollowUpsRef,
    followUpConvRef,
    waitingFollowUps,
    sentFollowUps,
    sentFollowUpTexts,
    updateFollowUps,
    dispatchFollowUp,
    removeWaitingFollowUp,
  };
}
