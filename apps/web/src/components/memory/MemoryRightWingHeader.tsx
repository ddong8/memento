"use client";

import { Icon } from "@/components/aurora/Icon";
import type { MemoryWingTab } from "@/components/memory/memory-types";

interface MemoryRightWingHeaderProps {
  activeTab: MemoryWingTab;
  totalLeaves: number;
  entityCount: number;
  edgeCount: number;
  selectedEntityName: string | null;
  treeFilter: string;
  onSelectTab: (tab: MemoryWingTab) => void;
  onCollapsePanel: () => void;
  onTreeFilterChange: (value: string) => void;
}

export function MemoryRightWingHeader({
  activeTab,
  totalLeaves,
  entityCount,
  edgeCount,
  selectedEntityName,
  treeFilter,
  onSelectTab,
  onCollapsePanel,
  onTreeFilterChange,
}: MemoryRightWingHeaderProps) {
  return (
    <div className="px-3 py-2 bg-[var(--aurora-surface-solid)]/80 border-b border-[var(--aurora-border)] shrink-0 space-y-1.5">
      {/* Mobile Back Button to 3D */}
      <div className="flex items-center justify-between gap-2 lg:hidden pb-1.5 border-b border-[var(--aurora-border)]">
        <button
          type="button"
          onClick={onCollapsePanel}
          className="px-2.5 py-1.5 min-h-[34px] rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-accent-soft)] text-xs font-semibold flex items-center gap-1.5 shrink-0 text-[var(--aurora-fg1)] border border-[var(--aurora-border)] cursor-pointer"
        >
          <Icon name="arrow_left" size={14} />
          <span>返回 3D 舞台</span>
        </button>
        <span className="text-[11px] font-mono text-[var(--aurora-fg3)] truncate tabular-nums">
          {totalLeaves || 0} 准则 · {entityCount} 星晶
        </span>
      </div>

      {/* 三列高级 KPI 态势磁贴（桌面端常驻顶部，手机端移入下方滚动区顶部避免吞掉半屏） */}
      <div className="hidden lg:grid lg:grid-cols-3 gap-1.5">
        {/* Tile 1: 知识准则条数 */}
        <div className="px-2.5 py-1.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
          <div>
            <div className="text-[11px] text-[var(--aurora-fg3)]">长效准则库</div>
            <div className="text-xs font-bold text-[var(--aurora-success)] font-mono mt-0.5 tabular-nums">
              {totalLeaves || 0} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">条</span>
            </div>
          </div>
          <div className="text-right">
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)]">
              分层索引
            </span>
          </div>
        </div>

        {/* Tile 2: 星云实体规模 */}
        <div className="px-2.5 py-1.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
          <div>
            <div className="text-[11px] text-[var(--aurora-fg3)]">知识星晶实体</div>
            <div className="text-xs font-bold text-[var(--aurora-info)] font-mono mt-0.5 tabular-nums">
              {entityCount} <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">星晶</span>
            </div>
          </div>
          <div className="text-right">
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-info-soft)] text-[var(--aurora-info)]">
              {edgeCount} 关联
            </span>
          </div>
        </div>

        {/* Tile 3: 梦境蒸馏进化 */}
        <div className="px-2.5 py-1.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] flex items-center justify-between">
          <div>
            <div className="text-[11px] text-[var(--aurora-fg3)]">夜间梦境提炼</div>
            <div className="text-xs font-bold text-[var(--aurora-accent)] font-mono mt-0.5">
              持续蒸馏 <span className="text-[11px] font-normal text-[var(--aurora-fg3)]">就绪</span>
            </div>
          </div>
          <div className="text-right">
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
              去重合并
            </span>
          </div>
        </div>
      </div>

      {/* Navigation Tabs Bar with Collapse Action */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5 min-w-0 flex-1">
            {(
              [
                { id: "tree", icon: "layers" as const, label: `知识准则树 (${totalLeaves || 0})` },
                { id: "entity", icon: "target" as const, label: `实体拓扑${selectedEntityName ? ` · ${selectedEntityName}` : ""}` },
                { id: "dreaming", icon: "moon" as const, label: "梦境提炼" },
                { id: "search", icon: "search" as const, label: "认知检索" },
                { id: "markdown", icon: "file_text" as const, label: "MEMORY.md" },
              ] as const
            ).map((tb) => (
              <button
                key={tb.id}
                type="button"
                onClick={() => onSelectTab(tb.id)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color] duration-150 border flex items-center gap-1.5 cursor-pointer shrink-0 ${
                  activeTab === tb.id
                    ? "bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border-[var(--aurora-accent)]/30 font-semibold"
                    : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <Icon name={tb.icon} size={12.5} />
                <span>{tb.label}</span>
              </button>
            ))}
          </div>

          {/* 收起面板让 3D 铺满全屏按钮 */}
          <button
            type="button"
            onClick={onCollapsePanel}
            className="hidden lg:inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors shadow-2xs shrink-0 cursor-pointer"
            aria-label="收起右侧面板"
          >
            <Icon name="sidebar" size={14} />
          </button>
        </div>

        {/* Filter search input (16px on mobile to prevent iOS Safari auto-zoom) */}
        {activeTab === "tree" && (
          <div className="relative w-full sm:w-64">
            <input
              type="text"
              value={treeFilter}
              onChange={(e) => onTreeFilterChange(e.target.value)}
              placeholder="过滤准则分支..."
              className="w-full pl-7 pr-8 py-1.5 text-[16px] sm:text-xs rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
            />
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] pointer-events-none">
              <Icon name="search" size={13} />
            </span>
            {treeFilter && (
              <button
                type="button"
                onClick={() => onTreeFilterChange("")}
                aria-label="清除搜索"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] cursor-pointer"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
