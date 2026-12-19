"use client";

// The phone pairing QR in its own window. It used to sit inside 切换服务器 → 单机模式 → 连接手机 App, three
// clicks deep, so people on the phone's "电脑直连" screen could not find a code to scan (the user,
// 2026-12-03: "单机版，手机登录时没有二维码可扫"). Opened from the user menu, the Mac menu bar / tray and
// the event below.
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { MobileConnectPanel } from "@/components/server/MobileConnectPanel";
import { desktop } from "@/lib/desktop";
import { openServerSwitchModal } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const OPEN_MOBILE_CONNECT_EVENT = "memento:open-mobile-connect";

export function openMobileConnect() {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(OPEN_MOBILE_CONNECT_EVENT));
}

/** Whether this window is the desktop app running on its own built-in server (the QR only works there). */
export function useStandaloneMobileConnect(enabled = true): boolean {
  const [standalone, setStandalone] = useState(false);
  useEffect(() => {
    const bridge = desktop()?.mobileConnect;
    if (!enabled || !bridge) return;
    let alive = true;
    bridge
      .status()
      .then((st) => alive && setStandalone(!!st?.isStandalone))
      .catch((err) => { logWebDiagIfUnexpected("MobileConnectModal:useStandaloneMobileConnect", err); });
    return () => {
      alive = false;
    };
  }, [enabled]);
  return standalone;
}

export default function MobileConnectModal({ initialOpen = false }: { initialOpen?: boolean } = {}) {
  const [open, setOpen] = useState(initialOpen);
  const [standalone, setStandalone] = useState<boolean | null>(() => (initialOpen ? (desktop()?.mobileConnect ? null : false) : null));
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const onOpen = () => {
      setStandalone(desktop()?.mobileConnect ? null : false);
      setOpen(true);
    };
    window.addEventListener(OPEN_MOBILE_CONNECT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_MOBILE_CONNECT_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  useEffect(() => {
    const bridge = desktop()?.mobileConnect;
    if (!open || !bridge) return;
    let alive = true;
    bridge
      .status()
      .then((st) => alive && setStandalone(!!st?.isStandalone))
      .catch(() => alive && setStandalone(false));
    return () => {
      alive = false;
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      data-testid="mobile-connect-modal"
      data-no-drag=""
      className="app-region-no-drag fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={close}
      style={{
        background: "rgba(10, 8, 24, 0.55)",
        backdropFilter: "blur(10px)",
        WebkitBackdropFilter: "blur(10px)",
        paddingBottom: "var(--memento-tabbar-inset, 0px)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="连接手机 App"
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-[520px] overflow-y-auto rounded-t-2xl sm:rounded-2xl"
        style={{
          maxHeight: "calc(100dvh - 16px - var(--memento-tabbar-inset, 0px))",
          paddingBottom: "env(safe-area-inset-bottom, 0px)",
          background: "var(--aurora-surface-solid)",
        }}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-1">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>
        {standalone === null ? (
          <div style={card}>
            <span style={{ fontSize: 12.5, color: "var(--aurora-fg3)" }}>正在检查本机服务…</span>
          </div>
        ) : standalone ? (
          <MobileConnectPanel onClose={close} />
        ) : (
          <div style={{ ...card, alignItems: "stretch", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                <Icon name="smartphone" size={16} />
                连接手机 App
              </span>
              <button
                type="button"
                onClick={close}
                aria-label="关闭"
                className="flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                style={{ background: "transparent", border: 0 }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--aurora-fg2)", lineHeight: 1.65 }}>
              扫码直连只在单机模式下需要：数据在这台电脑上，手机要先和它配对。你现在连的是服务器，手机 App 用同一个账号登录（微信或密码）就能看到同样的内容。
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => {
                  close();
                  openServerSwitchModal();
                }}
                style={{ padding: "6px 14px", borderRadius: 9, fontSize: 12.5, fontWeight: 600, cursor: "pointer", border: "1px solid var(--aurora-border)", background: "transparent", color: "var(--aurora-fg2)" }}
              >
                切换运行模式
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

const card: React.CSSProperties = {
  padding: 16,
  borderRadius: 16,
  background: "var(--aurora-surface-solid)",
  border: "1px solid var(--aurora-border)",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
};
