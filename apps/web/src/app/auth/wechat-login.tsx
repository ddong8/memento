"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { WechatTicketPayload } from "@memento/core";
import { authApi } from "@/lib/api/auth";
import { useAuth } from "@/lib/auth-context";
import { useI18n } from "@/lib/i18n";
import { logWebDiag } from "@/lib/diag-log";
import { setStoredRefreshToken } from "@/lib/server-endpoint";
import { Btn } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";

const noopSubscribe = () => () => {};
const getClientUa = () => (typeof window !== "undefined" ? window.navigator.userAgent.toLowerCase() : "");
const getServerUa = () => "";
export const WECHAT_POLL_INTERVAL_MS = 2_000;
export const WECHAT_POLL_RATE_LIMIT_BACKOFF_MS = 10_000;

/** WeChat logo mark SVG */
export function WechatMark({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M8.5 2C4.36 2 1 4.91 1 8.5c0 2.03 1.05 3.86 2.69 5.09-.13.56-.63 1.95-.69 2.15-.08.26.1.25.21.18.9-.55 2.1-1.32 2.65-1.68.85.25 1.76.38 2.64.38.16 0 .32 0 .48-.01-.29-.75-.48-1.57-.48-2.43 0-3.69 3.58-6.68 8-6.68.27 0 .54.01.81.04C16.32 4.3 12.72 2 8.5 2zm-2.25 4.5c.69 0 1.25.56 1.25 1.25S6.94 9 6.25 9 5 8.44 5 7.75 5.56 6.5 6.25 6.5zm5 0c.69 0 1.25.56 1.25 1.25S11.94 9 11.25 9 10 8.44 10 7.75s.56-1.25 1.25-1.25zM16 9.5c-3.59 0-6.5 2.46-6.5 5.5s2.91 5.5 6.5 5.5c.74 0 1.45-.11 2.11-.31.45.31 1.45.94 2.18 1.39.09.05.24.06.17-.15-.05-.16-.46-1.3-.56-1.76 1.36-1.02 2.1-2.45 2.1-4.17 0-3.04-2.91-5.5-6.5-5.5zm-2 3.5c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm4 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1z" />
    </svg>
  );
}

export function WechatLoginSection({
  onAuthenticated,
}: {
  /** Optional in-place completion callback (e.g. admin session elevation) instead of full-page navigation. */
  onAuthenticated?: () => void;
} = {}) {
  const [ticket, setTicket] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [status, setStatus] = useState<"pending" | "success" | "expired" | "error">("pending");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [countdown, setCountdown] = useState<number>(300);
  const [copied, setCopied] = useState<boolean>(false);
  const ua = useSyncExternalStore(noopSubscribe, getClientUa, getServerUa);
  const isMobile = /iphone|ipad|ipod|android/i.test(ua);
  const isWeChat = /micromessenger/i.test(ua);
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);
  const countdownTimerRef = useRef<NodeJS.Timeout | null>(null);
  const fetchingRef = useRef<boolean>(false);
  const completedRef = useRef<boolean>(false);
  const pollInFlightRef = useRef<boolean>(false);
  const pollBackoffUntilRef = useRef<number>(0);
  const challengeRef = useRef<string>("");
  const { setAccessToken } = useAuth();
  const { locale } = useI18n();
  const zh = locale === "zh-CN";

  const applyTicket = useCallback((res: WechatTicketPayload) => {
    challengeRef.current = res.challenge ?? res.nonce ?? "";
    setTicket(res.ticket);
    setCountdown(res.expires_in > 0 ? Math.round(res.expires_in) : 300);
  }, []);

  // Fetch a new ticket on user refresh click
  const fetchNewTicket = useCallback(async () => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      setLoading(true);
      setErrorMsg("");
      setStatus("pending");
      setCountdown(300);
      challengeRef.current = "";
      completedRef.current = false;
      pollBackoffUntilRef.current = 0;
      const res = await authApi.getWechatTicket();
      applyTicket(res);
    } catch {
      setErrorMsg(zh ? "获取登录口令失败，请点击刷新" : "Failed to get sign-in code. Click refresh.");
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
  }, [applyTicket, zh]);

  // Initial mount ticket fetch: state updates occur only inside async callbacks
  useEffect(() => {
    let cancelled = false;
    fetchingRef.current = true;
    completedRef.current = false;
    authApi
      .getWechatTicket()
      .then((res) => {
        if (cancelled) return;
        applyTicket(res);
      })
      .catch(() => {
        if (cancelled) return;
        setErrorMsg(zh ? "获取登录口令失败，请点击刷新" : "Failed to get sign-in code. Click refresh.");
      })
      .finally(() => {
        fetchingRef.current = false;
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      fetchingRef.current = false;
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    };
  }, [applyTicket, zh]);

  // Countdown timer
  useEffect(() => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (status !== "pending") return;

    countdownTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          setStatus("expired");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    };
  }, [ticket, status]);

  const handleSuccess = useCallback((accessToken: string, refreshToken?: string | null) => {
    if (completedRef.current) return;
    completedRef.current = true;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setStatus("success");

    // Synchronously persist token & refresh token so browser and AuthProvider pick them up immediately
    try {
      localStorage.setItem("dr_token", accessToken);
      if (refreshToken) {
        setStoredRefreshToken(refreshToken);
      }
    } catch (err) {
      logWebDiag("auth.wechat_persist_token_failed", err);
    }

    if (onAuthenticated) {
      void setAccessToken(accessToken, refreshToken)
        .then(() => {
          onAuthenticated();
        })
        .catch((err) => {
          logWebDiag("auth.wechat_set_access_token_failed", err);
        });
      return;
    }

    // Notify desktop client if running inside desktop iframe
    void setAccessToken(accessToken, refreshToken).catch((err) => {
      logWebDiag("auth.wechat_set_access_token_failed", err);
    });

    let next: string | null = null;
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      next = params.get("next");
    }
    const dest = next && next.startsWith("/") && !/^\/[/\\]/.test(next) ? next : "/ask";

    // Brief delay for the user to see the green checkmark before navigation
    setTimeout(() => {
      window.location.replace(dest);
    }, 300);
  }, [setAccessToken, onAuthenticated]);

  const checkPoll = useCallback(async () => {
    if (!ticket || status !== "pending" || completedRef.current || pollInFlightRef.current) return;
    if (Date.now() < pollBackoffUntilRef.current) return;
    pollInFlightRef.current = true;
    try {
      const res = await authApi.pollWechatTicket(ticket, challengeRef.current);
      pollBackoffUntilRef.current = 0;
      if (res.status === "success" && res.access_token) {
        handleSuccess(res.access_token, res.refresh_token);
      } else if (res.status === "expired" || res.status === "not_found") {
        setStatus("expired");
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      } else if (res.status === "account_disabled") {
        setStatus("error");
        setErrorMsg(res.detail || (zh ? "账号已被停用" : "This account has been disabled"));
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      } else if (res.status === "registration_closed") {
        setStatus("error");
        setErrorMsg(res.detail || (zh ? "系统暂未开放注册" : "Registration is currently closed"));
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      } else if (res.status === "sso_required") {
        setStatus("error");
        setErrorMsg(res.detail || (zh ? "请使用企业单点登录" : "Please sign in with enterprise SSO"));
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      }
    } catch (err) {
      if (err instanceof Error && /\b429\b/.test(err.message)) {
        pollBackoffUntilRef.current = Date.now() + WECHAT_POLL_RATE_LIMIT_BACKOFF_MS;
      }
      logWebDiag("auth.wechat_poll_failed", err);
    } finally {
      pollInFlightRef.current = false;
    }
  }, [ticket, status, handleSuccess, zh]);

  // Polling ticket status every 2000ms (with immediate check on focus/visibility return)
  useEffect(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (!ticket || status !== "pending") return;

    pollTimerRef.current = setInterval(checkPoll, WECHAT_POLL_INTERVAL_MS);

    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, [ticket, status, checkPoll]);

  // Instant poll when user returns to window/tab
  useEffect(() => {
    const handleActive = () => {
      if (document.visibilityState === "visible") {
        void checkPoll();
      }
    };
    window.addEventListener("focus", handleActive);
    document.addEventListener("visibilitychange", handleActive);
    return () => {
      window.removeEventListener("focus", handleActive);
      document.removeEventListener("visibilitychange", handleActive);
    };
  }, [checkPoll]);

  const legacyCopy = (text: string) => {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "absolute";
      el.style.left = "-9999px";
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
    } catch (err) {
      logWebDiag("auth.wechat_legacy_copy_failed", err);
    }
  };

  const copyCode = () => {
    if (!ticket) return;
    try {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(ticket).catch(() => legacyCopy(ticket));
      } else {
        legacyCopy(ticket);
      }
    } catch {
      legacyCopy(ticket);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleOpenWeChat = () => {
    if (!ticket) return;
    try {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(ticket).catch(() => legacyCopy(ticket));
      } else {
        legacyCopy(ticket);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      legacyCopy(ticket);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }

    if (isMobile && !isWeChat) {
      window.location.href = "weixin://";
    }
  };

  const minutes = Math.floor(countdown / 60);
  const seconds = countdown % 60;
  const timeFormatted = `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
      {/* QR Code Container — softened framed surround so bright QR blends cleanly in dark mode */}
      <div
        style={{
          padding: 6,
          borderRadius: 18,
          background: "var(--aurora-surface-mute)",
          border: "1px solid var(--aurora-border-strong)",
          boxShadow: "var(--aurora-card-shadow)",
        }}
      >
        <div
          className="bg-white dark:bg-[#F5F5F5]"
          style={{
            position: "relative",
            width: 172,
            height: 172,
            borderRadius: 12,
            padding: 8,
            border: "1px solid var(--aurora-border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
          }}
        >
          <img
            src="/wechat-qrcode.png"
            alt={zh ? "公众号二维码" : "WeChat Official Account QR Code"}
            width={156}
            height={156}
            decoding="async"
            fetchPriority="high"
            style={{
              width: 156,
              height: 156,
              borderRadius: 8,
              opacity: status === "expired" ? 0.2 : 1,
              filter: status === "expired" ? "blur(3px)" : "none",
              transition: "opacity 0.3s ease, filter 0.3s ease",
              WebkitTouchCallout: "default",
            }}
          />

          {/* Expired Overlay */}
          {status === "expired" && (
            <div
              className="memento-backdrop-scrim memento-fade-in"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                background: "color-mix(in srgb, var(--aurora-surface-solid) 88%, transparent)",
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {zh ? "口令已过期" : "Code expired"}
              </span>
              <Btn size="sm" variant="glass" onClick={fetchNewTicket}>
                {zh ? "刷新二维码" : "Refresh QR"}
              </Btn>
            </div>
          )}

          {/* Success Overlay */}
          {status === "success" && (
            <div
              className="memento-fade-in"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                background: "rgba(5, 130, 64, 0.94)",
                color: "#ffffff",
              }}
            >
              <Icon name="check" size={32} strokeWidth={2.5} />
              <span style={{ fontSize: 14, fontWeight: 600 }}>
                {zh ? "验证成功" : "Verified"}
              </span>
            </div>
          )}
        </div>
      </div>

      {isMobile && (
        <span style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: -6 }}>
          {zh ? "长按二维码可识别或保存到相册" : "Long-press QR code to scan or save"}
        </span>
      )}
      {!isMobile && isWeChat && (
        <span style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: -6 }}>
          {zh ? "右键二维码可直接「识别图中的二维码」关注" : "Right-click QR code to recognize and follow"}
        </span>
      )}

      {/* Passcode Card */}
      <div
        style={{
          width: "100%",
          padding: "12px 14px",
          borderRadius: 14,
          background: "var(--aurora-bg2)",
          border: "1px solid var(--aurora-border)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 6,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
          <span style={{ fontSize: 12, color: "var(--aurora-fg3)", fontWeight: 500 }}>
            {zh ? "登录口令" : "Sign-in Code"}
          </span>
          <span style={{ fontSize: 12, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
            {status === "pending" && !loading ? (zh ? `${timeFormatted} 有效` : `Valid ${timeFormatted}`) : ""}
          </span>
        </div>

        {/* Code Display */}
        <div
          onClick={copyCode}
          aria-label={zh ? "点击复制登录口令" : "Copy sign-in code"}
          style={{
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            width: "100%",
            padding: "4px 0",
          }}
        >
          <span
            style={{
              fontSize: "clamp(20px, 5.8vw, 26px)",
              fontWeight: 700,
              fontFamily: "var(--font-mono)",
              fontVariantNumeric: "tabular-nums",
              color: "var(--aurora-accent)",
              letterSpacing: "0.1em",
              whiteSpace: "nowrap",
              lineHeight: 1.2,
            }}
          >
            {loading ? "••••••" : ticket ? ticket.split("").join(" ") : "------"}
          </span>
          {!loading && ticket && (
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                color: copied ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                letterSpacing: "normal",
                padding: "3px 8px",
                borderRadius: 6,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}
            </span>
          )}
        </div>
      </div>

      {/* Universal Quick Action Button — WCAG AA >= 4.5:1 deep emerald (#058240, 4.95:1 with #fff) */}
      {status === "pending" && !loading && (
        <button
          type="button"
          onClick={handleOpenWeChat}
          className="bg-[#058240] hover:bg-[#046C35] active:scale-[0.98] transition-[background-color,transform,box-shadow] duration-150"
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            padding: "11px 16px",
            borderRadius: 10,
            color: "#ffffff",
            fontSize: 14,
            fontWeight: 600,
            border: "none",
            cursor: "pointer",
            boxShadow: "var(--aurora-btn-shadow)",
          }}
        >
          <WechatMark size={18} />
          {isWeChat
            ? (copied
              ? (zh ? "口令已复制，请在微信对话框发送" : "Code copied — paste in WeChat chat")
              : (zh ? "一键复制口令并在微信发送" : "Copy Code & Send in WeChat"))
            : isMobile
            ? (copied
              ? (zh ? "已复制口令，正在前往微信…" : "Code copied — opening WeChat…")
              : (zh ? "复制口令并打开微信" : "Copy Code & Open WeChat"))
            : (copied
              ? (zh ? "口令已复制！请发送给公众号「深度部署」" : "Copied! Send to “深度部署” Official Account")
              : (zh ? "一键复制 6 位口令" : "Copy 6-Digit Code"))}
        </button>
      )}

      {/* Guide Steps */}
      <div
        style={{
          width: "100%",
          fontSize: 12,
          color: "var(--aurora-fg3)",
          lineHeight: 1.6,
          textAlign: "left",
          padding: "0 4px",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
          <span style={{ color: "var(--aurora-accent)", fontWeight: 600 }}>1.</span>
          <span>
            {isMobile && isWeChat
              ? (zh ? "长按上方二维码识别关注公众号「深度部署」" : "Long-press the QR code above to follow “深度部署”")
              : isWeChat
              ? (zh ? "在微信中向「深度部署」公众号发送口令（未关注可右键二维码识别）" : "Send the code to “深度部署” in WeChat (right-click QR to follow first)")
              : isMobile
              ? (zh ? "关注「深度部署」公众号（可在微信搜索或长按二维码保存）" : "Follow “深度部署” in WeChat (search or long-press QR to save)")
              : (zh ? "微信扫码关注公众号「深度部署」" : "Scan with WeChat to follow “深度部署”")}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
          <span style={{ color: "var(--aurora-accent)", fontWeight: 600 }}>2.</span>
          <span>
            {isMobile && !isWeChat
              ? (zh ? "点击上方「复制口令并打开微信」并向公众号发送口令" : "Tap “Copy Code & Open WeChat” above and send the code")
              : (zh ? "向公众号发送上方 6 位数字口令" : "Send the 6-digit code above to the Official Account")}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
          <span style={{ color: "var(--aurora-accent)", fontWeight: 600 }}>3.</span>
          <span>
            {zh ? (
              <>发送后本页面<strong>自动完成登录</strong></>
            ) : (
              <>This page will <strong>sign you in automatically</strong></>
            )}
          </span>
        </div>
      </div>

      {/* Status Bar */}
      {status === "pending" && !loading && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 12,
            color: "var(--aurora-fg4)",
            marginTop: 2,
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: "var(--aurora-success)",
            }}
          />
          <span>{zh ? "等待微信扫码与发送口令…" : "Waiting for WeChat scan & code…"}</span>
        </div>
      )}

      {errorMsg && (
        <div
          style={{
            padding: "9px 12px",
            borderRadius: 9,
            background: "var(--aurora-danger-soft)",
            color: "var(--aurora-danger)",
            fontSize: 12.5,
            width: "100%",
            textAlign: "center",
          }}
        >
          {errorMsg}
        </div>
      )}
    </div>
  );
}
