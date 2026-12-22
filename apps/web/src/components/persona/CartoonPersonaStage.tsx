"use client";

import React, { useEffect, useState } from "react";
import CartoonAvatarGraphic from "./CartoonAvatarGraphic";
import { Icon } from "@/components/aurora/Icon";
import type { AvatarSettings } from "@/lib/api-client";

interface CartoonPersonaStageProps {
  activeDimension: string;
  onSelectDimension: (dim: string) => void;
  activeSynapse: string | null;
  evolutionLevel: number;
  evolutionExp: number;
  evolutionStage: string;
  onSparkEvolution?: () => void;
  ruleStats: {
    ironLaws: number;
    communication: number;
    tech: number;
    execution: number;
    project: number;
  };
  isPanelCollapsed: boolean;
  onToggleCollapse?: () => void;
  onToggleFullscreen?: () => void;
  avatarSettings: AvatarSettings | null;
  onOpenAvatarCustomizer?: () => void;
  onToggle3D: () => void;
  className?: string;
}

export default function CartoonPersonaStage({
  activeDimension,
  onSelectDimension,
  ruleStats,
  isPanelCollapsed,
  onToggleCollapse,
  onToggleFullscreen,
  avatarSettings,
  evolutionLevel: _evolutionLevel = 1,
  onOpenAvatarCustomizer,
  onSparkEvolution,
  onToggle3D,
  className = "",
}: CartoonPersonaStageProps) {
  const presetId = avatarSettings?.preset_id || "geek_male";
  const customPhotoUrl = avatarSettings?.custom_photo_url || null;
  const themeColor = avatarSettings?.theme_color || "#2563EB";
  const [avatarSize, setAvatarSize] = useState(210);

  useEffect(() => {
    const syncSize = () => {
      setAvatarSize(window.innerWidth < 640 ? 150 : 210);
    };
    syncSize();
    window.addEventListener("resize", syncSize);
    return () => window.removeEventListener("resize", syncSize);
  }, []);

  return (
    <div
      className={`relative w-full h-full min-h-0 rounded-3xl overflow-hidden select-none border border-[var(--aurora-border)] bg-[#0B0D18] shadow-2xl flex flex-col justify-between ${className}`}
    >
      {/* 顶部状态栏与模式控制 Dock */}
      <div className="relative z-10 p-2.5 sm:p-4 flex items-center justify-between gap-1.5 sm:gap-2 flex-nowrap overflow-hidden pointer-events-auto">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onOpenAvatarCustomizer}
            className="px-2.5 py-1 rounded-xl text-xs font-semibold backdrop-blur-md border border-white/20 bg-white/10 hover:bg-white/20 text-white flex items-center gap-1.5 transition-all shadow-md active:scale-95 cursor-pointer"
            aria-label="定制个人专属卡通立绘与性格特征"
          >
            <Icon name="user" size={13} />
            <span className="truncate max-w-[120px]">{avatarSettings?.nickname || "心智立绘"}</span>
          </button>
        </div>

        {/* 右侧功能控制集群 */}
        <div className="flex items-center gap-1 sm:gap-2 flex-nowrap justify-end shrink-0">
          {/* 3D / 2D 极速渲染模式切换开关 */}
          <button
            type="button"
            onClick={onToggle3D}
            className="px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-semibold transition-all backdrop-blur-md border bg-[#3186FF]/20 hover:bg-[#3186FF]/35 text-[#60A5FA] border-[#3186FF]/40 flex items-center gap-1 shadow-md active:scale-95 cursor-pointer"
            aria-label="开启 3D 全息舞台"
          >
            <Icon name="cube" size={13} />
            <span className="hidden sm:inline">3D 全息</span>
          </button>

          {onSparkEvolution && (
            <button
              type="button"
              onClick={onSparkEvolution}
              aria-label="激发今日心智进化共鸣"
              className="px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border bg-[#F59E0B]/18 hover:bg-[#F59E0B]/28 text-[#F59E0B] border-[#F59E0B]/40 flex items-center gap-1 shadow-md cursor-pointer"
            >
              <Icon name="lightning" size={13} />
              <span className="hidden sm:inline">共鸣</span>
            </button>
          )}

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="h-8 sm:h-auto px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-black/70 hover:bg-black/90 backdrop-blur-md border border-white/20 text-white flex items-center gap-1 shadow-md transition-all active:scale-95 cursor-pointer"
              aria-label={isPanelCollapsed ? "打开右侧管理面板" : "铺满整屏"}
            >
              <Icon name={isPanelCollapsed ? "sidebar" : "maximize"} size={13} />
              <span className="sm:hidden">{isPanelCollapsed ? "规则" : "全屏"}</span>
              <span className="hidden sm:inline">{isPanelCollapsed ? "打开侧边面板" : "铺满整屏"}</span>
            </button>
          )}

          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className="hidden sm:inline-flex p-1.5 rounded-xl text-white/80 bg-black/65 hover:bg-black/90 backdrop-blur-md border border-white/20 hover:text-white shadow-md transition-all cursor-pointer"
              aria-label="物理全屏"
            >
              <Icon name="command" size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 中央主视窗：自适应立绘动画 */}
      <div className="relative z-5 flex-1 flex flex-col items-center justify-center p-3 sm:p-6 min-h-0">
        <div className="relative flex items-center justify-center transition-all duration-300">
          {/* 外环装饰线 */}
          <div
            className="absolute -inset-4 sm:-inset-6 rounded-full border border-dashed opacity-40 animate-spin"
            style={{
              borderColor: `${themeColor}60`,
              animationDuration: "25s",
            }}
          />
          <div
            className="absolute -inset-1.5 sm:-inset-2 rounded-full border opacity-60"
            style={{
              borderColor: `${themeColor}80`,
            }}
          />

          {/* 核心立绘组件 (移动端自适应完整显示) */}
          <div className="relative z-10 max-h-[30dvh] sm:max-h-[42dvh] flex items-center justify-center">
            <CartoonAvatarGraphic
              presetId={presetId}
              customPhotoUrl={customPhotoUrl}
              size={avatarSize}
              themeColor={themeColor}
              showGlow={true}
              className="transition-transform duration-300 hover:scale-105"
            />
          </div>
        </div>

        {/* 形象标签与签名 */}
        <div className="mt-3 sm:mt-4 text-center z-10 max-w-sm px-2">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/5 border border-white/10 text-[11px] text-white/80">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]/90" />
            <span>2D 模式</span>
          </div>
        </div>
      </div>

      {/* 底部五维心智神经特征快捷锚点 (点击下钻至对应心智分类) */}
      <div className="relative z-10 p-2 sm:p-3 flex items-center justify-start sm:justify-center gap-1.5 sm:gap-2 overflow-x-auto scrollbar-none bg-black/40 backdrop-blur-md border-t border-white/10">
        {[
          { id: "brain", label: "铁律", count: ruleStats.ironLaws, color: "#EF4444" },
          { id: "communication", label: "沟通风格", count: ruleStats.communication, color: "#06B6D4" },
          { id: "tech", label: "架构偏好", count: ruleStats.tech, color: "#F59E0B" },
          { id: "execution", label: "工作习惯", count: ruleStats.execution, color: "#10B981" },
          { id: "project", label: "项目专属", count: ruleStats.project, color: "#0284C7" },
        ].map((item) => {
          const isSelected = activeDimension === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectDimension(item.id)}
              className={`shrink-0 whitespace-nowrap px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all flex items-center gap-1 border cursor-pointer ${
                isSelected
                  ? "bg-white/20 border-white text-white font-bold shadow-md"
                  : "bg-white/5 border-white/10 text-white/75 hover:text-white hover:bg-white/10"
              }`}
            >
              <span>{item.label}</span>
              <span className="opacity-70 text-[11px]">({item.count})</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
