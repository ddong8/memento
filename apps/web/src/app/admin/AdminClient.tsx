"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { canAccessAdminScope, isAdminRole } from "@memento/core";
import { useAuth } from "@/lib/auth-context";
import { useI18n } from "@/lib/i18n";
import { resolveJwtTokenScope } from "@/lib/media-ticket";
import { TopBar } from "@/components/aurora/primitives";
import { AdminElevationGate } from "@/components/admin/AdminElevationGate";
import { AdminUsersTab } from "@/components/admin/AdminUsersTab";
import { AdminAuditTab } from "@/components/admin/AdminAuditTab";
import { AdminSystemSettingsTab } from "@/components/admin/AdminSystemSettingsTab";
import {
  AdminTabLoadingFallback,
  type AdminHeaders,
} from "@/components/admin/AdminSharedUi";
import AdminLoading from "./loading";

const AdminDevicesTab = dynamic(
  () => import("@/components/admin/AdminDevicesTab").then((m) => m.AdminDevicesTab),
  { ssr: false, loading: () => <AdminTabLoadingFallback count={3} /> },
);

const AdminInvitesTab = dynamic(
  () => import("@/components/admin/AdminInvitesTab").then((m) => m.AdminInvitesTab),
  { ssr: false, loading: () => <AdminTabLoadingFallback count={3} /> },
);

const AdminPermissionsTab = dynamic(
  () => import("@/components/admin/AdminPermissionsTab").then((m) => m.AdminPermissionsTab),
  { ssr: false, loading: () => <AdminTabLoadingFallback count={3} /> },
);

const AdminSyncStatusTab = dynamic(
  () => import("@/components/admin/AdminSyncStatusTab").then((m) => m.AdminSyncStatusTab),
  { ssr: false, loading: () => <AdminTabLoadingFallback count={4} /> },
);

const AdminMetricsPanel = dynamic(
  () => import("@/components/admin/AdminMetricsPanel").then((m) => m.AdminMetricsPanel),
  { ssr: false, loading: () => <AdminTabLoadingFallback count={4} /> },
);

type Tab = "users" | "devices" | "invites" | "perms" | "audit" | "sync" | "settings" | "metrics";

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

  const headers = useMemo<AdminHeaders>(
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
        <div
          style={{
            padding: 12,
            borderRadius: 12,
            marginBottom: 16,
            fontSize: 13,
            background: banner.tone === "ok" ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
            color: banner.tone === "ok" ? "var(--aurora-success)" : "var(--aurora-danger)",
          }}
        >
          {banner.text}
        </div>
      )}

      {tab === "users" && (
        <AdminUsersTab headers={headers} flash={flash} isOwner={isOwner} selfId={user.id} onRequireElevation={requireElevation} />
      )}
      {tab === "devices" && <AdminDevicesTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "invites" && <AdminInvitesTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "perms" && <AdminPermissionsTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "audit" && <AdminAuditTab headers={headers} onRequireElevation={requireElevation} />}
      {tab === "sync" && <AdminSyncStatusTab headers={headers} flash={flash} onRequireElevation={requireElevation} />}
      {tab === "settings" && <AdminSystemSettingsTab flash={flash} onRequireElevation={requireElevation} />}
      {tab === "metrics" && <AdminMetricsPanel flash={flash} onRequireElevation={requireElevation} />}
    </div>
  );
}
