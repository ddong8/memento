import type {
  AgentCapabilities,
  AgentQuotasResponse,
  DeviceSummary,
  DeviceTask,
  RemoteDirectoryCreateResponse,
  RemoteDirectoryListResponse,
} from "../api-types";
import { getApiBase } from "../server-endpoint";
import { dedupeFetch } from "../request-dedupe";
import { apiFetch, fresh, invalidateApiCache, post } from "./http";

/** Short burst-coalescing window for `getDevicesFresh()` so overlapping mount callers share one request. */
export const DEVICES_FRESH_COALESCE_MS = 1_500;

export const devicesApi = {
  // === Devices ===
  getDevices: () =>
    dedupeFetch(
      `get:${getApiBase()}/api/devices`,
      () => apiFetch<DeviceSummary[]>("/api/devices"),
      3_000,
    ),
  /** The device list straight from the server (coalesces concurrent/burst calls within 1.5s; bypassed immediately on invalidation). */
  getDevicesFresh: () =>
    dedupeFetch(
      `fresh:${getApiBase()}/api/devices`,
      () => fresh<DeviceSummary[]>("/api/devices", { freshCoalesceMs: DEVICES_FRESH_COALESCE_MS }),
      DEVICES_FRESH_COALESCE_MS,
    ),
  listDeviceDirectories: (deviceId: string, path = "", showHidden = false) => {
    const qs = new URLSearchParams();
    if (path.trim()) qs.set("path", path.trim());
    if (showHidden) qs.set("show_hidden", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return fresh<RemoteDirectoryListResponse>(`/api/devices/${encodeURIComponent(deviceId)}/dirs${suffix}`);
  },
  createDeviceDirectory: (deviceId: string, parent: string, name: string) =>
    post<RemoteDirectoryCreateResponse>(`/api/devices/${encodeURIComponent(deviceId)}/dirs`, { parent, name }),

  // === Remote device tasks ===
  listDeviceTasks: (deviceId?: string, status?: string, limit = 50) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (deviceId) p.set("device_id", deviceId);
    if (status) p.set("status", status);
    return apiFetch<DeviceTask[]>(`/api/tasks?${p}`);
  },
  getDeviceTask: (taskId: string) => apiFetch<DeviceTask>(`/api/tasks/${taskId}`),
  dispatchDeviceTask: (
    deviceId: string,
    action: "shell" | "agent",
    payload: Record<string, unknown>,
    timeoutSeconds = 7200,
  ) =>
    apiFetch<DeviceTask>(`/api/tasks/dispatch/${deviceId}`, {
      method: "POST",
      body: JSON.stringify({ action, payload, timeout_seconds: timeoutSeconds }),
    }),
  cancelDeviceTask: (taskId: string) =>
    apiFetch<DeviceTask>(`/api/tasks/${taskId}/cancel`, { method: "POST" }),

  // === Agent capabilities & quotas ===
  getAgentCapabilities: (tool: string, deviceId?: string, forceRefresh?: boolean) => {
    const params = new URLSearchParams({ tool });
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    if (forceRefresh) {
      params.set("fresh", "1");
    }
    const path = `/api/ask/capabilities?${params}`;
    const keyPrefix = forceRefresh ? "fresh" : "get";
    return dedupeFetch(
      `${keyPrefix}:${getApiBase()}${path}`,
      () =>
        apiFetch<AgentCapabilities>(path, {
          skipCache: forceRefresh,
          dedupInflight: true,
        }),
      forceRefresh ? 0 : 3_000,
    );
  },

  getAgentQuotas: (deviceId?: string, opts?: { skipCache?: boolean }) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    const path = `/api/agent/quotas${q}`;
    const keyPrefix = opts?.skipCache ? "fresh" : "get";
    return dedupeFetch(
      `${keyPrefix}:${getApiBase()}${path}`,
      () =>
        apiFetch<AgentQuotasResponse>(
          path,
          opts?.skipCache ? { skipCache: true, dedupInflight: true } : undefined,
        ),
      opts?.skipCache ? 0 : 3_000,
    );
  },

  refreshAgentQuotas: (deviceId?: string) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AgentQuotasResponse>(`/api/agent/quotas/refresh${q}`, { method: "POST" }).finally(() => {
      invalidateApiCache("/api/agent/quotas");
    });
  },
};
