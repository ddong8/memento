"use client";

import dynamic from "next/dynamic";
import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Link from "next/link";
import { roleLabel } from "@/lib/role-label";
import { useAuth } from "@/lib/auth-context";
import { SOFT_REFRESH_EVENT, type SoftRefreshEventDetail } from "@/components/layout/MobilePullToRefresh";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import { api, getApiBase, openServerSwitchModal } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { Btn, Chip, Glass, SectionLabel, GhostInput, Skeleton } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { openMobileConnect, useStandaloneMobileConnect } from "@/components/server/mobile-connect-trigger";
import { RemoteMcpCard } from "@/components/collector/RemoteMcpCard";
import { ChatExportImportCard } from "@/components/profile/ChatExportImportCard";

function ProfileTabFallback() {
  return (
    <div className="space-y-4">
      <Skeleton width="100%" height={180} radius={20} />
      <Skeleton width="100%" height={140} radius={20} />
    </div>
  );
}

const NotifySettings = dynamic(() => import("@/components/notify/NotifySettings"), {
  ssr: false,
  loading: () => <Skeleton width="100%" height={120} radius={20} />,
});
const DevicesView = dynamic(
  () => import("@/components/devices/DevicesView").then((m) => m.DevicesView),
  { ssr: false, loading: ProfileTabFallback },
);
const CollectorView = dynamic(
  () => import("@/components/collector/CollectorView").then((m) => m.CollectorView),
  { ssr: false, loading: ProfileTabFallback },
);
const StatusView = dynamic(
  () => import("@/components/status/StatusView").then((m) => m.StatusView),
  { ssr: false, loading: ProfileTabFallback },
);
const ProactiveAgentView = dynamic(
  () => import("@/components/profile/ProactiveAgentView").then((m) => m.ProactiveAgentView),
  { ssr: false, loading: ProfileTabFallback },
);
const LifeRhythmView = dynamic(
  () => import("@/components/life/LifeRhythmView").then((m) => m.LifeRhythmView),
  { ssr: false, loading: ProfileTabFallback },
);
const LLMSettingsView = dynamic(
  () => import("@/components/profile/LLMSettingsView").then((m) => m.LLMSettingsView),
  { ssr: false, loading: ProfileTabFallback },
);

type TabKey = "proactive" | "llm" | "life" | "account" | "devices" | "collector" | "health" | "admin";

type ImportSummary = {
  machine_id: string;
  counts: Record<string, number>;
  warnings: string[];
};

export default function ProfilePage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-6xl mx-auto py-4 space-y-4">
          <Skeleton width={220} height={16} />
          <Skeleton width="100%" height={44} radius={12} />
          <Skeleton width="100%" height={220} radius={20} />
          <Skeleton width="100%" height={160} radius={20} />
        </div>
      }
    >
      <ProfileContent />
    </Suspense>
  );
}

function ProfileContent() {
  const { user } = useAuth();
  const { t } = useI18n();
  const searchParams = useSearchParams();
  const router = useRouter();

  useEffect(() => {
    const onSoftRefresh = (e: Event) => {
      const detail = (e as CustomEvent<SoftRefreshEventDetail>).detail;
      if (detail?.pathname && !detail.pathname.startsWith("/profile")) return;
      detail?.register?.(api.getDevices().catch(() => undefined));
      router.refresh();
    };
    window.addEventListener(SOFT_REFRESH_EVENT, onSoftRefresh);
    return () => window.removeEventListener(SOFT_REFRESH_EVENT, onSoftRefresh);
  }, [router]);

  const VALID_TABS: readonly TabKey[] = ["proactive", "llm", "life", "account", "devices", "collector", "health", "admin"];
  const paramTabRaw = searchParams.get("tab") as TabKey | null;
  const paramTab = paramTabRaw && VALID_TABS.includes(paramTabRaw) ? paramTabRaw : null;

  const [selectedTab, setActiveTab] = useState<TabKey>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("memento_profile_tab") as TabKey | null;
      if (saved && VALID_TABS.includes(saved)) {
        return saved;
      }
    }
    return "account";
  });
  const activeTab: TabKey = paramTab ?? selectedTab;
  const activeTabBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (paramTab && typeof window !== "undefined") {
      localStorage.setItem("memento_profile_tab", paramTab);
    }
  }, [paramTab]);

  useEffect(() => {
    activeTabBtnRef.current?.scrollIntoView?.({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [activeTab]);

  const switchTab = (tab: TabKey) => {
    setActiveTab(tab);
    if (typeof window !== "undefined") {
      localStorage.setItem("memento_profile_tab", tab);
    }
    router.replace(`/profile?tab=${tab}`, { scroll: false });
  };

  const isAdmin = user?.role === "admin" || user?.role === "owner";

  if (!user) {
    return (
      <div className="max-w-6xl mx-auto py-4 space-y-4">
        <Skeleton width={200} height={16} />
        <Skeleton width="100%" height={44} radius={12} />
        <Skeleton width="100%" height={220} radius={20} />
      </div>
    );
  }

  const TABS: { id: TabKey; label: string; icon: Parameters<typeof Icon>[0]["name"]; adminOnly?: boolean }[] = [
    { id: "proactive", label: t.profile.tabs.proactive, icon: "sparkles" },
    { id: "llm", label: t.profile.tabs.llm, icon: "zap" },
    { id: "life", label: t.profile.tabs.life, icon: "clock" },
    { id: "account", label: t.profile.tabs.account, icon: "user" },
    { id: "devices", label: t.profile.tabs.devices, icon: "devices" },
    { id: "collector", label: t.profile.tabs.collector, icon: "terminal" },
    { id: "health", label: t.profile.tabs.health, icon: "activity" },
    ...(isAdmin ? [{ id: "admin" as TabKey, label: t.profile.tabs.admin, icon: "lock" as const }] : []),
  ];

  return (
    <div className="max-w-6xl mx-auto pb-8 sm:pb-16">
      {/* 顶部仅保留精简副标题说明，避免与固定顶栏出现双重标题 */}
      <p className="text-[12.5px] text-[var(--aurora-fg3)] mb-3 px-0.5 leading-relaxed">
        {t.profile.subtitle}
      </p>

      {/* Tabs navigation with frosted glass & smooth pill active style */}
      <div className="relative mb-5">
        <div
          className="memento-glass-pill memento-scroll-fade-x flex items-center gap-1 p-1 px-2.5 sm:px-1 rounded-xl overflow-x-auto no-scrollbar scroll-smooth"
          style={{
            background: "var(--aurora-surface)",
            border: "1px solid var(--aurora-border)",
          }}
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={active ? activeTabBtnRef : undefined}
                onClick={() => switchTab(tab.id)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs sm:text-[13px] font-medium transition-[background-color,color,border-color,transform] duration-150 active:scale-[0.98] whitespace-nowrap cursor-pointer select-none"
                style={{
                  background: active ? "var(--aurora-nav-active-bg)" : "transparent",
                  color: active ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg3)",
                  border: active
                    ? "1px solid var(--aurora-border-strong)"
                    : "1px solid transparent",
                  fontWeight: active ? 600 : 500,
                }}
              >
                <Icon name={tab.icon} size={14} color={active ? "var(--aurora-nav-active-fg)" : undefined} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab Panels */}
      {activeTab === "proactive" && <ProactiveAgentView />}
      {activeTab === "llm" && <LLMSettingsView />}
      {activeTab === "life" && <LifeRhythmView />}
      {activeTab === "account" && <AccountTab />}
      {activeTab === "devices" && <DevicesView hideTopBar />}
      {activeTab === "collector" && <CollectorView hideTopBar />}
      {activeTab === "health" && <StatusView hideTopBar />}
      {activeTab === "admin" && <AdminPanelTab />}
    </div>
  );
}

function AccountTab() {
  const { user, token, logout, setUser } = useAuth();
  const { t } = useI18n();

  const [name, setName] = useState(user?.name || "");
  const [prevUserName, setPrevUserName] = useState(user?.name);
  if (user?.name !== prevUserName) {
    setPrevUserName(user?.name);
    if (user?.name !== undefined) {
      setName(user?.name || "");
    }
  }
  const [savingName, setSavingName] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [profileMsg, setProfileMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);

  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [includeLogs, setIncludeLogs] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [errMsg, setErrMsg] = useState<string>("");
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [currentServerUrl, setCurrentServerUrl] = useState<string>("");
  const standalone = useStandaloneMobileConnect();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  useEffect(() => {
    const initServer = async () => {
      const d = desktop();
      if (d?.server?.get) {
        try {
          const info = await d.server.get();
          if (info.current) {
            setCurrentServerUrl(info.current.replace(/\/+$/, ""));
            return;
          }
        } catch (err) {
          logWebDiag("profile.desktop_server_get_failed", err);
        }
      }
      setCurrentServerUrl(getApiBase().replace(/\/+$/, ""));
    };
    void initServer();
  }, []);

  const deleteModalSheet = useSheetViewport(showDeleteModal);
  useMobileOverlay(showDeleteModal);

  useEffect(() => {
    if (!showDeleteModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isDeletingAccount) {
        setShowDeleteModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showDeleteModal, isDeletingAccount]);

  if (!user) return null;

  const handleAvatarFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !token) return;
    if (file.size > 2 * 1024 * 1024) {
      setProfileMsg({ type: "error", text: t.profile.avatarTooLarge });
      return;
    }
    setProfileMsg(null);
    setUploadingAvatar(true);
    try {
      const updated = await api.uploadAvatar(token, file);
      setUser(updated);
      setProfileMsg({ type: "success", text: t.profile.saveSuccess });
    } catch (err: unknown) {
      setProfileMsg({ type: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUploadingAvatar(false);
      if (avatarInputRef.current) avatarInputRef.current.value = "";
    }
  };

  const handleRemoveAvatar = async () => {
    if (!token) return;
    setProfileMsg(null);
    setUploadingAvatar(true);
    try {
      const updated = await api.deleteAvatar(token);
      setUser(updated);
      setProfileMsg({ type: "success", text: t.profile.saveSuccess });
    } catch (err: unknown) {
      setProfileMsg({ type: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSaveProfile = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!token) return;
    setProfileMsg(null);
    setSavingName(true);
    try {
      const updated = await api.updateProfile(token, { name: name.trim() });
      setUser(updated);
      setProfileMsg({ type: "success", text: t.profile.saveSuccess });
    } catch (err: unknown) {
      setProfileMsg({ type: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSavingName(false);
    }
  };

  const handleExport = async () => {
    if (!token) return;
    setErrMsg("");
    setExporting(true);
    try {
      const { blob, filename } = await api.exportData(token, includeLogs);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e: unknown) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleImport = async () => {
    if (!token || !importFile) return;
    setErrMsg("");
    setImportSummary(null);
    setImporting(true);
    try {
      const result = await api.importData(token, importFile);
      setImportSummary(result);
      setImportFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (e: unknown) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="w-full">
      <SectionLabel>{t.profile.basicInfo}</SectionLabel>
      <Glass padding={22} radius={20} style={{ marginBottom: 20 }}>
        {/* Avatar & Photo Actions */}
        <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", paddingBottom: 20, borderBottom: "1px solid var(--aurora-border)" }}>
          <div
            style={{
              position: "relative",
              width: 76,
              height: 76,
              borderRadius: 9999,
              overflow: "hidden",
              background: "var(--aurora-avatar-bg)",
              color: "var(--aurora-avatar-fg)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 28,
              fontWeight: 600,
              flexShrink: 0,
              boxShadow: "var(--aurora-card-shadow)",
              border: "2px solid var(--aurora-border)",
            }}
          >
            {user.avatar_url ? (
              <img
                src={user.avatar_url}
                alt={user.name || user.email}
                style={{ width: "100%", height: "100%", objectFit: "cover" }}
              />
            ) : (
              (user.name || user.email)[0]?.toUpperCase() || "?"
            )}
            {uploadingAvatar && (
              <div className="absolute inset-0 bg-black/50 flex items-center justify-center text-white text-[11px]">
                <Icon name="refresh" size={18} style={{ animation: "spin 1s linear infinite" }} />
              </div>
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 6 }}>
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handleAvatarFile}
                style={{ display: "none" }}
              />
              <Btn
                type="button"
                size="sm"
                variant="glass"
                icon="camera"
                onClick={() => avatarInputRef.current?.click()}
                disabled={uploadingAvatar}
              >
                {uploadingAvatar ? t.profile.uploadingAvatar : t.profile.changeAvatar}
              </Btn>
              {user.avatar_url && (
                <Btn
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  onClick={handleRemoveAvatar}
                  disabled={uploadingAvatar}
                  style={{ color: "var(--aurora-danger)" }}
                >
                  {t.profile.removeAvatar}
                </Btn>
              )}
            </div>
            <p style={{ margin: 0, fontSize: 12, color: "var(--aurora-fg4)" }}>
              {t.profile.avatarHint}
            </p>
          </div>
        </div>

        {/* Nickname row */}
        <form onSubmit={handleSaveProfile} style={{ padding: "14px 0", borderBottom: "1px solid var(--aurora-border)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, color: "var(--aurora-fg3)", width: 64, flexShrink: 0 }}>
              {t.profile.name}
            </span>
            <div style={{ flex: "1 1 150px", minWidth: 0 }}>
              <GhostInput
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.profile.nicknamePlaceholder}
                maxLength={50}
              />
            </div>
            <Btn
              type="submit"
              size="sm"
              icon="check"
              disabled={savingName || name === (user.name || "")}
            >
              {savingName ? t.profile.savingProfile : t.profile.saveProfile}
            </Btn>
          </div>
        </form>

        <Row label={t.profile.email} value={user.email} />
        <Row label={t.profile.role} valueNode={<Chip>{roleLabel(user.role)}</Chip>} />
        <Row
          label={t.profile.status}
          valueNode={
            <Chip tone={user.status === "active" ? "success" : "warn"}>
              {({
                active: t.profile.statusActive,
                disabled: t.profile.statusDisabled,
                pending: t.profile.statusPending,
              } as Record<string, string>)[user.status] || user.status}
            </Chip>
          }
        />

        {profileMsg && (
          <div
            style={{
              marginTop: 14,
              padding: "8px 12px",
              borderRadius: 8,
              fontSize: 12,
              background: profileMsg.type === "success" ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
              border: `1px solid color-mix(in srgb, ${profileMsg.type === "success" ? "var(--aurora-success)" : "var(--aurora-danger)"} 28%, transparent)`,
              color: profileMsg.type === "success" ? "var(--aurora-success)" : "var(--aurora-danger)",
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Icon name={profileMsg.type === "success" ? "check" : "close"} size={14} />
            {profileMsg.text}
          </div>
        )}
      </Glass>

      <SectionLabel>{t.profile.serverSection}</SectionLabel>
      <Glass padding={20} radius={20} style={{ marginBottom: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", marginBottom: 3 }}>
              {t.profile.currentServerNode}
            </div>
            <div style={{ fontSize: 12, color: "var(--aurora-fg3)", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {currentServerUrl || getApiBase()}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {standalone && (
              <Btn variant="primary" size="sm" icon="smartphone" onClick={() => openMobileConnect()}>
                {t.profile.connectMobileApp}
              </Btn>
            )}
            <Btn variant={standalone ? "ghost" : "primary"} size="sm" icon="server" onClick={() => openServerSwitchModal()}>
              {t.profile.switchServer}
            </Btn>
          </div>
        </div>
      </Glass>

      <SectionLabel>{t.notify.title}</SectionLabel>
      <NotifySettings />

      <SectionLabel>{t.remoteMcp.sectionTitle}</SectionLabel>
      <RemoteMcpCard style={{ marginBottom: 20 }} />

      <SectionLabel>{t.chatImport.sectionTitle}</SectionLabel>
      <ChatExportImportCard style={{ marginBottom: 20 }} />

      <SectionLabel>{t.profile.backup}</SectionLabel>
      <Glass padding={22} radius={20} style={{ marginBottom: 20 }}>
        <p style={{ fontSize: 13, color: "var(--aurora-fg3)", margin: "0 0 14px" }}>
          {t.profile.backupDesc}
        </p>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--aurora-fg3)", marginBottom: 12 }}>
          <input
            type="checkbox"
            checked={includeLogs}
            onChange={(e) => setIncludeLogs(e.target.checked)}
          />
          {t.profile.includeLogs}
        </label>
        <Btn size="sm" icon="arrow_down" onClick={handleExport} disabled={exporting}>
          {exporting ? t.profile.exporting : t.profile.exportBtn}
        </Btn>

        <hr style={{ border: 0, borderTop: "1px solid var(--aurora-border)", margin: "18px 0" }} />

        <p style={{ fontSize: 13, color: "var(--aurora-fg3)", margin: "0 0 12px" }}>
          {t.profile.restoreDesc}
        </p>
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip"
          onChange={(e) => setImportFile(e.target.files?.[0] ?? null)}
          className="hidden"
        />
        <div className="flex flex-wrap items-center gap-2.5">
          <Btn
            type="button"
            variant="glass"
            size="sm"
            icon="folder"
            onClick={() => fileInputRef.current?.click()}
            disabled={importing}
          >
            {importFile ? t.profile.reselectArchive : t.profile.chooseBackupZip}
          </Btn>
          {importFile && (
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs max-w-full"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg2)",
              }}
            >
              <span className="truncate max-w-[200px] sm:max-w-[280px] font-medium">{importFile.name}</span>
              <span className="text-[11px] text-[var(--aurora-fg4)] shrink-0">
                ({(importFile.size / 1024).toFixed(1)} KB)
              </span>
              <button
                type="button"
                aria-label={t.profile.removeBackupFileAria}
                onClick={() => {
                  setImportFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = "";
                }}
                className="ml-0.5 inline-flex items-center justify-center min-w-[24px] min-h-[24px] rounded hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] cursor-pointer"
              >
                <Icon name="close" size={12} />
              </button>
            </span>
          )}
          <Btn size="sm" icon="arrow_up" onClick={handleImport} disabled={!importFile || importing}>
            {importing ? t.profile.importing : t.profile.importBtn}
          </Btn>
        </div>

        {importSummary && (
          <div
            style={{
              marginTop: 14,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--aurora-success-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-success) 26%, transparent)",
              color: "var(--aurora-fg2)",
              fontSize: 12,
            }}
          >
            <strong>{t.profile.importSuccess}</strong>
            <ul style={{ margin: "6px 0 0 18px", padding: 0, lineHeight: 1.7 }}>
              {Object.entries(importSummary.counts).map(([k, v]) => (
                <li key={k}>
                  <code>{k}</code>: {v}
                </li>
              ))}
            </ul>
            {importSummary.warnings.length > 0 && (
              <details style={{ marginTop: 8 }}>
                <summary style={{ cursor: "pointer", color: "var(--aurora-fg3)" }}>
                  {t.profile.importWarnings} ({importSummary.warnings.length})
                </summary>
                <ul style={{ margin: "6px 0 0 18px" }}>
                  {importSummary.warnings.map((w, i) => (
                    <li key={i} style={{ color: "var(--aurora-fg4)" }}>{w}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}

        {errMsg && (
          <div
            style={{
              marginTop: 14,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--aurora-danger-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
              color: "var(--aurora-danger)",
              fontSize: 12,
            }}
          >
            {errMsg}
          </div>
        )}
      </Glass>

      {/* Danger Zone: Account Deletion (App Store Compliance) */}
      <div
        style={{
          marginTop: 28,
          marginBottom: 20,
          padding: "18px 20px",
          borderRadius: 16,
          border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
          background: "var(--aurora-danger-soft)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-danger)", marginBottom: 3 }}>
              {t.profile.deleteAccountTitle}
            </div>
            <div style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>
              {t.profile.deleteAccountDesc}
            </div>
          </div>
          <Btn
            variant="danger"
            size="sm"
            icon="trash"
            onClick={() => {
              setShowDeleteModal(true);
              setDeleteConfirmation("");
              setDeleteError("");
            }}
          >
            {t.profile.deleteAccountBtn}
          </Btn>
        </div>
      </div>

      {showDeleteModal && (
        <div
          ref={deleteModalSheet}
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-account-modal-title"
          onClick={() => {
            if (!isDeletingAccount) setShowDeleteModal(false);
          }}
          className="memento-sheet-viewport memento-backdrop-scrim memento-fade-in fixed inset-0 z-[9999] flex items-end sm:items-center justify-center bg-black/50 app-region-no-drag"
        >
          <div
            data-sheet-panel
            onClick={(e) => e.stopPropagation()}
            className="memento-pop-in w-full max-h-full overflow-y-auto overscroll-contain sm:max-w-[440px] rounded-t-2xl sm:rounded-[20px] p-5 sm:p-6"
            style={{
              background: "var(--aurora-surface-solid)",
              color: "var(--aurora-fg1)",
              border: "1px solid color-mix(in srgb, var(--aurora-danger) 38%, var(--aurora-border))",
              boxShadow: "var(--aurora-popover-shadow)",
              paddingBottom: "calc(20px + env(safe-area-inset-bottom, 0px))",
            }}
          >
            {/* 移动端底部 Sheet 拖拽把手 */}
            <div className="sm:hidden flex justify-center -mt-1 mb-3">
              <div className="w-10 h-1 rounded-full" style={{ background: "var(--aurora-border)" }} />
            </div>
            <div className="flex items-center justify-between gap-2 mb-3">
              <div style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--aurora-danger)" }}>
                <Icon name="trash" size={22} />
                <h3 id="delete-account-modal-title" style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
                  {t.profile.deleteModalTitle}
                </h3>
              </div>
              <button
                type="button"
                aria-label={t.profile.closeModalAria}
                disabled={isDeletingAccount}
                onClick={() => setShowDeleteModal(false)}
                className="w-8 h-8 rounded-lg inline-flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--aurora-chip)]"
                style={{ color: "var(--aurora-fg3)" }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <p style={{ fontSize: 13, color: "var(--aurora-fg2)", lineHeight: 1.6, marginBottom: 16 }}>
              {t.profile.deleteModalBodyPrefix}
              <strong>{user.email}</strong>
              {t.profile.deleteModalBodyMid}
              <strong>{t.profile.deleteModalBodyStrong}</strong>
              {t.profile.deleteModalBodySuffix}
            </p>
            <p style={{ fontSize: 12, color: "var(--aurora-fg3)", marginBottom: 8 }}>
              {t.profile.deleteModalConfirmPrefix}
              <strong>{user.email}</strong>
              {t.profile.deleteModalConfirmSuffix}
            </p>
            <GhostInput
              placeholder={user.email}
              value={deleteConfirmation}
              onChange={(e) => setDeleteConfirmation(e.target.value)}
              style={{ marginBottom: 16 }}
            />
            {deleteError && (
              <div style={{ color: "var(--aurora-danger)", fontSize: 12, marginBottom: 14 }}>
                {deleteError}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <Btn
                variant="ghost"
                size="sm"
                onClick={() => setShowDeleteModal(false)}
                disabled={isDeletingAccount}
              >
                {t.cancel}
              </Btn>
              <Btn
                variant="danger"
                size="sm"
                onClick={async () => {
                  if (deleteConfirmation.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
                    setDeleteError(fmt(t.profile.deleteEmailMismatch, { email: user.email }));
                    return;
                  }
                  setIsDeletingAccount(true);
                  setDeleteError("");
                  try {
                    await api.deleteAccount(deleteConfirmation.trim());
                    setShowDeleteModal(false);
                    logout();
                    router.push("/");
                  } catch (err: unknown) {
                    setDeleteError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setIsDeletingAccount(false);
                  }
                }}
                disabled={isDeletingAccount}
                icon="trash"
              >
                {isDeletingAccount ? t.profile.deletingAccount : t.profile.confirmPermanentDelete}
              </Btn>
            </div>
          </div>
        </div>
      )}

      <div style={{ textAlign: "right" }}>
        <Btn variant="ghost" size="sm" icon="log_out" onClick={logout}>
          {t.profile.logout}
        </Btn>
      </div>
    </div>
  );
}

function AdminPanelTab() {
  const { t } = useI18n();
  return (
    <Glass padding={28} radius={20} style={{ textAlign: "center" }}>
      <div
        style={{
          width: 56,
          height: 56,
          borderRadius: 16,
          margin: "0 auto 16px",
          background: "var(--aurora-chip)",
          border: "1px solid var(--aurora-border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="lock" size={26} style={{ color: "var(--aurora-fg2)" }} strokeWidth={2} />
      </div>
      <h3 style={{ margin: "0 0 8px", fontSize: 18, fontWeight: 600, color: "var(--aurora-fg1)" }}>
        {t.profile.adminCenterTitle}
      </h3>
      <p style={{ margin: "0 auto 20px", maxWidth: 440, fontSize: 13.5, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
        {t.profile.adminCenterDesc}
      </p>
      <Link href="/admin">
        <Btn icon="external_link" size="md">
          {t.profile.enterAdminConsole}
        </Btn>
      </Link>
    </Glass>
  );
}

function Row({
  label,
  value,
  valueNode,
}: {
  label: string;
  value?: string;
  valueNode?: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        padding: "10px 0",
        borderBottom: "1px solid var(--aurora-border)",
        gap: 12,
      }}
    >
      <span style={{ fontSize: 13, color: "var(--aurora-fg3)" }}>{label}</span>
      {valueNode ?? (
        <span style={{ fontSize: 13, color: "var(--aurora-fg1)", fontWeight: 500 }}>{value}</span>
      )}
    </div>
  );
}
