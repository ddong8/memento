"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import type { AvatarSettings } from "@/lib/api-client";
import CartoonAvatarGraphic from "../CartoonAvatarGraphic";
import { buildDimensionsConfig } from "./constants";
import type { PersonaDimension, PersonaRuleStats, SynapsePulse } from "./types";

export interface AvatarStageHudProps {
  activeDimension: PersonaDimension;
  onSelectDimension: (dim: PersonaDimension) => void;
  ruleStats: PersonaRuleStats;
  evolutionStage: string;
  avatarSettings?: AvatarSettings | null;
  isVoiceEnabled: boolean;
  isRotating: boolean;
  viewMode: "full" | "close";
  isPanelCollapsed: boolean;
  hudSynapse: SynapsePulse | null;
  onOpenAvatarCustomizer?: () => void;
  onToggleVoice: () => void;
  onSparkEvolution?: () => void;
  onToggleRotate: () => void;
  onToggleViewMode: () => void;
  onToggle3D?: () => void;
  onToggleCollapse?: () => void;
  onToggleFullscreen?: () => void;
}

export function AvatarStageHud({
  activeDimension,
  onSelectDimension,
  ruleStats,
  evolutionStage,
  avatarSettings,
  isVoiceEnabled,
  isRotating,
  viewMode,
  isPanelCollapsed,
  hudSynapse,
  onOpenAvatarCustomizer,
  onToggleVoice,
  onSparkEvolution,
  onToggleRotate,
  onToggleViewMode,
  onToggle3D,
  onToggleCollapse,
  onToggleFullscreen,
}: AvatarStageHudProps) {
  const dimensionsConfig = buildDimensionsConfig(ruleStats);

  return (
    <>
      {/* 身体各部位特点神经突触热点 */}
      <div className="hidden sm:block absolute inset-0 pointer-events-none z-15 overflow-hidden">
        <button
          type="button"
          onClick={() => onSelectDimension("brain")}
          className={`absolute top-[16%] left-[16%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "brain"
              ? "bg-[#EF4444]/30 border-[#EF4444] text-[#EF4444] ring-2 ring-[#EF4444]/40 font-bold scale-105"
              : "bg-black/55 border-white/10 text-white/75 hover:text-white hover:border-[#EF4444]/60"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#EF4444]" />
          <span>铁律</span>
          <span className="opacity-65">({ruleStats.ironLaws})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("communication")}
          className={`absolute top-[28%] right-[16%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "communication"
              ? "bg-[#06B6D4]/30 border-[#06B6D4] text-[#06B6D4] ring-2 ring-[#06B6D4]/40 font-bold scale-105"
              : "bg-black/55 border-white/10 text-white/75 hover:text-white hover:border-[#06B6D4]/60"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#06B6D4]" />
          <span>沟通风格</span>
          <span className="opacity-65">({ruleStats.communication})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("tech")}
          className={`absolute top-[44%] left-[12%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "tech"
              ? "bg-[#F59E0B]/30 border-[#F59E0B] text-[#F59E0B] ring-2 ring-[#F59E0B]/40 font-bold scale-105"
              : "bg-black/55 border-white/10 text-white/75 hover:text-white hover:border-[#F59E0B]/60"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#F59E0B]" />
          <span>架构心核</span>
          <span className="opacity-65">({ruleStats.tech})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("execution")}
          className={`absolute top-[58%] right-[14%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "execution"
              ? "bg-[#10B981]/30 border-[#10B981] text-[#10B981] ring-2 ring-[#10B981]/40 font-bold scale-105"
              : "bg-black/55 border-white/10 text-white/75 hover:text-white hover:border-[#10B981]/60"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]" />
          <span>工作习惯</span>
          <span className="opacity-65">({ruleStats.execution})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("project")}
          className={`absolute top-[72%] left-[14%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-all flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "project"
              ? "bg-[#8B5CF6]/30 border-[#8B5CF6] text-[#8B5CF6] ring-2 ring-[#8B5CF6]/40 font-bold scale-105"
              : "bg-black/55 border-white/10 text-white/75 hover:text-white hover:border-[#8B5CF6]/60"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#8B5CF6]" />
          <span>项目专属</span>
          <span className="opacity-65">({ruleStats.project})</span>
        </button>
      </div>

      {/* Top Floating HUD */}
      <div className="relative z-20 p-2 sm:p-3.5 flex items-center justify-between pointer-events-none gap-1.5 flex-nowrap overflow-hidden">
        <div className="flex items-center gap-1.5 sm:gap-2 pointer-events-auto min-w-0 shrink">
          <button
            type="button"
            onClick={onOpenAvatarCustomizer}
            className="memento-touch-target flex items-center gap-1.5 sm:gap-2 bg-black/70 hover:bg-black/90 backdrop-blur-xl px-2 sm:px-3 py-1 rounded-full border border-white/20 shadow-xl cursor-pointer transition-all hover:scale-102 group text-left min-w-0"
            style={{
              borderColor: avatarSettings?.theme_color ? `${avatarSettings.theme_color}60` : undefined,
            }}
            aria-label="定制数字孪生形象"
          >
            <CartoonAvatarGraphic
              presetId={avatarSettings?.preset_id || "geek_male"}
              customPhotoUrl={avatarSettings?.avatar_url || avatarSettings?.custom_photo_url}
              size={20}
              themeColor={avatarSettings?.theme_color || "#8B5CF6"}
              showGlow={false}
            />
            <div className="flex items-center gap-1 text-[11px] min-w-0">
              <span className="font-bold text-white tracking-tight truncate max-w-[72px] sm:max-w-[120px]">
                {avatarSettings?.nickname || "极客孪生"}
              </span>
              <Icon name="edit" size={11} style={{ opacity: 0.6 }} />
            </div>
          </button>

          <div className="hidden sm:flex items-center gap-1.5 sm:gap-2 bg-black/65 backdrop-blur-xl px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full border border-white/15 shadow-xl shrink-0">
            <div className="w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full bg-[#10B981]" />
            <div className="flex items-center gap-1.5 text-[11px] sm:text-xs">
              <span className="font-bold text-[#F59E0B] font-mono tracking-wide">
                <span className="hidden sm:inline">{evolutionStage}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 pointer-events-auto flex-nowrap justify-end shrink-0">
          {onOpenAvatarCustomizer && (
            <button
              type="button"
              onClick={onOpenAvatarCustomizer}
              className="memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-mono font-medium transition-all backdrop-blur-md border bg-purple-950/40 border-purple-500/40 text-purple-300 hover:bg-purple-900/60 hover:text-white items-center gap-1 shadow-md cursor-pointer"
              aria-label="定制或重塑数字孪生形象"
            >
              <Icon name="edit" size={12} />
              <span className="hidden xl:inline">重塑形象</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleVoice}
            className={`memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border items-center gap-1 cursor-pointer ${
              isVoiceEnabled
                ? "bg-[#10B981]/25 text-[#10B981] border-[#10B981]/40 shadow-xs"
                : "bg-black/50 text-white/50 border-white/10 hover:text-white"
            }`}
            aria-label={isVoiceEnabled ? "关闭语音播报" : "开启语音播报"}
          >
            <Icon name="microphone" size={12} style={{ opacity: isVoiceEnabled ? 1 : 0.45 }} />
            <span className="hidden xl:inline">{isVoiceEnabled ? "语音" : "静音"}</span>
          </button>

          {onSparkEvolution && (
            <button
              type="button"
              onClick={onSparkEvolution}
              aria-label="激发今日心智进化共鸣"
              className="memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border bg-[#F59E0B]/18 hover:bg-[#F59E0B]/28 text-[#F59E0B] border-[#F59E0B]/40 flex items-center gap-1 shadow-md cursor-pointer"
            >
              <Icon name="lightning" size={12} />
              <span className="hidden xl:inline">共鸣</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleRotate}
            className={`memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border flex items-center gap-1 cursor-pointer ${
              isRotating
                ? "bg-[#A855F7]/30 text-[#C084FC] border-[#A855F7]/50"
                : "bg-black/50 text-white/70 border-white/10 hover:bg-black/70 hover:text-white"
            }`}
            aria-label={isRotating ? "暂停自转" : "开启自转"}
          >
            <Icon name="refresh" size={12} />
            <span className="hidden xl:inline">{isRotating ? "自转中" : "自转"}</span>
          </button>

          <button
            type="button"
            onClick={onToggleViewMode}
            className={`memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border items-center gap-1 cursor-pointer ${
              viewMode === "close"
                ? "bg-[#3B82F6]/30 text-[#93C5FD] border-[#3B82F6]/50 shadow-xs"
                : "bg-black/50 text-white/70 border-white/10 hover:bg-black/70 hover:text-white"
            }`}
            aria-label={viewMode === "full" ? "切换为半身特写" : "切换为全身全貌"}
          >
            <Icon name="user" size={12} />
            <span className="hidden xl:inline">{viewMode === "full" ? "全身" : "特写"}</span>
          </button>

          {onToggle3D && (
            <button
              type="button"
              onClick={onToggle3D}
              className="memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-semibold transition-all backdrop-blur-md border bg-white/10 hover:bg-white/20 text-white/90 border-white/20 flex items-center gap-1 shadow-md active:scale-95 cursor-pointer"
              aria-label="切换为 2D 轻量立绘"
            >
              <Icon name="image" size={12} />
              <span className="hidden xl:inline">2D 立绘</span>
            </button>
          )}

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="memento-touch-target h-8 sm:h-auto px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-black/70 hover:bg-black/90 backdrop-blur-md border border-white/20 text-white flex items-center gap-1 shadow-md transition-all active:scale-95 cursor-pointer"
              aria-label={isPanelCollapsed ? "打开右侧管理面板" : "3D 铺满整屏"}
            >
              <Icon name={isPanelCollapsed ? "sidebar" : "maximize"} size={12} />
              <span className="sm:hidden">{isPanelCollapsed ? "规则" : "全屏"}</span>
              <span className="hidden xl:inline">{isPanelCollapsed ? "打开侧边面板" : "3D 铺满整屏"}</span>
            </button>
          )}

          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className="memento-touch-target hidden sm:inline-flex p-1.5 rounded-xl text-white/80 bg-black/65 hover:bg-black/90 backdrop-blur-md border border-white/20 hover:text-white shadow-md transition-all cursor-pointer"
              aria-label="物理全屏"
            >
              <Icon name="command" size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Center Synapse Banner */}
      {hudSynapse && (
        <div className="relative z-30 self-center pointer-events-none px-4 animate-in fade-in zoom-in-95 duration-200">
          <div
            className={`backdrop-blur-xl px-4 py-2.5 rounded-2xl border shadow-[0_0_35px_rgba(239,68,68,0.5)] flex items-center gap-2.5 max-w-[420px] ${
              hudSynapse.complianceStatus === "intercepted"
                ? "bg-[#EF4444]/20 border-[#EF4444] text-white"
                : "bg-black/85 border-[var(--aurora-accent)] text-white"
            }`}
          >
            <span
              className={`w-2.5 h-2.5 rounded-full animate-pulse shrink-0 ${
                hudSynapse.complianceStatus === "intercepted" ? "bg-[#EF4444]" : "bg-[var(--aurora-accent)]"
              }`}
            />
            <div className="flex flex-col min-w-0">
              <span
                className={`text-[11px] font-bold tracking-wider flex items-center gap-1.5 ${
                  hudSynapse.complianceStatus === "intercepted" ? "text-[#EF4444]" : "text-[var(--aurora-accent)]"
                }`}
              >
                <span>
                  {hudSynapse.complianceStatus === "intercepted" ? "P0 绝对红线已生效拦截" : "实时同步"}
                </span>
                <span className="text-white/40 font-normal">· 已沉淀至长时记忆</span>
              </span>
              <span className="text-xs text-white/95 truncate font-medium mt-0.5">{hudSynapse.text}</span>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Floating Dock */}
      <div className="relative z-20 pb-3 px-3 flex justify-center pointer-events-auto">
        <div className="bg-black/65 backdrop-blur-xl border border-white/10 rounded-2xl p-1 shadow-2xl flex items-center gap-1 overflow-x-auto scrollbar-none max-w-full">
          <button
            type="button"
            onClick={() => onSelectDimension("all")}
            className={`memento-touch-target px-3 py-1.5 rounded-xl text-xs font-medium transition-all shrink-0 border cursor-pointer ${
              activeDimension === "all"
                ? "bg-[#8B5CF6] text-white border-[#8B5CF6] shadow-md font-semibold"
                : "border-transparent text-white/70 hover:text-white hover:bg-white/10"
            }`}
          >
            全景
          </button>

          {dimensionsConfig.map((dim) => {
            const isSelected = activeDimension === dim.id;
            return (
              <button
                key={dim.id}
                type="button"
                onClick={() => onSelectDimension(dim.id)}
                className={`memento-touch-target px-2.5 py-1.5 rounded-xl text-xs font-medium transition-all shrink-0 border flex items-center gap-1.5 cursor-pointer ${
                  isSelected
                    ? "text-white shadow-md font-semibold"
                    : "border-transparent text-white/70 hover:text-white hover:bg-white/10"
                }`}
                style={{
                  backgroundColor: isSelected ? dim.color : undefined,
                  borderColor: isSelected ? dim.color : undefined,
                }}
              >
                <span>{dim.shortLabel}</span>
                <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-black/35 font-mono font-bold leading-none">
                  {dim.count}
                </span>
                {isSelected && (
                  <span className="text-[11px] font-medium opacity-85 border-l border-white/20 pl-1.5 hidden sm:inline">
                    {dim.gestureHint}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
