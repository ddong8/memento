"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { fmt, useI18n } from "@/lib/i18n";
import { useNow } from "@/lib/use-now";
import { api, authFetch, getApiBase, invalidateApiCache } from "@/lib/api-client";
import { apiFetch } from "@/lib/api/http";
import { dedupeFetch, invalidateDedupeKey } from "@/lib/request-dedupe";
import { createDeviceWarmupGuard, startDevicePolling, subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { ToolGlyph, PlatformGlyph, Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton, TopBar } from "@/components/aurora/primitives";
import { alertDialog } from "@/components/ui/ConfirmDialog";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { buildRemoteDesktopHref } from "@/lib/remote-desktop/navigation";
import { ExecutorGuide } from "./ExecutorGuide";
import { AgentLoginModal } from "./AgentLogin";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface Device {
  id: string;
  name: string;
  device_id: string;
  /** The desktop client's version ("node-0.1.0" from clients before v1.0.98) */
  collector_version?: string | null;
  last_heartbeat: string | null;
  online?: boolean;
  created_at: string;
  document_count: number;
  tools: string[];
  is_archived?: boolean;
  archived_at?: string | null;
  /** The collector's own report with its heartbeat (null before v1.0.95) */
  collect?: { queued?: number; failing?: number; last_error?: string | null } | null;
  /** How long the last 24 hours' messages took to be stored, in seconds */
  lag?: { messages: number; p50: number; p99: number; max: number };
  /** What the message audit found in its conversations (server/services/message_audit.py) */
  audit?: { checked: number; ok: number; needs_repair: number; repaired: number; missing: number; duplicates: number };
  /** The device's last project-blueprint pass (null before v1.0.98) */
  blueprint?: {
    enabled: boolean;
    /** What runs the generator: the client's own Node (v1.0.99+) */
    runtime?: string | null;
    /** The Python 3 the generator ran on (clients up to v1.0.98) */
    python?: string | null;
    ok: number;
    no_hooks: number;
    failed: { name: string; reason: string }[];
    failed_total: number;
  } | null;
  /** Each AI tool's memento-memory MCP entry, kept by the client (null before v1.0.102) */
  mcp?: { results: Record<string, string>; reported_at?: string } | null;
  /** The client can sign its agent CLIs in from this page (v1.0.106+) */
  agent_login?: boolean;
}

const MCP_TOOL_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  claude_desktop: "Claude Desktop",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini_cli: "Gemini CLI",
  cursor: "Cursor",
};
const DISCOVERY_CONCURRENCY = 3;
const UPDATE_CHECK_TTL_MS = 5 * 60_000;
const DISCOVERY_CACHE_TTL_MS = 30_000;

/** Detect the desktop update platform for the current browser; returns null on mobile or unknown environments. */
export function detectDeviceUpdatePlatform(): "darwin" | "windows" | "linux" | null {
  if (typeof navigator === "undefined") return null;
  const ua = (navigator.userAgent || "").toLowerCase();
  if (/iphone|ipad|ipod|android/.test(ua)) return null;
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "darwin";
  if (ua.includes("linux")) return "linux";
  return null;
}

/** a < b, comparing dotted numbers (1.0.175 < 1.0.179). */
export function versionBehind(a: string | null | undefined, b: string | null | undefined): boolean {
  const pa = (a ?? "").match(/\d+/g)?.map(Number) ?? [];
  const pb = (b ?? "").match(/\d+/g)?.map(Number) ?? [];
  if (!pa.length || !pb.length) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

function versionLabel(version: string | null | undefined, old: string): string | null {
  if (!version) return null;
  if (version.startsWith("node-")) return old;
  return /^\d/.test(version) ? `v${version}` : version;
}

function blueprintReason(reason: string, t: ReturnType<typeof useI18n>["t"]): string {
  if (reason === "no_python") return t.devices.blueprintReasonNoPython;
  if (reason === "no_runtime") return t.devices.blueprintReasonNoRuntime;
  if (reason === "timeout") return t.devices.blueprintReasonTimeout;
  if (reason === "no_generator") return t.devices.blueprintReasonNoGenerator;
  return reason;
}

function useTimeAgo(t: ReturnType<typeof useI18n>["t"]) {
  return (iso: string | null) => {
    if (!iso) return t.never;
    const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return t.justNow;
    if (mins < 60) return `${mins}${t.mAgo}`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}${t.hAgo}`;
    return `${Math.floor(hrs / 24)}${t.dAgo}`;
  };
}

export function DevicesView({ hideTopBar = false }: { hideTopBar?: boolean }) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loaded, setLoaded] = useState(false);
  // The latest release, to mark devices still on an older one (they install it by themselves when idle)
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const hasVersionedDevice = devices.some(
    (d) => !d.is_archived && Boolean(d.collector_version) && !d.collector_version!.startsWith("node-"),
  );
  useEffect(() => {
    if (!hasVersionedDevice || latestVersion) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const plat = detectDeviceUpdatePlatform();
    if (!plat) return;
    let alive = true;
    const path = `/api/system/update/check?platform=${encodeURIComponent(plat)}&version=0.0.0`;
    dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<{ latest_version?: string }>(path),
      UPDATE_CHECK_TTL_MS,
    )
      .then((j) => {
        if (alive && j?.latest_version) setLatestVersion(j.latest_version);
      })
      .catch((err) => { logWebDiagIfUnexpected("DevicesView:DevicesView", err); });
    return () => {
      alive = false;
    };
  }, [hasVersionedDevice, latestVersion]);
  const [discoveries, setDiscoveries] = useState<Record<string, Record<string, { root?: string }>>>({});
  const { t, locale } = useI18n();
  const timeAgo = useTimeAgo(t);
  const now = useNow();

  const [showArchived, setShowArchived] = useState(false);
  const [modalTarget, setModalTarget] = useState<Device | null>(null);
  const [loginTarget, setLoginTarget] = useState<Device | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const deleteDialogRef = useRef<HTMLDivElement>(null);

  useMobileOverlay(Boolean(modalTarget));
  useDialogFocusTrap(deleteDialogRef, Boolean(modalTarget));

  useEffect(() => {
    if (!modalTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !actionBusy) setModalTarget(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalTarget, actionBusy]);

  const devicesRef = useRef<Device[]>([]);
  const devicesReqSeqRef = useRef(0);
  const localDesktopDeviceIdRef = useRef<string | null>(null);
  const discoveriesRef = useRef<Record<string, Record<string, { root?: string }>>>({});
  const fetchedDiscoveryIdsRef = useRef<Set<string>>(new Set());
  const pendingDiscoveryIdsRef = useRef<Set<string>>(new Set());
  const discoveryQueueRef = useRef<string[]>([]);
  const activeDiscoveryCountRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    const pendingIds = pendingDiscoveryIdsRef.current;
    return () => {
      mountedRef.current = false;
      discoveryQueueRef.current = [];
      pendingIds.clear();
    };
  }, []);

  const pumpDiscoveryQueue = useCallback(() => {
    const pump = () => {
      while (
        mountedRef.current &&
        activeDiscoveryCountRef.current < DISCOVERY_CONCURRENCY &&
        discoveryQueueRef.current.length > 0
      ) {
        const deviceRowId = discoveryQueueRef.current.shift()!;
        activeDiscoveryCountRef.current += 1;
        const path = `/api/devices/${encodeURIComponent(deviceRowId)}/discovery`;
        dedupeFetch(
          `get:${getApiBase()}${path}`,
          () => apiFetch<{ tools?: Record<string, { root?: string }> }>(path),
          DISCOVERY_CACHE_TTL_MS,
        )
          .then((disc) => {
            fetchedDiscoveryIdsRef.current.add(deviceRowId);
            const tools = disc?.tools || {};
            discoveriesRef.current = { ...discoveriesRef.current, [deviceRowId]: tools };
            if (mountedRef.current) {
              setDiscoveries((prev) => ({ ...prev, [deviceRowId]: tools }));
            }
          })
          .catch((err) => { logWebDiagIfUnexpected("DevicesView:DevicesView:L132", err); })
          .finally(() => {
            pendingDiscoveryIdsRef.current.delete(deviceRowId);
            activeDiscoveryCountRef.current = Math.max(0, activeDiscoveryCountRef.current - 1);
            pump();
          });
      }
    };
    pump();
  }, []);

  const enqueueDiscoveryFetches = useCallback(
    (devs: Device[]) => {
      for (const d of devs) {
        if (d.is_archived) continue;
        if (fetchedDiscoveryIdsRef.current.has(d.id) || pendingDiscoveryIdsRef.current.has(d.id)) continue;
        pendingDiscoveryIdsRef.current.add(d.id);
        discoveryQueueRef.current.push(d.id);
      }
      pumpDiscoveryQueue();
    },
    [pumpDiscoveryQueue],
  );

  const applyDevices = useCallback(
    (devs: Device[]) => {
      devicesRef.current = devs;
      setDevices(devs);
      setLoaded(true);
      enqueueDiscoveryFetches(devs);
    },
    [enqueueDiscoveryFetches],
  );

  const fetchDevicesList = useCallback(async (includeArch: boolean, preferFresh = true): Promise<Device[]> => {
    if (!includeArch) {
      const devs = (await (preferFresh ? api.getDevicesFresh() : api.getDevices())) as unknown as Device[];
      return Array.isArray(devs) ? devs : [];
    }
    const path = "/api/devices?include_archived=true";
    const devs = await dedupeFetch(
      `${preferFresh ? "fresh" : "get"}:${getApiBase()}${path}`,
      () => apiFetch<Device[]>(path, preferFresh ? { skipCache: true, dedupInflight: true } : undefined),
      preferFresh ? 0 : 3_000,
    );
    return Array.isArray(devs) ? devs : [];
  }, []);

  const fetchDevices = useCallback(
    (includeArch: boolean = showArchived, preferFresh = false) => {
      const seq = ++devicesReqSeqRef.current;
      fetchDevicesList(includeArch, preferFresh)
        .then((devs) => {
          if (!mountedRef.current || seq !== devicesReqSeqRef.current) return;
          applyDevices(devs);
        })
        .catch((err) => {
          if (!mountedRef.current || seq !== devicesReqSeqRef.current) return;
          console.error(err);
          setLoaded(true);
        });
    },
    [applyDevices, fetchDevicesList, showArchived],
  );

  useEffect(() => {
    let active = true;
    fetchDevices(showArchived, false);
    const stopPolling = startDevicePolling({
      fetch: () => fetchDevicesList(showArchived, true),
      current: () => devicesRef.current,
      apply: (devs) => {
        if (!active || !mountedRef.current) return;
        applyDevices(devs);
      },
      shouldPollFast: createDeviceWarmupGuard({
        localDeviceId: () => localDesktopDeviceIdRef.current,
      }),
      subscribe: (trigger) =>
        subscribeDeviceWakeups(trigger, {
          onLocalDeviceId: (id) => {
            localDesktopDeviceIdRef.current = id;
          },
        }),
    });
    const offDiscovery = onLiveEvent("device_discovery", () => {
      invalidateDedupeKey("/discovery");
      invalidateApiCache("/discovery");
      discoveriesRef.current = {};
      fetchedDiscoveryIdsRef.current.clear();
      pendingDiscoveryIdsRef.current.clear();
      discoveryQueueRef.current = [];
      enqueueDiscoveryFetches(devicesRef.current);
    });
    return () => {
      active = false;
      devicesReqSeqRef.current += 1;
      stopPolling();
      offDiscovery();
    };
  }, [applyDevices, enqueueDiscoveryFetches, fetchDevices, fetchDevicesList, showArchived]);

  // /devices stays mounted via RouteKeepAlive: refresh immediately whenever the user switches back to it
  useRouteShown(() => {
    fetchDevices(showArchived, true);
  });

  const handleUnbindKeepData = async (d: Device) => {
    setActionBusy(true);
    try {
      const res = await authFetch(`${getApiBase()}/api/devices/${d.id}?keep_data=true`, { method: "DELETE" });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `HTTP ${res.status}`);
      }
      invalidateApiCache("/api/devices");
      if (showArchived) {
        setDevices((prev) => prev.map((x) => (x.id === d.id ? { ...x, is_archived: true, online: false } : x)));
      } else {
        setDevices((prev) => prev.filter((x) => x.id !== d.id));
      }
      setModalTarget(null);
    } catch (e: unknown) {
      await alertDialog({
        title: t.devices.deleteFailed,
        message: e instanceof Error ? e.message : String(e),
        tone: "danger",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handlePurgeAllData = async (d: Device) => {
    setActionBusy(true);
    try {
      const res = await authFetch(`${getApiBase()}/api/devices/${d.id}?keep_data=false`, { method: "DELETE" });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `HTTP ${res.status}`);
      }
      invalidateApiCache("/api/devices");
      setDevices((prev) => prev.filter((x) => x.id !== d.id));
      setModalTarget(null);
    } catch (e: unknown) {
      await alertDialog({
        title: t.devices.deleteFailed,
        message: e instanceof Error ? e.message : String(e),
        tone: "danger",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleRestoreDevice = async (d: Device) => {
    setBusyDeviceId(d.id);
    try {
      const res = await authFetch(`${getApiBase()}/api/devices/${d.id}/unarchive`, { method: "POST" });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `HTTP ${res.status}`);
      }
      invalidateApiCache("/api/devices");
      setDevices((prev) => prev.map((x) => (x.id === d.id ? { ...x, is_archived: false } : x)));
    } catch (e: unknown) {
      await alertDialog({
        title: t.devices.deleteFailed,
        message: e instanceof Error ? e.message : String(e),
        tone: "danger",
      });
    } finally {
      setBusyDeviceId(null);
    }
  };

  return (
    <div className="w-full">
      {!hideTopBar && <TopBar title={t.devices.title} subtitle={t.devices.subtitle} />}

      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
        <Btn
          size="sm"
          variant={showArchived ? "glass" : "ghost"}
          icon="box"
          onClick={() => setShowArchived((v) => !v)}
        >
          {showArchived ? t.devices.hideArchived : t.devices.showArchived}
        </Btn>
      </div>

      {!loaded && devices.length === 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {[0, 1, 2].map((i) => (
            <Glass key={i} padding={22} radius={20}>
              <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                <Skeleton width={48} height={48} radius={12} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
                  <Skeleton width={`${38 + i * 10}%`} height={18} />
                  <Skeleton width={`${54 + i * 8}%`} height={12} />
                </div>
                <Skeleton width={76} height={30} radius={8} />
              </div>
            </Glass>
          ))}
        </div>
      ) : devices.length === 0 ? (
        <Glass padding={40} radius={22} style={{ textAlign: "center" }}>
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: 16,
              margin: "0 auto 16px",
              background: "var(--aurora-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--aurora-accent) 26%, transparent)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="devices" size={26} style={{ color: "var(--aurora-accent)" }} strokeWidth={2} />
          </div>
          <p style={{ fontSize: 15, fontWeight: 500, color: "var(--aurora-fg1)", marginBottom: 4 }}>
            {t.devices.noDevices}
          </p>
          <p style={{ fontSize: 13, color: "var(--aurora-fg4)", marginBottom: 14 }}>{t.devices.installHint}</p>
          <pre
            style={{
              display: "block",
              background: "var(--aurora-code-bg)",
              color: "var(--aurora-code-fg)",
              border: "1px solid var(--aurora-border)",
              boxShadow: "var(--aurora-code-shadow)",
              borderRadius: 12,
              padding: 14,
              fontSize: 12,
              lineHeight: 1.6,
              maxWidth: 580,
              margin: "0 auto",
              fontFamily: "var(--font-mono)",
              textAlign: "left",
              whiteSpace: "pre-wrap",
              overflow: "auto",
            }}
          >
{`# 方式一：下载桌面客户端（推荐 · 免装环境 · 托盘常驻）
前往 GitHub Releases 下载 macOS / Windows / Linux 客户端，登录后自动开始采集

# 方式二：命令行守护进程（Node.js ≥ 20）
node packages/daemon/dist/cli.js install-service`}
          </pre>
        </Glass>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {devices.map((d) => {
            const isArchived = Boolean(d.is_archived);
            const isOnline =
              !isArchived && (d.online ?? (!!d.last_heartbeat && now - new Date(d.last_heartbeat).getTime() < 180000));
            const toolsShown = d.tools.filter((tool) => tool !== "system");
            const isBusy = busyDeviceId === d.id;

            return (
              <Glass
                key={d.id}
                padding={22}
                radius={20}
                style={{
                  opacity: isArchived ? 0.75 : 1,
                  border: isArchived ? "1px dashed var(--aurora-border)" : undefined,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                  <PlatformGlyph name={d.name} size={48} />
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4, flexWrap: "wrap" }}>
                      <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.02em" }}>
                        {d.name}
                      </h3>

                      {isArchived ? (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 11,
                            color: "var(--aurora-fg3)",
                            fontWeight: 500,
                            padding: "2px 8px",
                            borderRadius: 9999,
                            background: "var(--aurora-chip)",
                            border: "1px solid var(--aurora-border)",
                          }}
                        >
                          {t.devices.archivedBadge}
                        </span>
                      ) : (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                            fontSize: 11,
                            color: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                            fontWeight: 500,
                            padding: "2px 9px",
                            borderRadius: 9999,
                            background: isOnline ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                          }}
                        >
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 9999,
                              background: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                              boxShadow: isOnline ? "0 0 8px color-mix(in srgb, var(--aurora-success) 55%, transparent)" : "none",
                            }}
                          />
                          {isOnline ? t.online : timeAgo(d.last_heartbeat)}
                        </span>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 12, color: "var(--aurora-fg3)", flexWrap: "wrap" }}>
                      <span>
                        <b style={{ color: "var(--aurora-fg1)" }}>{d.document_count}</b> {t.files}
                      </span>
                      <span style={{ color: "var(--aurora-fg5)" }}>·</span>
                      <span style={{ fontFamily: "var(--font-mono)", color: "var(--aurora-fg4)" }}>
                        {d.device_id.slice(0, 8)}
                      </span>
                      {versionLabel(d.collector_version, t.devices.versionOld) && (
                        <>
                          <span style={{ color: "var(--aurora-fg5)" }}>·</span>
                          <span style={{ fontFamily: "var(--font-mono)", color: "var(--aurora-fg4)" }}>
                            {versionLabel(d.collector_version, t.devices.versionOld)}
                          </span>
                          {versionBehind(d.collector_version, latestVersion) && (
                            <span
                              data-testid="device-update-pending"
                              style={{ fontSize: 11, padding: "1px 6px", borderRadius: 4, background: "var(--aurora-warn-soft)", color: "var(--aurora-warn)", fontWeight: 600 }}
                            >
                              待升级 v{latestVersion}
                            </span>
                          )}
                        </>
                      )}
                      <span style={{ color: "var(--aurora-fg5)" }}>·</span>
                      <span>
                        {t.devices.registered}: {new Date(d.created_at).toLocaleDateString(locale)}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: "flex" }}>
                    {toolsShown.map((tid, j) => (
                      <div key={tid} style={{ marginLeft: j === 0 ? 0 : -10 }}>
                        <ToolGlyph id={tid} size={30} />
                      </div>
                    ))}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    {isArchived && (
                      <Btn
                        size="sm"
                        variant="glass"
                        icon="refresh"
                        onClick={() => handleRestoreDevice(d)}
                        disabled={isBusy}
                      >
                        {isBusy ? "…" : t.devices.restoreBtn}
                      </Btn>
                    )}
                    {!isArchived && (() => {
                      const isEn = locale === "en-US";
                      const hasDesktopClient = !(d.collector_version && d.collector_version.startsWith("node-"));
                      const remoteTargetId = d.device_id || d.id;
                      const remoteHref = buildRemoteDesktopHref(remoteTargetId, {
                        name: d.name,
                        from: "/devices",
                      });
                      if (isOnline && hasDesktopClient) {
                        return (
                          <Link
                            href={remoteHref}
                            data-testid="device-remote-desktop-link"
                            aria-label={isEn ? `Open Remote Desktop for ${d.name}` : `打开 ${d.name} 的远程桌面`}
                            className="aurora-btn aurora-btn-sm aurora-btn-glass"
                            style={{ textDecoration: "none" }}
                          >
                            <Icon name="devices" size={13} />
                            <span>{isEn ? "Remote Desktop" : "远程桌面"}</span>
                          </Link>
                        );
                      }
                      const disabledLabel = !isOnline
                        ? isEn
                          ? "Remote Desktop (Offline)"
                          : "远程桌面（离线）"
                        : isEn
                          ? "Desktop App Required"
                          : "需升级桌面端";
                      return (
                        <Btn
                          size="sm"
                          variant="ghost"
                          icon="devices"
                          disabled
                          data-testid="device-remote-desktop-disabled"
                          aria-label={disabledLabel}
                          style={{ opacity: 0.52 }}
                        >
                          {disabledLabel}
                        </Btn>
                      );
                    })()}
                    {d.agent_login && isOnline && (
                      <Btn size="sm" variant="glass" icon="lock" onClick={() => setLoginTarget(d)} aria-label={t.devices.loginTitle}>
                        {t.devices.loginBtn}
                      </Btn>
                    )}
                    <Btn
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      onClick={() => setModalTarget(d)}
                      disabled={isBusy}
                      aria-label={t.devices.deleteHint}
                    >
                      {isBusy ? "…" : t.devices.delete}
                    </Btn>
                  </div>
                </div>

                {!isArchived && (d.lag || d.audit || d.collect || d.blueprint || hasMcpStatus(d.mcp)) && (
                  <div
                    style={{
                      borderTop: "1px solid var(--aurora-border)",
                      marginTop: 14,
                      paddingTop: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                      fontSize: 11.5,
                      color: "var(--aurora-fg3)",
                      lineHeight: 1.6,
                    }}
                  >
                    {d.lag && (
                      <span>
                        {fmt(t.devices.lag, { p50: d.lag.p50, p99: d.lag.p99, max: d.lag.max, n: d.lag.messages })}
                      </span>
                    )}
                    {d.audit && d.audit.checked > 0 && (
                      <span>
                        {fmt(t.devices.audit, { checked: d.audit.checked, ok: d.audit.ok })}
                        {d.audit.repaired > 0 && <> · {fmt(t.devices.auditRepaired, { n: d.audit.repaired })}</>}
                        {d.audit.needs_repair > 0 && (
                          <span style={{ color: "var(--aurora-warn)" }}>
                            {" · "}
                            {fmt(t.devices.auditNeedsRepair, { n: d.audit.needs_repair, missing: d.audit.missing, duplicates: d.audit.duplicates })}
                          </span>
                        )}
                      </span>
                    )}
                    {d.collect && ((d.collect.queued ?? 0) > 0 || (d.collect.failing ?? 0) > 0) && (
                      <span>
                        {(d.collect.queued ?? 0) > 0 && fmt(t.devices.collectBacklog, { n: d.collect.queued ?? 0 })}
                        {(d.collect.queued ?? 0) > 0 && (d.collect.failing ?? 0) > 0 && " · "}
                        {(d.collect.failing ?? 0) > 0 && (
                          <span style={{ color: "var(--aurora-danger)" }}>{fmt(t.devices.collectFailing, { n: d.collect.failing ?? 0 })}</span>
                        )}
                      </span>
                    )}
                    {d.collect?.last_error && (d.collect.failing ?? 0) > 0 && (
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--aurora-fg4)", overflowWrap: "anywhere" }}>
                        {fmt(t.devices.collectError, { msg: d.collect.last_error })}
                      </span>
                    )}
                    {d.blueprint && <BlueprintStatusLine bp={d.blueprint} t={t} />}
                    {hasMcpStatus(d.mcp) && <McpStatusLine results={d.mcp!.results} t={t} />}
                  </div>
                )}

                {discoveries[d.id] && Object.keys(discoveries[d.id]).length > 0 && (
                  <div
                    style={{
                      borderTop: "1px solid var(--aurora-border)",
                      marginTop: 14,
                      paddingTop: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                    }}
                  >
                    {Object.entries(discoveries[d.id]).map(([tool, info]) => (
                      <div key={tool} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11 }}>
                        <span
                          style={{
                            fontWeight: 500,
                            color: "var(--aurora-fg2)",
                            minWidth: 100,
                            textTransform: "capitalize",
                          }}
                        >
                          {tool === "workspace" ? "本地项目" : tool.replace("_", " ")}
                        </span>
                        <code
                          style={{
                            color: "var(--aurora-fg4)",
                            fontFamily: "var(--font-mono)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {info.root}
                        </code>
                      </div>
                    ))}
                  </div>
                )}
              </Glass>
            );
          })}
        </div>
      )}

      <ExecutorGuide />

      {loginTarget && <AgentLoginModal device={loginTarget} onClose={() => setLoginTarget(null)} />}

      {/* Unbind / Delete confirmation modal */}
      {modalTarget && (
        <div
          onClick={() => !actionBusy && setModalTarget(null)}
          className="memento-backdrop-scrim memento-fade-in fixed inset-0 z-[90] bg-black/55 flex items-center justify-center"
          style={{
            padding: "16px 16px calc(16px + var(--memento-tabbar-inset, 0px))",
          }}
        >
          <div
            ref={deleteDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="device-delete-modal-title"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 540, width: "100%" }}
          >
            <Glass className="memento-pop-in memento-popover-solid" padding={24} radius={20}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                <h3 id="device-delete-modal-title" style={{ margin: 0, fontSize: 17, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                  {t.devices.deleteModalTitle}
                </h3>
                <button
                  type="button"
                  onClick={() => !actionBusy && setModalTarget(null)}
                  disabled={actionBusy}
                  aria-label="Close"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                >
                  <Icon name="close" size={16} />
                </button>
              </div>

              <p style={{ fontSize: 13, color: "var(--aurora-fg3)", lineHeight: 1.6, marginBottom: 18 }}>
                {t.devices.deleteModalDesc
                  .replace("{name}", modalTarget.name)
                  .replace("{count}", String(modalTarget.document_count))}
              </p>

              <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 20 }}>
                {/* Option 1: Unbind & keep data (Recommended) */}
                <div
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--aurora-accent-soft)",
                    border: "1px solid var(--aurora-accent-border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 14, color: "var(--aurora-accent)" }}>
                      <Icon name="sparkles" size={16} />
                      <span>{t.devices.unbindKeepData}</span>
                    </div>
                  </div>
                  <p style={{ margin: 0, fontSize: 12, color: "var(--aurora-fg3)", lineHeight: 1.5 }}>
                    {t.devices.unbindKeepDataDesc}
                  </p>
                  <div style={{ alignSelf: "flex-end", marginTop: 4 }}>
                    <Btn
                      size="sm"
                      variant="primary"
                      onClick={() => handleUnbindKeepData(modalTarget)}
                      disabled={actionBusy}
                    >
                      {actionBusy ? "…" : t.devices.unbindKeepDataBtn}
                    </Btn>
                  </div>
                </div>

                {/* Option 2: Completely purge device & data */}
                <div
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--aurora-danger-soft)",
                    border: "1px solid color-mix(in srgb, var(--aurora-danger) 24%, transparent)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 14, color: "var(--aurora-danger)" }}>
                    <Icon name="trash" size={16} />
                    <span>{t.devices.purgeAllData}</span>
                  </div>
                  <p style={{ margin: 0, fontSize: 12, color: "var(--aurora-fg4)", lineHeight: 1.5 }}>
                    {t.devices.purgeAllDataDesc}
                  </p>
                  <div style={{ alignSelf: "flex-end", marginTop: 4 }}>
                    <Btn
                      size="sm"
                      variant="ghost"
                      style={{ color: "var(--aurora-danger)", borderColor: "color-mix(in srgb, var(--aurora-danger) 32%, transparent)" }}
                      onClick={() => handlePurgeAllData(modalTarget)}
                      disabled={actionBusy}
                    >
                      {actionBusy ? "…" : t.devices.purgeAllDataBtn}
                    </Btn>
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <Btn
                  size="sm"
                  variant="ghost"
                  onClick={() => !actionBusy && setModalTarget(null)}
                  disabled={actionBusy}
                >
                  {t.devices.cancel}
                </Btn>
              </div>
            </Glass>
          </div>
        </div>
      )}
    </div>
  );
}

/** Tools where the entry is in use (installed, or added for the resident profile); "off" and "absent" aren't shown */
const MCP_SHOWN = (r: string) => r === "unchanged" || r === "added" || r === "repaired" || r.startsWith("error");
const hasMcpStatus = (mcp: Device["mcp"]) => !!mcp && Object.values(mcp.results ?? {}).some(MCP_SHOWN);

function McpStatusLine({ results, t }: { results: Record<string, string>; t: ReturnType<typeof useI18n>["t"] }) {
  const shown = Object.entries(results).filter(([, r]) => MCP_SHOWN(r));
  const errors = shown.filter(([, r]) => r.startsWith("error"));
  const label = (r: string) => (r === "added" ? t.devices.mcpAdded : r === "repaired" ? t.devices.mcpRepaired : r === "unchanged" ? t.devices.mcpOk : t.devices.mcpError);
  return (
    <>
      <span>
        {t.devices.mcpTitle}
        {shown.map(([tool, r], i) => (
          <span key={tool} style={r.startsWith("error") ? { color: "var(--aurora-danger)" } : undefined}>
            {i > 0 && " · "}
            {MCP_TOOL_LABELS[tool] ?? tool} {label(r)}
          </span>
        ))}
      </span>
      {errors.map(([tool, r]) => (
        <span key={`${tool}-error`} style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--aurora-fg4)", overflowWrap: "anywhere" }}>
          {MCP_TOOL_LABELS[tool] ?? tool}: {r.replace(/^error:\s*/, "")}
        </span>
      ))}
    </>
  );
}

function BlueprintStatusLine({ bp, t }: { bp: NonNullable<Device["blueprint"]>; t: ReturnType<typeof useI18n>["t"] }) {
  if (!bp.enabled) return <span>{t.devices.blueprintOff}</span>;
  const failedTotal = bp.failed_total ?? bp.failed.length;
  if (!bp.runtime && !bp.python && failedTotal > 0) return <span style={{ color: "var(--aurora-danger)" }}>{t.devices.blueprintNoPython}</span>;
  return (
    <>
      <span>
        {fmt(t.devices.blueprintKept, { n: bp.ok + bp.no_hooks })}
        {bp.no_hooks > 0 && <> · {fmt(t.devices.blueprintNoHooks, { n: bp.no_hooks })}</>}
        {failedTotal > 0 && (
          <span style={{ color: "var(--aurora-danger)" }}>
            {" · "}
            {fmt(t.devices.blueprintFailed, { n: failedTotal })}
          </span>
        )}
      </span>
      {bp.failed.slice(0, 3).map((f, i) => (
        <span key={`${f.name}-${i}`} style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--aurora-fg4)", overflowWrap: "anywhere" }}>
          {f.name}: {blueprintReason(f.reason, t)}
        </span>
      ))}
    </>
  );
}
