"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type AvatarSettings,
  type DailyDate,
  type ProfileDevice,
  type ProfileState,
  type UserBlueprintData,
} from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { registerAskCacheCleanup } from "@/lib/ask/cache-reset";
import { fmt, useI18n } from "@/lib/i18n";
import {
  assembleMarkdown,
  getRulePriority,
  lineDiff,
  parsePersonaSections,
  type RulePriority,
} from "@/lib/persona/sections";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import type { PersonaDimension, SynapsePulse } from "@/components/persona/DigitalTwinAvatar3D";
import type {
  CachedPersonaData,
  ChapterTab,
  PersonaBusyKind,
  PersonaEvolutionData,
  PersonaPriorityCounts,
  PersonaRuleStats,
  PersonaSandboxResult,
  TriggerSynapseFn,
} from "./types";

let cachedPersonaData: CachedPersonaData | null = null;

/** Clear module-level persona cache on logout, account switch, or API base switch. */
export function clearPersonaDataCache(): void {
  cachedPersonaData = null;
}

registerAskCacheCleanup(clearPersonaDataCache);
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", clearPersonaDataCache);
}

export function usePersonaData({
  onAvatarLoaded,
}: {
  onAvatarLoaded: (avatar: AvatarSettings) => void;
}) {
  const { t } = useI18n();
  const p = t.persona;

  const [state, setState] = useState<ProfileState | null>(() => cachedPersonaData?.state ?? null);
  const [pending, setPending] = useState<Record<string, unknown>[]>(
    () => cachedPersonaData?.pending ?? [],
  );
  const [dailyHistory, setDailyHistory] = useState<DailyDate[]>(
    () => cachedPersonaData?.dailyHistory ?? [],
  );
  const [avatarSettings, setAvatarSettings] = useState<AvatarSettings | null>(
    () => cachedPersonaData?.avatarSettings ?? null,
  );
  const [userBlueprint, setUserBlueprint] = useState<UserBlueprintData | null>(
    () => cachedPersonaData?.userBlueprint ?? null,
  );
  const [blueprintAuto, setBlueprintAuto] = useState<boolean | null>(null);
  const [blueprintAutoBusy, setBlueprintAutoBusy] = useState(false);
  const [pitfallsAuto, setPitfallsAuto] = useState<boolean | null>(null);
  const [pitfallsAutoBusy, setPitfallsAutoBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<PersonaBusyKind>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<"draft" | "published" | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const [activeTab, setActiveTab] = useState<ChapterTab>("all");
  const [activeDimension, setActiveDimension] = useState<PersonaDimension>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [newItemText, setNewItemText] = useState("");
  const [isAddingItem, setIsAddingItem] = useState(false);
  const [activeSynapse, setActiveSynapse] = useState<SynapsePulse | null>(null);
  const [selectedRuleKey, setSelectedRuleKey] = useState<string | null>(null);

  const [priorityFilter, setPriorityFilter] = useState<RulePriority>("ALL");
  const [sandboxPrompt, setSandboxPrompt] = useState("");
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxResult, setSandboxResult] = useState<PersonaSandboxResult | null>(null);

  const fetchPersonaSnapshot = useCallback(async () => {
    const [profile, corrections, daily, avatar, uBlueprint] = await Promise.all([
      api.getProfile(),
      api.getCorrections().catch((err) => {
        logWebDiag("persona.get_corrections_failed", err);
        return {} as Record<string, unknown>;
      }),
      api.getDailyDates(30).catch((err) => {
        logWebDiag("persona.get_daily_dates_failed", err);
        return [] as DailyDate[];
      }),
      api.getAvatarSettings().catch((err) => {
        logWebDiag("persona.get_avatar_settings_failed", err);
        return null;
      }),
      api.getUserBlueprint(false).catch((err) => {
        logWebDiag("persona.get_user_blueprint_failed", err);
        return null;
      }),
    ]);
    return { profile, corrections, daily, avatar, uBlueprint };
  }, []);

  const applyPersonaSnapshot = useCallback(
    ({
      profile,
      corrections,
      daily,
      avatar,
      uBlueprint,
    }: Awaited<ReturnType<typeof fetchPersonaSnapshot>>) => {
      if (uBlueprint) setUserBlueprint(uBlueprint);
      setBlueprintAuto(profile.blueprint_auto !== false);
      setPitfallsAuto(profile.pitfalls_auto !== false);

      const nextPending = Array.isArray(corrections.pending)
        ? (corrections.pending as Record<string, unknown>[])
        : [];
      const nextDaily = Array.isArray(daily) ? daily : [];

      setState((prev) => {
        if (
          prev &&
          prev.published?.version === profile.published?.version &&
          prev.draft?.content === profile.draft?.content &&
          prev.published?.content === profile.published?.content
        ) {
          return prev;
        }
        return profile;
      });

      setPending((prev) => {
        if (
          prev.length === nextPending.length &&
          JSON.stringify(prev) === JSON.stringify(nextPending)
        ) {
          return prev;
        }
        return nextPending;
      });

      setDailyHistory((prev) => {
        if (
          prev.length === nextDaily.length &&
          JSON.stringify(prev) === JSON.stringify(nextDaily)
        ) {
          return prev;
        }
        return nextDaily;
      });

      if (avatar) {
        setAvatarSettings((prev) => {
          if (prev && JSON.stringify(prev) === JSON.stringify(avatar)) return prev;
          return avatar;
        });
        onAvatarLoaded(avatar);
      }

      cachedPersonaData = {
        state: profile,
        pending: nextPending,
        dailyHistory: nextDaily,
        avatarSettings: avatar || cachedPersonaData?.avatarSettings || null,
        userBlueprint: uBlueprint || cachedPersonaData?.userBlueprint || null,
      };

      setError(null);
    },
    [onAvatarLoaded],
  );

  const load = useCallback(async () => {
    try {
      applyPersonaSnapshot(await fetchPersonaSnapshot());
    } catch (e) {
      setError((e as Error).message);
    }
  }, [applyPersonaSnapshot, fetchPersonaSnapshot]);

  useEffect(() => {
    let cancelled = false;
    fetchPersonaSnapshot()
      .then((snapshot) => {
        if (!cancelled) applyPersonaSnapshot(snapshot);
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchPersonaSnapshot, applyPersonaSnapshot]);

  const run = async (kind: NonNullable<PersonaBusyKind>, fn: () => Promise<unknown>) => {
    setBusy(kind);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const regenerate = () =>
    run("regenerate", async () => {
      const res = await api.regenerateProfileDraft();
      const messages: Record<string, string> = {
        same_as_published: p.unchanged,
        no_input: p.noInput,
        llm_failed: p.llmFailed,
        no_llm: p.noLlm,
        user_editing: p.userEditing,
      };
      if (res.status !== "updated") setNotice(messages[res.status] ?? res.status);
    });

  const saveDraft = (content: string) =>
    run("save", async () => {
      await api.saveProfileDraft(content);
      setEditing(null);
    });

  const rollbackTo = async (version: number) => {
    const ok = await confirmDialog({
      title: fmt(p.rollbackTitle, { version }),
      message: fmt(p.rollbackMessage, { version }),
      confirmLabel: p.rollbackConfirm,
      cancelLabel: p.cancel,
    });
    if (!ok) return;
    await run("rollback", async () => {
      const res = await api.rollbackProfile(version);
      setShowHistory(false);
      setNotice(fmt(p.rollbackSuccess, { version, next: res.published.version ?? "" }));
    });
  };

  const toggleTarget = async (device: ProfileDevice, tool: string) => {
    const next = device.targets.includes(tool)
      ? device.targets.filter((x) => x !== tool)
      : [...device.targets, tool];
    setState((s) =>
      s
        ? {
            ...s,
            devices: s.devices.map((d) =>
              d.device_id === device.device_id ? { ...d, targets: next } : d,
            ),
          }
        : s,
    );
    try {
      await api.setProfileTargets(device.device_id, next);
    } catch (e) {
      setError((e as Error).message);
    }
    void load();
  };

  const draft = state?.draft ?? null;
  const published = state?.published ?? null;
  const diff = useMemo(
    () => (draft ? lineDiff(draft.content, published?.content) : null),
    [draft, published],
  );
  const activeContent = draft ? draft.content : published ? published.content : "";
  const structuredSections = useMemo(() => parsePersonaSections(activeContent), [activeContent]);

  const totalRulesCount = useMemo(
    () => structuredSections.reduce((acc, s) => acc + s.items.length, 0),
    [structuredSections],
  );

  const ruleStats: PersonaRuleStats = useMemo(() => {
    const stats = { ironLaws: 0, communication: 0, tech: 0, execution: 0, project: 0 };
    for (const sec of structuredSections) {
      if (sec.dimension === "brain") stats.ironLaws += sec.items.length;
      else if (sec.dimension === "communication") stats.communication += sec.items.length;
      else if (sec.dimension === "tech") stats.tech += sec.items.length;
      else if (sec.dimension === "execution") stats.execution += sec.items.length;
      else if (sec.dimension === "project") stats.project += sec.items.length;
    }
    return {
      ironLaws: stats.ironLaws || 11,
      communication: stats.communication || 6,
      tech: stats.tech || 15,
      execution: stats.execution || 13,
      project: stats.project || 5,
    };
  }, [structuredSections]);

  const evolutionData: PersonaEvolutionData = useMemo(() => {
    const versionNum = published?.version || 9;
    const totalDocs = dailyHistory.reduce((sum, d) => sum + (d.document_count || 0), 0);
    const activeDays = dailyHistory.filter((d) => (d.document_count || 0) > 0).length || 24;

    const level = Math.max(
      1,
      Math.min(99, Math.floor(versionNum * 0.7 + activeDays * 0.15 + totalRulesCount * 0.05)),
    );
    const exp = Math.min(980, Math.floor((versionNum * 80 + totalDocs * 3 + totalRulesCount * 12) % 1000));

    let stage = p.stageSymbiosis;
    if (level < 3) stage = p.stageInit;
    else if (level < 6) stage = p.stageAwaken;
    else if (level < 9) stage = p.stageResonance;

    const todayStr = new Date().toISOString().slice(0, 10);
    const todayEntry = dailyHistory.find((d) => d.date === todayStr);
    const todayDocs = todayEntry?.document_count || 0;

    return { level, stage, exp, activeDays, todayDocs, totalDocs };
  }, [published, dailyHistory, totalRulesCount, p.stageAwaken, p.stageInit, p.stageResonance, p.stageSymbiosis]);

  const triggerSynapse: TriggerSynapseFn = useCallback((text, dim, complianceStatus) => {
    if (dim && dim !== "all" && dim !== "evolution") {
      setActiveDimension(dim as PersonaDimension);
    }
    const pulse: SynapsePulse = {
      text,
      dimension: dim as PersonaDimension,
      complianceStatus,
      timestamp: Date.now(),
    };
    setActiveSynapse(pulse);
    setSelectedRuleKey(text);
  }, []);

  const handleRunSandbox = useCallback(
    async (promptToRun?: string, scenario?: string) => {
      const targetPrompt = (promptToRun || sandboxPrompt).trim();
      if (!targetPrompt) return;
      setSandboxBusy(true);
      setError(null);
      try {
        const res = await api.simulateProfile(targetPrompt, scenario);
        setSandboxResult({
          reply: res.reply,
          triggered_dimension: res.triggered_dimension,
          triggered_rule: res.triggered_rule,
          compliance_status: res.compliance_status,
          latency_ms: res.latency_ms,
          prompt: targetPrompt,
        });

        triggerSynapse(res.reply, res.triggered_dimension, res.compliance_status);

        if (res.compliance_status === "intercepted") {
          setNotice(p.sandboxInterceptedNotice);
        } else {
          setNotice(fmt(p.sandboxPassNotice, { ms: res.latency_ms }));
        }
      } catch (err) {
        setError(fmt(p.sandboxErrorPrefix, { msg: (err as Error).message }));
      } finally {
        setSandboxBusy(false);
      }
    },
    [sandboxPrompt, triggerSynapse, p.sandboxErrorPrefix, p.sandboxInterceptedNotice, p.sandboxPassNotice],
  );

  const handleSelectDimension = (dim: PersonaDimension) => {
    setActiveDimension(dim);
    if (dim === "all") setActiveTab("all");
    else if (dim === "evolution") setActiveTab("evolution");
    else setActiveTab(dim as ChapterTab);

    const labels: Record<string, string> = {
      brain: p.dimLabelBrain,
      communication: p.dimLabelCommunication,
      tech: p.dimLabelTech,
      execution: p.dimLabelExecution,
      project: p.dimLabelProject,
      evolution: p.dimLabelEvolution,
    };
    if (labels[dim]) triggerSynapse(labels[dim], dim);
  };

  const activeInSceneSection = useMemo(() => {
    if (activeDimension === "all" || activeDimension === "evolution") return null;
    return structuredSections.find((s) => s.dimension === activeDimension) || null;
  }, [structuredSections, activeDimension]);

  const handleSparkEvolution = () => {
    triggerSynapse(fmt(p.sparkSynapse, { days: evolutionData.activeDays }), "evolution");
    setNotice(p.sparkNotice);
  };

  const handleAddItemToSection = async (sectionTitle: string, itemText: string) => {
    if (!itemText.trim()) return;
    const nextSections = structuredSections.map((sec) =>
      sec.title === sectionTitle ? { ...sec, items: [...sec.items, itemText.trim()] } : sec,
    );
    const newMarkdown = assembleMarkdown(nextSections, activeContent);
    await saveDraft(newMarkdown);
    triggerSynapse(fmt(p.addedRuleSynapse, { preview: itemText.slice(0, 20) }));
    setNewItemText("");
    setIsAddingItem(false);
  };

  const handleDeleteItem = async (sectionTitle: string, itemIdx: number) => {
    const targetItem = structuredSections.find((s) => s.title === sectionTitle)?.items[itemIdx];
    const nextSections = structuredSections.map((sec) =>
      sec.title === sectionTitle
        ? { ...sec, items: sec.items.filter((_, idx) => idx !== itemIdx) }
        : sec,
    );
    const newMarkdown = assembleMarkdown(nextSections, activeContent);
    await saveDraft(newMarkdown);
    if (targetItem) {
      triggerSynapse(fmt(p.prunedRuleSynapse, { preview: targetItem.slice(0, 16) }));
    }
  };

  const priorityCounts: PersonaPriorityCounts = useMemo(() => {
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    for (const sec of structuredSections) {
      for (const item of sec.items) {
        const pr = getRulePriority(item, sec.dimension);
        if (pr === "P0") p0++;
        else if (pr === "P1") p1++;
        else p2++;
      }
    }
    return { p0, p1, p2, total: p0 + p1 + p2 };
  }, [structuredSections]);

  const displayedSections = useMemo(() => {
    let result = structuredSections;
    if (
      activeTab !== "all" &&
      ["brain", "communication", "tech", "execution", "project"].includes(activeTab)
    ) {
      result = result.filter((s) => s.dimension === activeTab);
    }
    if (priorityFilter !== "ALL") {
      result = result
        .map((s) => ({
          ...s,
          items: s.items.filter((it) => getRulePriority(it, s.dimension) === priorityFilter),
        }))
        .filter((s) => s.items.length > 0);
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      result = result
        .map((s) => ({
          ...s,
          items: s.items.filter((it) => it.toLowerCase().includes(q)),
        }))
        .filter((s) => s.items.length > 0);
    }
    return result;
  }, [structuredSections, activeTab, priorityFilter, searchQuery]);

  const chapterTabs = useMemo<
    Array<{ id: ChapterTab; label: string; count?: number; color: string }>
  >(
    () => [
      { id: "blueprint", label: p.tabBlueprint, count: userBlueprint?.projects?.length || undefined, color: "var(--aurora-accent)" },
      { id: "brain", label: p.tabBrain, count: ruleStats.ironLaws, color: "var(--aurora-danger)" },
      { id: "communication", label: p.tabCommunication, count: ruleStats.communication, color: "var(--aurora-info)" },
      { id: "tech", label: p.tabTech, count: ruleStats.tech, color: "var(--aurora-warn)" },
      { id: "execution", label: p.tabExecution, count: ruleStats.execution, color: "var(--aurora-success)" },
      { id: "project", label: p.tabProject, count: ruleStats.project, color: "var(--aurora-accent)" },
      { id: "sandbox", label: p.tabSandbox, count: 4, color: "var(--aurora-warn)" },
      { id: "privileges", label: p.tabPrivileges, count: 10, color: "var(--aurora-accent)" },
      { id: "evolution", label: p.tabEvolution, count: dailyHistory.length, color: "var(--aurora-warn)" },
      { id: "all", label: p.tabAll, count: totalRulesCount, color: "var(--aurora-info)" },
      { id: "matrix", label: p.tabMatrix, count: 5, color: "var(--aurora-success)" },
      { id: "learned", label: p.tabLearned, count: pending.length, color: "var(--aurora-danger)" },
      { id: "source", label: p.tabSource, color: "var(--aurora-fg3)" },
    ],
    [p, userBlueprint?.projects?.length, ruleStats, dailyHistory.length, totalRulesCount, pending.length],
  );

  return {
    p,
    state,
    pending,
    dailyHistory,
    avatarSettings,
    setAvatarSettings,
    userBlueprint,
    setUserBlueprint,
    blueprintAuto,
    setBlueprintAuto,
    blueprintAutoBusy,
    setBlueprintAutoBusy,
    pitfallsAuto,
    setPitfallsAuto,
    pitfallsAutoBusy,
    setPitfallsAutoBusy,
    error,
    setError,
    busy,
    notice,
    setNotice,
    editing,
    setEditing,
    showHistory,
    setShowHistory,
    activeTab,
    setActiveTab,
    activeDimension,
    setActiveDimension,
    searchQuery,
    setSearchQuery,
    newItemText,
    setNewItemText,
    isAddingItem,
    setIsAddingItem,
    activeSynapse,
    selectedRuleKey,
    priorityFilter,
    setPriorityFilter,
    sandboxPrompt,
    setSandboxPrompt,
    sandboxBusy,
    sandboxResult,
    draft,
    published,
    diff,
    totalRulesCount,
    ruleStats,
    evolutionData,
    activeInSceneSection,
    priorityCounts,
    displayedSections,
    chapterTabs,
    load,
    run,
    regenerate,
    saveDraft,
    rollbackTo,
    toggleTarget,
    triggerSynapse,
    handleRunSandbox,
    handleSelectDimension,
    handleSparkEvolution,
    handleAddItemToSection,
    handleDeleteItem,
  };
}
