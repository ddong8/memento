"use client";

import { useCallback, useEffect, useState } from "react";
import { getApiBase } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n, fmt } from "@/lib/i18n";
import { ToolGlyph } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import {
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  fetchAdminJson,
  type AdminFlash,
  type AdminHeaders,
  type SyncStatus,
} from "@/components/admin/AdminSharedUi";

export function AdminSyncStatusTab({
  headers,
  flash,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  flash: AdminFlash;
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
      flash(
        "ok",
        fmt(t.admin.memoryVacuumSuccess, {
          ents: String(d.entities_deleted ?? 0),
          rels: String(d.relations_deleted ?? 0),
        }),
      );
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
            <div style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>{t.admin.memoryVacuum}</div>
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
          <div
            key={s.tool_id}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "12px 14px",
              gap: 10,
              flexWrap: "wrap",
              borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
            }}
          >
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
