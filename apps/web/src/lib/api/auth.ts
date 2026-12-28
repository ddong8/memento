import type { TokenScope, WechatTicketPayload, WechatTicketPollResponse } from "@memento/core";
import { logWebDiagIfUnexpected } from "../diag-log";
import { authFetch, getApiBase } from "../server-endpoint";
import type {
  ChatImportPreviewResponse,
  ChatImportResponse,
  McpRevokeResponse,
  McpStatusResponse,
  McpTokenResponse,
  McpTokenScope,
  TokenResponse,
  UserInfo,
} from "../api-types";
import { apiFetch } from "./http";

export type { TokenScope, WechatTicketPayload, WechatTicketPollResponse };

async function postExternalChatsForm<T>(
  path: string,
  file: File,
  source: string | undefined,
  diagKey: string,
  fallbackLabel: string,
): Promise<T> {
  const form = new FormData();
  form.append("file", file);
  if (source && source !== "auto") {
    form.append("source", source);
  }
  const res = await authFetch(`${getApiBase()}${path}`, {
    method: "POST",
    body: form,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    let msg = txt;
    try {
      const parsed = JSON.parse(txt) as { detail?: unknown; error?: unknown };
      if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        msg = parsed.detail;
      } else if (typeof parsed.error === "string" && parsed.error.trim()) {
        msg = parsed.error;
      }
    } catch (err) {
      logWebDiagIfUnexpected(diagKey, err, undefined, { ignoreSyntaxError: true });
    }
    throw new Error(msg || `${fallbackLabel}: HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const authApi = {
  register: (email: string, password: string, name?: string, inviteCode?: string) =>
    apiFetch<UserInfo & { access_token?: string; refresh_token?: string }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, name, invite_code: inviteCode }),
    }),
  getRegistrationMode: () =>
    apiFetch<{
      mode: "open" | "invite_only" | "closed";
      has_any_user: boolean;
      github_enabled: boolean;
      sso_enabled?: boolean;
      sso_name?: string;
      password_login?: boolean;
    }>("/api/auth/registration-mode"),
  login: (email: string, password: string) =>
    apiFetch<TokenResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  getMe: (token: string) => apiFetch<UserInfo>("/api/auth/me", { token, timeoutMs: 8_000 }),
  updateProfile: (token: string, data: { name?: string | null; avatar_url?: string | null }) =>
    apiFetch<UserInfo>("/api/auth/me", {
      method: "PATCH",
      token,
      body: JSON.stringify(data),
    }),
  uploadAvatar: async (token: string, file: File): Promise<UserInfo> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/auth/me/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      let msg = txt;
      try {
        const parsed = JSON.parse(txt);
        if (parsed.detail) msg = parsed.detail;
      } catch (err) {
        logWebDiagIfUnexpected("auth:upload-avatar-parse-err", err, undefined, { ignoreSyntaxError: true });
      }
      throw new Error(msg);
    }
    return await res.json();
  },
  deleteAvatar: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/avatar", { method: "DELETE", token }),
  refreshToken: (token?: string, refreshToken?: string) =>
    apiFetch<TokenResponse>("/api/auth/refresh", {
      method: "POST",
      token,
      timeoutMs: 10_000,
      ...(refreshToken ? { body: JSON.stringify({ refresh_token: refreshToken }) } : {}),
    }),
  logout: (token: string) =>
    apiFetch<{ ok: boolean; status?: string; token_version?: number }>("/api/auth/logout", {
      method: "POST",
      token,
    }),
  getWechatTicket: () =>
    apiFetch<WechatTicketPayload>("/api/auth/wechat/ticket", { skipCache: true }),
  pollWechatTicket: (ticket: string, challenge?: string) => {
    const params = new URLSearchParams({ ticket });
    if (challenge) params.set("challenge", challenge);
    return apiFetch<WechatTicketPollResponse>(`/api/auth/wechat/poll?${params.toString()}`, {
      skipCache: true,
    });
  },
  // === Account-level backup/restore ===
  // exportData hits a binary endpoint so we go around apiFetch's JSON-only flow.
  exportData: async (
    token: string,
    includeLogs: boolean,
  ): Promise<{ blob: Blob; filename: string; counts: string }> => {
    const url = `${getApiBase()}/api/data/export?include_access_logs=${includeLogs ? "true" : "false"}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Export failed: HTTP ${res.status} ${await res.text()}`);
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="?([^";]+)"?/i);
    const filename = m?.[1] ?? `memento-export-${new Date().toISOString().slice(0, 10)}.zip`;
    return {
      blob: await res.blob(),
      filename,
      counts: res.headers.get("X-Memento-Counts") || "",
    };
  },
  // importData uploads a multipart body — off the JSON-only apiFetch path.
  importData: async (
    token: string,
    file: File,
  ): Promise<{
    ok: boolean;
    machine_id: string;
    counts: Record<string, number>;
    warnings: string[];
  }> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/data/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Import failed: HTTP ${res.status} ${txt}`);
    }
    return await res.json();
  },
  rotateCollectorToken: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/rotate-collector-token", { method: "POST", token }),
  createMcpToken: (scope: McpTokenScope = "mcp:full") =>
    apiFetch<McpTokenResponse>("/api/auth/mcp-token", {
      method: "POST",
      body: JSON.stringify({ scope }),
      skipCache: true,
    }),
  getMcpStatus: () =>
    apiFetch<McpStatusResponse>("/api/auth/mcp-status", {
      skipCache: true,
    }),
  revokeMcpTokens: () =>
    apiFetch<McpRevokeResponse>("/api/auth/mcp-revoke", {
      method: "POST",
      skipCache: true,
    }),
  previewExternalChats: (
    file: File,
    source?: string,
  ): Promise<ChatImportPreviewResponse> =>
    postExternalChatsForm<ChatImportPreviewResponse>(
      "/api/data/import-chats/preview",
      file,
      source,
      "auth:preview-chats-parse-err",
      "Preview failed",
    ),
  importExternalChats: (
    file: File,
    source?: string,
  ): Promise<ChatImportResponse> =>
    postExternalChatsForm<ChatImportResponse>(
      "/api/data/import-chats",
      file,
      source,
      "auth:import-chats-parse-err",
      "Import failed",
    ),
};
