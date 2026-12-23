"use client";

import { memo } from "react";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { useI18n } from "@/lib/i18n";
import { formatToolDisplayName } from "@/lib/share-export";
import type { DailyData, MemoryData, MemoryNode } from "./types";

export const SharedDailyView = memo(function SharedDailyView({ data }: { data: DailyData }) {
  const { t } = useI18n();
  const s = t.share;
  const toolEntries = Object.entries(data.overview.tool_stats || {});

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 [font-variant-numeric:tabular-nums]">
        <div className="rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] p-4">
          <div className="text-[12px] text-[var(--aurora-fg3)]">{s.dailySessions}</div>
          <div className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)] mt-1">
            {data.overview.conversations.length}
          </div>
        </div>
        <div className="rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] p-4">
          <div className="text-[12px] text-[var(--aurora-fg3)]">{s.dailyMessages}</div>
          <div className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)] mt-1">
            {data.total_messages}
          </div>
        </div>
        <div className="col-span-2 sm:col-span-1 rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] p-4">
          <div className="text-[12px] text-[var(--aurora-fg3)]">{s.dailyTools}</div>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {toolEntries.length === 0 ? (
              <span className="text-[12px] text-[var(--aurora-fg4)]">—</span>
            ) : (
              toolEntries.map(([tool, count]) => (
                <span
                  key={tool}
                  className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border)]"
                >
                  {formatToolDisplayName(tool)} · {count}
                </span>
              ))
            )}
          </div>
        </div>
      </div>

      {data.summaries.length > 0 && (
        <div className="space-y-4">
          {data.summaries.map((item) => (
            <section
              key={item.id}
              className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-5 sm:p-6"
            >
              <div className="flex items-center justify-between gap-2 pb-3 mb-4 border-b border-[var(--aurora-border)]">
                <h2 className="m-0 text-[16px] font-semibold text-[var(--aurora-fg1)]">{item.title}</h2>
                {item.tool_id && (
                  <span className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
                    {formatToolDisplayName(item.tool_id)}
                  </span>
                )}
              </div>
              <MarkdownViewer content={item.summary} />
            </section>
          ))}
        </div>
      )}

      {data.overview.conversations.length > 0 && (
        <section className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[var(--aurora-border)] text-[13px] font-semibold text-[var(--aurora-fg2)]">
            {s.conversationIndex}
          </div>
          <div className="divide-y divide-[var(--aurora-border)]">
            {data.overview.conversations.map((c) => (
              <div key={c.id} className="px-5 py-3 flex items-center justify-between gap-3 text-[13px]">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)] shrink-0">
                    {formatToolDisplayName(c.tool_id)}
                  </span>
                  <span className="text-[var(--aurora-fg1)] truncate">{c.title}</span>
                </div>
                <span className="text-[11.5px] font-mono text-[var(--aurora-fg4)] shrink-0">
                  {c.user_messages}↑ {c.assistant_messages}↓
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
});

export const SharedMemoryView = memo(function SharedMemoryView({ data }: { data: MemoryData }) {
  const { t } = useI18n();
  const s = t.share;
  const byType = data.nodes.reduce<Record<string, MemoryNode[]>>((acc, n) => {
    (acc[n.type] = acc[n.type] || []).push(n);
    return acc;
  }, {});

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 [font-variant-numeric:tabular-nums]">
        <div className="rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] p-4">
          <div className="text-[12px] text-[var(--aurora-fg3)]">{s.memoryEntities}</div>
          <div className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)] mt-1">{data.total_entities}</div>
        </div>
        <div className="rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] p-4">
          <div className="text-[12px] text-[var(--aurora-fg3)]">{s.memoryRelations}</div>
          <div className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)] mt-1">{data.total_relations}</div>
        </div>
      </div>

      {Object.keys(byType)
        .sort()
        .map((type) => (
          <section
            key={type}
            className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] shadow-[var(--aurora-card-shadow)] p-4 sm:p-5"
          >
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-[var(--aurora-border)]">
              <span className="text-[13.5px] font-semibold text-[var(--aurora-fg1)]">
                {type}
              </span>
              <span className="text-[12px] text-[var(--aurora-fg4)] [font-variant-numeric:tabular-nums]">{byType[type].length}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {byType[type].map((n) => (
                <div
                  key={n.id}
                  className="rounded-xl bg-[var(--aurora-chip)]/50 border border-[var(--aurora-border)] p-3"
                >
                  <div className="text-[13.5px] font-medium text-[var(--aurora-fg1)]">{n.name}</div>
                  {n.summary && (
                    <div className="text-[12px] leading-relaxed text-[var(--aurora-fg3)] mt-1">
                      {n.summary}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
    </div>
  );
});
