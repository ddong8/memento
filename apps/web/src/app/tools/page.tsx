"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api, type ToolSummary } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import ToolCard from "@/components/dashboard/ToolCard";
import { Icon } from "@/components/aurora/Icon";
import { Glass, Skeleton, TopBar } from "@/components/aurora/primitives";

export type ToolSourceFilter = "all" | "external" | "dev";

export const EXTERNAL_CHAT_TOOL_IDS: ReadonlySet<string> = new Set([
  "claude_desktop",
  "claude_web",
  "chatgpt",
  "gemini_app",
  "external_chat",
]);

export function isExternalChatTool(toolId: string): boolean {
  return EXTERNAL_CHAT_TOOL_IDS.has(toolId.trim().toLowerCase());
}

export default function ToolsPage() {
  const [tools, setTools] = useState<ToolSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<ToolSourceFilter>("all");
  const { t } = useI18n();

  useEffect(() => {
    let alive = true;
    api
      .getTools()
      .then((list) => {
        if (alive) setTools(Array.isArray(list) ? list : []);
      })
      .catch(console.error)
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const { externalTools, devTools, filteredTools } = useMemo(() => {
    const external: ToolSummary[] = [];
    const dev: ToolSummary[] = [];
    for (const tl of tools) {
      if (isExternalChatTool(tl.id)) {
        external.push(tl);
      } else {
        dev.push(tl);
      }
    }
    const filtered =
      filter === "external" ? external : filter === "dev" ? dev : tools;
    return { externalTools: external, devTools: dev, filteredTools: filtered };
  }, [tools, filter]);

  const filterTabs: { id: ToolSourceFilter; label: string; count: number }[] = [
    { id: "all", label: t.tools.filterAll, count: tools.length },
    { id: "external", label: t.tools.filterExternal, count: externalTools.length },
    { id: "dev", label: t.tools.filterDev, count: devTools.length },
  ];

  const subtitle = loading
    ? undefined
    : filter === "all"
      ? `${tools.length} ${t.nav.tools}`
      : `${filteredTools.length} / ${tools.length} ${t.nav.tools}`;

  const emptyMeta =
    filter === "external"
      ? {
          icon: "message" as const,
          title: t.tools.emptyExternalTitle,
          desc: t.tools.emptyExternalDesc,
          showImportLink: true,
        }
      : filter === "dev"
        ? {
            icon: "terminal" as const,
            title: t.tools.emptyDevTitle,
            desc: t.tools.emptyDevDesc,
            showImportLink: false,
          }
        : {
            icon: "layers" as const,
            title: t.tools.emptyAllTitle,
            desc: t.tools.emptyAllDesc,
            showImportLink: true,
          };

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar title={t.tools.title} subtitle={subtitle} />

      {/* Segmented Source Filter Pills */}
      <div className="mb-4 sm:mb-5">
        <div
          role="tablist"
          aria-label={t.tools.title}
          data-testid="tools-source-filters"
          className="memento-segmented-track w-full flex-wrap sm:w-auto"
          style={{ display: "inline-flex" }}
        >
          {filterTabs.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`tools-filter-${tab.id}`}
                onClick={() => setFilter(tab.id)}
                className="memento-segmented-pill min-h-[34px] flex-1 whitespace-nowrap sm:flex-none"
              >
                <span>{tab.label}</span>
                <span
                  data-testid={`tools-filter-count-${tab.id}`}
                  className="inline-flex min-w-[20px] items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold"
                  style={{
                    background: active ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                    color: active ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {loading && tools.length === 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Glass key={i} padding={18} radius={16} className="space-y-3">
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <Skeleton width={36} height={36} radius={10} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                  <Skeleton width="55%" height={15} />
                  <Skeleton width="35%" height={11} />
                </div>
              </div>
              <Skeleton width="100%" height={12} />
              <Skeleton width="76%" height={12} />
            </Glass>
          ))}
        </div>
      ) : filteredTools.length === 0 ? (
        <Glass padding="clamp(24px, 4vw, 36px)" radius={20}>
          <div
            data-testid="tools-empty-state"
            className="mx-auto flex max-w-md flex-col items-center text-center"
          >
            <div
              className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl"
              style={{
                background: "var(--aurora-surface-mute)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg3)",
              }}
            >
              <Icon name={emptyMeta.icon} size={20} />
            </div>
            <h2
              className="m-0 text-[15px] font-semibold"
              style={{ color: "var(--aurora-fg1)" }}
            >
              {emptyMeta.title}
            </h2>
            <p
              className="mt-1.5 mb-0 text-[13px] leading-relaxed"
              style={{ color: "var(--aurora-fg3)" }}
            >
              {emptyMeta.desc}
            </p>
            {emptyMeta.showImportLink && (
              <Link
                href="/profile"
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[12.5px] font-medium transition-colors"
                style={{
                  background: "var(--aurora-accent-soft)",
                  border: "1px solid var(--aurora-accent-border)",
                  color: "var(--aurora-accent)",
                }}
              >
                <Icon name="upload" size={14} />
                <span>{t.tools.goImportChats}</span>
              </Link>
            )}
          </div>
        </Glass>
      ) : (
        <div
          data-testid="tools-grid"
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4"
        >
          {filteredTools.map((tl) => (
            <ToolCard key={tl.id} tool={tl} />
          ))}
        </div>
      )}
    </div>
  );
}
