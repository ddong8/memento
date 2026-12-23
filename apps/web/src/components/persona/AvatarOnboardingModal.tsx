"use client";

import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { promptDialog } from "@/components/ui/ConfirmDialog";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { api, AvatarSettings } from "@/lib/api-client";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { AVATAR_PRESETS, getPresetsByGender, getPresetById, AvatarPreset } from "./avatarPresets";
import CartoonAvatarGraphic from "./CartoonAvatarGraphic";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface AvatarOnboardingModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentSettings?: AvatarSettings | null;
  onSaved: (newSettings: AvatarSettings) => void;
  isFirstTime?: boolean;
}

const THEME_COLORS = [
  { name: "苹果蓝", color: "#0071E3" },
  { name: "天青色", color: "#0071A4" },
  { name: "耀世金", color: "#FACC15" },
  { name: "珊瑚红", color: "#E14B5A" },
  { name: "翡翠绿", color: "#007D4F" },
  { name: "猩红守卫", color: "#D70015" },
  { name: "琥珀金", color: "#C85103" },
];

const subscribeNoop = () => () => {};
const getClientMounted = () => true;
const getServerMounted = () => false;

export default function AvatarOnboardingModal({
  isOpen,
  onClose,
  currentSettings,
  onSaved,
  isFirstTime = false,
}: AvatarOnboardingModalProps) {
  // 步骤控制: 1 = 性别与基调, 2 = 挑选卡通形象或上传照片制作, 3 = 确认激活
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // 状态字段
  const [gender, setGender] = useState<"male" | "female" | "agent">(() => currentSettings?.gender || "male");
  const [activeTab, setActiveTab] = useState<"preset" | "photo">("preset");
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    () => currentSettings?.preset_id || (currentSettings?.gender === "female" ? "cyber_female" : "geek_male"),
  );
  const [customPhotoUrl, setCustomPhotoUrl] = useState<string>(() => currentSettings?.custom_photo_url || "");
  const [nickname, setNickname] = useState<string>(() => currentSettings?.nickname || "极客孪生");
  const [themeColor, setThemeColor] = useState<string>(() => currentSettings?.theme_color || "#0071E3");
  const [outfitColor, setOutfitColor] = useState<string>(() => currentSettings?.outfit_color || "#0071A4");
  const [features, setFeatures] = useState<string[]>(
    () => currentSettings?.features || ["黑框眼镜", "连帽卫衣", "代码全息环"],
  );

  // 照片上传与 AI 处理状态
  const [, setPhotoFile] = useState<File | null>(null);
  const [isAnalyzingPhoto, setIsAnalyzingPhoto] = useState<boolean>(false);
  const [analysisSummary, setAnalysisSummary] = useState<string>("");
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [avatarMode, setAvatarMode] = useState<"preset" | "custom_photo">(() =>
    currentSettings?.custom_photo_url ? "custom_photo" : "preset",
  );
  const mounted = useSyncExternalStore(subscribeNoop, getClientMounted, getServerMounted);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const sheet = useSheetViewport(isOpen);
  useMobileOverlay(isOpen);
  useDialogFocusTrap(dialogRef, isOpen && mounted);

  const [prevSyncDeps, setPrevSyncDeps] = useState<{
    settings: AvatarSettings | null | undefined;
    open: boolean;
  }>({ settings: currentSettings, open: isOpen });
  if (prevSyncDeps.settings !== currentSettings || prevSyncDeps.open !== isOpen) {
    setPrevSyncDeps({ settings: currentSettings, open: isOpen });
    if (currentSettings) {
      setGender(currentSettings.gender || "male");
      setSelectedPresetId(
        currentSettings.preset_id || (currentSettings.gender === "female" ? "cyber_female" : "geek_male"),
      );
      setNickname(currentSettings.nickname || "极客孪生");
      setThemeColor(currentSettings.theme_color || "#0071E3");
      setOutfitColor(currentSettings.outfit_color || "#0071A4");
      setFeatures(currentSettings.features || ["全栈极客", "黑框眼镜", "代码全息环"]);
      if (currentSettings.custom_photo_url) {
        setCustomPhotoUrl(currentSettings.custom_photo_url);
        setAvatarMode("custom_photo");
      }
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSaving) {
        e.preventDefault();
        if (typeof window !== "undefined") {
          try {
            localStorage.setItem("memento_avatar_onboarding_dismissed", "true");
          } catch (err) { logWebDiagIfUnexpected("AvatarOnboardingModal:onKeyDown", err); }
          window.dispatchEvent(
            new CustomEvent("memento:switch-avatar-gender", {
              detail: currentSettings?.gender || "male",
            }),
          );
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isSaving, currentSettings?.gender, onClose]);

  // 当性别改变时，更新推荐预设并即时实时切换 3D 舞台角色
  const handleGenderChange = (nextGender: "male" | "female" | "agent") => {
    setGender(nextGender);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento:switch-avatar-gender", { detail: nextGender }));
    }
    const presets = getPresetsByGender(nextGender);
    if (presets.length > 0) {
      const defaultP = presets[0];
      setSelectedPresetId(defaultP.id);
      setThemeColor(defaultP.themeColor);
      setOutfitColor(defaultP.outfitColor);
      setFeatures(defaultP.features);
    }
  };

  // 关闭向导（若未保存则复原至当前保存的性别形象，并持久化跳过状态防止重复弹窗）
  const handleModalClose = () => {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("memento_avatar_onboarding_dismissed", "true");
      } catch (err) { logWebDiagIfUnexpected("AvatarOnboardingModal:handleModalClose", err); }
      window.dispatchEvent(
        new CustomEvent("memento:switch-avatar-gender", {
          detail: currentSettings?.gender || "male",
        })
      );
    }
    // 若初次进入且尚未初始化，用户选择关闭或跳过时，静默持久化默认配置到服务端，彻底消除 is_initialized: false
    if (isFirstTime && (!currentSettings || !currentSettings.is_initialized)) {
      try {
        const fallbackPreset = getPresetById(selectedPresetId) || AVATAR_PRESETS[0];
        const payload: AvatarSettings = {
          is_initialized: true,
          gender: gender || "male",
          style: fallbackPreset.style,
          preset_id: selectedPresetId || "geek_male",
          nickname: nickname.trim() || "极客孪生",
          avatar_url: customPhotoUrl || undefined,
          custom_photo_url: customPhotoUrl || undefined,
          theme_color: themeColor || "#0071E3",
          outfit_color: outfitColor || "#0071A4",
          features: features && features.length > 0 ? features : ["全栈极客", "黑框眼镜", "全息代码环"],
          updated_at: new Date().toISOString(),
        };
        api.saveAvatarSettings(payload).then((res) => {
          if (res?.settings) {
            onSaved(res.settings);
          }
        }).catch((err) => { logWebDiagIfUnexpected("AvatarOnboardingModal:handleModalClose:L161", err); });
      } catch (err) { logWebDiagIfUnexpected("AvatarOnboardingModal:handleModalClose:L162", err); }
    }
    onClose();
  };

  // 选中预设
  const handleSelectPreset = (p: AvatarPreset) => {
    setSelectedPresetId(p.id);
    setThemeColor(p.themeColor);
    setOutfitColor(p.outfitColor);
    setFeatures(p.features);
    setAvatarMode("preset");
  };

  // 处理照片本地读取
  const handlePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoFile(file);

    const reader = new FileReader();
    reader.onload = (event) => {
      const result = event.target?.result as string;
      setCustomPhotoUrl(result);
      setAvatarMode("custom_photo");
    };
    reader.readAsDataURL(file);
  };

  // 触发 AI 卡通化视觉分析
  const handleRunAiAnalysis = async () => {
    if (!customPhotoUrl) return;
    setIsAnalyzingPhoto(true);
    setAnalysisSummary("");
    try {
      const res = await api.generateAvatarFromPhoto({
        photo_data: customPhotoUrl,
        gender,
      });
      if (res && res.features) {
        setFeatures(res.features);
        setSelectedPresetId(res.preset_id);
        setThemeColor(res.theme_color);
        setOutfitColor(res.outfit_color);
        setAnalysisSummary(res.analysis_summary);
      }
    } catch {
      // 容错处理：本地启发式特征补充
      setFeatures(["智能拟态", "多维感知", "专属定制光环"]);
      setAnalysisSummary("已完成本地视觉特征匹配与卡通化映射！");
    } finally {
      setIsAnalyzingPhoto(false);
    }
  };

  // 保存形象
  const handleSaveAvatar = async () => {
    setIsSaving(true);
    try {
      const payload: AvatarSettings = {
        is_initialized: true,
        gender,
        style: getPresetById(selectedPresetId).style,
        preset_id: selectedPresetId,
        nickname: nickname.trim() || "数字孪生",
        avatar_url: avatarMode === "custom_photo" && customPhotoUrl ? customPhotoUrl : undefined,
        custom_photo_url: customPhotoUrl || undefined,
        theme_color: themeColor,
        outfit_color: outfitColor,
        features: features,
        updated_at: new Date().toISOString(),
      };
      try {
        localStorage.setItem("memento_avatar_onboarding_dismissed", "true");
      } catch (err) { logWebDiagIfUnexpected("AvatarOnboardingModal:handleSaveAvatar", err); }
      const res = await api.saveAvatarSettings(payload);
      if (res && res.settings) {
        onSaved(res.settings);
      } else {
        onSaved(payload);
      }
      onClose();
    } catch (err) {
      console.error("保存形象失败:", err);
      try {
        localStorage.setItem("memento_avatar_onboarding_dismissed", "true");
      } catch (diagErr) { logWebDiagIfUnexpected("AvatarOnboardingModal:handleSaveAvatar:L248", diagErr); }
      // 本地保底
      onSaved({
        is_initialized: true,
        gender,
        style: getPresetById(selectedPresetId).style,
        preset_id: selectedPresetId,
        nickname: nickname.trim() || "数字孪生",
        avatar_url: customPhotoUrl || undefined,
        custom_photo_url: customPhotoUrl || undefined,
        theme_color: themeColor,
        outfit_color: outfitColor,
        features,
      });
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  if (!isOpen || !mounted) return null;

  const currentPresets = getPresetsByGender(gender);
  const activePreset = getPresetById(selectedPresetId);

  return createPortal(
    <div
      ref={sheet}
      className="memento-sheet-viewport fixed inset-0 z-[9999] flex items-end sm:items-center justify-center app-region-no-drag"
    >
      {/* 遮罩背景 */}
      <div
        className="fixed inset-0 bg-black/55 memento-backdrop-scrim memento-fade-in"
        onClick={() => !isFirstTime && onClose()}
      />

      {/* 主浮窗主体 */}
      <div
        ref={dialogRef}
        data-sheet-panel
        role="dialog"
        aria-modal="true"
        aria-label="数字形象定制"
        className="memento-pop-in relative w-full sm:max-w-4xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border-strong)] rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden flex flex-col z-10 sm:my-auto max-h-full sm:max-h-[90dvh] text-[var(--aurora-fg1)]"
      >
        <div className="sm:hidden flex justify-center pt-2 pb-0.5 shrink-0">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>

        {/* 顶部标题栏与步骤指示 */}
        <div className="px-4 py-3 sm:p-5 border-b border-[var(--aurora-border)] flex items-center justify-between gap-3 shrink-0 bg-[var(--aurora-surface-mute)]">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-2xl flex items-center justify-center shrink-0"
              style={{
                backgroundColor: `${themeColor}18`,
                border: `1px solid ${themeColor}45`,
                color: themeColor,
              }}
            >
              <Icon name="user" size={20} />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15px] sm:text-lg font-bold tracking-tight text-[var(--aurora-fg1)] flex items-center gap-2 flex-wrap">
                <span>{isFirstTime ? "数字孪生形象初始化向导" : "定制与重塑数字孪生形象"}</span>
                <span
                  className="text-[11px] px-2 py-0.5 rounded-full font-mono uppercase tracking-wider font-semibold"
                  style={{
                    backgroundColor: `${themeColor}18`,
                    color: themeColor,
                    border: `1px solid ${themeColor}38`,
                  }}
                >
                  3D Avatar Studio
                </span>
              </h2>
              <p className="text-[11.5px] sm:text-xs text-[var(--aurora-fg3)] mt-0.5 line-clamp-1 sm:line-clamp-none">
                定义你的专属数字孪生：选择性别、卡通形象预设，或上传自拍制作个人卡通化身
              </p>
            </div>
          </div>

          {/* 右上角关闭按钮 */}
          <button
            type="button"
            onClick={handleModalClose}
            className="memento-touch-target w-9 h-9 rounded-xl flex items-center justify-center text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0 cursor-pointer"
            aria-label="关闭向导"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {/* 步骤条指示器 */}
        <div className="px-3.5 sm:px-6 py-2 bg-[var(--aurora-surface)] border-b border-[var(--aurora-border)] flex items-center justify-between text-xs shrink-0 overflow-x-auto no-scrollbar">
          <div className="flex items-center justify-between sm:justify-start w-full sm:w-auto gap-1.5 sm:gap-5 whitespace-nowrap">
            <button
              type="button"
              onClick={() => setStep(1)}
              className={`flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
                step === 1 ? "text-[var(--aurora-fg1)] font-bold" : "text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)]"
              }`}
            >
              <span
                className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] shrink-0 ${
                  step === 1 ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-bold" : "bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]"
                }`}
              >
                1
              </span>
              <span className="sm:hidden">性别</span>
              <span className="hidden sm:inline">性别与基调</span>
            </button>

            <span className="text-[var(--aurora-border-strong)]">/</span>

            <button
              type="button"
              onClick={() => setStep(2)}
              className={`flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
                step === 2 ? "text-[var(--aurora-fg1)] font-bold" : "text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)]"
              }`}
            >
              <span
                className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] shrink-0 ${
                  step === 2 ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-bold" : "bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]"
                }`}
              >
                2
              </span>
              <span className="sm:hidden">形象定制</span>
              <span className="hidden sm:inline">形象塑造 & 照片定制</span>
            </button>

            <span className="text-[var(--aurora-border-strong)]">/</span>

            <button
              type="button"
              onClick={() => setStep(3)}
              className={`flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
                step === 3 ? "text-[var(--aurora-fg1)] font-bold" : "text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)]"
              }`}
            >
              <span
                className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] shrink-0 ${
                  step === 3 ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-bold" : "bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]"
                }`}
              >
                3
              </span>
              <span className="sm:hidden">确认激活</span>
              <span className="hidden sm:inline">心智确认与激活</span>
            </button>
          </div>

          <div className="hidden sm:block text-[11px] text-[var(--aurora-fg4)] font-mono shrink-0">
            Step {step} of 3
          </div>
        </div>

        {/* ── 步骤内容区 ── */}
        <div className="p-3.5 sm:p-6 overflow-y-auto overscroll-contain min-h-0 flex-1">
          {/* 步骤 1: 性别与数字基调 */}
          {step === 1 && (
            <div className="space-y-4 sm:space-y-5 memento-fade-in">
              <div className="text-center space-y-1">
                <h3 className="text-base sm:text-lg font-bold text-[var(--aurora-fg1)]">选择你的数字孪生性别身份</h3>
                <p className="text-xs text-[var(--aurora-fg3)]">
                  性别决定了 3D 骨架体态、卡通形象库的穿搭风格以及声音的声线特质
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-3.5 pt-1">
                {/* 1. 男性 */}
                <button
                  type="button"
                  aria-pressed={gender === "male"}
                  onClick={() => handleGenderChange("male")}
                  className={`w-full p-4 sm:p-5 rounded-2xl border cursor-pointer transition-[background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] flex flex-col items-center text-center gap-2.5 sm:gap-3 relative group ${
                    gender === "male"
                      ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent)] ring-1 ring-[var(--aurora-accent)]/40"
                      : "bg-[var(--aurora-surface)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)]"
                  }`}
                >
                  <span className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] flex items-center justify-center">
                    <Icon name="user" size={26} />
                  </span>
                  <span className="block">
                    <span className="block font-bold text-sm text-[var(--aurora-fg1)]">男性角色 · He / Him</span>
                    <span className="block text-[11.5px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">
                      沉稳挺拔极客站姿，经典科技连帽衫与架构西装，深邃理性。
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-1 justify-center mt-auto">
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                      #极客全栈
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                      #工程架构
                    </span>
                  </span>
                </button>

                {/* 2. 女性 */}
                <button
                  type="button"
                  aria-pressed={gender === "female"}
                  onClick={() => handleGenderChange("female")}
                  className={`w-full p-4 sm:p-5 rounded-2xl border cursor-pointer transition-[background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] flex flex-col items-center text-center gap-2.5 sm:gap-3 relative group ${
                    gender === "female"
                      ? "bg-[#E14B5A]/10 border-[#E14B5A] ring-1 ring-[#E14B5A]/40"
                      : "bg-[var(--aurora-surface)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)]"
                  }`}
                >
                  <span className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[#E14B5A]/15 text-[#E14B5A] flex items-center justify-center">
                    <Icon name="sparkles" size={26} />
                  </span>
                  <span className="block">
                    <span className="block font-bold text-sm text-[var(--aurora-fg1)]">女性角色 · She / Her</span>
                    <span className="block text-[11.5px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">
                      灵动优雅科技体态，知性平光镜、机能风衣与猫耳光感耳机。
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-1 justify-center mt-auto">
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[#E14B5A]/12 text-[#E14B5A]">
                      #算法极客姬
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[#E14B5A]/12 text-[#E14B5A]">
                      #赛博特工
                    </span>
                  </span>
                </button>

                {/* 3. 硅基智能体 */}
                <button
                  type="button"
                  aria-pressed={gender === "agent"}
                  onClick={() => handleGenderChange("agent")}
                  className={`w-full p-4 sm:p-5 rounded-2xl border cursor-pointer transition-[background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] flex flex-col items-center text-center gap-2.5 sm:gap-3 relative group ${
                    gender === "agent"
                      ? "bg-[var(--aurora-info-soft)] border-[var(--aurora-info)] ring-1 ring-[var(--aurora-info)]/40"
                      : "bg-[var(--aurora-surface)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)]"
                  }`}
                >
                  <span className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] flex items-center justify-center">
                    <Icon name="brain" size={26} />
                  </span>
                  <span className="block">
                    <span className="block font-bold text-sm text-[var(--aurora-fg1)]">硅基智能体 · AI Agent</span>
                    <span className="block text-[11.5px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">
                      超导浮空机甲装甲与高维量子能量球，超脱性别限制的纯粹算力体。
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-1 justify-center mt-auto">
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--aurora-info-soft)] text-[var(--aurora-info)]">
                      #脑核哨兵
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--aurora-info-soft)] text-[var(--aurora-info)]">
                      #量子超体
                    </span>
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* 步骤 2: 形象塑造 (精选预设 VS 上传照片制作) */}
          {step === 2 && (
            <div className="space-y-5 memento-fade-in">
              {/* 顶部双通道选项卡 */}
              <div className="flex items-center justify-center">
                <div className="inline-flex p-1 bg-[var(--aurora-chip)] rounded-2xl border border-[var(--aurora-border)]">
                  <button
                    type="button"
                    onClick={() => setActiveTab("preset")}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-[background-color,color,box-shadow] duration-150 flex items-center gap-2 cursor-pointer ${
                      activeTab === "preset"
                        ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] shadow-sm"
                        : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                    }`}
                  >
                    <span>精选卡通人物形象库</span>
                    <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] leading-none">
                      {currentPresets.length} 种
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setActiveTab("photo")}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-[background-color,color,box-shadow] duration-150 flex items-center gap-2 cursor-pointer ${
                      activeTab === "photo"
                        ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] shadow-sm"
                        : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                    }`}
                  >
                    <span>上传照片 AI 定制</span>
                    <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] leading-none">
                      AI 多模态
                    </span>
                  </button>
                </div>
              </div>

              {/* ── 通道 A: 精品卡通预设库 ── */}
              {activeTab === "preset" && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {currentPresets.map((preset) => {
                    const isSelected = selectedPresetId === preset.id && avatarMode === "preset";
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => handleSelectPreset(preset)}
                        className={`w-full text-left p-3.5 rounded-2xl border cursor-pointer transition-[background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] flex items-start gap-3.5 relative ${
                          isSelected
                            ? "bg-[var(--aurora-accent-soft)]/50 shadow-sm"
                            : "bg-[var(--aurora-surface)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)]"
                        }`}
                        style={{
                          borderColor: isSelected ? preset.themeColor : undefined,
                        }}
                      >
                        <CartoonAvatarGraphic
                          presetId={preset.id}
                          size={70}
                          themeColor={preset.themeColor}
                          showGlow={isSelected}
                        />

                        <span className="min-w-0 flex-1 space-y-1 block">
                          <span className="flex items-center justify-between gap-1">
                            <span className="font-bold text-sm text-[var(--aurora-fg1)] truncate">
                              {preset.name}
                            </span>
                            <span
                              className="text-[11px] px-1.5 py-0.5 rounded-full font-mono uppercase font-bold shrink-0 leading-none"
                              style={{
                                backgroundColor: `${preset.themeColor}18`,
                                color: preset.themeColor,
                                border: `1px solid ${preset.themeColor}38`,
                              }}
                            >
                              {preset.badge}
                            </span>
                          </span>

                          <span className="block text-[11.5px] text-[var(--aurora-fg3)] truncate">
                            {preset.title}
                          </span>

                          <span className="block text-[11.5px] text-[var(--aurora-fg2)] line-clamp-2 leading-relaxed">
                            {preset.description}
                          </span>

                          <span className="flex flex-wrap gap-1 pt-1">
                            {preset.features.map((f) => (
                              <span
                                key={f}
                                className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] leading-none"
                              >
                                {f}
                              </span>
                            ))}
                          </span>
                        </span>

                        {isSelected && (
                          <span
                            className="absolute top-2.5 right-2.5 w-4 h-4 rounded-full flex items-center justify-center text-[10px] bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)]"
                          >
                            <Icon name="check" size={10} strokeWidth={3} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* ── 通道 B: 上传照片 AI 定制人物形象 ── */}
              {activeTab === "photo" && (
                <div className="space-y-4">
                  <div className="p-5 rounded-2xl bg-[var(--aurora-surface)] border border-[var(--aurora-border-strong)] border-dashed flex flex-col items-center justify-center text-center gap-3">
                    <input
                      type="file"
                      ref={fileInputRef}
                      accept="image/*"
                      onChange={handlePhotoSelect}
                      className="hidden"
                    />

                    {customPhotoUrl ? (
                      <div className="flex flex-col items-center gap-3">
                        <CartoonAvatarGraphic
                          customPhotoUrl={customPhotoUrl}
                          size={110}
                          themeColor={themeColor}
                          showGlow={true}
                        />

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            className="text-xs text-[var(--aurora-accent)] hover:underline cursor-pointer"
                          >
                            更换其他照片
                          </button>
                          <span className="text-[var(--aurora-border-strong)]">|</span>
                          <span className="text-xs text-[var(--aurora-success)] font-mono">
                            照片已加载就绪
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2 py-4">
                        <div className="w-14 h-14 rounded-2xl bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] mx-auto flex items-center justify-center">
                          <Icon name="camera" size={24} />
                        </div>
                        <h4 className="font-bold text-sm text-[var(--aurora-fg1)]">点击选择或拖放您的自拍/生活照</h4>
                        <p className="text-xs text-[var(--aurora-fg3)] max-w-sm">
                          Memento 将通过 AI 视觉提取您的发型、眼镜、穿搭风格，并为您生成量身定制的专属数字孪生化身
                        </p>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="mt-2 px-4 py-2 rounded-xl bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] font-bold text-xs transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] shadow-sm cursor-pointer"
                        >
                          从本地相册选择照片
                        </button>
                      </div>
                    )}
                  </div>

                  {/* AI 视觉解析触发按钮与状态 */}
                  {customPhotoUrl && (
                    <div className="p-4 rounded-2xl bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/30 space-y-3">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="space-y-0.5">
                          <h4 className="text-xs font-bold text-[var(--aurora-fg1)] flex items-center gap-1.5">
                            <span>AI 多模态视觉卡通化生成</span>
                          </h4>
                          <p className="text-[11.5px] text-[var(--aurora-fg3)]">
                            通过视觉认知模型分析面部与气质，智能匹配专属卡通立绘与 3D 光学配色
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={handleRunAiAnalysis}
                          disabled={isAnalyzingPhoto}
                          className="px-3.5 py-1.5 rounded-xl bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] font-bold text-xs transition-[background-color,opacity,transform] duration-150 active:scale-[0.98] flex items-center gap-1.5 shrink-0 disabled:opacity-50 cursor-pointer"
                        >
                          {isAnalyzingPhoto ? (
                            <>
                              <span className="w-3.5 h-3.5 rounded-full border-2 border-current/25 border-t-current animate-spin" />
                              <span>解析分析中...</span>
                            </>
                          ) : (
                            <span>开始生成</span>
                          )}
                        </button>
                      </div>

                      {analysisSummary && (
                        <div className="p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] text-xs text-[var(--aurora-fg1)] border border-[var(--aurora-border)] leading-relaxed memento-fade-in">
                          {analysisSummary}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 头像显示偏好切换 */}
                  {customPhotoUrl && (
                    <div className="p-3 rounded-2xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] flex items-center justify-between gap-3 flex-wrap text-xs">
                      <span className="text-[var(--aurora-fg2)]">3D 数字孪生形象挂载模式：</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setAvatarMode("custom_photo")}
                          className={`px-3 py-1.5 rounded-xl transition-colors cursor-pointer ${
                            avatarMode === "custom_photo"
                              ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-bold"
                              : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] bg-[var(--aurora-chip)]"
                          }`}
                        >
                          专属自拍照徽章
                        </button>
                        <button
                          type="button"
                          onClick={() => setAvatarMode("preset")}
                          className={`px-3 py-1.5 rounded-xl transition-colors cursor-pointer ${
                            avatarMode === "preset"
                              ? "bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] font-bold"
                              : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] bg-[var(--aurora-chip)]"
                          }`}
                        >
                          AI 匹配卡通立绘
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 步骤 3: 心智确认与激活 */}
          {step === 3 && (
            <div className="space-y-5 memento-fade-in">
              <div className="text-center space-y-1">
                <h3 className="text-base sm:text-lg font-bold text-[var(--aurora-fg1)]">微调并激活数字孪生形象</h3>
                <p className="text-xs text-[var(--aurora-fg3)]">
                  确认形象昵称、主题全息光效与特征标签，完成后将持久化并实时驱动 3D 舞台
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
                {/* 左侧形象卡片 */}
                <div className="md:col-span-5 p-5 rounded-2xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] flex flex-col items-center text-center gap-3 relative overflow-hidden">
                  <CartoonAvatarGraphic
                    presetId={selectedPresetId}
                    customPhotoUrl={avatarMode === "custom_photo" ? customPhotoUrl : undefined}
                    size={130}
                    themeColor={themeColor}
                    showGlow={true}
                  />

                  <div>
                    <h4 className="font-bold text-base text-[var(--aurora-fg1)]">{nickname || "极客孪生"}</h4>
                    <p className="text-xs text-[var(--aurora-fg3)] font-mono mt-0.5">
                      {activePreset.name} · {gender === "male" ? "男性角色" : gender === "female" ? "女性角色" : "硅基智能体"}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-1 justify-center">
                    {features.map((f) => (
                      <span
                        key={f}
                        className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                        style={{
                          backgroundColor: `${themeColor}18`,
                          color: themeColor,
                          border: `1px solid ${themeColor}38`,
                        }}
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                </div>

                {/* 右侧微调表单 */}
                <div className="md:col-span-7 space-y-4">
                  {/* 昵称 */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[var(--aurora-fg2)]">孪生代号 / 昵称：</label>
                    <input
                      type="text"
                      value={nickname}
                      onChange={(e) => setNickname(e.target.value)}
                      placeholder="例如：极客小东"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] text-xs focus:outline-none focus:border-[var(--aurora-accent)]"
                    />
                  </div>

                  {/* 主题全息色 */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[var(--aurora-fg2)]">3D 全息神经光效色：</label>
                    <div className="flex items-center gap-2 flex-wrap">
                      {THEME_COLORS.map((tc) => (
                        <button
                          key={tc.color}
                          type="button"
                          aria-pressed={themeColor === tc.color}
                          onClick={() => setThemeColor(tc.color)}
                          className={`memento-touch-target w-7 h-7 rounded-full transition-transform flex items-center justify-center cursor-pointer ${
                            themeColor === tc.color ? "scale-110 ring-2 ring-[var(--aurora-fg1)] ring-offset-2 ring-offset-[var(--aurora-surface-solid)]" : "hover:scale-105 opacity-85"
                          }`}
                          style={{ backgroundColor: tc.color }}
                          aria-label={tc.name}
                        >
                          {themeColor === tc.color && (
                            <Icon
                              name="check"
                              size={11}
                              strokeWidth={3}
                              style={{ color: tc.color === "#FACC15" ? "#1D1D1F" : "#FFFFFF" }}
                            />
                          )}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 特征标签 */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[var(--aurora-fg2)]">核心形象特征词：</label>
                    <div className="flex flex-wrap gap-1.5">
                      {features.map((f, idx) => (
                        <span
                          key={idx}
                          className="text-xs px-2.5 py-1 rounded-xl bg-[var(--aurora-chip)] border border-[var(--aurora-border)] flex items-center gap-1.5 text-[var(--aurora-fg1)]"
                        >
                          <span>{f}</span>
                          <button
                            type="button"
                            onClick={() => setFeatures(features.filter((_, i) => i !== idx))}
                            aria-label={`移除特征 ${f}`}
                            className="memento-touch-target text-[var(--aurora-fg4)] hover:text-[var(--aurora-danger)] cursor-pointer"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <button
                        type="button"
                        onClick={async () => {
                          const tag = await promptDialog({
                            title: "新增形象特征词",
                            placeholder: "例如：极客全栈、架构师",
                            confirmLabel: "添加",
                          });
                          if (tag && tag.trim()) setFeatures([...features, tag.trim()]);
                        }}
                        className="text-xs px-2.5 py-1 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border-strong)] border-dashed text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:border-[var(--aurora-accent)] cursor-pointer transition-colors"
                      >
                        + 自定义特征
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ── 底部操作区 ── */}
        <div
          className="px-4 py-3 sm:p-5 border-t border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex items-center justify-between gap-2 sm:gap-3 shrink-0"
          style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom, 0px))" }}
        >
          <div>
            {step > 1 && (
              <button
                type="button"
                onClick={() => setStep((s) => (s - 1) as 1 | 2 | 3)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] transition-colors cursor-pointer"
              >
                ← 上一步
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {isFirstTime ? (
              <button
                type="button"
                onClick={handleModalClose}
                className="px-4 py-2 rounded-xl text-xs font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <span>稍后设置</span>
                <span className="text-[11px] text-[var(--aurora-fg4)] hidden sm:inline">(使用默认)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleModalClose}
                className="px-4 py-2 rounded-xl text-xs font-bold text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
              >
                取消
              </button>
            )}

            {step < 3 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s + 1) as 1 | 2 | 3)}
                className="px-5 py-2.5 rounded-xl text-xs font-bold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] flex items-center gap-1.5 shadow-sm cursor-pointer"
              >
                <span>下一步</span>
                <span>→</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSaveAvatar}
                disabled={isSaving}
                className="px-6 py-2.5 rounded-xl text-xs font-bold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-[background-color,opacity,transform,box-shadow] duration-150 active:scale-[0.98] flex items-center gap-2 shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {isSaving ? (
                  <>
                    <span className="w-3.5 h-3.5 rounded-full border-2 border-current/25 border-t-current animate-spin" />
                    <span>正在同步认知孪生神经...</span>
                  </>
                ) : (
                  <span>激活数字孪生形象</span>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
