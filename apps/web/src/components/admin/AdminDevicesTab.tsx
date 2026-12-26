"use client";

import { useCallback, useEffect, useState } from "react";
import { getApiBase } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { PlatformGlyph } from "@/components/aurora/Icon";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import {
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  fetchAdminJson,
  type AdminFlash,
  type AdminHeaders,
  type DeviceInfo,
} from "@/components/admin/AdminSharedUi";

export function AdminDevicesTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  flash: AdminFlash;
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
    } finally {
      setBusy(null);
    }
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
    } finally {
      setBusy(null);
    }
  };

  return (
    <Glass padding={6} radius={20}>
      {loading && devices.length === 0 && <AdminRowsSkeleton count={3} />}
      {!loading && loadError && devices.length === 0 && (
        <AdminLoadErrorCard message={loadError} onRetry={retry} />
      )}
      {devices.map((d, i) => (
        <div
          key={d.id}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "12px 14px",
            borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
            flexWrap: "wrap",
          }}
        >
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
                <span
                  key={tid}
                  style={{
                    fontSize: 10.5,
                    padding: "1px 8px",
                    borderRadius: 9999,
                    background: "var(--aurora-chip)",
                    color: "var(--aurora-fg3)",
                    textTransform: "capitalize",
                  }}
                >
                  {tid.replace("_", " ")}
                </span>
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
      ))}
      {!loading && !loadError && devices.length === 0 && (
        <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
          {t.devices.noDevices}
        </div>
      )}
    </Glass>
  );
}
