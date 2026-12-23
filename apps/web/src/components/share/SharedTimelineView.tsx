"use client";

import { memo } from "react";
import { Chip } from "@/components/aurora/primitives";
import { ChatBubble } from "@/components/viewers/ConversationViewer";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { fmt, useI18n } from "@/lib/i18n";
import type { TimelineData } from "./types";

export const SharedTimelineView = memo(function SharedTimelineView({ data }: { data: TimelineData }) {
  const { t, locale } = useI18n();
  const s = t.share;

  return (
    <div className="space-y-6">
      {data.sessions.map((session) => (
        <section
          key={session.session_id || session.conversation_id}
          className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] shadow-[var(--aurora-card-shadow)] p-4 sm:p-6 min-w-0"
        >
          <div className="flex items-start justify-between gap-3 pb-3 mb-4 border-b border-[var(--aurora-border)]">
            <div className="min-w-0">
              <h2 className="m-0 text-[16px] sm:text-[17px] font-semibold tracking-[-0.015em] text-[var(--aurora-fg1)] break-words">
                {session.title}
              </h2>
              <div className="text-[12.5px] text-[var(--aurora-fg3)] mt-1 flex items-center gap-2 flex-wrap [font-variant-numeric:tabular-nums]">
                <span>{new Date(session.timestamp).toLocaleString(locale)}</span>
                <span>·</span>
                <span>{fmt(s.messagesCount, { count: session.message_count })}</span>
                {session.truncated && <Chip>{s.previewChip}</Chip>}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            {session.messages.map((m, i) => (
              <ChatBubble
                key={i}
                msg={{
                  id: i,
                  line_number: i,
                  role: m.role,
                  content: m.content,
                  tool_name: m.tool_name,
                  tool_input: m.tool_input,
                  timestamp: m.timestamp ?? null,
                }}
                locale={locale}
                t={t}
              />
            ))}
          </div>

          {session.artifacts.length > 0 && (
            <div className="mt-5 pt-4 border-t border-[var(--aurora-border)]">
              <div className="text-[12px] font-semibold text-[var(--aurora-fg3)] mb-2">
                {fmt(s.artifactsCount, { count: session.artifacts.length })}
              </div>
              <div className="space-y-2">
                {session.artifacts.map((a) => (
                  <details
                    key={a.id}
                    className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 px-3.5 py-2 text-[12.5px]"
                  >
                    <summary className="cursor-pointer font-medium text-[var(--aurora-fg2)] select-none">
                      [{a.doc_type}] {a.title}
                    </summary>
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--aurora-border)] overflow-x-auto">
                      <MarkdownViewer content={a.content || ""} />
                    </div>
                  </details>
                ))}
              </div>
            </div>
          )}
        </section>
      ))}
    </div>
  );
});
