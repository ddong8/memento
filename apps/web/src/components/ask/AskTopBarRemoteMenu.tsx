"use client";

import { useEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon, PlatformGlyph } from "@/components/aurora/Icon";
import { buildRemoteDesktopHref, getCurrentRelativeHref } from "@/lib/remote-desktop/navigation";
import type { RemoteDesktopPortalContextValue } from "@/lib/remote-desktop/portal-context";
import { readRecentRemoteDeviceIds, recordRecentRemoteDevice } from "@/lib/remote-desktop/preferences";

export interface AskTopBarRemoteDevice {
  id: string;
  name: string;
  device_id: string;
  online?: boolean;
}

export interface AskTopBarAnchorRect {
  bottom: number;
  right: number;
}

export interface AskTopBarRemoteMenuProps {
  devices: readonly AskTopBarRemoteDevice[];
  selectedDevice: string;
  onlineRemoteCount: number;
  remoteDesktopLabel: string;
  remoteDesktopAria: string;
  isZh: boolean;
  bgRemoteSession: RemoteDesktopPortalContextValue["session"];
  remotePortal: RemoteDesktopPortalContextValue | null;
  anchorRef: RefObject<HTMLDivElement | null>;
  initialAnchorRect: AskTopBarAnchorRect | null;
  onClose: () => void;
  onNavigate: (targetPath: string) => void;
}

function computeRemotePopoverPos(rect: AskTopBarAnchorRect | null): { top: number; left: number; width: number } | null {
  if (typeof window === "undefined") return null;
  const vw = window.innerWidth || 390;
  const margin = 12;
  const anchorTop = rect && rect.bottom > 0 ? Math.round(rect.bottom + 8) : 54;
  if (vw < 640) {
    const width = Math.min(380, Math.max(240, vw - margin * 2));
    const left = Math.max(margin, Math.round((vw - width) / 2));
    return { top: anchorTop, left, width };
  }
  const width = Math.min(300, Math.max(260, vw - margin * 2));
  const idealLeft = rect ? Math.round(rect.right - width) : vw - width - margin;
  const left = Math.max(margin, Math.min(vw - width - margin, idealLeft));
  return { top: anchorTop, left, width };
}

export default function AskTopBarRemoteMenu({
  devices,
  selectedDevice,
  onlineRemoteCount,
  remoteDesktopLabel,
  remoteDesktopAria,
  isZh,
  bgRemoteSession,
  remotePortal,
  anchorRef,
  initialAnchorRect,
  onClose,
  onNavigate,
}: AskTopBarRemoteMenuProps) {
  const [remotePopoverPos, setRemotePopoverPos] = useState<{ top: number; left: number; width: number } | null>(() =>
    computeRemotePopoverPos(initialAnchorRect),
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncPos = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      setRemotePopoverPos(computeRemotePopoverPos(rect ? { bottom: rect.bottom, right: rect.right } : null));
    };
    window.addEventListener("resize", syncPos);
    window.addEventListener("orientationchange", syncPos);
    return () => {
      window.removeEventListener("resize", syncPos);
      window.removeEventListener("orientationchange", syncPos);
    };
  }, [anchorRef]);

  const recentRemoteIds = useMemo(() => readRecentRemoteDeviceIds(), []);
  const recentRemoteRank = useMemo(() => {
    const map = new Map<string, number>();
    recentRemoteIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [recentRemoteIds]);

  const remoteDevices = useMemo(() => {
    const list = Array.isArray(devices) ? devices : [];
    return [...list].sort((a, b) => {
      const aId = a.device_id || a.id;
      const bId = b.device_id || b.id;
      const aSel = Boolean(selectedDevice && (a.device_id === selectedDevice || a.id === selectedDevice));
      const bSel = Boolean(selectedDevice && (b.device_id === selectedDevice || b.id === selectedDevice));
      if (aSel !== bSel) return aSel ? -1 : 1;
      const aOn = Boolean(a.online);
      const bOn = Boolean(b.online);
      if (aOn !== bOn) return aOn ? -1 : 1;
      const aRank = recentRemoteRank.get(aId) ?? Number.MAX_SAFE_INTEGER;
      const bRank = recentRemoteRank.get(bId) ?? Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) return aRank - bRank;
      return (a.name || aId).localeCompare(b.name || bId);
    });
  }, [devices, recentRemoteRank, selectedDevice]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[75] bg-black/15 sm:bg-transparent"
        onClick={onClose}
      />
      <div
        role="menu"
        data-testid="ask-remote-desktop-popover"
        aria-label={remoteDesktopAria}
        className="memento-popover-solid memento-pop-in fixed z-[80] py-1.5 rounded-2xl border border-[var(--aurora-border-strong)] flex flex-col gap-0.5 shadow-xl"
        style={
          remotePopoverPos
            ? {
                top: `${remotePopoverPos.top}px`,
                left: `${remotePopoverPos.left}px`,
                width: `${remotePopoverPos.width}px`,
                maxWidth: "calc(100vw - 24px)",
              }
            : {
                top: "calc(env(safe-area-inset-top, 0px) + 52px)",
                left: "12px",
                right: "12px",
                maxWidth: "380px",
                margin: "0 auto",
              }
        }
      >
        <div className="px-3.5 py-2 flex items-center justify-between gap-2 border-b border-[var(--aurora-border)]">
          <span className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">
            {remoteDesktopLabel}
          </span>
          <span className="text-[11px] text-[var(--aurora-fg3)] tabular-nums">
            {isZh
              ? `${onlineRemoteCount} 台在线`
              : `${onlineRemoteCount} online`}
          </span>
        </div>

        {bgRemoteSession && remotePortal && (
          <div
            data-testid="ask-rd-resume-active"
            className="mx-2 mt-1.5 mb-0.5 p-2.5 rounded-xl flex items-center justify-between gap-2"
            style={{
              background: "var(--aurora-success-soft)",
              border: "1px solid rgba(48, 209, 88, 0.30)",
            }}
          >
            <button
              type="button"
              role="menuitem"
              data-testid="ask-rd-resume-btn"
              onClick={() => {
                onClose();
                remotePortal.restoreFullscreen();
              }}
              className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
            >
              <span
                aria-hidden="true"
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: "var(--aurora-success)" }}
              />
              <span className="min-w-0 flex-1">
                <span
                  className="block text-[11px] font-semibold"
                  style={{ color: "var(--aurora-success)" }}
                >
                  {isZh ? "后台运行中 · 点击恢复" : "Running in Background · Restore"}
                </span>
                <span className="block text-[12.5px] font-semibold truncate text-[var(--aurora-fg1)]">
                  {bgRemoteSession.deviceName || bgRemoteSession.deviceId}
                </span>
              </span>
            </button>
            <button
              type="button"
              data-testid="ask-rd-close-bg-btn"
              aria-label={isZh ? "断开后台远程会话" : "Disconnect background session"}
              onClick={() => {
                onClose();
                remotePortal.closeSession({ navigateBack: false });
              }}
              className="inline-flex items-center justify-center w-7 h-7 rounded-lg shrink-0 hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer"
              style={{ color: "var(--aurora-danger)" }}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}

        {remoteDevices.length === 0 ? (
          <div className="px-3.5 py-4 text-[12.5px] text-[var(--aurora-fg3)] text-center">
            {isZh ? "暂未发现设备" : "No devices found yet"}
          </div>
        ) : (
          <div className="max-h-[min(56dvh,320px)] overflow-y-auto py-1 flex flex-col gap-0.5">
            {remoteDevices.map((dev) => {
              const targetId = dev.device_id || dev.id;
              const devName = dev.name || targetId;
              const isCurrent = Boolean(
                selectedDevice && (dev.device_id === selectedDevice || dev.id === selectedDevice),
              );
              const isRecent = recentRemoteRank.has(targetId);
              const isOnline = Boolean(dev.online);
              const href = buildRemoteDesktopHref(targetId, {
                name: devName,
                from: getCurrentRelativeHref() || "/ask",
              });
              return (
                <button
                  key={dev.id || targetId}
                  type="button"
                  role="menuitem"
                  data-testid={`ask-rd-device-${targetId}`}
                  disabled={!isOnline}
                  onClick={() => {
                    recordRecentRemoteDevice(targetId);
                    onClose();
                    onNavigate(href);
                  }}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left text-[13px] hover:bg-[var(--aurora-chip)] active:bg-[var(--aurora-chip)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  style={{ color: "var(--aurora-fg1)" }}
                >
                  <span className="flex items-center gap-2.5 min-w-0 flex-1">
                    <PlatformGlyph name={devName} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium truncate">{devName}</span>
                      {isCurrent ? (
                        <span className="block text-[10.5px]" style={{ color: "var(--aurora-accent)" }}>
                          {isZh ? "当前会话设备" : "Current device"}
                        </span>
                      ) : isRecent ? (
                        <span className="block text-[10.5px]" style={{ color: "var(--aurora-fg3)" }}>
                          {isZh ? "最近远程" : "Recent"}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  <span
                    className="inline-flex items-center gap-1 shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full"
                    style={{
                      background: isOnline ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                      color: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="w-1.5 h-1.5 rounded-full"
                      style={{
                        background: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                      }}
                    />
                    <span>{isOnline ? (isZh ? "连接" : "Connect") : (isZh ? "离线" : "Offline")}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="mt-0.5 pt-1 border-t border-[var(--aurora-border)] px-2 pb-0.5">
          <button
            type="button"
            role="menuitem"
            data-testid="ask-rd-manage-all"
            onClick={() => {
              onClose();
              onNavigate("/devices");
            }}
            className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
          >
            <span>{isZh ? "管理全部设备" : "Manage All Devices"}</span>
            <Icon name="arrow_right" size={13} />
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
}
