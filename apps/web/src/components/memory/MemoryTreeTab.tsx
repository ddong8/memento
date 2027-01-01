"use client";

import type { CSSProperties } from "react";
import dynamic from "next/dynamic";
import { parseScenario } from "@/lib/memory-entity";
import { Icon } from "@/components/aurora/Icon";
import { Skeleton } from "@/components/aurora/primitives";
import {
  CATEGORY_COLORS,
  countMemoryTreeLeaves,
  type MemoryTreeNode,
} from "@/components/memory/memory-types";

const OFFSCREEN_TREE_LEAF_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 112px" };

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);

const DIMENSIONS = [
  { id: null, label: "全部维度", color: "var(--aurora-fg2)" },
  { id: "project", label: "核心工程", color: "var(--aurora-success)" },
  { id: "architecture", label: "架构决策", color: "var(--aurora-info)" },
  { id: "rules", label: "工程铁律", color: "var(--aurora-danger)" },
  { id: "tools", label: "工具中台", color: "var(--aurora-warn)" },
  { id: "preference", label: "偏好习惯", color: "var(--aurora-accent)" },
] as const;

interface MemoryTreeTabProps {
  tree: MemoryTreeNode[];
  isLoading: boolean;
  selectedDimension: string | null;
  expandedPaths: Set<string>;
  copyFeedback: string | null;
  onSelectDimension: (dim: string | null) => void;
  onTogglePath: (path: string) => void;
  onCopyPath: (path: string) => void;
  onJumpToEntity: (entityIdOrName: string) => void;
}

export function MemoryTreeTab({
  tree,
  isLoading,
  selectedDimension,
  expandedPaths,
  copyFeedback,
  onSelectDimension,
  onTogglePath,
  onCopyPath,
  onJumpToEntity,
}: MemoryTreeTabProps) {
  return (
    <div className="space-y-2.5 memento-fade-in">
      {/* Dimension HUD Filter Bar inside scroll flow */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 text-[11px]">
        {DIMENSIONS.map((dim) => {
          const selected = selectedDimension === dim.id;
          return (
            <button
              key={dim.id ?? "all"}
              type="button"
              onClick={() => onSelectDimension(selected ? null : dim.id)}
              style={{
                borderColor: selected ? dim.color : "var(--aurora-border)",
                backgroundColor: selected
                  ? `color-mix(in srgb, ${dim.color} 14%, transparent)`
                  : "var(--aurora-surface-solid)",
              }}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg border font-medium whitespace-nowrap shrink-0 transition-[background-color,border-color,color] duration-150 hover:border-[var(--aurora-border-strong)] cursor-pointer"
            >
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: dim.color }} />
              <span style={{ color: selected ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>{dim.label}</span>
            </button>
          );
        })}
      </div>

      {isLoading ? (
        <div className="space-y-2.5 p-2">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={idx} className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2">
              <Skeleton width="38%" height={16} />
              <Skeleton width="88%" height={13} />
              <Skeleton width="72%" height={13} />
            </div>
          ))}
        </div>
      ) : tree.length === 0 ? (
        <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] bg-[var(--aurora-surface-solid)] rounded-2xl border border-[var(--aurora-border)]">
          未检索到符合条件的准则分支
        </div>
      ) : (
        tree.map((rootNode) => (
          <div
            key={rootNode.id}
            className="rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] overflow-hidden shadow-2xs"
          >
            {/* Tree Root Category Bar */}
            <div
              onClick={() => onTogglePath(rootNode.tree_path)}
              className="px-3 py-2.5 bg-[var(--aurora-chip)]/40 hover:bg-[var(--aurora-chip)] flex items-center justify-between gap-2 cursor-pointer transition-colors border-b border-[var(--aurora-border)]/60"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Icon
                  name={expandedPaths.has(rootNode.tree_path) ? "chevron_down" : "chevron_right"}
                  size={12}
                  className="text-[var(--aurora-fg3)] shrink-0"
                />
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: CATEGORY_COLORS[rootNode.category] || CATEGORY_COLORS.general }}
                />
                <span className="text-xs font-bold text-[var(--aurora-fg1)] font-mono truncate">
                  {rootNode.title || rootNode.name}
                </span>
                <span className="hidden sm:inline-block text-[11px] px-1.5 py-0.5 rounded-md bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg3)] font-mono truncate max-w-[160px]">
                  {rootNode.tree_path}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-[11px] font-mono text-[var(--aurora-fg4)] whitespace-nowrap">
                  {countMemoryTreeLeaves(rootNode)} 条准则
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCopyPath(rootNode.tree_path);
                  }}
                  className="p-1.5 rounded-md text-[11px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] cursor-pointer"
                  aria-label="复制路径"
                >
                  {copyFeedback === rootNode.tree_path ? "已复制" : <Icon name="copy" size={11} />}
                </button>
              </div>
            </div>

            {/* Tree Node Children */}
            {expandedPaths.has(rootNode.tree_path) && rootNode.children && (
              <div className="p-2 space-y-2">
                {rootNode.children.map((child) => {
                  // Scenario memories are JSON: show their name, project, mindset and keywords
                  const scenario = parseScenario(child.content);
                  const displayTitle = scenario?.name || child.title || child.name || child.key || "";
                  const showKeyPill = !scenario && Boolean(child.key) && child.key !== displayTitle;
                  return (
                    <div
                      key={child.id}
                      onClick={() => {
                        // Double synergy: jump & focus 3D
                        onJumpToEntity(child.name || child.key || child.tree_path);
                      }}
                      style={rootNode.children && rootNode.children.length > 8 ? OFFSCREEN_TREE_LEAF_STYLE : undefined}
                      className="p-2.5 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)]/60 border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150 group flex flex-col gap-1.5 overflow-hidden min-w-0"
                    >
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-info)] shrink-0" />
                          <span className="text-xs font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] transition-colors truncate min-w-0">
                            {displayTitle}
                          </span>
                          {scenario?.project && (
                            <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] shrink-0 max-w-[110px] truncate">
                              {scenario.project}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] font-mono text-[var(--aurora-fg4)] group-hover:text-[var(--aurora-accent)] shrink-0 flex items-center gap-0.5 whitespace-nowrap">
                          <span>对焦星晶</span>
                          <Icon name="chevron_right" size={10} />
                        </span>
                      </div>
                      {showKeyPill && (
                        <div className="pl-3 min-w-0 max-w-full">
                          <span className="block max-w-full truncate text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]">
                            {child.key}
                          </span>
                        </div>
                      )}

                      {scenario ? (
                        <>
                          {scenario.mindset && (
                            <div className="text-[12px] text-[var(--aurora-fg2)] leading-relaxed pl-3 line-clamp-3 min-w-0 break-words">
                              <MarkdownViewer content={scenario.mindset} compactText />
                            </div>
                          )}
                          {scenario.keywords.length > 0 && (
                            <div className="flex flex-wrap gap-1 pl-3">
                              {scenario.keywords.slice(0, 5).map((k, ki) => (
                                <span
                                  key={`${k}-${ki}`}
                                  className="text-[11px] px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]"
                                >
                                  {k}
                                </span>
                              ))}
                              {scenario.keywords.length > 5 && (
                                <span className="text-[11px] px-1 py-0.5 text-[var(--aurora-fg4)]">
                                  +{scenario.keywords.length - 5}
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      ) : (
                        child.content && (
                          <div className="text-[12px] text-[var(--aurora-fg2)] leading-relaxed pl-3 line-clamp-3 min-w-0 break-words">
                            <MarkdownViewer content={child.content} compactText />
                          </div>
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}
