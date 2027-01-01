"use client";

import type { CSSProperties } from "react";
import dynamic from "next/dynamic";
import type { EntityDetail } from "@/lib/memory-entity";
import { Icon } from "@/components/aurora/Icon";
import type { GalaxyNode } from "@/components/memory/MemoryGalaxy3D";
import { TYPE_COLORS } from "@/components/memory/memory-types";

const OFFSCREEN_RELATION_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 40px" };
const OFFSCREEN_OBSERVATION_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 88px" };
const OFFSCREEN_ENTITY_CARD_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 64px" };

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);

const ENTITY_TYPE_CHIPS = [
  { id: "", label: "全部" },
  { id: "project", label: "项目" },
  { id: "tool", label: "工具" },
  { id: "concept", label: "概念" },
  { id: "technology", label: "技术" },
  { id: "person", label: "人物" },
] as const;

interface MemoryEntityTabProps {
  selectedEntity: EntityDetail | null;
  totalNodesCount: number;
  filteredEntityNodes: GalaxyNode[];
  visibleEntityNodes: GalaxyNode[];
  entitySearchQuery: string;
  entityVisibleCount: number;
  filterType: string;
  onSelectNode: (node: GalaxyNode | null) => void;
  onJumpToEntity: (entityIdOrName: string) => void;
  onSearchQueryChange: (q: string) => void;
  onFilterTypeChange: (type: string) => void;
  onLoadMore: () => void;
}

export function MemoryEntityTab({
  selectedEntity,
  totalNodesCount,
  filteredEntityNodes,
  visibleEntityNodes,
  entitySearchQuery,
  entityVisibleCount,
  filterType,
  onSelectNode,
  onJumpToEntity,
  onSearchQueryChange,
  onFilterTypeChange,
  onLoadMore,
}: MemoryEntityTabProps) {
  return (
    <div className="space-y-3 memento-fade-in">
      {selectedEntity ? (
        <div className="space-y-3">
          {/* Entity Header Banner */}
          <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap shadow-2xs overflow-hidden">
            <div className="space-y-1 min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <span
                  className="w-3 h-3 rounded-full shadow-xs shrink-0"
                  style={{ backgroundColor: TYPE_COLORS[selectedEntity.type] || TYPE_COLORS.default }}
                />
                <h2 className="text-sm font-bold text-[var(--aurora-fg1)] font-mono break-all">
                  {selectedEntity.name}
                </h2>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] font-semibold shrink-0">
                  {selectedEntity.type}
                </span>
              </div>
              <div className="text-xs text-[var(--aurora-fg2)] leading-relaxed">
                {selectedEntity.summary ? (
                  <MarkdownViewer content={selectedEntity.summary} compactText />
                ) : (
                  "暂无摘要，已建立跨终端记忆索引"
                )}
              </div>
            </div>
            <button
              onClick={() => onSelectNode(null)}
              className="text-xs text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] flex items-center gap-1 shrink-0"
            >
              <Icon name="close" size={11} />
              <span>返回实体列表</span>
            </button>
          </div>

          {/* Relations Grid: Outgoing & Incoming Synapses */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {/* Outgoing Relations */}
            <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg2)]">
                <span>指向关联 (Outgoing)</span>
                <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                  {selectedEntity.outgoing_relations.length} 个关联
                </span>
              </div>
              {selectedEntity.outgoing_relations.length === 0 ? (
                <div className="text-[11px] text-[var(--aurora-fg4)] py-2 text-center">暂无</div>
              ) : (
                <div className="space-y-1.5">
                  {selectedEntity.outgoing_relations.map((rel, idx) => (
                    <div
                      key={idx}
                      onClick={() => onJumpToEntity(rel.target_name)}
                      style={selectedEntity.outgoing_relations.length > 8 ? OFFSCREEN_RELATION_STYLE : undefined}
                      className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150 flex items-center justify-between gap-2 text-xs group"
                    >
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <span className="text-[10px] font-mono text-[var(--aurora-accent)] shrink-0">
                          --[{rel.relation}]--&gt;
                        </span>
                        <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                          {rel.target_name}
                        </span>
                      </div>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] shrink-0">
                        {rel.target_type}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Incoming Relations */}
            <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg2)]">
                <span>被指关联 (Incoming)</span>
                <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                  {selectedEntity.incoming_relations.length} 个关联
                </span>
              </div>
              {selectedEntity.incoming_relations.length === 0 ? (
                <div className="text-[11px] text-[var(--aurora-fg4)] py-2 text-center">暂无</div>
              ) : (
                <div className="space-y-1.5">
                  {selectedEntity.incoming_relations.map((rel, idx) => (
                    <div
                      key={idx}
                      onClick={() => onJumpToEntity(rel.source_name)}
                      style={selectedEntity.incoming_relations.length > 8 ? OFFSCREEN_RELATION_STYLE : undefined}
                      className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150 flex items-center justify-between gap-2 text-xs group"
                    >
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                          {rel.source_name}
                        </span>
                        <span className="text-[10px] font-mono text-[var(--aurora-accent)] shrink-0">
                          --[{rel.relation}]--&gt;
                        </span>
                      </div>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] shrink-0">
                        {rel.source_type}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Observations Timeline */}
          <div className="p-3.5 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2.5">
            <div className="flex items-center justify-between text-xs font-bold text-[var(--aurora-fg1)]">
              <div className="flex items-center gap-1.5">
                <Icon name="clock" size={12} className="text-[var(--aurora-accent)]" />
                <span>历史会话真实观察记录 (Observations)</span>
              </div>
              <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                {selectedEntity.observations.length} 条
              </span>
            </div>
            {selectedEntity.observations.length === 0 ? (
              <div className="text-[11px] text-[var(--aurora-fg4)] py-3 text-center">
                暂无底层观察沉淀，该实体由系统规则或准则定义派生
              </div>
            ) : (
              <div className="space-y-2">
                {selectedEntity.observations.map((obs, i) => (
                  <div
                    key={i}
                    style={selectedEntity.observations.length > 8 ? OFFSCREEN_OBSERVATION_STYLE : undefined}
                    className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg2)] leading-relaxed space-y-1"
                  >
                    <MarkdownViewer content={obs.content} compactText />
                    {obs.observed_at && (
                      <div className="text-[11px] font-mono text-[var(--aurora-fg4)] text-right">
                        {new Date(obs.observed_at).toLocaleString()}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* When no entity selected: show all entities grid for quick selection */
        <div className="space-y-3">
          <div className="p-3 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--aurora-fg2)] font-medium">
                知识图谱实体星阵（点击对焦 3D 认知星晶）
              </span>
              <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                显示 {filteredEntityNodes.length} / 共 {totalNodesCount} 个
              </span>
            </div>

            {/* Instant Entity Search Input */}
            <div className="relative flex items-center">
              <input
                type="text"
                value={entitySearchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                placeholder="搜索实体名称、类型或摘要..."
                className="w-full bg-[var(--aurora-surface)] border border-[var(--aurora-border)] rounded-xl py-1.5 pl-8 pr-8 text-[16px] sm:text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)] transition-[border-color,box-shadow] duration-150"
              />
              <span className="absolute left-2.5 text-[var(--aurora-fg4)] pointer-events-none">
                <Icon name="search" size={12} />
              </span>
              {entitySearchQuery && (
                <button
                  onClick={() => onSearchQueryChange("")}
                  className="absolute right-2 text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] p-0.5"
                >
                  <Icon name="close" size={10} />
                </button>
              )}
            </div>

            {/* Entity Type Filter Chips */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar text-[11px]">
              {ENTITY_TYPE_CHIPS.map((chip) => {
                const isActive = filterType === chip.id;
                return (
                  <button
                    key={chip.id}
                    onClick={() => onFilterTypeChange(chip.id)}
                    className={`px-2 py-0.5 rounded-full font-mono transition-[background-color,border-color,color] duration-150 shrink-0 border ${
                      isActive
                        ? "bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] border-[var(--aurora-accent)]/40 font-semibold"
                        : "bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border-transparent hover:text-[var(--aurora-fg1)]"
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          {filteredEntityNodes.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--aurora-fg4)] rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
              未找到与 “{entitySearchQuery || filterType}” 匹配的实体星晶
            </div>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 lg:max-h-[520px] lg:overflow-y-auto lg:pr-1">
                {visibleEntityNodes.map((node) => (
                  <div
                    key={node.id}
                    onClick={() => onSelectNode(node)}
                    style={visibleEntityNodes.length > 8 ? OFFSCREEN_ENTITY_CARD_STYLE : undefined}
                    className="p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] cursor-pointer transition-[background-color,border-color] duration-150 flex flex-col justify-between gap-1 group"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 truncate">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: TYPE_COLORS[node.type] || TYPE_COLORS.default }}
                        />
                        <span className="text-xs font-bold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                          {node.name}
                        </span>
                      </div>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                        {node.type}
                      </span>
                    </div>
                    {node.summary && (
                      <p className="text-[11.5px] text-[var(--aurora-fg3)] line-clamp-1 leading-normal">
                        {node.summary.replace(/[#*`>_~[\]]+/g, "")}
                      </p>
                    )}
                  </div>
                ))}
              </div>
              {filteredEntityNodes.length > entityVisibleCount && (
                <div className="text-center pt-1">
                  <button
                    type="button"
                    onClick={onLoadMore}
                    className="px-3.5 py-1.5 rounded-lg border border-dashed border-[var(--aurora-border)] text-xs text-[var(--aurora-fg2)] hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
                  >
                    显示更多（已加载 {entityVisibleCount} / {filteredEntityNodes.length} 个实体）
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
