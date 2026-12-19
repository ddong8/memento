"use client";

import { useMemo } from "react";
import type { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import type { AgentQuotasResponse, AskConversationSummary } from "@/lib/api-client";

export function useAskToolbeltProps(params: {
  selection: ReturnType<typeof useAskSelectionState>;
  isCurrentDevOnline: boolean;
  isRefreshingCaps: boolean;
  quotasData: AgentQuotasResponse | null;
  activeConversation: AskConversationSummary | undefined;
}) {
  const { selection, isCurrentDevOnline, isRefreshingCaps, quotasData, activeConversation } = params;

  const toolbeltDeviceState = useMemo(
    () => ({
      devices: selection.devices,
      selectedDevice: selection.selectedDevice,
      codeDevice: selection.codeDevice,
      localDesktopDeviceId: selection.localDesktopDeviceId,
      isCurrentDevOnline,
      cwd: selection.cwd,
      cwdRef: selection.cwdRef,
      showCwd: selection.showCwd,
      worktreeMode: selection.worktreeMode,
      folderDev: selection.folderDev,
    }),
    [
      selection.devices,
      selection.selectedDevice,
      selection.codeDevice,
      selection.localDesktopDeviceId,
      isCurrentDevOnline,
      selection.cwd,
      selection.cwdRef,
      selection.showCwd,
      selection.worktreeMode,
      selection.folderDev,
    ],
  );

  const toolbeltProjectState = useMemo(
    () => ({
      projects: selection.projects,
      selectedProjectId: selection.selectedProjectId,
      selectedProjectIdRef: selection.selectedProjectIdRef,
      selectedProjectTitle: selection.selectedProjectTitle,
    }),
    [
      selection.projects,
      selection.selectedProjectId,
      selection.selectedProjectIdRef,
      selection.selectedProjectTitle,
    ],
  );

  const toolbeltSessionState = useMemo(
    () => ({
      sessions: selection.sessions,
      selectedSessionId: selection.selectedSessionId,
      loadingSessions: selection.loadingSessions,
      sessionsReqRef: selection.sessionsReqRef,
      conversations: selection.conversations,
      activeConversation,
    }),
    [
      selection.sessions,
      selection.selectedSessionId,
      selection.loadingSessions,
      selection.sessionsReqRef,
      selection.conversations,
      activeConversation,
    ],
  );

  const toolbeltModelState = useMemo(
    () => ({
      executionMode: selection.executionMode,
      capabilities: selection.capabilities,
      quotasData,
      selectedModel: selection.selectedModel,
      selectedEffort: selection.selectedEffort,
      isCustomModel: selection.isCustomModel,
      isRefreshingCaps,
      permissionMode: selection.permissionMode,
    }),
    [
      selection.executionMode,
      selection.capabilities,
      quotasData,
      selection.selectedModel,
      selection.selectedEffort,
      selection.isCustomModel,
      isRefreshingCaps,
      selection.permissionMode,
    ],
  );

  return {
    toolbeltDeviceState,
    toolbeltProjectState,
    toolbeltSessionState,
    toolbeltModelState,
  };
}
