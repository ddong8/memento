"use client";

import { useCallback, useEffect, useState } from "react";
import { getApiBase } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import { CustomSelect } from "@/components/ui/CustomSelect";
import {
  AdminField,
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  adminCodeStyle,
  adminFieldInputStyle,
  fetchAdminJson,
  type AdminFlash,
  type AdminHeaders,
  type Permission,
} from "@/components/admin/AdminSharedUi";

export function AdminPermissionsTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  flash: AdminFlash;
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
          <AdminField label="user_id" grow>
            <input
              type="text"
              value={form.user_id}
              placeholder="uuid"
              onChange={(e) => setForm({ ...form, user_id: e.target.value })}
              style={adminFieldInputStyle()}
            />
          </AdminField>
          <AdminField label="project_id">
            <input
              type="text"
              value={form.project_id}
              placeholder={t.admin.permsGrantPlaceholderProject}
              onChange={(e) => setForm({ ...form, project_id: e.target.value })}
              style={adminFieldInputStyle(180)}
            />
          </AdminField>
          <AdminField label="tool_id">
            <input
              type="text"
              value={form.tool_id}
              placeholder={t.admin.permsGrantPlaceholderTool}
              onChange={(e) => setForm({ ...form, tool_id: e.target.value })}
              style={adminFieldInputStyle(140)}
            />
          </AdminField>
          <AdminField label={t.admin.permsPermission}>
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
          </AdminField>
          <Btn icon="plus" onClick={grant}>
            {t.admin.permsGrant}
          </Btn>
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
          <div
            key={p.id}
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
              <code style={adminCodeStyle}>user: {p.user_id.slice(0, 8)}…</code>
              {p.project_id && <code style={adminCodeStyle}>project: {p.project_id.slice(0, 8)}…</code>}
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
