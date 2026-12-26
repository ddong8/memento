"use client";

import { useCallback, useEffect, useState } from "react";
import { getApiBase } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { TokenDisplay } from "@/components/TokenDisplay";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import { CustomSelect } from "@/components/ui/CustomSelect";
import {
  AdminField,
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  adminFieldInputStyle,
  fetchAdminJson,
  type AdminFlash,
  type AdminHeaders,
  type Invite,
} from "@/components/admin/AdminSharedUi";

export function AdminInvitesTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  flash: AdminFlash;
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
          <AdminField label={t.admin.inviteMaxUses}>
            <input
              type="number"
              min={1}
              max={1000}
              value={form.max_uses}
              onChange={(e) => setForm({ ...form, max_uses: Number(e.target.value) })}
              style={adminFieldInputStyle(70)}
            />
          </AdminField>
          <AdminField label={t.admin.inviteExpiresDays}>
            <input
              type="number"
              min={1}
              placeholder={t.admin.inviteNeverExpires}
              value={form.expires_days}
              onChange={(e) => setForm({ ...form, expires_days: e.target.value })}
              style={adminFieldInputStyle(100)}
            />
          </AdminField>
          <AdminField label={t.admin.inviteRoleOnAccept}>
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
          </AdminField>
          <AdminField label={t.admin.inviteNote} grow>
            <input
              type="text"
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
              style={adminFieldInputStyle()}
            />
          </AdminField>
          <Btn icon="plus" onClick={create}>
            {t.admin.inviteCreate}
          </Btn>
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
            <div
              key={inv.id}
              style={{
                padding: "12px 14px",
                borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
                display: "flex",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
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
