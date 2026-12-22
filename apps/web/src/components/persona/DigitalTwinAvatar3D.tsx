"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import type { AvatarSettings } from "@/lib/api-client";
import { useTheme } from "@/lib/theme-context";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { buildCartoonAvatar } from "./CartoonAvatar3D";
import { getPresetById } from "./avatarPresets";
import { AvatarStageHud } from "./avatar3d/AvatarStageHud";
import { avatarLookKey } from "./avatar3d/constants";
import { preloadAvatarModel } from "./avatar3d/scene-builder";
import { mountAvatarStageRuntime, type AvatarStageController } from "./avatar3d/stage-runtime";
import type {
  DigitalTwinAvatar3DProps,
  PersonaDimension,
  StageMutableState,
  SynapsePulse,
} from "./avatar3d/types";

export { preloadAvatarModel, type PersonaDimension, type SynapsePulse };

const DEFAULT_RULE_STATS = {
  ironLaws: 11,
  communication: 6,
  tech: 15,
  execution: 13,
  project: 5,
};

function createCartoonFigureFromSettings(settings: AvatarSettings | null | undefined) {
  const targetGender = settings?.gender || "male";
  const preset = getPresetById(settings?.preset_id || (targetGender === "female" ? "geek_female" : "geek_male"));
  return buildCartoonAvatar(
    {
      presetId: preset.gender === targetGender ? preset.id : targetGender === "female" ? "geek_female" : "geek_male",
      gender: targetGender === "female" ? "female" : "male",
      outfitColor: settings?.outfit_color || preset.outfitColor,
      themeColor: settings?.theme_color || preset.themeColor,
    },
    preset,
  );
}

function speakAvatarPhrase(phrase: string, enabled: boolean): void {
  if (!enabled || typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    const clean = phrase.replace(/[^\u4e00-\u9fa5a-zA-Z0-9，。！]/g, "").slice(0, 32);
    if (!clean) return;
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = "zh-CN";
    utterance.rate = 1.08;
    utterance.pitch = 1.02;
    window.speechSynthesis.speak(utterance);
  } catch (err) {
    logWebDiagIfUnexpected("avatar3d:speech-synthesis", err);
  }
}

function DigitalTwinAvatar3DInner({
  activeDimension,
  onSelectDimension,
  activeSynapse,
  evolutionLevel: _evolutionLevel = 9,
  evolutionExp: _evolutionExp = 860,
  evolutionStage = "深度共生体",
  onSparkEvolution,
  ruleStats = DEFAULT_RULE_STATS,
  isPanelCollapsed = false,
  onToggleCollapse,
  onToggleFullscreen,
  isPaused = false,
  avatarSettings,
  onOpenAvatarCustomizer,
  onToggle3D,
  className = "",
}: DigitalTwinAvatar3DProps) {
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const isDarkRef = useRef(isDark);

  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<AvatarStageController | null>(null);

  const [isRotating, setIsRotating] = useState(false);
  const [isVoiceEnabled, setIsVoiceEnabled] = useState(true);
  const [viewMode, setViewMode] = useState<"full" | "close">("full");
  const [dismissedSynapseTs, setDismissedSynapseTs] = useState<number | null>(null);
  const hudSynapse = activeSynapse && activeSynapse.timestamp !== dismissedSynapseTs ? activeSynapse : null;

  const isVoiceEnabledRef = useRef(isVoiceEnabled);
  const lastSynapseTimeRef = useRef<number>(0);

  const stageStateRef = useRef<StageMutableState>({
    isPaused,
    isPanelCollapsed,
    isRotating,
    activeDimension,
    isIntercept: false,
    pulseIntensity: 1.0,
    nodProgress: 0,
    avatarSettings,
  });

  useEffect(() => {
    isVoiceEnabledRef.current = isVoiceEnabled;
  }, [isVoiceEnabled]);

  useEffect(() => {
    stageStateRef.current.isPaused = isPaused;
    stageStateRef.current.isPanelCollapsed = isPanelCollapsed;
    stageStateRef.current.isRotating = isRotating;
    stageStateRef.current.avatarSettings = avatarSettings;
    if (!isPaused) {
      controllerRef.current?.ensureLoopRunning();
    }
  }, [isPaused, isPanelCollapsed, isRotating, activeDimension, activeSynapse, avatarSettings]);

  useEffect(() => {
    stageStateRef.current.activeDimension = activeDimension;
    stageStateRef.current.isIntercept = false;
    stageStateRef.current.pulseIntensity = 1.8;
  }, [activeDimension]);

  useEffect(() => {
    controllerRef.current?.applyAvatarAppearance(avatarSettings);
  }, [avatarSettings]);

  const lookKey = avatarLookKey(avatarSettings);
  useEffect(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento:switch-avatar-gender", { detail: lookKey }));
    }
  }, [lookKey]);

  useEffect(() => {
    if (activeSynapse && activeSynapse.timestamp !== lastSynapseTimeRef.current) {
      lastSynapseTimeRef.current = activeSynapse.timestamp;
      stageStateRef.current.pulseIntensity = activeSynapse.complianceStatus === "intercepted" ? 3.0 : 2.4;
      stageStateRef.current.nodProgress = 1.0;
      stageStateRef.current.isIntercept = activeSynapse.complianceStatus === "intercepted";

      if (activeSynapse.complianceStatus === "intercepted") {
        speakAvatarPhrase("绝对红线已生效拦截：严禁违背画像铁律", isVoiceEnabledRef.current);
      } else {
        speakAvatarPhrase(activeSynapse.text, isVoiceEnabledRef.current);
      }

      const timer = setTimeout(() => {
        setDismissedSynapseTs(activeSynapse.timestamp);
        stageStateRef.current.isIntercept = false;
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [activeSynapse]);

  const handleViewModeChange = useCallback((mode: "full" | "close") => {
    setViewMode(mode);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ctrl = mountAvatarStageRuntime({
      container,
      stateRef: stageStateRef,
      createCartoonFigure: createCartoonFigureFromSettings,
      onViewModeChange: handleViewModeChange,
      isDark: isDarkRef.current,
    });
    controllerRef.current = ctrl;
    return () => {
      controllerRef.current = null;
      ctrl.dispose();
    };
  }, [handleViewModeChange]);

  useEffect(() => {
    isDarkRef.current = isDark;
    controllerRef.current?.setDarkMode(isDark);
  }, [isDark]);

  return (
    <div
      className={`relative w-full h-full min-h-0 rounded-3xl overflow-hidden select-none border border-[var(--aurora-border)] ${
        isDark ? "bg-[#141416] shadow-2xl" : "bg-[#F5F5F7] shadow-sm"
      } flex flex-col justify-between ${className}`}
    >
      <div ref={containerRef} className="absolute inset-0 cursor-grab active:cursor-grabbing z-0 touch-none" />

      <AvatarStageHud
        isDark={isDark}
        activeDimension={activeDimension}
        onSelectDimension={onSelectDimension}
        ruleStats={ruleStats}
        evolutionStage={evolutionStage}
        avatarSettings={avatarSettings}
        isVoiceEnabled={isVoiceEnabled}
        isRotating={isRotating}
        viewMode={viewMode}
        isPanelCollapsed={isPanelCollapsed}
        hudSynapse={hudSynapse}
        onOpenAvatarCustomizer={onOpenAvatarCustomizer}
        onToggleVoice={() => {
          const next = !isVoiceEnabled;
          setIsVoiceEnabled(next);
          if (next) speakAvatarPhrase("数字孪生拟态语音已激活", true);
        }}
        onSparkEvolution={
          onSparkEvolution
            ? () => {
                stageStateRef.current.pulseIntensity = 2.8;
                stageStateRef.current.nodProgress = 1.0;
                onSparkEvolution();
              }
            : undefined
        }
        onToggleRotate={() => setIsRotating((v) => !v)}
        onToggleViewMode={() => {
          const nextMode = viewMode === "full" ? "close" : "full";
          setViewMode(nextMode);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("memento:set-cam-view", { detail: nextMode }));
          }
        }}
        onToggle3D={onToggle3D}
        onToggleCollapse={onToggleCollapse}
        onToggleFullscreen={onToggleFullscreen}
      />
    </div>
  );
}

export default function DigitalTwinAvatar3D(props: DigitalTwinAvatar3DProps) {
  return (
    <ErrorBoundary variant="card" label="3D Persona Avatar" className={props.className}>
      <DigitalTwinAvatar3DInner {...props} />
    </ErrorBoundary>
  );
}
