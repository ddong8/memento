"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/lib/i18n";
import { desktop } from "@/lib/desktop";
import {
  DEFAULT_LOCAL_SERVER,
  DEFAULT_OFFICIAL_SERVER,
  clearServerHistory,
  consumePendingServerSwitchModal,
  getApiBase,
  getCustomServerUrl,
  getServerHistory,
  removeServerFromHistory,
  setCustomServerUrl,
  setServerSwitchingInProgress,
  testServerConnection,
  type ServerHistoryItem,
} from "@/lib/server-endpoint";
import { resetUserSessionState } from "@/lib/auth-context";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { Btn, Chip, GhostInput, Glass } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { LocalServerCard } from "@/components/server/LocalServerCard";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface ServerSwitchModalProps {
  open?: boolean;
  onClose?: () => void;
  initialOpen?: boolean;
}

interface LatencyState {
  loading: boolean;
  ok?: boolean;
  ms?: number;
  error?: string;
}

export function ServerSwitchModal({ open: externalOpen, onClose: externalClose, initialOpen = false }: ServerSwitchModalProps) {
  const { t } = useI18n();
  const s = t.serverSwitch;
  const isDesktop = Boolean(desktop());
  const isMobileApp =
    typeof window !== "undefined" &&
    (Boolean(window.ReactNativeWebView) || /MementoMobile/i.test(navigator.userAgent || ""));

  const [internalOpen, setInternalOpen] = useState(initialOpen);
  const isOpen = externalOpen !== undefined ? externalOpen : internalOpen;
  const dialogRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(isOpen);
  useDialogFocusTrap(dialogRef, isOpen);

  const [currentServer, setCurrentServer] = useState<string>(DEFAULT_OFFICIAL_SERVER);
  const [customInput, setCustomInput] = useState("");
  const [customLabel] = useState("");
  const [resetAuth, setResetAuth] = useState(true);
  const [history, setHistory] = useState<ServerHistoryItem[]>([]);
  const [latencies, setLatencies] = useState<Record<string, LatencyState>>({});
  const [switching, setSwitching] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; tone: "success" | "error" } | null>(null);
  const [locked, setLocked] = useState(false);

  const close = useCallback(() => {
    if (externalClose) externalClose();
    else setInternalOpen(false);
    setStatusMsg(null);
  }, [externalClose]);

  // Listen to the global open event (mode switch). The phone QR has its own window: MobileConnectModal.
  useEffect(() => {
    const onOpenEvent = () => {
      consumePendingServerSwitchModal();
      setInternalOpen(true);
    };
    window.addEventListener("memento:open-server-switch", onOpenEvent);
    queueMicrotask(() => {
      if (consumePendingServerSwitchModal()) setInternalOpen(true);
    });
    return () => window.removeEventListener("memento:open-server-switch", onOpenEvent);
  }, []);

  // Keyboard shortcut ESC to close
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, close]);

  // Load current server & history on open
  useEffect(() => {
    if (!isOpen) return;
    setStatusMsg(null);
    setHistory(getServerHistory());

    const init = async () => {
      const d = desktop();
      if (d?.server?.get) {
        try {
          const info = await d.server.get();
          setLocked(!!info.locked);
          if (info.current) {
            setCurrentServer(info.current.replace(/\/+$/, ""));
            return;
          }
        } catch (err) { logWebDiagIfUnexpected("ServerSwitchModal:init", err); }
      }
      const custom = getCustomServerUrl();
      if (custom) {
        setCurrentServer(custom.replace(/\/+$/, ""));
      } else {
        setCurrentServer(getApiBase().replace(/\/+$/, ""));
      }
    };

    void init();
  }, [isOpen]);

  // Ping a specific server URL
  const ping = useCallback(async (url: string) => {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return;
    setLatencies((prev) => ({ ...prev, [clean]: { loading: true } }));
    try {
      const res = await testServerConnection(clean);
      setLatencies((prev) => ({
        ...prev,
        [clean]: {
          loading: false,
          ok: res.ok,
          ms: res.latencyMs,
          error: res.error,
        },
      }));
    } catch (err: unknown) {
      setLatencies((prev) => ({
        ...prev,
        [clean]: {
          loading: false,
          ok: false,
          error: err instanceof Error ? err.message : "连接失败",
        },
      }));
    }
  }, []);

  // Ping current server on mount
  useEffect(() => {
    if (isOpen && currentServer) {
      void ping(currentServer);
    }
  }, [isOpen, currentServer, ping]);

  // Switch server handler
  const handleSwitch = async (targetUrl: string, _label?: string) => {
    let clean = targetUrl.trim().replace(/\/+$/, "");
    if (!clean) return;

    if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
      clean = `https://${clean}`;
    }

    setSwitching(true);
    setStatusMsg(null);

    try {
      const d = desktop();
      if (d?.server?.set) {
        // Electron Desktop flow: suppress stale 401 -> /auth/login redirects while main detaches the window
        setServerSwitchingInProgress(true);
        const res = await d.server.set({ url: clean, resetAuth });
        if (!res.ok) {
          setServerSwitchingInProgress(false);
          setStatusMsg({ text: res.error || s.connectFailed, tone: "error" });
          setSwitching(false);
          return;
        }
        setStatusMsg({ text: s.connectSuccess, tone: "success" });
        return;
      }

      // Inside the mobile app: the app asks the user to confirm and reloads on the new server itself.
      const rn = typeof window !== "undefined" ? window.ReactNativeWebView : undefined;
      if (rn?.postMessage) {
        rn.postMessage(JSON.stringify({ type: "server:switch", server: clean, resetAuth }));
        setSwitching(false);
        return;
      }

      // Web flow: suppress stale in-flight 401 -> /auth/login redirects before clearing credentials & switching
      setServerSwitchingInProgress(true);
      setCustomServerUrl(clean);
      if (resetAuth) {
        try {
          localStorage.removeItem("dr_token");
        } catch (err) { logWebDiagIfUnexpected("ServerSwitchModal:handleSwitch", err); }
      }
      resetUserSessionState();

      setStatusMsg({ text: s.connectSuccess, tone: "success" });

      setTimeout(() => {
        try {
          const targetOrigin = new URL(clean).origin;
          if (typeof window !== "undefined" && window.location.origin !== targetOrigin) {
            window.location.href = clean;
            return;
          }
        } catch (err) { logWebDiagIfUnexpected("ServerSwitchModal:handleSwitch:L207", err); }
        window.location.reload();
      }, 500);
    } catch (err: unknown) {
      setServerSwitchingInProgress(false);
      setSwitching(false);
      setStatusMsg({
        text: err instanceof Error ? err.message : s.connectFailed,
        tone: "error",
      });
    }
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customInput.trim()) return;
    void handleSwitch(customInput, customLabel);
  };

  const handleDeleteHistory = (url: string) => {
    removeServerFromHistory(url);
    setHistory(getServerHistory());
  };

  const handleClearHistory = () => {
    clearServerHistory();
    setHistory([]);
  };

  if (!isOpen || typeof document === "undefined") return null;

  const currentLatency = latencies[currentServer];
  const isStandaloneLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(currentServer);

  return createPortal(
    <div
      data-testid="server-switch-modal"
      data-no-drag=""
      className="app-region-no-drag memento-backdrop-scrim memento-fade-in"
      onClick={close}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(0, 0, 0, 0.58)",
        display: "flex",
        paddingBottom: "var(--memento-tabbar-inset, 0px)",
      }}
    >
      <div className="flex flex-1 items-end sm:items-center justify-center p-0 sm:p-4">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={s.title}
          onClick={(e) => e.stopPropagation()}
          className="w-full sm:max-w-[540px] flex flex-col"
          style={{ maxHeight: "min(90dvh, calc(100dvh - 16px - var(--memento-tabbar-inset, 0px)))" }}
        >
        <Glass
          padding="clamp(16px, 3.5vw, 26px)"
          radius={22}
          className="memento-popover-solid memento-pop-in rounded-t-2xl rounded-b-none sm:rounded-[22px]"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 18,
            overflowY: "auto",
            background: "var(--aurora-surface-solid)",
            border: "1px solid var(--aurora-border-strong)",
            paddingBottom: "max(20px, env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div className="sm:hidden flex justify-center -mt-1.5 -mb-2">
            <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
          </div>
          {/* Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 12,
                  background: "var(--aurora-send-bg)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  boxShadow: "var(--aurora-btn-shadow)",
                  color: "var(--aurora-send-fg)",
                  flexShrink: 0,
                }}
              >
                <Icon name="server" size={19} />
              </div>
              <div className="min-w-0">
                <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.02em" }}>
                  {s.title}
                </h3>
                <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--aurora-fg3)" }}>
                  {s.subtitle}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={close}
              aria-label="关闭"
              className="memento-touch-target flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
              style={{ background: "transparent", border: 0 }}
            >
              <Icon name="close" size={18} />
            </button>
          </div>

          {locked && (
            <div
              data-testid="server-locked"
              style={{ padding: "10px 14px", borderRadius: 12, fontSize: 12.5, lineHeight: 1.6,
                       background: "var(--aurora-chip)", color: "var(--aurora-fg2)", border: "1px solid var(--aurora-border)" }}
            >
              这台电脑的管理员已指定使用 {currentServer}，不能切换到其他服务器。
            </div>
          )}

          {/* Status feedback message */}
          {statusMsg && (
            <div
              style={{
                padding: "8px 14px",
                borderRadius: 10,
                fontSize: 12.5,
                fontWeight: 500,
                background: statusMsg.tone === "success" ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
                color: statusMsg.tone === "success" ? "var(--aurora-success)" : "var(--aurora-danger)",
                border: `1px solid ${statusMsg.tone === "success" ? "color-mix(in srgb, var(--aurora-success) 30%, transparent)" : "color-mix(in srgb, var(--aurora-danger) 30%, transparent)"}`,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Icon name={statusMsg.tone === "success" ? "check" : "close"} size={14} />
              <span>{statusMsg.text}</span>
            </div>
          )}

          {/* Current Active Server Card */}
          <div
            style={{
              padding: "14px 16px",
              borderRadius: 14,
              background: "var(--aurora-surface-mute)",
              border: "1px solid var(--aurora-border)",
              boxShadow: "0 2px 10px rgba(0,0,0,0.04)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6, gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 9999,
                    background: currentLatency?.ok ? "var(--aurora-success)" : currentLatency?.error ? "var(--aurora-danger)" : "var(--aurora-warn)",
                    boxShadow: currentLatency?.ok ? "0 0 8px color-mix(in srgb, var(--aurora-success) 60%, transparent)" : "none",
                  }}
                />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg3)", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                  {s.currentServer}
                </span>
              </div>
              <Chip tone="accent">
                {isDesktop ? (isStandaloneLocal ? "单机模式（本机）" : "服务端模式 (Electron)") : isMobileApp ? "移动端 App" : "网页模式 (Web)"}
              </Chip>
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 4 }}>
              <span
                style={{
                  fontSize: 14,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  fontFamily: "var(--font-mono)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {currentServer}
              </span>

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                {currentLatency && (
                  <span
                    style={{
                      fontSize: 11.5,
                      fontFamily: "var(--font-mono)",
                      color: currentLatency.ok ? "var(--aurora-success)" : "var(--aurora-danger)",
                    }}
                  >
                    {currentLatency.loading
                      ? s.pinging
                      : currentLatency.ok
                      ? `${currentLatency.ms}ms`
                      : currentLatency.error || s.connectFailed}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => ping(currentServer)}
                  disabled={currentLatency?.loading}
                  style={{
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    borderRadius: 6,
                    padding: "3px 8px",
                    fontSize: 11,
                    color: "var(--aurora-fg2)",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon name="refresh" size={11} />
                  <span>{s.ping}</span>
                </button>
              </div>
            </div>
          </div>

          {/* 单机模式 (desktop only) */}
          {!locked && <LocalServerCard currentServer={currentServer} />}

          {/* Preset Servers */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg3)", marginBottom: 8, letterSpacing: "0.02em" }}>
              {isDesktop ? "切换到服务端模式" : "快捷预设"}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {/* Official Cloud */}
              <div
                data-testid="preset-official-cloud"
                onClick={() => handleSwitch(DEFAULT_OFFICIAL_SERVER)}
                style={{
                  padding: "12px 14px",
                  borderRadius: 14,
                  background: currentServer === DEFAULT_OFFICIAL_SERVER ? "var(--aurora-accent-soft)" : "var(--aurora-surface-mute)",
                  border: `1px solid ${currentServer === DEFAULT_OFFICIAL_SERVER ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                  cursor: switching ? "not-allowed" : "pointer",
                  transition: "background-color .15s, border-color .15s",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                      {s.officialCloud}
                    </span>
                    {currentServer === DEFAULT_OFFICIAL_SERVER && (
                      <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 4, background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)", fontWeight: 600 }}>
                        {s.currentActive}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 3, fontFamily: "var(--font-mono)" }}>
                    {DEFAULT_OFFICIAL_SERVER}
                  </div>
                </div>
                <div style={{ fontSize: 11, color: "var(--aurora-fg3)", marginTop: 8 }}>
                  {s.officialCloudDesc}
                </div>
              </div>

              {/* Local Dev */}
              <div
                onClick={() => handleSwitch(DEFAULT_LOCAL_SERVER)}
                style={{
                  padding: "12px 14px",
                  borderRadius: 14,
                  background: currentServer === DEFAULT_LOCAL_SERVER ? "var(--aurora-accent-soft)" : "var(--aurora-surface-mute)",
                  border: `1px solid ${currentServer === DEFAULT_LOCAL_SERVER ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                  cursor: switching ? "not-allowed" : "pointer",
                  transition: "background-color .15s, border-color .15s",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                      {s.localDev}
                    </span>
                    {currentServer === DEFAULT_LOCAL_SERVER && (
                      <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 4, background: "var(--aurora-send-bg)", color: "var(--aurora-send-fg)", fontWeight: 600 }}>
                        {s.currentActive}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 3, fontFamily: "var(--font-mono)" }}>
                    {DEFAULT_LOCAL_SERVER}
                  </div>
                </div>
                <div style={{ fontSize: 11, color: "var(--aurora-fg3)", marginTop: 8 }}>
                  {s.localDevDesc}
                </div>
              </div>
            </div>
          </div>

          {/* Custom Server Input */}
          <form onSubmit={handleCustomSubmit} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg3)", letterSpacing: "0.02em" }}>
              {s.customServer}
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="flex-1 min-w-0">
                <GhostInput
                  icon="server"
                  type="text"
                  placeholder={s.serverUrlPlaceholder}
                  value={customInput}
                  onChange={(e) => setCustomInput(e.target.value)}
                  style={{ fontSize: 13, width: "100%" }}
                />
              </div>
              <div className="flex gap-2 shrink-0">
                <Btn
                  type="button"
                  variant="glass"
                  size="md"
                  className="flex-1 sm:flex-none justify-center"
                  disabled={!customInput.trim() || latencies[customInput.trim()]?.loading}
                  onClick={() => ping(customInput)}
                  icon="refresh"
                >
                  {latencies[customInput.trim()]?.loading ? s.pinging : s.ping}
                </Btn>
                <Btn
                  type="submit"
                  variant="primary"
                  size="md"
                  className="flex-1 sm:flex-none justify-center"
                  disabled={!customInput.trim() || switching}
                  iconRight="arrow_right"
                >
                  {switching ? s.switching : s.switchToThis}
                </Btn>
              </div>
            </div>

            {/* Custom input test result */}
            {customInput.trim() && latencies[customInput.trim()] && (
              <div style={{ fontSize: 11.5, padding: "4px 8px", borderRadius: 6, display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 9999,
                    background: latencies[customInput.trim()].ok ? "var(--aurora-success)" : "var(--aurora-danger)",
                  }}
                />
                <span style={{ color: latencies[customInput.trim()].ok ? "var(--aurora-success)" : "var(--aurora-danger)" }}>
                  {latencies[customInput.trim()].ok
                    ? `连通正常 · 延迟 ${latencies[customInput.trim()].ms}ms`
                    : `连通异常: ${latencies[customInput.trim()].error || s.connectFailed}`}
                </span>
              </div>
            )}
          </form>

          {/* History List */}
          {history.length > 0 && (
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg3)", letterSpacing: "0.02em" }}>
                  {s.history}
                </span>
                <button
                  type="button"
                  onClick={handleClearHistory}
                  style={{
                    background: "none",
                    border: "none",
                    color: "var(--aurora-fg4)",
                    fontSize: 11,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  {s.clearHistory}
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 150, overflowY: "auto" }}>
                {history.map((item) => (
                  <div
                    key={item.url}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "8px 12px",
                      borderRadius: 10,
                      background: "var(--aurora-surface-mute)",
                      border: "1px solid var(--aurora-border)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1, marginRight: 10 }}>
                      <div
                        style={{
                          fontSize: 12.5,
                          fontWeight: 500,
                          color: "var(--aurora-fg1)",
                          fontFamily: "var(--font-mono)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.url}
                      </div>
                      {item.label && (
                        <div style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>{item.label}</div>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <Btn
                        variant="glass"
                        size="sm"
                        disabled={switching || currentServer === item.url}
                        onClick={() => handleSwitch(item.url, item.label)}
                      >
                        {currentServer === item.url ? s.currentActive : s.switchToThis}
                      </Btn>
                      <button
                        type="button"
                        onClick={() => handleDeleteHistory(item.url)}
                        aria-label={s.remove}
                        className="memento-touch-target"
                        style={{
                          background: "none",
                          border: "none",
                          color: "var(--aurora-fg4)",
                          cursor: "pointer",
                          padding: 4,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: 6,
                        }}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Reset Auth Option */}
          <div style={{ paddingTop: 8, borderTop: "1px solid var(--aurora-border)" }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                color: "var(--aurora-fg3)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={resetAuth}
                onChange={(e) => setResetAuth(e.target.checked)}
                style={{ cursor: "pointer", accentColor: "var(--aurora-send-bg)" }}
              />
              <span>{s.clearAuth}</span>
            </label>
          </div>
        </Glass>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default ServerSwitchModal;
