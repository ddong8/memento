"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import type { AvatarSettings } from "@/lib/api-client";
import CartoonAvatarGraphic from "../CartoonAvatarGraphic";
import { buildDimensionsConfig } from "./constants";
import type { PersonaDimension, PersonaRuleStats, SynapsePulse } from "./types";

export interface AvatarStageHudProps {
  isDark?: boolean;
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
  isDark = true,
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
  const hotspotInactive = isDark
    ? "bg-[#1C1C1E]/75 border-white/12 text-[#F5F5F7]/80 hover:text-[#F5F5F7]"
    : "bg-white/90 border-black/10 text-[#1D1D1F]/80 hover:text-[#1D1D1F] shadow-sm";
  const hudPillBg = isDark
    ? "bg-[#1C1C1E]/78 border-white/14 text-[#F5F5F7] hover:bg-[#2C2C2E]/90"
    : "bg-white/88 border-black/10 text-[#1D1D1F] hover:bg-white shadow-sm";
  const hudBtnInactive = isDark
    ? "bg-[#1C1C1E]/70 text-[#F5F5F7]/75 border-white/12 hover:bg-[#2C2C2E]/85 hover:text-[#F5F5F7]"
    : "bg-white/85 text-[#424245] border-black/10 hover:bg-white hover:text-[#1D1D1F] shadow-xs";

  return (
    <>
      {/* 身体各部位特点神经突触热点 */}
      <div className="hidden sm:block absolute inset-0 pointer-events-none z-15 overflow-hidden">
        <button
          type="button"
          onClick={() => onSelectDimension("brain")}
          className={`absolute top-[16%] left-[16%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-[background-color,border-color,color,transform,box-shadow] duration-150 flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "brain"
              ? isDark
                ? "bg-[#FF8C82]/25 border-[#FF8C82] text-[#FF8C82] ring-2 ring-[#FF8C82]/35 font-bold scale-105"
                : "bg-[#D70015]/12 border-[#D70015] text-[#D70015] ring-2 ring-[#D70015]/25 font-bold scale-105"
              : `${hotspotInactive} hover:border-[#D70015]/60`
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: isDark ? "#FF8C82" : "#D70015" }} />
          <span>铁律</span>
          <span className="opacity-65">({ruleStats.ironLaws})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("communication")}
          className={`absolute top-[28%] right-[16%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-[background-color,border-color,color,transform,box-shadow] duration-150 flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "communication"
              ? isDark
                ? "bg-[#64D2FF]/22 border-[#64D2FF] text-[#64D2FF] ring-2 ring-[#64D2FF]/35 font-bold scale-105"
                : "bg-[#0071A4]/12 border-[#0071A4] text-[#0071A4] ring-2 ring-[#0071A4]/25 font-bold scale-105"
              : `${hotspotInactive} hover:border-[#0071A4]/60`
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: isDark ? "#64D2FF" : "#0071A4" }} />
          <span>沟通风格</span>
          <span className="opacity-65">({ruleStats.communication})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("tech")}
          className={`absolute top-[44%] left-[12%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-[background-color,border-color,color,transform,box-shadow] duration-150 flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "tech"
              ? isDark
                ? "bg-[#FFB340]/22 border-[#FFB340] text-[#FFB340] ring-2 ring-[#FFB340]/35 font-bold scale-105"
                : "bg-[#AD5200]/12 border-[#AD5200] text-[#AD5200] ring-2 ring-[#AD5200]/25 font-bold scale-105"
              : `${hotspotInactive} hover:border-[#AD5200]/60`
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: isDark ? "#FFB340" : "#AD5200" }} />
          <span>架构心核</span>
          <span className="opacity-65">({ruleStats.tech})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("execution")}
          className={`absolute top-[58%] right-[14%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-[background-color,border-color,color,transform,box-shadow] duration-150 flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "execution"
              ? isDark
                ? "bg-[#34D860]/22 border-[#34D860] text-[#34D860] ring-2 ring-[#34D860]/35 font-bold scale-105"
                : "bg-[#007D4F]/12 border-[#007D4F] text-[#007D4F] ring-2 ring-[#007D4F]/25 font-bold scale-105"
              : `${hotspotInactive} hover:border-[#007D4F]/60`
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: isDark ? "#34D860" : "#007D4F" }} />
          <span>工作习惯</span>
          <span className="opacity-65">({ruleStats.execution})</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectDimension("project")}
          className={`absolute top-[72%] left-[14%] pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-mono transition-[background-color,border-color,color,transform,box-shadow] duration-150 flex items-center gap-1 backdrop-blur-md shadow-md hover:scale-105 cursor-pointer ${
            activeDimension === "project"
              ? isDark
                ? "bg-[#70BCFF]/22 border-[#70BCFF] text-[#70BCFF] ring-2 ring-[#70BCFF]/35 font-bold scale-105"
                : "bg-[#0071E3]/12 border-[#0071E3] text-[#0066CC] ring-2 ring-[#0071E3]/25 font-bold scale-105"
              : `${hotspotInactive} hover:border-[#0071E3]/60`
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: isDark ? "#70BCFF" : "#0071E3" }} />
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
            className={`memento-touch-target flex items-center gap-1.5 sm:gap-2 backdrop-blur-xl px-2 sm:px-3 py-1 rounded-full border shadow-md cursor-pointer transition-[background-color,border-color,transform] duration-150 hover:scale-102 group text-left min-w-0 ${hudPillBg}`}
            style={{
              borderColor: avatarSettings?.theme_color ? `${avatarSettings.theme_color}55` : undefined,
            }}
            aria-label="定制数字孪生形象"
          >
            <CartoonAvatarGraphic
              presetId={avatarSettings?.preset_id || "geek_male"}
              customPhotoUrl={avatarSettings?.avatar_url || avatarSettings?.custom_photo_url}
              size={20}
              themeColor={avatarSettings?.theme_color || "#0071E3"}
              showGlow={false}
            />
            <div className="flex items-center gap-1 text-[11px] min-w-0">
              <span className="font-bold tracking-tight truncate max-w-[72px] sm:max-w-[120px]">
                {avatarSettings?.nickname || "极客孪生"}
              </span>
              <Icon name="edit" size={11} style={{ opacity: 0.6 }} />
            </div>
          </button>

          <div className={`hidden sm:flex items-center gap-1.5 sm:gap-2 backdrop-blur-xl px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full border shadow-sm shrink-0 ${hudPillBg}`}>
            <div className="w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full" style={{ backgroundColor: isDark ? "#34D860" : "#007D4F" }} />
            <div className="flex items-center gap-1.5 text-[11px] sm:text-xs">
              <span className="font-bold font-mono tracking-wide" style={{ color: isDark ? "#FFB340" : "#AD5200" }}>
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
              className={`memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-mono font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border items-center gap-1 shadow-xs cursor-pointer ${
                isDark
                  ? "bg-[var(--aurora-info-soft)] border-[var(--aurora-info)]/45 text-[var(--aurora-info)] hover:bg-[var(--aurora-info)]/25"
                  : "bg-white/88 border-[#0071A4]/30 text-[#0071A4] hover:bg-[#0071A4]/10"
              }`}
              aria-label="定制或重塑数字孪生形象"
            >
              <Icon name="edit" size={12} />
              <span className="hidden xl:inline">重塑形象</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleVoice}
            className={`memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border items-center gap-1 cursor-pointer ${
              isVoiceEnabled
                ? isDark
                  ? "bg-[#34D860]/20 text-[#34D860] border-[#34D860]/38 shadow-xs"
                  : "bg-[#007D4F]/10 text-[#007D4F] border-[#007D4F]/30 shadow-xs"
                : hudBtnInactive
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
              className={`memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border flex items-center gap-1 shadow-xs cursor-pointer ${
                isDark
                  ? "bg-[#FFB340]/18 hover:bg-[#FFB340]/28 text-[#FFB340] border-[#FFB340]/38"
                  : "bg-[#AD5200]/10 hover:bg-[#AD5200]/18 text-[#AD5200] border-[#AD5200]/30"
              }`}
            >
              <Icon name="lightning" size={12} />
              <span className="hidden xl:inline">共鸣</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleRotate}
            className={`memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border flex items-center gap-1 cursor-pointer ${
              isRotating
                ? isDark
                  ? "bg-[#70BCFF]/22 text-[#70BCFF] border-[#70BCFF]/40"
                  : "bg-[#0071E3]/12 text-[#0066CC] border-[#0071E3]/30"
                : hudBtnInactive
            }`}
            aria-label={isRotating ? "暂停自转" : "开启自转"}
          >
            <Icon name="refresh" size={12} />
            <span className="hidden xl:inline">{isRotating ? "自转中" : "自转"}</span>
          </button>

          <button
            type="button"
            onClick={onToggleViewMode}
            className={`memento-touch-target hidden sm:flex px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border items-center gap-1 cursor-pointer ${
              viewMode === "close"
                ? isDark
                  ? "bg-[#70BCFF]/22 text-[#70BCFF] border-[#70BCFF]/40 shadow-xs"
                  : "bg-[#0071E3]/12 text-[#0066CC] border-[#0071E3]/30 shadow-xs"
                : hudBtnInactive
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
              className={`memento-touch-target px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-semibold transition-[background-color,border-color,color,transform] duration-150 backdrop-blur-md border flex items-center gap-1 shadow-xs active:scale-95 cursor-pointer ${hudPillBg}`}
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
              className={`memento-touch-target h-8 sm:h-auto px-2.5 py-1 rounded-xl text-[11px] font-semibold backdrop-blur-md border flex items-center gap-1 shadow-xs transition-[background-color,border-color,color,transform] duration-150 active:scale-95 cursor-pointer ${hudPillBg}`}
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
              className={`memento-touch-target hidden sm:inline-flex p-1.5 rounded-xl backdrop-blur-md border shadow-xs transition-[background-color,border-color,color] duration-150 cursor-pointer ${hudPillBg}`}
              aria-label="物理全屏"
            >
              <Icon name="command" size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Center Synapse Banner */}
      {hudSynapse && (
        <div className="relative z-30 self-center pointer-events-none px-4 memento-pop-in">
          <div
            className={`backdrop-blur-xl px-4 py-2.5 rounded-2xl border shadow-lg flex items-center gap-2.5 max-w-[420px] ${
              hudSynapse.complianceStatus === "intercepted"
                ? isDark
                  ? "bg-[#D70015]/25 border-[#FF8C82] text-[#F5F5F7]"
                  : "bg-white/95 border-[#D70015] text-[#1D1D1F]"
                : isDark
                  ? "bg-[#1C1C1E]/92 border-[var(--aurora-accent)] text-[#F5F5F7]"
                  : "bg-white/95 border-[var(--aurora-accent)] text-[#1D1D1F]"
            }`}
          >
            <span
              className={`w-2.5 h-2.5 rounded-full animate-pulse shrink-0 ${
                hudSynapse.complianceStatus === "intercepted" ? "bg-[var(--aurora-danger)]" : "bg-[var(--aurora-accent)]"
              }`}
            />
            <div className="flex flex-col min-w-0">
              <span
                className={`text-[11px] font-bold tracking-wider flex items-center gap-1.5 ${
                  hudSynapse.complianceStatus === "intercepted" ? "text-[var(--aurora-danger)]" : "text-[var(--aurora-accent)]"
                }`}
              >
                <span>
                  {hudSynapse.complianceStatus === "intercepted" ? "P0 绝对红线已生效拦截" : "实时同步"}
                </span>
                <span className="opacity-55 font-normal">· 已沉淀至长时记忆</span>
              </span>
              <span className="text-xs truncate font-medium mt-0.5">{hudSynapse.text}</span>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Floating Dock */}
      <div className="relative z-20 pb-3 px-3 flex justify-center pointer-events-auto">
        <div
          className={`memento-scroll-fade-x backdrop-blur-xl border rounded-2xl p-1 px-2.5 sm:px-1 flex items-center gap-1 overflow-x-auto scrollbar-none max-w-full ${
            isDark
              ? "bg-[#1C1C1E]/85 border-white/12 shadow-2xl"
              : "bg-white/90 border-black/10 shadow-md"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectDimension("all")}
            className={`memento-touch-target px-3 py-1.5 rounded-xl text-xs font-medium transition-[background-color,border-color,color] duration-150 shrink-0 border cursor-pointer ${
              activeDimension === "all"
                ? "bg-[#0071E3] text-white border-[#0071E3] shadow-sm font-semibold"
                : isDark
                  ? "border-transparent text-[#F5F5F7]/75 hover:text-[#F5F5F7] hover:bg-white/10"
                  : "border-transparent text-[#424245] hover:text-[#1D1D1F] hover:bg-black/5"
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
                className={`memento-touch-target px-2.5 py-1.5 rounded-xl text-xs font-medium transition-[background-color,border-color,color] duration-150 shrink-0 border flex items-center gap-1.5 cursor-pointer ${
                  isSelected
                    ? "text-white shadow-sm font-semibold"
                    : isDark
                      ? "border-transparent text-[#F5F5F7]/75 hover:text-[#F5F5F7] hover:bg-white/10"
                      : "border-transparent text-[#424245] hover:text-[#1D1D1F] hover:bg-black/5"
                }`}
                style={{
                  backgroundColor: isSelected ? dim.color : undefined,
                  borderColor: isSelected ? dim.color : undefined,
                }}
              >
                <span>{dim.shortLabel}</span>
                <span
                  className={`text-[11px] px-1.5 py-0.5 rounded-full font-mono font-bold leading-none ${
                    isSelected
                      ? "bg-black/25 text-white"
                      : isDark
                        ? "bg-white/10 text-[#E5E5EA]"
                        : "bg-black/6 text-[#515154]"
                  }`}
                >
                  {dim.count}
                </span>
                {isSelected && (
                  <span className="text-[11px] font-medium opacity-85 border-l border-white/25 pl-1.5 hidden sm:inline">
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
