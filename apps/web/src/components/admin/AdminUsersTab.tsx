"use client";

import { useCallback, useEffect, useState } from "react";
import { getApiBase } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { TokenDisplay } from "@/components/TokenDisplay";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import { CustomSelect } from "@/components/ui/CustomSelect";
import {
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  fetchAdminJson,
  type AdminFlash,
  type AdminHeaders,
  type AdminUser,
} from "@/components/admin/AdminSharedUi";

export function AdminUsersTab({
  headers,
  flash,
  isOwner,
  selfId,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  flash: AdminFlash;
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
      setUsers((prev) =>
        prev.map((x) =>
          x.id === u.id
            ? { ...x, status: "active", role: d.role ?? "viewer", collector_token: d.collector_token ?? x.collector_token }
            : x,
        ),
      );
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
      setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, ...patch } : x)));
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
      setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, collector_token: d.collector_token } : x)));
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
              <div
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 9999,
                  background: "var(--aurora-send-bg)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--aurora-send-fg)",
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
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
                    fontSize: 10,
                    padding: "2px 8px",
                    borderRadius: 9999,
                    border: 0,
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
                <Btn size="sm" icon="check" onClick={() => approve(u)}>
                  {t.approve}
                </Btn>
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
