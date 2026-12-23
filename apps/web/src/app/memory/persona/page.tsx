"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useCallback, useRef, useState } from "react";
import { api, type AvatarSettings } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { fmt } from "@/lib/i18n";
import {
  PERSONA_STAGE_DEFAULTS,
  isAvatarOnboardingDismissed,
  markAvatarOnboardingDismissed,
  shouldBackfillDefaultAvatar,
  shouldOfferAvatarOnboarding,
} from "@/lib/persona/onboarding";
import { Icon } from "@/components/aurora/Icon";
import { Glass } from "@/components/aurora/primitives";
import CognitiveCompass from "@/components/memory/CognitiveCompass";
import type { PersonaDimension } from "@/components/persona/DigitalTwinAvatar3D";
import { PersonaHeaderBar } from "@/components/persona-page/PersonaHeaderBar";
import {
  PersonaMobileKpiStrip,
  PersonaPanelTabsBar,
} from "@/components/persona-page/PersonaPanelChrome";
import { PersonaStageOverlay } from "@/components/persona-page/PersonaStageOverlay";
import { usePersonaData } from "@/components/persona-page/usePersonaData";

const DigitalTwinAvatar3D = dynamic(
  () => import("@/components/persona/DigitalTwinAvatar3D"),
  { ssr: false },
);

const CartoonPersonaStage = dynamic(
  () => import("@/components/persona/CartoonPersonaStage"),
  { ssr: false },
);

const AvatarOnboardingModal = dynamic(
  () => import("@/components/persona/AvatarOnboardingModal"),
  { ssr: false },
);

const LearnedCorrections = dynamic(
  () => import("@/components/persona/LearnedCorrections"),
  { ssr: false },
);

const PersonaBlueprintTab = dynamic(
  () => import("@/components/persona-page/PersonaBlueprintTab").then((m) => m.PersonaBlueprintTab),
  { ssr: false },
);

const PersonaMatrixTab = dynamic(
  () => import("@/components/persona-page/PersonaMatrixTab").then((m) => m.PersonaMatrixTab),
  { ssr: false },
);

const PersonaEvolutionTab = dynamic(
  () =>
    import("@/components/persona-page/PersonaPrivilegesEvolutionTabs").then(
      (m) => m.PersonaEvolutionTab,
    ),
  { ssr: false },
);

const PersonaPrivilegesTab = dynamic(
  () =>
    import("@/components/persona-page/PersonaPrivilegesEvolutionTabs").then(
      (m) => m.PersonaPrivilegesTab,
    ),
  { ssr: false },
);

const PersonaRulesTab = dynamic(
  () => import("@/components/persona-page/PersonaRulesTab").then((m) => m.PersonaRulesTab),
  { ssr: false },
);

const PersonaSandboxTab = dynamic(
  () => import("@/components/persona-page/PersonaSandboxTab").then((m) => m.PersonaSandboxTab),
  { ssr: false },
);

const PersonaSourceTab = dynamic(
  () => import("@/components/persona-page/PersonaSourceTab").then((m) => m.PersonaSourceTab),
  { ssr: false },
);

export default function PersonaPage() {
  const pathname = usePathname();
  const isRouteActive = pathname === "/memory/persona";

  const [isPanelCollapsed, setIsPanelCollapsed] = useState<boolean>(
    PERSONA_STAGE_DEFAULTS.panelCollapsed,
  );
  const [is3DMode, setIs3DMode] = useState<boolean>(PERSONA_STAGE_DEFAULTS.threeD);
  const cockpitRef = useRef<HTMLDivElement>(null);

  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const [isAvatarFirstTime, setIsAvatarFirstTime] = useState(false);
  const hasCheckedAvatarOnboardingRef = useRef(false);

  const handleAvatarLoaded = useCallback((avatar: AvatarSettings) => {
    const onboarding = {
      initialized: Boolean(avatar.is_initialized),
      dismissed: isAvatarOnboardingDismissed(),
      checked: hasCheckedAvatarOnboardingRef.current,
    };
    if (shouldOfferAvatarOnboarding(onboarding)) {
      hasCheckedAvatarOnboardingRef.current = true;
      setIsAvatarFirstTime(true);
      setTimeout(() => {
        if (!isAvatarOnboardingDismissed()) {
          setIsAvatarModalOpen(true);
        }
      }, 600);
    } else if (shouldBackfillDefaultAvatar(onboarding)) {
      api.saveAvatarSettings(avatar).catch((err) => {
        logWebDiag("persona.avatar_backfill_failed", err);
      });
    }
  }, []);

  const vm = usePersonaData({ onAvatarLoaded: handleAvatarLoaded });
  const { p } = vm;

  const togglePhysicalFullscreen = () => {
    if (!document.fullscreenElement) {
      cockpitRef.current?.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  const openAvatarCustomizer = () => {
    setIsAvatarFirstTime(false);
    setIsAvatarModalOpen(true);
  };

  return (
    <div className="memento-stage-shell h-[calc(100dvh-4.5rem)] sm:h-[calc(100dvh-6rem)] max-h-[calc(100dvh-4.5rem)] sm:max-h-[calc(100dvh-6rem)] flex flex-col gap-2 overflow-hidden">
      <PersonaHeaderBar
        version={vm.published?.version || 9}
        level={vm.evolutionData.level}
        isPanelCollapsed={isPanelCollapsed}
        hasDraft={Boolean(vm.draft)}
        busy={vm.busy}
        onToggleCollapse={() => setIsPanelCollapsed(!isPanelCollapsed)}
        onOpenAvatarCustomizer={openAvatarCustomizer}
        onRegenerate={vm.regenerate}
        onPublish={() => void vm.run("publish", () => api.publishProfile())}
      />

      <div className="shrink-0">
        <CognitiveCompass
          currentTab="persona"
          variant="compact"
          summaryStats={{
            personaVersion: vm.state?.published?.version || 9,
            syncedTargetsCount: 5,
          }}
        />
      </div>

      {vm.error && (
        <Glass padding={8} radius={10} className="shrink-0" style={{ color: "var(--aurora-danger)", fontSize: 11 }}>
          {vm.error}
        </Glass>
      )}
      {vm.notice && (
        <Glass
          padding={8}
          radius={10}
          className="shrink-0"
          style={{ color: "var(--aurora-fg2)", fontSize: 11 }}
        >
          {vm.notice}
        </Glass>
      )}

      <div
        ref={cockpitRef}
        className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-0 overflow-hidden relative"
      >
        {/* Left wing: 2D / 3D Digital Twin Stage */}
        <div
          className={`h-full flex flex-col min-h-0 transition-[width] duration-300 relative ${
            isPanelCollapsed ? "lg:col-span-12 w-full" : "lg:col-span-5"
          }`}
        >
          {is3DMode ? (
            <DigitalTwinAvatar3D
              activeDimension={vm.activeDimension}
              onSelectDimension={vm.handleSelectDimension}
              activeSynapse={vm.activeSynapse}
              evolutionLevel={vm.evolutionData.level}
              evolutionExp={vm.evolutionData.exp}
              evolutionStage={vm.evolutionData.stage}
              onSparkEvolution={vm.handleSparkEvolution}
              ruleStats={vm.ruleStats}
              isPanelCollapsed={isPanelCollapsed}
              onToggleCollapse={() => setIsPanelCollapsed(!isPanelCollapsed)}
              onToggleFullscreen={togglePhysicalFullscreen}
              isPaused={!isRouteActive}
              avatarSettings={vm.avatarSettings}
              onOpenAvatarCustomizer={openAvatarCustomizer}
              onToggle3D={() => setIs3DMode(false)}
              className="w-full h-full min-h-0"
            />
          ) : (
            <CartoonPersonaStage
              activeDimension={vm.activeDimension}
              onSelectDimension={(dim) => vm.handleSelectDimension(dim as PersonaDimension)}
              activeSynapse={vm.activeSynapse?.dimension || null}
              evolutionLevel={vm.evolutionData.level}
              evolutionExp={vm.evolutionData.exp}
              evolutionStage={vm.evolutionData.stage}
              onSparkEvolution={vm.handleSparkEvolution}
              ruleStats={vm.ruleStats}
              isPanelCollapsed={isPanelCollapsed}
              onToggleCollapse={() => setIsPanelCollapsed(!isPanelCollapsed)}
              onToggleFullscreen={togglePhysicalFullscreen}
              avatarSettings={vm.avatarSettings}
              onOpenAvatarCustomizer={openAvatarCustomizer}
              onToggle3D={() => setIs3DMode(true)}
              className="w-full h-full min-h-0"
            />
          )}

          <PersonaStageOverlay
            activeDimension={vm.activeDimension}
            activeSection={vm.activeInSceneSection}
            dailyHistory={vm.dailyHistory}
            onClose={() => vm.setActiveDimension("all")}
            onOpenEditor={() => setIsPanelCollapsed(false)}
            onTriggerSynapse={vm.triggerSynapse}
          />
        </div>

        {/* Right wing: Rules, Sandbox, Blueprint, Matrix & Source Console */}
        {!isPanelCollapsed && (
          <div className="max-lg:fixed max-lg:inset-0 max-lg:z-50 max-lg:rounded-none max-lg:border-none memento-fullscreen-panel lg:col-span-7 h-full flex flex-col min-h-0 bg-[var(--aurora-surface)] max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] rounded-3xl border border-[var(--aurora-border)] shadow-2xl overflow-hidden memento-sheet-up">
            <div className="px-3 py-2.5 sm:p-3 bg-[var(--aurora-surface-solid)] border-b border-[var(--aurora-border)] shrink-0 space-y-2">
              <div className="flex items-center justify-between gap-2 lg:hidden pb-1.5 border-b border-[var(--aurora-border)]">
                <button
                  type="button"
                  onClick={() => setIsPanelCollapsed(true)}
                  className="px-2.5 py-1.5 min-h-[34px] rounded-xl bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] border border-[var(--aurora-border)] text-xs font-semibold flex items-center gap-1.5 shrink-0 text-[var(--aurora-fg1)] transition-colors cursor-pointer"
                >
                  <Icon name="arrow_left" size={14} />
                  <span>{p.backTo3D}</span>
                </button>
                <span className="text-[11px] font-mono text-[var(--aurora-fg3)] truncate tabular-nums">
                  {fmt(p.rulesCountInline, {
                    level: vm.evolutionData.level,
                    count: vm.totalRulesCount,
                  })}
                </span>
              </div>

              <div className="hidden lg:grid lg:grid-cols-3 gap-2">
                <div className="p-2 rounded-xl bg-[var(--aurora-surface)]/80 border border-[var(--aurora-border)] flex flex-col justify-between">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-bold text-[var(--aurora-accent)] font-mono">
                      Lv.{vm.evolutionData.level} · {vm.evolutionData.stage}
                    </span>
                    <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                      {vm.evolutionData.exp}/1000
                    </span>
                  </div>
                  <div className="w-full h-1 rounded-full bg-[var(--aurora-chip)] overflow-hidden mt-1.5">
                    <div
                      className="h-full rounded-full bg-[var(--aurora-accent)] transition-[width] duration-500 shadow-sm"
                      style={{ width: `${(vm.evolutionData.exp / 1000) * 100}%` }}
                    />
                  </div>
                </div>

                <div className="p-2 rounded-xl bg-[var(--aurora-surface)]/80 border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[10px] text-[var(--aurora-fg4)]">{p.kpiContinuousEvo}</div>
                    <div className="text-xs font-bold text-[var(--aurora-fg1)] font-mono mt-0.5">
                      {vm.evolutionData.activeDays}{" "}
                      <span className="text-[10px] font-normal text-[var(--aurora-fg3)]">
                        {p.kpiDaysUnit}
                      </span>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-[10px] text-[var(--aurora-fg4)]">{p.kpiTodayAbsorb}</div>
                    <div className="text-xs font-bold text-[var(--aurora-success)] font-mono mt-0.5">
                      +{vm.evolutionData.todayDocs || 1}{" "}
                      <span className="text-[10px] font-normal text-[var(--aurora-fg3)]">
                        {p.kpiItemsUnit}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="p-2 rounded-xl bg-[var(--aurora-surface)]/80 border border-[var(--aurora-border)] flex items-center justify-between">
                  <div>
                    <div className="text-[10px] text-[var(--aurora-fg4)]">{p.kpiGlobalGuard}</div>
                    <div className="text-xs font-bold text-[var(--aurora-accent)] font-mono mt-0.5">
                      {p.kpiEndCount}{" "}
                      <span className="text-[10px] font-normal text-[var(--aurora-fg3)]">
                        {p.kpiHotInject}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={vm.handleSparkEvolution}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition-[background-color,border-color,transform] duration-150 active:scale-[0.98] cursor-pointer"
                    style={{
                      background: "var(--aurora-warn-soft)",
                      color: "var(--aurora-warn)",
                      border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)",
                    }}
                  >
                    <span>{p.kpiResonate}</span>
                  </button>
                </div>
              </div>

              <PersonaPanelTabsBar
                activeTab={vm.activeTab}
                chapterTabs={vm.chapterTabs}
                searchQuery={vm.searchQuery}
                onSelectTab={vm.setActiveTab}
                onSearchChange={vm.setSearchQuery}
                onCollapsePanel={() => setIsPanelCollapsed(true)}
                onTriggerSynapse={vm.triggerSynapse}
              />
            </div>

            <div
              className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pt-3 pb-4 max-lg:pb-[calc(var(--memento-tabbar-inset,0px)+env(safe-area-inset-bottom,0px)+28px)] sm:p-3.5 space-y-3 scrollbar-thin"
              style={{ WebkitOverflowScrolling: "touch" }}
            >
              <PersonaMobileKpiStrip
                evolutionData={vm.evolutionData}
                onSparkEvolution={vm.handleSparkEvolution}
              />

              {["brain", "communication", "tech", "execution", "project", "all"].includes(
                vm.activeTab,
              ) && (
                <PersonaRulesTab
                  priorityFilter={vm.priorityFilter}
                  onChangePriorityFilter={vm.setPriorityFilter}
                  priorityCounts={vm.priorityCounts}
                  displayedSections={vm.displayedSections}
                  selectedRuleKey={vm.selectedRuleKey}
                  searchQuery={vm.searchQuery}
                  onClearSearch={() => vm.setSearchQuery("")}
                  isAddingItem={vm.isAddingItem}
                  setIsAddingItem={vm.setIsAddingItem}
                  newItemText={vm.newItemText}
                  setNewItemText={vm.setNewItemText}
                  busy={vm.busy}
                  onAddItem={vm.handleAddItemToSection}
                  onDeleteItem={vm.handleDeleteItem}
                  onTriggerSynapse={vm.triggerSynapse}
                  onNotify={(msg) => vm.setNotice(msg)}
                  onRunRedlinePreset={(prompt, scenario) => {
                    vm.setActiveTab("sandbox");
                    void vm.handleRunSandbox(prompt, scenario);
                  }}
                />
              )}

              {vm.activeTab === "sandbox" && (
                <PersonaSandboxTab
                  sandboxPrompt={vm.sandboxPrompt}
                  onChangeSandboxPrompt={vm.setSandboxPrompt}
                  sandboxBusy={vm.sandboxBusy}
                  sandboxResult={vm.sandboxResult}
                  onRunSandbox={(pr, sc) => void vm.handleRunSandbox(pr, sc)}
                  onTriggerSynapse={vm.triggerSynapse}
                />
              )}

              {vm.activeTab === "privileges" && (
                <PersonaPrivilegesTab evolutionData={vm.evolutionData} />
              )}

              {vm.activeTab === "evolution" && (
                <PersonaEvolutionTab
                  dailyHistory={vm.dailyHistory}
                  onSparkEvolution={vm.handleSparkEvolution}
                  onTriggerSynapse={vm.triggerSynapse}
                />
              )}

              {vm.activeTab === "matrix" && (
                <PersonaMatrixTab
                  state={vm.state}
                  pitfallsAuto={vm.pitfallsAuto}
                  pitfallsAutoBusy={vm.pitfallsAutoBusy}
                  setPitfallsAuto={vm.setPitfallsAuto}
                  setPitfallsAutoBusy={vm.setPitfallsAutoBusy}
                  onToggleTarget={(d, tool) => void vm.toggleTarget(d, tool)}
                  onReload={() => void vm.load()}
                  onNotice={(msg) => vm.setNotice(msg)}
                  onError={(msg) => vm.setError(msg)}
                />
              )}

              {vm.activeTab === "learned" && (
                <LearnedCorrections
                  topics={vm.pending}
                  onChanged={(message) => {
                    vm.setNotice(message ?? null);
                    void vm.load();
                  }}
                />
              )}

              {vm.activeTab === "blueprint" && (
                <PersonaBlueprintTab
                  userBlueprint={vm.userBlueprint}
                  setUserBlueprint={vm.setUserBlueprint}
                  blueprintAuto={vm.blueprintAuto}
                  blueprintAutoBusy={vm.blueprintAutoBusy}
                  setBlueprintAuto={vm.setBlueprintAuto}
                  setBlueprintAutoBusy={vm.setBlueprintAutoBusy}
                  onTriggerSynapse={vm.triggerSynapse}
                  onNotice={(msg) => vm.setNotice(msg)}
                  onError={(msg) => vm.setError(msg)}
                />
              )}

              {vm.activeTab === "source" && (
                <PersonaSourceTab
                  state={vm.state}
                  draft={vm.draft}
                  published={vm.published}
                  diff={vm.diff}
                  editing={vm.editing}
                  setEditing={vm.setEditing}
                  showHistory={vm.showHistory}
                  setShowHistory={vm.setShowHistory}
                  busy={vm.busy}
                  onSaveDraft={(c) => void vm.saveDraft(c)}
                  onDiscardDraft={() => void vm.run("discard", api.discardProfileDraft)}
                  onPublish={() => void vm.run("publish", () => api.publishProfile())}
                  onRollbackTo={vm.rollbackTo}
                />
              )}
            </div>
          </div>
        )}

        {isPanelCollapsed && (
          <button
            type="button"
            onClick={() => setIsPanelCollapsed(false)}
            className="hidden lg:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 px-3.5 py-2 rounded-2xl bg-[var(--aurora-surface-solid)]/95 hover:bg-[var(--aurora-surface-solid)] backdrop-blur-xl border border-[var(--aurora-border-strong)] text-[var(--aurora-fg1)] shadow-xl transition-[background-color,border-color,transform,box-shadow] duration-200 items-center gap-2 group text-xs font-mono memento-slide-in-right hover:scale-105 active:scale-95 cursor-pointer"
            aria-label={p.expandConsoleAria}
          >
            <Icon
              name="chevron_left"
              size={14}
              className="text-[var(--aurora-success)] group-hover:-translate-x-0.5 transition-transform"
            />
            <span className="font-semibold tracking-wide">{p.expandConsole}</span>
          </button>
        )}

        {isAvatarModalOpen && (
          <AvatarOnboardingModal
            isOpen={isAvatarModalOpen}
            onClose={() => {
              setIsAvatarModalOpen(false);
              markAvatarOnboardingDismissed();
              hasCheckedAvatarOnboardingRef.current = true;
            }}
            currentSettings={vm.avatarSettings}
            isFirstTime={isAvatarFirstTime}
            onSaved={(newSettings) => {
              markAvatarOnboardingDismissed();
              hasCheckedAvatarOnboardingRef.current = true;
              vm.setAvatarSettings(newSettings);
              vm.triggerSynapse(fmt(p.avatarSavedSynapse, { name: newSettings.nickname }));
              vm.setNotice(fmt(p.avatarSavedNotice, { name: newSettings.nickname }));
            }}
          />
        )}
      </div>
    </div>
  );
}
