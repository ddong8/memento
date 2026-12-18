"use client";

import { useCallback, useState } from "react";
import type { Source } from "@/lib/ask/turns";

/**
 * Manages transient overlay / drawer visibility and payloads on the Ask page
 * (history drawer, quota popover, keyboard shortcuts modal, sources drawer).
 */
export function useAskOverlaysState() {
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [quotaOpen, setQuotaOpen] = useState<boolean>(false);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [sourcesOpen, setSourcesOpen] = useState<boolean>(false);
  const [selectedSources, setSelectedSources] = useState<Source[]>([]);
  const [, setHistoryFilterDevice] = useState<boolean>(false);

  const openHistory = useCallback(() => setHistoryOpen(true), []);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const toggleHistory = useCallback(() => setHistoryOpen((prev) => !prev), []);

  const openQuota = useCallback(() => setQuotaOpen(true), []);
  const closeQuota = useCallback(() => setQuotaOpen(false), []);

  const toggleShortcuts = useCallback(() => setShortcutsOpen((prev) => !prev), []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);

  const closeSources = useCallback(() => setSourcesOpen(false), []);
  const handleSourcesClick = useCallback((sources: Source[]) => {
    setSelectedSources(sources);
    setSourcesOpen(true);
    setHistoryOpen(false);
  }, []);

  const handleHistoryFilterDeviceChange = useCallback((filterCurrent: boolean) => {
    setHistoryFilterDevice(filterCurrent);
  }, []);

  const closeConversationOverlays = useCallback(() => {
    setHistoryOpen(false);
    setSourcesOpen(false);
  }, []);

  return {
    historyOpen,
    setHistoryOpen,
    openHistory,
    closeHistory,
    toggleHistory,
    quotaOpen,
    setQuotaOpen,
    openQuota,
    closeQuota,
    shortcutsOpen,
    setShortcutsOpen,
    toggleShortcuts,
    closeShortcuts,
    sourcesOpen,
    setSourcesOpen,
    selectedSources,
    closeSources,
    handleSourcesClick,
    handleHistoryFilterDeviceChange,
    closeConversationOverlays,
  };
}
