"use client";

import type { CSSProperties, ReactNode } from "react";
import { authFetch } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { isCollectorExchangeForbiddenError } from "@/lib/media-ticket";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton } from "@/components/aurora/primitives";

export type AdminFlash = (tone: "ok" | "err", text: string) => void;
export type AdminHeaders = Record<string, string> | undefined;

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  created_at: string;
  collector_token?: string | null;
}

export interface SyncStatus {
  tool_id: string;
  display_name: string;
  total_files: number;
  last_sync_at: string | null;
  latest_file: string | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  device_id: string;
  collector_version: string | null;
  last_heartbeat: string | null;
  created_at: string;
  document_count: number;
  tools: string[];
}

export interface Invite {
  id: string;
  code: string;
  max_uses: number;
  use_count: number;
  expires_at: string | null;
  role_on_accept: string;
  note: string | null;
  created_at: string;
  created_by: string | null;
}

export interface Permission {
  id: string;
  user_id: string;
  project_id: string | null;
  tool_id: string | null;
  permission: string;
  created_at: string;
}

export interface AuditEntry {
  id: number;
  user_id: string | null;
  document_id: string | null;
  action: string;
  ip_address: string | null;
  created_at: string;
  metadata?: Record<string, unknown>;
}

export class AdminRequestError extends Error {
  readonly status: number;
  readonly requiresElevation: boolean;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AdminRequestError";
    this.status = status;
    this.requiresElevation = isCollectorExchangeForbiddenError(message, status);
  }
}

async function parseErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown } | null;
      if (parsed && typeof parsed === "object") {
        const msg = parsed.detail ?? parsed.error ?? parsed.message;
        if (typeof msg === "string" && msg.trim()) return msg.trim();
      }
    } catch {
      // Plain-text body
    }
    return text.trim();
  }
  return `HTTP ${res.status}`;
}

export async function fetchAdminJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await authFetch(url, init);
  if (!res.ok) {
    throw new AdminRequestError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as T;
}

export function AdminLoadErrorCard({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        padding: "16px 18px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
        <Icon name="alert_circle" size={18} style={{ color: "var(--aurora-danger)", flexShrink: 0 }} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--aurora-danger)" }}>{t.admin.loadErrorTitle}</div>
          <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 2, wordBreak: "break-word" }}>{message}</div>
        </div>
      </div>
      <Btn variant="glass" size="sm" icon="refresh" onClick={onRetry}>
        {t.admin.retryLoad}
      </Btn>
    </div>
  );
}

export function AdminRowsSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div style={{ padding: "4px 6px" }}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: "12px 10px",
            borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
          }}
        >
          <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
            <Skeleton width={`${36 + (i % 3) * 14}%`} height={14} />
            <Skeleton width={`${52 + (i % 2) * 18}%`} height={11} />
          </div>
          <Skeleton width={68} height={26} radius={8} />
        </div>
      ))}
    </div>
  );
}

export function AdminTabLoadingFallback({ count = 4 }: { count?: number }) {
  return (
    <Glass padding={6} radius={20}>
      <AdminRowsSkeleton count={count} />
    </Glass>
  );
}

export function AdminField({ label, children, grow }: { label: string; children: ReactNode; grow?: boolean }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: grow ? "1 1 120px" : "0 0 auto" }}>
      <span style={{ fontSize: 10, color: "var(--aurora-fg4)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 600 }}>
        {label}
      </span>
      {children}
    </label>
  );
}

export function adminFieldInputStyle(width?: number): CSSProperties {
  return {
    padding: "7px 10px",
    borderRadius: 8,
    border: "1px solid var(--aurora-border)",
    background: "var(--aurora-chip)",
    color: "var(--aurora-fg1)",
    fontSize: 13,
    fontFamily: "inherit",
    width: width ? `${width}px` : "100%",
    minWidth: 0,
  };
}

export const adminCodeStyle: CSSProperties = {
  fontSize: 11,
  fontFamily: "var(--font-mono)",
  color: "var(--aurora-fg3)",
  background: "var(--aurora-surface-mute)",
  padding: "2px 6px",
  borderRadius: 4,
};
