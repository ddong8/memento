export {
  DEFAULT_OFFICIAL_SERVER,
  DEFAULT_LOCAL_SERVER,
  getCustomServerUrl,
  setCustomServerUrl,
  getServerHistory,
  addServerToHistory,
  removeServerFromHistory,
  clearServerHistory,
  openServerSwitchModal,
  testServerConnection,
  getApiBase,
  isOwnUrl,
  authFetch,
  type ServerHistoryItem,
} from "./server-endpoint";
export { seedApiEtagCache, invalidateApiCache, type FetchOptions } from "./api/http";
export { forgetRunStatus } from "./api/ask";
export { DEFAULT_MEDIA_UPLOAD_CONFIG, type MediaUploadConfig } from "./api/media";
export type {
  SystemSettingItem,
  SystemSettingsResponse,
  SystemSettingsPatch,
  SystemSettingsResult,
  LatencyStats,
  MetricsAnomaly,
  AdminMetricsSnapshot,
  AdminMetricsHistoryPoint,
  AdminMetricsVersionSummary,
  AdminMetricsHistoryResponse,
} from "./api/admin";

// The API's request / response types live in api-types.ts; callers keep importing them from here
export type * from "./api-types";

import { apiFetch, invalidateApiCache } from "./api/http";
import {
  adminApi,
  type AdminMetricsHistoryResponse,
  type AdminMetricsSnapshot,
} from "./api/admin";
import { askApi } from "./api/ask";
import { authApi } from "./api/auth";
import { devicesApi } from "./api/devices";
import { gitApi } from "./api/git";
import { mediaApi } from "./api/media";
import { memoryApi } from "./api/memory";
import { plansApi } from "./api/plans";
import { projectsApi } from "./api/projects";
import type { ConversationConfig, TokenResponse } from "./api-types";

export { adminApi, askApi, authApi, devicesApi, gitApi, mediaApi, memoryApi, plansApi, projectsApi };

/**
 * Unified API facade re-exporting all domain modules under a single `api` object
 * for 100% backwards compatibility with existing callers.
 */
export const api = {
  ...memoryApi,
  ...devicesApi,
  ...projectsApi,
  ...plansApi,
  ...authApi,
  ...askApi,
  ...gitApi,
  ...mediaApi,
  ...adminApi,

  // Key contract facades preserved on the main barrel for direct auditability
  listProjects: projectsApi.listProjects,
  createMcpToken: authApi.createMcpToken,
  getMcpStatus: authApi.getMcpStatus,
  revokeMcpTokens: authApi.revokeMcpTokens,
  previewExternalChats: authApi.previewExternalChats,
  importExternalChats: authApi.importExternalChats,
  getGeminiCliKey: memoryApi.getGeminiCliKey,
  saveGeminiCliKey: memoryApi.saveGeminiCliKey,
  deleteGeminiCliKey: memoryApi.deleteGeminiCliKey,
  refreshToken: (token?: string, refreshToken?: string) =>
    apiFetch<TokenResponse>("/api/auth/refresh", {
      method: "POST",
      token,
      timeoutMs: 10_000,
      ...(refreshToken ? { body: JSON.stringify({ refresh_token: refreshToken }) } : {}),
    }),
  updateAskConversation: (
    id: string,
    patch: Partial<{
      title: string;
      device_id: string;
      cwd: string;
      execution_mode: string;
      model: string;
      effort: string;
      project_id: string;
      session_id: string;
      worktree: boolean;
      source_device_id: string;
      compact_mode: boolean;
      pinned: boolean;
      config: ConversationConfig;
    }>,
  ) => {
    invalidateApiCache("/api/ask/conversations");
    return askApi.updateAskConversation(id, patch);
  },
  suggestGitMessage: (body: {
    device_id: string;
    cwd: string;
    files?: string[];
    base_ref?: string;
    target_ref?: string;
  }) =>
    apiFetch<{ message: string; pr_title: string; pr_body: string; branch?: string }>("/api/git/suggest-message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
};

export function getAdminMetrics(): Promise<AdminMetricsSnapshot> {
  return api.getAdminMetrics();
}

export function getAdminMetricsHistory(
  hours = 24,
  groupBy: "timeline" | "version" = "timeline",
): Promise<AdminMetricsHistoryResponse> {
  return api.getAdminMetricsHistory(hours, groupBy);
}
