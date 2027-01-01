"use client";

import type { CSSProperties } from "react";
import dynamic from "next/dynamic";
import type { EntityDetail } from "@/lib/memory-entity";
import { Icon } from "@/components/aurora/Icon";
import { TYPE_COLORS } from "@/components/memory/memory-types";

const OFFSCREEN_INSPECTOR_REL_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 38px" };
const OFFSCREEN_INSPECTOR_OBS_STYLE: CSSProperties = { contentVisibility: "auto", containIntrinsicSize: "auto 84px" };

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false },
);

interface MemoryHolographicInspectorProps {
  entity: EntityDetail;
  onClose: () => void;
  onJumpToEntity: (entityIdOrName: string) => void;
  onCopyName: (name: string) => void;
  onOpenSidePanel: () => void;
}

export function MemoryHolographicInspector({
  entity,
  onClose,
  onJumpToEntity,
  onCopyName,
  onOpenSidePanel,
}: MemoryHolographicInspectorProps) {
  const mergedAliases = (entity.aliases ?? []).filter((a) => a.merged_at);

  return (
    <>
      {/* Mobile Backdrop to prevent touch bleed */}
      <div
        onClick={onClose}
        className="sm:hidden absolute inset-0 z-25 bg-black/50 memento-backdrop-scrim memento-fade-in"
      />
      <div
        onTouchStart={(e) => e.stopPropagation()}
        className="absolute z-30 max-sm:inset-x-2 max-sm:bottom-2 max-sm:max-h-[70dvh] sm:top-14 sm:right-3 sm:bottom-3 sm:w-[380px] xl:w-[440px] rounded-2xl bg-[var(--aurora-surface-solid)]/96 backdrop-blur-xl border border-[var(--aurora-border-strong)] shadow-2xl flex flex-col overflow-hidden memento-slide-in-right pointer-events-auto"
      >
        {/* Mobile Drag Handle */}
        <div className="w-10 h-1 rounded-full bg-[var(--aurora-border-strong)] mx-auto my-1.5 sm:hidden shrink-0" />

        {/* 视窗 Header */}
        <div className="p-3 bg-[var(--aurora-surface-mute)] border-b border-[var(--aurora-border)] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 min-w-0 pr-2">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0 shadow-xs"
              style={{ backgroundColor: TYPE_COLORS[entity.type] || TYPE_COLORS.default }}
            />
            <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)] font-mono truncate">
              {entity.name}
            </h3>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] shrink-0">
              {entity.type}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-border)] transition-colors cursor-pointer"
              aria-label="关闭全息详情"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {/* 视窗 Body: 知识摘要、突触关联与观察记录 */}
        <div
          className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-3 min-h-0 scrollbar-thin text-xs"
          style={{ WebkitOverflowScrolling: "touch" }}
        >
          {/* 知识摘要 */}
          {entity.summary && (
            <div className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] leading-relaxed text-xs space-y-1.5">
              {entity.stale_at && (
                <div className="text-[11px]" style={{ color: "var(--aurora-warn)" }}>
                  描述可能已过时，不再注入给 AI：{entity.stale_reason || "之后的对话与它矛盾"}
                </div>
              )}
              <div className={entity.stale_at ? "line-through opacity-60" : undefined}>
                <MarkdownViewer content={entity.summary} compactText />
              </div>
            </div>
          )}

          {/* 合并来源：同名不同类型的实体并成这一个 */}
          {mergedAliases.length > 0 && (
            <div className="text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
              <span className="text-[var(--aurora-fg2)] font-bold">合并自 </span>
              {mergedAliases.map((a, idx) => (
                <span key={`${a.name}-${a.type}-${idx}`}>
                  {idx > 0 && "、"}
                  <span className="font-mono">{a.name}</span>
                  <span className="text-[var(--aurora-fg4)]">（{a.type}）</span>
                </span>
              ))}
            </div>
          )}

          {/* 突触拓扑互联 (Outgoing) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
              <span>指向的实体</span>
              <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                {entity.outgoing_relations.length} 条
              </span>
            </div>
            {entity.outgoing_relations.length === 0 ? (
              <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">暂无</div>
            ) : (
              <div className="space-y-1">
                {entity.outgoing_relations.map((rel, idx) => (
                  <div
                    key={idx}
                    onClick={() => onJumpToEntity(rel.target_name)}
                    style={entity.outgoing_relations.length > 8 ? OFFSCREEN_INSPECTOR_REL_STYLE : undefined}
                    className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150 flex items-center justify-between gap-2 group"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span className="text-[11px] font-mono text-[var(--aurora-accent)] shrink-0">
                        --[{rel.relation}]--&gt;
                      </span>
                      <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                        {rel.target_name}
                      </span>
                    </div>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                      {rel.target_type}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 突触拓扑互联 (Incoming) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
              <span>被指向自</span>
              <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                {entity.incoming_relations.length} 条
              </span>
            </div>
            {entity.incoming_relations.length === 0 ? (
              <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">暂无</div>
            ) : (
              <div className="space-y-1">
                {entity.incoming_relations.map((rel, idx) => (
                  <div
                    key={idx}
                    onClick={() => onJumpToEntity(rel.source_name)}
                    style={entity.incoming_relations.length > 8 ? OFFSCREEN_INSPECTOR_REL_STYLE : undefined}
                    className="p-2 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150 flex items-center justify-between gap-2 group"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span className="font-semibold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] truncate">
                        {rel.source_name}
                      </span>
                      <span className="text-[11px] font-mono text-[var(--aurora-accent)] shrink-0">
                        --[{rel.relation}]--&gt;
                      </span>
                    </div>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] shrink-0">
                      {rel.source_type}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 历史会话真实观察记录 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] font-bold text-[var(--aurora-fg2)]">
              <span>历史会话真实观察记录</span>
              <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">
                {entity.observations.length} 条
              </span>
            </div>
            {entity.observations.length === 0 ? (
              <div className="text-[11px] text-[var(--aurora-fg4)] py-1 pl-1">
                暂无底层观察沉淀，该星晶由准则系统直接定义
              </div>
            ) : (
              <div className="space-y-1.5">
                {entity.observations.map((obs, i) => (
                  <div
                    key={i}
                    style={entity.observations.length > 8 ? OFFSCREEN_INSPECTOR_OBS_STYLE : undefined}
                    className="p-2.5 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[12px] text-[var(--aurora-fg1)] leading-relaxed space-y-1"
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

        {/* 视窗 Footer 操作栏 */}
        <div className="p-2.5 bg-[var(--aurora-surface-mute)] border-t border-[var(--aurora-border)] flex items-center justify-between shrink-0 text-[11px] font-mono">
          <span className="text-[var(--aurora-fg3)]">已选中</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onCopyName(entity.name)}
              className="px-2.5 py-1.5 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg1)] transition-[background-color,color,transform] duration-150 active:scale-[0.98] flex items-center gap-1 cursor-pointer"
              aria-label="复制实体名称"
            >
              <Icon name="copy" size={11} />
              <span>复制</span>
            </button>
            <button
              type="button"
              onClick={onOpenSidePanel}
              className="px-2.5 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] flex items-center gap-1 shadow-sm cursor-pointer"
              aria-label="展开右侧完整管理面板"
            >
              <Icon name="edit" size={11} />
              <span>侧边面板</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
