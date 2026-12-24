"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { canAccessAdminScope, isAdminRole } from "@memento/core";
import { AUDIT_ACTION_LABELS, auditSummary } from "@/lib/audit-labels";
import { useAuth } from "@/lib/auth-context";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n, fmt } from "@/lib/i18n";
import { api, getApiBase, authFetch, type SystemSettingItem, type SystemSettingsPatch } from "@/lib/api-client";
import { isCollectorExchangeForbiddenError, resolveJwtTokenScope } from "@/lib/media-ticket";
import { Icon, ToolGlyph, PlatformGlyph } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, Skeleton, TopBar } from "@/components/aurora/primitives";
import { AdminElevationGate } from "@/components/admin/AdminElevationGate";
import { TokenDisplay } from "@/components/TokenDisplay";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import { CustomSelect } from "@/components/ui/CustomSelect";
import AdminLoading from "./loading";

const AdminMetricsPanel = dynamic(
  () => import("@/components/admin/AdminMetricsPanel").then((m) => m.AdminMetricsPanel),
  {
    ssr: false,
    loading: () => (
      <Glass padding={6} radius={20}>
        <AdminRowsSkeleton count={4} />
      </Glass>
    ),
  },
);

// ──────────────────────────────────────────────────────────────────────────
// Shared types
// ──────────────────────────────────────────────────────────────────────────

interface AdminUser {
  id: string; email: string; name: string | null;
  role: string; status: string; created_at: string;
  collector_token?: string | null;
}
interface SyncStatus { tool_id: string; display_name: string; total_files: number; last_sync_at: string | null; latest_file: string | null; }
interface DeviceInfo { id: string; name: string; device_id: string; collector_version: string | null; last_heartbeat: string | null; created_at: string; document_count: number; tools: string[]; }
interface Invite { id: string; code: string; max_uses: number; use_count: number; expires_at: string | null; role_on_accept: string; note: string | null; created_at: string; created_by: string | null; }
interface Permission { id: string; user_id: string; project_id: string | null; tool_id: string | null; permission: string; created_at: string; }
interface AuditEntry { id: number; user_id: string | null; document_id: string | null; action: string; ip_address: string | null; created_at: string; metadata?: Record<string, unknown>; }

type Tab = "users" | "devices" | "invites" | "perms" | "audit" | "sync" | "settings" | "metrics";

// ──────────────────────────────────────────────────────────────────────────
// Root
// ──────────────────────────────────────────────────────────────────────────

export default function AdminPage() {
  const { user, token, loading: authLoading } = useAuth();
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>("users");
  const [banner, setBanner] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [elevatedRequiredToken, setElevatedRequiredToken] = useState<string | null>(null);

  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
    };
  }, []);

  const flash = useCallback((tone: "ok" | "err", text: string) => {
    if (flashTimerRef.current) {
      clearTimeout(flashTimerRef.current);
    }
    setBanner({ tone, text });
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setBanner(null);
    }, 4000);
  }, []);

  const headers = useMemo<Headers>(
    () => (token ? { Authorization: `Bearer ${token}` } : undefined),
    [token],
  );

  const requireElevation = useCallback(() => {
    setElevatedRequiredToken(token ?? "__anon__");
  }, [token]);

  if (authLoading) {
    return <AdminLoading />;
  }

  if (!user || !isAdminRole(user.role)) {
    return <div style={{ textAlign: "center", color: "var(--aurora-fg4)", marginTop: 80 }}>{t.admin.requireAdmin}</div>;
  }

  const tokenScope = resolveJwtTokenScope(token);
  const needsFullAuth =
    !canAccessAdminScope(user.role, tokenScope) ||
    (elevatedRequiredToken !== null && elevatedRequiredToken === (token ?? "__anon__"));

  if (needsFullAuth) {
    return (
      <div className="max-w-6xl mx-auto">
        <TopBar title={t.admin.title} />
        <AdminElevationGate
          email={user.email}
          role={user.role}
          onElevated={() => setElevatedRequiredToken(null)}
        />
      </div>
    );
  }

  const isOwner = user.role === "owner";

  const tabs: { id: Tab; label: string }[] = [
    { id: "users", label: t.admin.tabUsers },
    { id: "devices", label: t.admin.tabDevices },
    { id: "invites", label: t.admin.tabInvites },
    { id: "perms", label: t.admin.tabPermissions },
    { id: "audit", label: t.admin.tabAudit },
    { id: "sync", label: t.admin.tabSync },
    { id: "settings", label: t.admin.tabSettings },
    { id: "metrics", label: t.admin.tabMetrics },
  ];

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar title={t.admin.title} />

      {/* Tab bar */}
      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 16, borderBottom: "1px solid var(--aurora-border)" }}>
        {tabs.map((tb) => (
          <button
            key={tb.id}
            onClick={() => setTab(tb.id)}
            style={{
              padding: "8px 14px",
              fontSize: 13,
              fontWeight: 500,
              background: "transparent",
              border: 0,
              borderBottom: "2px solid",
              borderBottomColor: tab === tb.id ? "var(--aurora-accent)" : "transparent",
              color: tab === tb.id ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
              cursor: "pointer",
              letterSpacing: "-0.01em",
            }}
          >
            {tb.label}
          </button>
        ))}
      </div>

      {/* Banner */}
      {banner && (
        <div style={{
          padding: 12, borderRadius: 12, marginBottom: 16, fontSize: 13,
          background: banner.tone === "ok" ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
          color: banner.tone === "ok" ? "var(--aurora-success)" : "var(--aurora-danger)",
        }}>
          {banner.text}
        </div>
      )}

      {tab === "users" && (
        <UsersTab headers={headers} flash={flash} isOwner={isOwner} selfId={user.id} onRequireElevation={requireElevation} />
      )}
      {tab === "devices" && <DevicesTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "invites" && <InvitesTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "perms" && <PermissionsTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "audit" && <AuditTab headers={headers} onRequireElevation={requireElevation} />}
      {tab === "sync" && <SyncStatusTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "settings" && <SystemSettingsTab flash={flash} onRequireElevation={requireElevation} />}
      {tab === "metrics" && <AdminMetricsPanel flash={flash} onRequireElevation={requireElevation} />}
    </div>
  );
}

type Flash = (tone: "ok" | "err", text: string) => void;
type Headers = Record<string, string> | undefined;

class AdminRequestError extends Error {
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

async function fetchAdminJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await authFetch(url, init);
  if (!res.ok) {
    throw new AdminRequestError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as T;
}

function AdminLoadErrorCard({ message, onRetry }: { message: string; onRetry: () => void }) {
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

// ──────────────────────────────────────────────────────────────────────────
// Users tab
// ──────────────────────────────────────────────────────────────────────────

function UsersTab({
  headers,
  flash,
  isOwner,
  selfId,
  onRequireElevation,
}: {
  headers: Headers;
  flash: Flash;
  isOwner: boolean;
  selfId: string;
  onRequireElevation: () => void;
}) {
  const { t } = useI18n();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const retry = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAdminJson<unknown>(`${getApiBase()}/api/admin/users`, { headers })
      .then((data) => {
        if (cancelled) return;
        if (!Array.isArray(data)) {
          throw new Error("Invalid users payload");
        }
        setLoadError(null);
        setUsers(data as AdminUser[]);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof AdminRequestError && e.requiresElevation) {
          onRequireElevation();
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        setLoadError(msg);
        flash("err", msg);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headers, flash, onRequireElevation, reloadNonce]);

  const approve = async (u: AdminUser) => {
    try {
      const d = await fetchAdminJson<{ collector_token?: string; role?: string }>(
        `${getApiBase()}/api/admin/users/${u.id}/approve`,
        { method: "POST", headers },
      );
      setUsers((prev) => prev.map((x) => x.id === u.id ? { ...x, status: "active", role: d.role ?? "viewer", collector_token: d.collector_token ?? x.collector_token } : x));
      flash("ok", fmt(t.admin.userUpdateSuccess, { email: u.email }));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "approve failed");
    }
  };

  const update = async (u: AdminUser, patch: { role?: string; status?: string }) => {
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/users/${u.id}`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      setUsers((prev) => prev.map((x) => x.id === u.id ? { ...x, ...patch } : x));
      flash("ok", fmt(t.admin.userUpdateSuccess, { email: u.email }));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "update failed");
    }
  };

  const resetToken = async (u: AdminUser) => {
    const ok = await confirmDialog({
      title: t.admin.userResetToken,
      message: fmt(t.admin.userResetTokenConfirm, { email: u.email }),
      tone: "danger",
    });
    if (!ok) return;
    try {
      const d = await fetchAdminJson<{ collector_token?: string | null }>(
        `${getApiBase()}/api/admin/users/${u.id}/rotate-collector-token`,
        { method: "POST", headers },
      );
      setUsers((prev) => prev.map((x) => x.id === u.id ? { ...x, collector_token: d.collector_token } : x));
      flash("ok", fmt(t.admin.userResetTokenSuccess, { email: u.email }));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "reset failed");
    }
  };

  const del = async (u: AdminUser) => {
    const ok = await confirmDialog({
      title: t.admin.userDelete,
      message: fmt(t.admin.userDeleteConfirm, { email: u.email }),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/users/${u.id}`, { method: "DELETE", headers });
      setUsers((prev) => prev.filter((x) => x.id !== u.id));
      flash("ok", fmt(t.admin.userDeleteSuccess, { email: u.email }));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "delete failed");
    }
  };

  const transferOwner = async (u: AdminUser) => {
    const ok = await confirmDialog({
      title: t.admin.userTransferOwner,
      message: fmt(t.admin.userTransferOwnerConfirm, { email: u.email }),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/users/${u.id}/transfer-ownership`, { method: "POST", headers });
      flash("ok", fmt(t.admin.userTransferOwnerSuccess, { email: u.email }));
      setTimeout(() => window.location.reload(), 800);
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "transfer failed");
    }
  };

  const roles = ["viewer", "admin"];
  if (isOwner) roles.push("owner");

  return (
    <Glass padding={6} radius={20}>
      {loading && users.length === 0 && <AdminRowsSkeleton count={4} />}
      {!loading && loadError && users.length === 0 && (
        <AdminLoadErrorCard message={loadError} onRetry={retry} />
      )}
      {users.map((u, i) => (
        <div
          key={u.id}
          style={{ padding: "14px 16px", borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{
                width: 32, height: 32, borderRadius: 9999,
                background: "var(--aurora-send-bg)",
                display: "flex", alignItems: "center", justifyContent: "center",
                color: "var(--aurora-send-fg)", fontSize: 12, fontWeight: 700,
              }}>
                {(u.name || u.email)[0]?.toUpperCase()}
              </div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>
                  {u.name || u.email}
                  {u.id === selfId && <span style={{ marginLeft: 8, fontSize: 10, color: "var(--aurora-fg4)" }}>(you)</span>}
                </div>
                <div style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>{u.email}</div>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {/* Role dropdown — disabled for self and for owner role (unless isOwner) */}
              {u.status !== "pending" && (
                <CustomSelect
                  value={u.role}
                  disabled={u.id === selfId}
                  onChange={(v) => update(u, { role: v })}
                  options={[
                    ...(!roles.includes(u.role) ? [{ value: u.role, label: u.role }] : []),
                    ...roles.map((r) => ({ value: r, label: r })),
                  ]}
                  variant="field"
                  size="xs"
                  maxWidthClass="w-[96px]"
                  ariaLabel={t.admin.selectUserRole}
                  menuTitle={t.admin.selectUserRole}
                />
              )}

              {/* Status chip — click to toggle active/disabled (only if not self) */}
              {u.status === "pending" ? (
                <Chip tone="warn">{u.status}</Chip>
              ) : (
                <button
                  disabled={u.id === selfId}
                  onClick={() => update(u, { status: u.status === "active" ? "disabled" : "active" })}
                  aria-label={u.status === "active" ? "Disable" : "Re-enable"}
                  style={{
                    fontSize: 10, padding: "2px 8px", borderRadius: 9999, border: 0,
                    cursor: u.id === selfId ? "not-allowed" : "pointer",
                    background: u.status === "active" ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
                    color: u.status === "active" ? "var(--aurora-success)" : "var(--aurora-danger)",
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  {u.status}
                </button>
              )}

              {u.status === "pending" && (
                <Btn size="sm" icon="check" onClick={() => approve(u)}>{t.approve}</Btn>
              )}
              {u.status === "active" && u.id !== selfId && (
                <>
                  <Btn variant="glass" size="sm" icon="refresh" onClick={() => resetToken(u)}>
                    {t.admin.userResetToken}
                  </Btn>
                  {isOwner && u.role !== "owner" && (
                    <Btn variant="glass" size="sm" icon="arrow_up" onClick={() => transferOwner(u)}>
                      {t.admin.userTransferOwner}
                    </Btn>
                  )}
                  {isOwner && (
                    <Btn variant="danger" size="sm" icon="trash" onClick={() => del(u)}>
                      {t.admin.userDelete}
                    </Btn>
                  )}
                </>
              )}
            </div>
          </div>

          {u.collector_token && (
            <div style={{ marginTop: 8, paddingLeft: 42 }}>
              <TokenDisplay token={u.collector_token} maskByDefault compact />
            </div>
          )}
        </div>
      ))}
    </Glass>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Devices tab (unchanged logic, extracted)
// ──────────────────────────────────────────────────────────────────────────

function DevicesTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: Headers;
  flash: Flash;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

  const retry = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAdminJson<unknown>(`${getApiBase()}/api/devices`, { headers })
      .then((data) => {
        if (cancelled) return;
        if (!Array.isArray(data)) throw new Error("Invalid devices payload");
        setLoadError(null);
        setDevices(data as DeviceInfo[]);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof AdminRequestError && e.requiresElevation) {
          onRequireElevation();
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        setLoadError(msg);
        flash("err", msg);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headers, flash, onRequireElevation, reloadNonce]);

  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  const del = async (d: DeviceInfo) => {
    const ok = await confirmDialog({
      title: t.admin.deleteDevice,
      message: fmt(t.admin.deleteConfirm, { name: d.name }),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(d.id);
    try {
      const data = await fetchAdminJson<{ documents_deleted?: number }>(
        `${getApiBase()}/api/devices/${d.id}`,
        { method: "DELETE", headers },
      );
      flash("ok", fmt(t.admin.deleteSuccess, { name: d.name, count: data.documents_deleted ?? 0 }));
      setDevices((prev) => prev.filter((x) => x.id !== d.id));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : "delete failed");
    } finally { setBusy(null); }
  };

  const resync = async (d: DeviceInfo) => {
    const ok = await confirmDialog({
      title: t.admin.resync,
      message: t.admin.resyncConfirm,
      tone: "danger",
    });
    if (!ok) return;
    setBusy(d.id);
    try {
      await fetchAdminJson(`${getApiBase()}/api/devices/${d.id}/purge`, { method: "DELETE", headers });
      await fetchAdminJson(`${getApiBase()}/api/devices/${d.id}/command?action=resync`, { method: "POST", headers });
      flash("ok", fmt(t.admin.resyncSuccess, { name: d.name }));
      setTimeout(() => window.location.reload(), 1000);
    } catch (e) {
      flash("err", e instanceof Error ? e.message : "resync failed");
    } finally { setBusy(null); }
  };

  return (
    <Glass padding={6} radius={20}>
      {loading && devices.length === 0 && <AdminRowsSkeleton count={3} />}
      {!loading && loadError && devices.length === 0 && (
        <AdminLoadErrorCard message={loadError} onRetry={retry} />
      )}
      {devices.map((d, i) => {
        return (
        <div key={d.id} style={{
          display: "flex", alignItems: "center", gap: 12, padding: "12px 14px",
          borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)", flexWrap: "wrap",
        }}>
          <PlatformGlyph name={d.name} size={32} />
          <div style={{ flex: 1, minWidth: 180 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>{d.name}</span>
              {d.collector_version && <Chip tone="success">v{d.collector_version}</Chip>}
              <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                {fmt(t.admin.docsCount, { count: d.document_count })}
              </span>
            </div>
            <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap" }}>
              {d.tools.map((tid) => (
                <span key={tid} style={{
                  fontSize: 10.5, padding: "1px 8px", borderRadius: 9999,
                  background: "var(--aurora-chip)", color: "var(--aurora-fg3)",
                  textTransform: "capitalize",
                }}>{tid.replace("_", " ")}</span>
              ))}
            </div>
          </div>
          <span style={{ fontSize: 11, color: "var(--aurora-fg4)", whiteSpace: "nowrap" }}>
            {d.last_heartbeat ? new Date(d.last_heartbeat).toLocaleString(dateFmt) : t.admin.neverSynced}
          </span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Btn size="sm" onClick={() => resync(d)} disabled={busy === d.id}>
              {busy === d.id ? "…" : t.admin.resync}
            </Btn>
            <Btn variant="danger" size="sm" icon="trash" onClick={() => del(d)} disabled={busy === d.id}>
              {t.admin.deleteDevice}
            </Btn>
          </div>
        </div>
        );
      })}
      {!loading && !loadError && devices.length === 0 && (
        <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
          {t.devices.noDevices}
        </div>
      )}
    </Glass>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Invites tab
// ──────────────────────────────────────────────────────────────────────────

function InvitesTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: Headers;
  flash: Flash;
  onRequireElevation: () => void;
}) {
  const { t } = useI18n();
  const [invites, setInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [form, setForm] = useState({ max_uses: 1, expires_days: "", role_on_accept: "viewer", note: "" });

  const reload = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAdminJson<unknown>(`${getApiBase()}/api/admin/invites`, { headers })
      .then((data) => {
        if (cancelled) return;
        if (!Array.isArray(data)) throw new Error("Invalid invites payload");
        setLoadError(null);
        setInvites(data as Invite[]);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof AdminRequestError && e.requiresElevation) {
          onRequireElevation();
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        setLoadError(msg);
        flash("err", msg);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headers, flash, onRequireElevation, reloadNonce]);

  const create = async () => {
    const body: Record<string, unknown> = {
      max_uses: form.max_uses,
      role_on_accept: form.role_on_accept,
      note: form.note || null,
    };
    if (form.expires_days) body.expires_days = Number(form.expires_days);
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/invites`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      reload();
      setForm({ max_uses: 1, expires_days: "", role_on_accept: "viewer", note: "" });
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "create failed");
    }
  };

  const revoke = async (id: string) => {
    const ok = await confirmDialog({
      title: t.admin.inviteRevoke,
      message: t.admin.inviteRevokeConfirm,
      tone: "danger",
    });
    if (!ok) return;
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/invites/${id}`, { method: "DELETE", headers });
      setInvites((prev) => prev.filter((x) => x.id !== id));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "revoke failed");
    }
  };

  return (
    <>
      <p style={{ fontSize: 13, color: "var(--aurora-fg3)", marginBottom: 14 }}>{t.admin.invitesSubtitle}</p>

      {/* Create form */}
      <Glass padding={16} radius={16} style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <Field label={t.admin.inviteMaxUses}>
            <input type="number" min={1} max={1000} value={form.max_uses}
                   onChange={(e) => setForm({ ...form, max_uses: Number(e.target.value) })}
                   style={fieldInputStyle(70)} />
          </Field>
          <Field label={t.admin.inviteExpiresDays}>
            <input type="number" min={1} placeholder={t.admin.inviteNeverExpires}
                   value={form.expires_days}
                   onChange={(e) => setForm({ ...form, expires_days: e.target.value })}
                   style={fieldInputStyle(100)} />
          </Field>
          <Field label={t.admin.inviteRoleOnAccept}>
            <CustomSelect
              value={form.role_on_accept}
              onChange={(v) => setForm({ ...form, role_on_accept: v })}
              options={[
                { value: "viewer", label: "viewer" },
                { value: "admin", label: "admin" },
              ]}
              variant="field"
              size="sm"
              maxWidthClass="w-[108px]"
              ariaLabel={t.admin.inviteRoleOnAccept}
              menuTitle={t.admin.inviteRoleOnAccept}
            />
          </Field>
          <Field label={t.admin.inviteNote} grow>
            <input type="text" value={form.note}
                   onChange={(e) => setForm({ ...form, note: e.target.value })}
                   style={fieldInputStyle()} />
          </Field>
          <Btn icon="plus" onClick={create}>{t.admin.inviteCreate}</Btn>
        </div>
      </Glass>

      {/* List */}
      <Glass padding={6} radius={20}>
        {loading && invites.length === 0 && <AdminRowsSkeleton count={3} />}
        {!loading && loadError && invites.length === 0 && (
          <AdminLoadErrorCard message={loadError} onRetry={reload} />
        )}
        {!loading && !loadError && invites.length === 0 && (
          <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
            {t.admin.invitesEmpty}
          </div>
        )}
        {invites.map((inv, i) => {
          const expired = inv.expires_at ? new Date(inv.expires_at) < new Date() : false;
          const exhausted = inv.use_count >= inv.max_uses;
          return (
            <div key={inv.id} style={{
              padding: "12px 14px",
              borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
              display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
            }}>
              <div style={{ flex: 1, minWidth: 180, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <TokenDisplay token={inv.code} maskByDefault={false} compact />
                <Chip>{inv.role_on_accept}</Chip>
                <Chip tone={exhausted ? "warn" : "neutral"}>
                  {fmt(t.admin.inviteUsage, { used: inv.use_count, max: inv.max_uses })}
                </Chip>
                {inv.expires_at && (
                  <Chip tone={expired ? "warn" : "neutral"}>
                    {expired ? "expired" : new Date(inv.expires_at).toLocaleDateString()}
                  </Chip>
                )}
                {inv.note && <span style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>{inv.note}</span>}
              </div>
              <Btn variant="danger" size="sm" icon="trash" onClick={() => revoke(inv.id)}>
                {t.admin.inviteRevoke}
              </Btn>
            </div>
          );
        })}
      </Glass>
    </>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Permissions tab
// ──────────────────────────────────────────────────────────────────────────

function PermissionsTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: Headers;
  flash: Flash;
  onRequireElevation: () => void;
}) {
  const { t } = useI18n();
  const [perms, setPerms] = useState<Permission[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [form, setForm] = useState({ user_id: "", project_id: "", tool_id: "", permission: "read" });

  const reload = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAdminJson<unknown>(`${getApiBase()}/api/admin/permissions`, { headers })
      .then((data) => {
        if (cancelled) return;
        if (!Array.isArray(data)) throw new Error("Invalid permissions payload");
        setLoadError(null);
        setPerms(data as Permission[]);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof AdminRequestError && e.requiresElevation) {
          onRequireElevation();
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        setLoadError(msg);
        flash("err", msg);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headers, flash, onRequireElevation, reloadNonce]);

  const grant = async () => {
    try {
      const body: Record<string, unknown> = {
        user_id: form.user_id,
        permission: form.permission,
      };
      if (form.project_id) body.project_id = form.project_id;
      if (form.tool_id) body.tool_id = form.tool_id;
      await fetchAdminJson(`${getApiBase()}/api/admin/permissions/grant`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      reload();
      setForm({ user_id: "", project_id: "", tool_id: "", permission: "read" });
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "grant failed");
    }
  };

  const revoke = async (id: string) => {
    const ok = await confirmDialog({
      title: t.admin.permsRevoke,
      message: t.admin.permsRevokeConfirm,
      tone: "danger",
    });
    if (!ok) return;
    try {
      await fetchAdminJson(`${getApiBase()}/api/admin/permissions/${id}`, { method: "DELETE", headers });
      setPerms((prev) => prev.filter((x) => x.id !== id));
    } catch (e) {
      if (e instanceof AdminRequestError && e.requiresElevation) {
        onRequireElevation();
        return;
      }
      flash("err", e instanceof Error ? e.message : "revoke failed");
    }
  };

  return (
    <>
      <p style={{ fontSize: 13, color: "var(--aurora-fg3)", marginBottom: 14 }}>{t.admin.permsSubtitle}</p>

      <Glass padding={16} radius={16} style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <Field label="user_id" grow>
            <input type="text" value={form.user_id} placeholder="uuid"
                   onChange={(e) => setForm({ ...form, user_id: e.target.value })}
                   style={fieldInputStyle()} />
          </Field>
          <Field label="project_id">
            <input type="text" value={form.project_id} placeholder={t.admin.permsGrantPlaceholderProject}
                   onChange={(e) => setForm({ ...form, project_id: e.target.value })}
                   style={fieldInputStyle(180)} />
          </Field>
          <Field label="tool_id">
            <input type="text" value={form.tool_id} placeholder={t.admin.permsGrantPlaceholderTool}
                   onChange={(e) => setForm({ ...form, tool_id: e.target.value })}
                   style={fieldInputStyle(140)} />
          </Field>
          <Field label={t.admin.permsPermission}>
            <CustomSelect
              value={form.permission}
              onChange={(v) => setForm({ ...form, permission: v })}
              options={[
                { value: "read", label: "read" },
                { value: "write", label: "write" },
              ]}
              variant="field"
              size="sm"
              maxWidthClass="w-[108px]"
              ariaLabel={t.admin.permsPermission}
              menuTitle={t.admin.permsPermission}
            />
          </Field>
          <Btn icon="plus" onClick={grant}>{t.admin.permsGrant}</Btn>
        </div>
      </Glass>

      <Glass padding={6} radius={20}>
        {loading && perms.length === 0 && <AdminRowsSkeleton count={3} />}
        {!loading && loadError && perms.length === 0 && (
          <AdminLoadErrorCard message={loadError} onRetry={reload} />
        )}
        {!loading && !loadError && perms.length === 0 && (
          <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
            {t.admin.permsEmpty}
          </div>
        )}
        {perms.map((p, i) => (
          <div key={p.id} style={{
            padding: "12px 14px",
            borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
            display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
          }}>
            <div style={{ flex: 1, minWidth: 180, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <code style={codeStyle}>user: {p.user_id.slice(0, 8)}…</code>
              {p.project_id && <code style={codeStyle}>project: {p.project_id.slice(0, 8)}…</code>}
              {p.tool_id && <Chip>{p.tool_id}</Chip>}
              <Chip tone={p.permission === "write" ? "accent" : "neutral"}>{p.permission}</Chip>
              <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                {new Date(p.created_at).toLocaleDateString()}
              </span>
            </div>
            <Btn variant="danger" size="sm" icon="trash" onClick={() => revoke(p.id)}>
              {t.admin.permsRevoke}
            </Btn>
          </div>
        ))}
      </Glass>
    </>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Audit tab
// ──────────────────────────────────────────────────────────────────────────

function AuditTab({
  headers,
  onRequireElevation,
}: {
  headers: Headers;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [filterUser, setFilterUser] = useState("");
  const [filterAction, setFilterAction] = useState("");
  const [debouncedFilterUser, setDebouncedFilterUser] = useState("");
  const [debouncedFilterAction, setDebouncedFilterAction] = useState("");
  // Admin actions, sign-ins and remote commands only (not every document view)
  const [auditOnly, setAuditOnly] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const LIMIT = 50;
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedFilterUser(filterUser);
      setDebouncedFilterAction(filterAction);
    }, 250);
    return () => clearTimeout(timer);
  }, [filterUser, filterAction]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      reqSeqRef.current += 1;
    };
  }, []);

  const load = useCallback((append: boolean, off: number) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    const params = new URLSearchParams({ limit: String(LIMIT), offset: String(off) });
    if (debouncedFilterUser) params.set("user_id", debouncedFilterUser);
    if (debouncedFilterAction) params.set("action", debouncedFilterAction);
    if (auditOnly) params.set("audit_only", "true");
    fetchAdminJson<{ items?: AuditEntry[] }>(`${getApiBase()}/api/admin/audit-log?${params}`, {
      headers,
      signal: ctrl.signal,
    })
      .then((d) => {
        if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
        const rows = Array.isArray(d?.items) ? d.items : [];
        setLoadError(null);
        setItems((prev) => append ? [...prev, ...rows] : rows);
        setOffset(off);
        setHasMore(rows.length === LIMIT);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
        if (err instanceof AdminRequestError && err.requiresElevation) {
          onRequireElevation();
          return;
        }
        setLoadError(err instanceof Error ? err.message : String(err));
        logWebDiag("admin.audit_log_load_failed", err, { offset: off });
      })
      .finally(() => {
        if (!ctrl.signal.aborted && seq === reqSeqRef.current) {
          setLoading(false);
        }
      });
  }, [headers, debouncedFilterUser, debouncedFilterAction, auditOnly, onRequireElevation]);

  useEffect(() => {
    load(false, 0);
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  return (
    <>
      <p style={{ fontSize: 13, color: "var(--aurora-fg3)", marginBottom: 14 }}>{t.admin.auditSubtitle}</p>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        <input type="text" placeholder={t.admin.auditFilterUser}
               value={filterUser}
               onChange={(e) => setFilterUser(e.target.value)}
               style={fieldInputStyle(220)} />
        <input type="text" placeholder={t.admin.auditFilterAction}
               value={filterAction}
               onChange={(e) => setFilterAction(e.target.value)}
               style={fieldInputStyle(140)} />
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--aurora-fg2)", cursor: "pointer" }}>
          <input type="checkbox" checked={auditOnly} onChange={(e) => setAuditOnly(e.target.checked)} />
          {t.admin.auditOnlyFilter}
        </label>
      </div>

      <Glass padding={6} radius={20}>
        {loading && items.length === 0 && <AdminRowsSkeleton count={5} />}
        {!loading && loadError && items.length === 0 && (
          <AdminLoadErrorCard message={loadError} onRetry={() => load(false, 0)} />
        )}
        {!loading && !loadError && items.length === 0 && (
          <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
            {t.admin.auditEmpty}
          </div>
        )}
        {items.map((row, i) => (
          <div
            key={row.id}
            className="grid grid-cols-1 md:grid-cols-[1fr_1.2fr_1.2fr_2fr_1fr] gap-1.5 md:gap-2 items-start md:items-center"
            style={{
              padding: "10px 14px",
              borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
              fontSize: 12,
            }}
          >
            <span style={{ color: "var(--aurora-fg4)" }}>
              {new Date(row.created_at).toLocaleString(dateFmt)}
            </span>
            <span style={{ color: "var(--aurora-fg2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {(row.metadata?.actor_email as string) || (row.user_id ? row.user_id.slice(0, 8) + "…" : "—")}
            </span>
            <span><Chip>{AUDIT_ACTION_LABELS[row.action] || row.action}</Chip></span>
            <span style={{ color: "var(--aurora-fg3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {auditSummary(row.metadata) || (row.document_id ? fmt(t.admin.auditDocPrefix, { id: row.document_id.slice(0, 8) }) : "—")}
            </span>
            <span style={{ color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)" }}>{row.ip_address || "—"}</span>
          </div>
        ))}
        {hasMore && items.length >= LIMIT && (
          <div style={{ textAlign: "center", padding: 12, borderTop: "1px solid var(--aurora-border)" }}>
            <Btn variant="ghost" size="sm" onClick={() => load(true, offset + LIMIT)}>
              {t.admin.auditLoadMore}
            </Btn>
          </div>
        )}
      </Glass>
    </>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Sync status tab
// ──────────────────────────────────────────────────────────────────────────

function SyncStatusTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: Headers;
  flash: Flash;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [rows, setRows] = useState<SyncStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [vacuuming, setVacuuming] = useState(false);
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  const retry = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAdminJson<unknown>(`${getApiBase()}/api/admin/sync/status`, { headers })
      .then((data) => {
        if (cancelled) return;
        if (!Array.isArray(data)) throw new Error("Invalid sync status payload");
        setLoadError(null);
        setRows(data as SyncStatus[]);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof AdminRequestError && err.requiresElevation) {
          onRequireElevation();
          return;
        }
        setLoadError(err instanceof Error ? err.message : String(err));
        logWebDiag("admin.sync_status_load_failed", err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headers, onRequireElevation, reloadNonce]);

  const handleVacuum = async () => {
    const ok = await confirmDialog({
      title: t.admin.memoryVacuum,
      message: t.admin.memoryVacuumConfirm,
      tone: "danger",
    });
    if (!ok) return;
    setVacuuming(true);
    try {
      const d = await fetchAdminJson<{ entities_deleted?: number; relations_deleted?: number }>(
        `${getApiBase()}/api/memory/vacuum`,
        { method: "POST", headers },
      );
      flash("ok", fmt(t.admin.memoryVacuumSuccess, {
        ents: String(d.entities_deleted ?? 0),
        rels: String(d.relations_deleted ?? 0),
      }));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : "vacuum failed");
    } finally {
      setVacuuming(false);
    }
  };

  return (
    <>
      <Glass padding={16} radius={20} style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>
              {t.admin.memoryVacuum}
            </div>
            <div style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 4, lineHeight: 1.5 }}>
              {t.admin.memoryVacuumHint}
            </div>
          </div>
          <Btn size="sm" icon="refresh" onClick={handleVacuum} disabled={vacuuming}>
            {vacuuming ? "…" : t.admin.memoryVacuum}
          </Btn>
        </div>
      </Glass>
    <Glass padding={6} radius={20}>
      {loading && rows.length === 0 && <AdminRowsSkeleton count={4} />}
      {!loading && loadError && rows.length === 0 && (
        <AdminLoadErrorCard message={loadError} onRetry={retry} />
      )}
      {rows.map((s, i) => (
        <div key={s.tool_id} style={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: "12px 14px", gap: 10, flexWrap: "wrap",
          borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <ToolGlyph id={s.tool_id} size={28} />
            <div>
              <div style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)", textTransform: "capitalize" }}>
                {s.display_name}
              </div>
              <div style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                {s.total_files} {t.files}
              </div>
            </div>
          </div>
          <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
            {s.last_sync_at ? new Date(s.last_sync_at).toLocaleString(dateFmt) : t.admin.neverSynced}
          </span>
        </div>
      ))}
    </Glass>
    </>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// System settings tab (GET/PUT /api/admin/system-settings)
// ──────────────────────────────────────────────────────────────────────────

const SETTING_UNITS: Record<string, string> = {
  max_attachment_mb: "MB",
  media_cache_max_mb: "MB",
  plan_step_timeout_s: "s",
  task_retention_days: "d",
  doc_versions_retention_days: "d",
  metrics_retention_days: "d",
};

function SystemSettingsTab({
  flash,
  onRequireElevation,
}: {
  flash: Flash;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<SystemSettingItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string | boolean>>({});
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  const hydrateItems = useCallback((nextItems: SystemSettingItem[]) => {
    setItems(nextItems);
    const nextDrafts: Record<string, string | boolean> = {};
    for (const item of nextItems) {
      nextDrafts[item.key] = item.type === "boolean" ? Boolean(item.value) : String(item.value);
    }
    setDrafts(nextDrafts);
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setUnsupported(false);
    try {
      const res = await api.getSystemSettings();
      if (!res.supported) {
        setUnsupported(true);
        setItems([]);
        setDrafts({});
        return;
      }
      hydrateItems(res.data.items);
    } catch (e) {
      if (isCollectorExchangeForbiddenError(e)) {
        onRequireElevation();
        return;
      }
      flash("err", fmt(t.admin.settingsLoadError, { msg: e instanceof Error ? e.message : String(e) }));
    } finally {
      setLoading(false);
    }
  }, [flash, hydrateItems, onRequireElevation, t.admin.settingsLoadError]);

  useEffect(() => {
    let cancelled = false;
    api
      .getSystemSettings()
      .then((res) => {
        if (cancelled) return;
        if (!res.supported) {
          setUnsupported(true);
          setItems([]);
          setDrafts({});
          return;
        }
        setUnsupported(false);
        hydrateItems(res.data.items);
      })
      .catch((e) => {
        if (cancelled) return;
        if (isCollectorExchangeForbiddenError(e)) {
          onRequireElevation();
          return;
        }
        flash("err", fmt(t.admin.settingsLoadError, { msg: e instanceof Error ? e.message : String(e) }));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [flash, hydrateItems, onRequireElevation, t.admin.settingsLoadError]);

  const settingMeta = useCallback(
    (key: string): { label: string; desc: string; unit?: string } => {
      const adminStrings = t.admin as Record<string, string>;
      const label = adminStrings[`setting_${key}_label`] || key.replace(/_/g, " ");
      const desc = adminStrings[`setting_${key}_desc`] || "";
      return { label, desc, unit: SETTING_UNITS[key] };
    },
    [t.admin],
  );

  const validateItem = useCallback(
    (item: SystemSettingItem, raw: string | boolean | undefined): { valid: true; parsed: number | boolean } | { valid: false; error: string } => {
      if (item.type === "boolean") {
        return { valid: true, parsed: Boolean(raw) };
      }
      const str = typeof raw === "string" ? raw.trim() : String(raw ?? "");
      if (!str) {
        return { valid: false, error: t.admin.settingsInvalidNumber };
      }
      const num = Number(str);
      if (!Number.isFinite(num)) {
        return { valid: false, error: t.admin.settingsInvalidNumber };
      }
      if (typeof item.min === "number" && num < item.min) {
        return { valid: false, error: fmt(t.admin.settingsOutOfRange, { min: item.min, max: item.max ?? "∞" }) };
      }
      if (typeof item.max === "number" && num > item.max) {
        return { valid: false, error: fmt(t.admin.settingsOutOfRange, { min: item.min ?? "-∞", max: item.max }) };
      }
      return { valid: true, parsed: num };
    },
    [t.admin.settingsInvalidNumber, t.admin.settingsOutOfRange],
  );

  const { dirtyPatch, validationErrors, overrideKeys } = useMemo(() => {
    const patch: SystemSettingsPatch = {};
    const errors: Record<string, string> = {};
    const overrides: string[] = [];
    for (const item of items) {
      if (item.source === "override") overrides.push(item.key);
      const res = validateItem(item, drafts[item.key]);
      if (!res.valid) {
        errors[item.key] = res.error;
      } else if (res.parsed !== item.value) {
        patch[item.key] = res.parsed;
      }
    }
    return { dirtyPatch: patch, validationErrors: errors, overrideKeys: overrides };
  }, [items, drafts, validateItem]);

  const dirtyCount = Object.keys(dirtyPatch).length;
  const hasErrors = Object.keys(validationErrors).length > 0;

  const handleSave = async () => {
    if (dirtyCount === 0 || hasErrors) return;
    setSaving(true);
    try {
      const res = await api.updateSystemSettings(dirtyPatch);
      hydrateItems(res.items);
      flash("ok", fmt(t.admin.settingsSaveSuccess, { count: res.updated?.length ?? dirtyCount }));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async (item: SystemSettingItem) => {
    setResettingKey(item.key);
    try {
      const res = await api.updateSystemSettings({ [item.key]: null });
      hydrateItems(res.items);
      flash("ok", fmt(t.admin.settingsResetSuccess, { key: settingMeta(item.key).label }));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setResettingKey(null);
    }
  };

  const handleResetAll = async () => {
    if (overrideKeys.length === 0) return;
    const ok = await confirmDialog({
      title: t.admin.settingsResetAll,
      message: t.admin.settingsResetAllConfirm,
      tone: "danger",
    });
    if (!ok) return;
    setSaving(true);
    try {
      const patch: SystemSettingsPatch = {};
      for (const k of overrideKeys) patch[k] = null;
      const res = await api.updateSystemSettings(patch);
      hydrateItems(res.items);
      flash("ok", t.admin.settingsResetAllSuccess);
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const formatDefault = (item: SystemSettingItem) => {
    if (item.type === "boolean") {
      return item.default_value ? t.admin.settingsEnabled : t.admin.settingsDisabled;
    }
    const unit = SETTING_UNITS[item.key];
    return unit ? `${item.default_value} ${unit}` : String(item.default_value);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Header action bar */}
      <Glass padding={16} radius={20}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0, flex: "1 1 240px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {t.admin.settingsTitle}
              </span>
              {dirtyCount > 0 && (
                <Chip tone="accent">{fmt(t.admin.settingsUnsavedCount, { count: dirtyCount })}</Chip>
              )}
            </div>
            <div style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 4, lineHeight: 1.5 }}>
              {t.admin.settingsSubtitle}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void reload()} disabled={loading || saving}>
              {t.admin.settingsRefresh}
            </Btn>
            {!unsupported && overrideKeys.length > 0 && (
              <Btn variant="ghost" size="sm" icon="rotate" onClick={() => void handleResetAll()} disabled={saving}>
                {t.admin.settingsResetAll}
              </Btn>
            )}
            {!unsupported && (
              <Btn
                size="sm"
                icon="check"
                onClick={() => void handleSave()}
                disabled={saving || dirtyCount === 0 || hasErrors}
              >
                {saving ? t.admin.settingsSaving : t.admin.settingsSave}
              </Btn>
            )}
          </div>
        </div>
      </Glass>

      {/* Unavailable / 404 friendly state */}
      {!loading && unsupported ? (
        <Glass padding={24} radius={20}>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 10, padding: "12px 0" }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg3)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="settings" size={18} />
            </div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {t.admin.settingsUnavailableTitle}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--aurora-fg4)", maxWidth: 480, lineHeight: 1.55 }}>
              {t.admin.settingsUnavailableDesc}
            </div>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void reload()}>
              {t.admin.settingsRefresh}
            </Btn>
          </div>
        </Glass>
      ) : (
        <Glass padding={6} radius={20}>
          {loading && items.length === 0 && <AdminRowsSkeleton count={6} />}
          {items.map((item, idx) => {
            const meta = settingMeta(item.key);
            const rawVal = drafts[item.key];
            const errMsg = validationErrors[item.key];
            const isDirty = item.key in dirtyPatch;
            const isResetting = resettingKey === item.key;

            return (
              <div
                key={item.key}
                data-testid={`system-setting-${item.key}`}
                style={{
                  padding: "14px 16px",
                  borderTop: idx === 0 ? "none" : "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 14,
                  flexWrap: "wrap",
                }}
              >
                {/* Left metadata */}
                <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>
                      {meta.label}
                    </span>
                    <code style={codeStyle}>{item.key}</code>
                    <Chip tone={item.source === "override" ? "accent" : "neutral"}>
                      {item.source === "override" ? t.admin.settingsOverrideTag : t.admin.settingsDefaultTag}
                    </Chip>
                  </div>
                  {meta.desc && (
                    <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 4, lineHeight: 1.5 }}>
                      {meta.desc}
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 6, fontSize: 11, color: "var(--aurora-fg4)" }}>
                    <span>{fmt(t.admin.settingsDefaultValue, { value: formatDefault(item) })}</span>
                    {item.type === "number" && (typeof item.min === "number" || typeof item.max === "number") && (
                      <span>{fmt(t.admin.settingsRangeHint, { min: item.min ?? "-∞", max: item.max ?? "∞" })}</span>
                    )}
                    {item.updated_at && (
                      <span>{fmt(t.admin.settingsUpdatedAt, { time: new Date(item.updated_at).toLocaleString(dateFmt) })}</span>
                    )}
                  </div>
                </div>

                {/* Right control + reset */}
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0, maxWidth: "100%" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    {item.type === "boolean" ? (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 12, color: Boolean(rawVal) ? "var(--aurora-fg1)" : "var(--aurora-fg4)", fontWeight: 500 }}>
                          {Boolean(rawVal) ? t.admin.settingsEnabled : t.admin.settingsDisabled}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(rawVal)}
                          aria-label={meta.label}
                          disabled={saving || isResetting}
                          onClick={() =>
                            setDrafts((prev) => ({
                              ...prev,
                              [item.key]: !Boolean(prev[item.key]),
                            }))
                          }
                          style={{
                            position: "relative",
                            width: 42,
                            height: 24,
                            borderRadius: 9999,
                            border: Boolean(rawVal) ? "1px solid transparent" : "1px solid var(--aurora-border-strong)",
                            background: Boolean(rawVal) ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                            cursor: saving || isResetting ? "not-allowed" : "pointer",
                            padding: 2,
                            transition: "background-color 150ms ease",
                          }}
                        >
                          <span
                            style={{
                              display: "block",
                              width: 18,
                              height: 18,
                              borderRadius: 9999,
                              background: Boolean(rawVal) ? "var(--aurora-send-fg)" : "var(--aurora-surface-solid)",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.2)",
                              transform: Boolean(rawVal) ? "translateX(18px)" : "translateX(0px)",
                              transition: "transform 150ms ease",
                            }}
                          />
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <input
                          type="number"
                          inputMode="decimal"
                          aria-label={meta.label}
                          min={item.min}
                          max={item.max}
                          step={Number.isInteger(item.default_value) ? 1 : "any"}
                          value={typeof rawVal === "string" ? rawVal : String(rawVal ?? "")}
                          disabled={saving || isResetting}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [item.key]: e.target.value,
                            }))
                          }
                          style={{
                            ...fieldInputStyle(112),
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            borderColor: errMsg
                              ? "var(--aurora-danger)"
                              : isDirty
                                ? "var(--aurora-accent)"
                                : "var(--aurora-border)",
                          }}
                        />
                        {meta.unit && (
                          <span style={{ fontSize: 12, color: "var(--aurora-fg3)", minWidth: 22 }}>
                            {meta.unit}
                          </span>
                        )}
                      </div>
                    )}

                    {item.source === "override" && (
                      <Btn
                        variant="ghost"
                        size="sm"
                        icon="rotate"
                        disabled={saving || isResetting}
                        onClick={() => void handleResetOne(item)}
                      >
                        {t.admin.settingsResetItem}
                      </Btn>
                    )}
                  </div>

                  {errMsg && (
                    <div style={{ fontSize: 11, color: "var(--aurora-danger)", textAlign: "right" }}>
                      {errMsg}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </Glass>
      )}
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Small helpers
// ──────────────────────────────────────────────────────────────────────────

function AdminRowsSkeleton({ count = 4 }: { count?: number }) {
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

function Field({ label, children, grow }: { label: string; children: React.ReactNode; grow?: boolean }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: grow ? "1 1 120px" : "0 0 auto" }}>
      <span style={{ fontSize: 10, color: "var(--aurora-fg4)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 600 }}>
        {label}
      </span>
      {children}
    </label>
  );
}

function fieldInputStyle(width?: number): React.CSSProperties {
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

const codeStyle: React.CSSProperties = {
  fontSize: 11,
  fontFamily: "var(--font-mono)",
  color: "var(--aurora-fg3)",
  background: "var(--aurora-surface-mute)",
  padding: "2px 6px",
  borderRadius: 4,
};
