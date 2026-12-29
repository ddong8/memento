import {
  extractApiErrorMessage,
  isWechatTicketPayload,
  type WechatTicketPayload,
  type WechatTicketPollResponse,
} from "@memento/core";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Redirect, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";

import { Icon } from "../components/Icon";
import { PairScanner } from "../components/PairScanner";
import { Button, MementoMark, Note } from "../components/ui";
import { describeError, fetchWithTimeout } from "../lib/api";
import { logMobileDiagIfUnexpected } from "../lib/diag-log";
import {
  buildWechatPollUrl,
  computeRemainingSeconds,
  isValidHttpServerUrl,
  runWithInFlightGuard,
  SERVER_INPUT_DEBOUNCE_MS,
  startActiveOnlyInterval,
  WECHAT_POLL_INTERVAL_MS,
  WECHAT_POLL_RATE_LIMIT_BACKOFF_MS,
  WECHAT_TICKET_DEFAULT_TTL_SEC,
} from "../lib/login-helpers";
import { DEFAULT_SERVER, loadPersistedThemeSnapshot, useSession } from "../lib/session";
import { hideSplashOnce } from "../lib/splash";
import { getTheme, radius, useTheme } from "../lib/theme";

const PASSCODE_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
const IOS_CONTINUOUS = Platform.OS === "ios" ? ({ borderCurve: "continuous" } as const) : {};

function WechatMark({ size = 18, color }: { size?: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Path d="M8.5 2C4.36 2 1 4.91 1 8.5c0 2.03 1.05 3.86 2.69 5.09-.13.56-.63 1.95-.69 2.15-.08.26.1.25.21.18.9-.55 2.1-1.32 2.65-1.68.85.25 1.76.38 2.64.38.16 0 .32 0 .48-.01-.29-.75-.48-1.57-.48-2.43 0-3.69 3.58-6.68 8-6.68.27 0 .54.01.81.04C16.32 4.3 12.72 2 8.5 2zm-2.25 4.5c.69 0 1.25.56 1.25 1.25S6.94 9 6.25 9 5 8.44 5 7.75 5.56 6.5 6.25 6.5zm5 0c.69 0 1.25.56 1.25 1.25S11.94 9 11.25 9 10 8.44 10 7.75s.56-1.25 1.25-1.25zM16 9.5c-3.59 0-6.5 2.46-6.5 5.5s2.91 5.5 6.5 5.5c.74 0 1.45-.11 2.11-.31.45.31 1.45.94 2.18 1.39.09.05.24.06.17-.15-.05-.16-.46-1.3-.56-1.76 1.36-1.02 2.1-2.45 2.1-4.17 0-3.04-2.91-5.5-6.5-5.5zm-2 3.5c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm4 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1z" />
    </Svg>
  );
}

type FocusField = "email" | "password" | "pair" | "server" | null;

export default function LoginScreen() {
  const osTheme = useTheme();
  const [persistedDark, setPersistedDark] = useState<boolean | null>(null);
  const { token, signIn, signInWithToken, pairFromUrl, pairingBusy, pairingError, server: savedServer, standaloneProfile } = useSession();
  const [server, setServer] = useState(savedServer || DEFAULT_SERVER);
  const [authTab, setAuthTab] = useState<"wechat" | "password" | "desktop">(standaloneProfile ? "desktop" : "wechat");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [focusedField, setFocusedField] = useState<FocusField>(null);
  const [pairInput, setPairInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showServer, setShowServer] = useState(false);

  // Sync user's manual light/dark preference persisted by WebView so login never flashes the wrong OS palette.
  useEffect(() => {
    let cancelled = false;
    void loadPersistedThemeSnapshot().then((snap) => {
      if (!cancelled && snap) setPersistedDark(snap.dark);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const t = persistedDark === null ? osTheme : getTheme(persistedDark ? "dark" : "light");

  // Keep local server field aligned when Session resets savedServer (e.g. standalone sign-out back to DEFAULT_SERVER)
  useEffect(() => {
    setServer(savedServer || DEFAULT_SERVER);
  }, [savedServer]);

  // WeChat login state
  const [ticket, setTicket] = useState<string>("");
  const [ticketLoading, setTicketLoading] = useState<boolean>(false);
  const [ticketStatus, setTicketStatus] = useState<"pending" | "success" | "expired" | "error">("pending");
  const [countdown, setCountdown] = useState<number>(WECHAT_TICKET_DEFAULT_TTL_SEC);
  const [appActive, setAppActive] = useState<boolean>(() => AppState.currentState === "active");
  const completedRef = useRef<boolean>(false);
  const fetchingServerRef = useRef<string | null>(null);
  const ticketReqSeqRef = useRef<number>(0);
  const expiresAtRef = useRef<number>(0);
  const pollInFlightRef = useRef<boolean>(false);
  const pollBackoffUntilRef = useRef<number>(0);
  const challengeRef = useRef<string>("");

  const baseServer = (server.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
  const [debouncedServer, setDebouncedServer] = useState<string>(baseServer);

  useEffect(() => {
    if (baseServer === debouncedServer) return;
    const timer = setTimeout(() => {
      setDebouncedServer(baseServer);
    }, SERVER_INPUT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [baseServer, debouncedServer]);

  useEffect(() => {
    hideSplashOnce();
    return () => {
      ticketReqSeqRef.current += 1;
      fetchingServerRef.current = null;
    };
  }, []);

  // Fetch ticket against debounced self-hosted / default server URL
  const fetchNewTicket = useCallback(async () => {
    const targetServer = debouncedServer;
    if (!isValidHttpServerUrl(targetServer)) return;
    if (fetchingServerRef.current === targetServer) return;
    const reqSeq = ++ticketReqSeqRef.current;
    fetchingServerRef.current = targetServer;
    try {
      setTicketLoading(true);
      setTicket("");
      setError(null);
      setTicketStatus("pending");
      expiresAtRef.current = 0;
      setCountdown(WECHAT_TICKET_DEFAULT_TTL_SEC);
      completedRef.current = false;
      challengeRef.current = "";
      pollBackoffUntilRef.current = 0;
      const res = await fetchWithTimeout(`${targetServer}/api/auth/wechat/ticket`, {}, 10_000);
      if (reqSeq !== ticketReqSeqRef.current) return;
      if (!res.ok) throw new Error("获取口令失败");
      const data = (await res.json()) as Partial<WechatTicketPayload>;
      if (reqSeq !== ticketReqSeqRef.current) return;
      const nextTicket = isWechatTicketPayload(data) ? data.ticket : typeof data.ticket === "string" ? data.ticket : "";
      if (!nextTicket) throw new Error("获取口令失败");
      challengeRef.current =
        typeof data.challenge === "string" && data.challenge
          ? data.challenge
          : typeof data.nonce === "string" && data.nonce
            ? data.nonce
            : "";
      const ttlSec =
        typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
          ? Math.round(data.expires_in)
          : WECHAT_TICKET_DEFAULT_TTL_SEC;
      expiresAtRef.current = Date.now() + ttlSec * 1000;
      setCountdown(ttlSec);
      setTicket(nextTicket);
    } catch {
      if (reqSeq !== ticketReqSeqRef.current) return;
      setError("获取登录口令失败，请检查网络或点击刷新");
      setTicketStatus("error");
    } finally {
      if (reqSeq === ticketReqSeqRef.current) {
        setTicketLoading(false);
        fetchingServerRef.current = null;
      }
    }
  }, [debouncedServer]);

  // Initial fetch on mount, tab change, or debounced server update
  useEffect(() => {
    if (authTab === "wechat") {
      void fetchNewTicket();
    }
  }, [authTab, fetchNewTicket]);

  // Countdown timer driven by absolute `expiresAtRef` timestamp; pauses cleanly when backgrounded
  useEffect(() => {
    if (authTab !== "wechat" || ticketStatus !== "pending" || !ticket || !appActive) return;
    const syncRemaining = () => {
      if (expiresAtRef.current <= 0) return;
      const remaining = computeRemainingSeconds(expiresAtRef.current);
      setCountdown(remaining);
      if (remaining <= 0 && !pollInFlightRef.current) {
        setTicketStatus("expired");
      }
    };
    syncRemaining();
    return startActiveOnlyInterval({
      intervalMs: 1000,
      isActive: () => AppState.currentState === "active",
      onTick: syncRemaining,
    });
  }, [authTab, ticketStatus, ticket, appActive]);

  // Poll ticket status with single-flight `pollInFlightRef` guard & active-state gating
  const checkPoll = useCallback(
    async (opts?: { forceActive?: boolean }) => {
      if (!ticket || ticketStatus !== "pending" || completedRef.current || authTab !== "wechat") return;
      if (!opts?.forceActive && AppState.currentState !== "active") return;
      if (!isValidHttpServerUrl(debouncedServer)) return;
      if (Date.now() < pollBackoffUntilRef.current) return;
      const ran = await runWithInFlightGuard(pollInFlightRef, async () => {
        try {
          const challenge = challengeRef.current;
          const res = await fetchWithTimeout(
            buildWechatPollUrl(debouncedServer, ticket, challenge),
            challenge ? { headers: { "X-Wechat-Challenge": challenge } } : {},
            5_000,
          );
          if (res.status === 429) {
            pollBackoffUntilRef.current = Date.now() + WECHAT_POLL_RATE_LIMIT_BACKOFF_MS;
            return;
          }
          if (!res.ok) return;
          pollBackoffUntilRef.current = 0;
          const data = (await res.json()) as WechatTicketPollResponse;
          if (data.status === "success" && data.access_token) {
            completedRef.current = true;
            setTicketStatus("success");
            await signInWithToken(debouncedServer, data.access_token, data.refresh_token);
          } else if (data.status === "expired" || data.status === "not_found") {
            setTicketStatus("expired");
          } else if (
            data.status === "account_disabled" ||
            data.status === "registration_closed" ||
            data.status === "sso_required"
          ) {
            setTicketStatus("error");
            setError(extractApiErrorMessage(data, "登录受限"));
          }
        } catch (err) {
          // network blip — keep polling
          logMobileDiagIfUnexpected("login.wechat_poll", err);
        }
      });
      if (ran && !completedRef.current && expiresAtRef.current > 0 && computeRemainingSeconds(expiresAtRef.current) <= 0) {
        setCountdown(0);
        setTicketStatus("expired");
      }
    },
    [ticket, ticketStatus, authTab, debouncedServer, signInWithToken],
  );

  // Polling interval (pauses completely when app leaves active state)
  useEffect(() => {
    if (authTab !== "wechat" || ticketStatus !== "pending" || !ticket || !appActive) return;
    return startActiveOnlyInterval({
      intervalMs: WECHAT_POLL_INTERVAL_MS,
      isActive: () => AppState.currentState === "active",
      onTick: () => {
        void checkPoll();
      },
    });
  }, [authTab, ticketStatus, ticket, appActive, checkPoll]);

  // Pause timers on background; resume & poll immediately when user returns from WeChat
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      const isNowActive = state === "active";
      setAppActive(isNowActive);
      if (isNowActive && authTab === "wechat") {
        if (expiresAtRef.current > 0) {
          setCountdown(computeRemainingSeconds(expiresAtRef.current));
        }
        void checkPoll({ forceActive: true });
      }
    });
    return () => sub.remove();
  }, [authTab, checkPoll]);

  const [copied, setCopied] = useState<boolean>(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyToClipboard = useCallback(async (textToCopy: string, andOpenWeChat = false) => {
    if (!textToCopy) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    try {
      await Clipboard.setStringAsync(textToCopy);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 3500);
    } catch (err) {
      logMobileDiagIfUnexpected("login.clipboard_copy", err);
    }
    if (andOpenWeChat) {
      void Linking.openURL("weixin://").catch(() => {
        setError("无法唤起微信，请确保手机已安装微信客户端");
      });
    }
  }, []);

  const handleOpenWeChat = () => {
    void copyToClipboard(ticket, true);
  };

  const selectAuthTab = (tab: "wechat" | "desktop" | "password") => {
    if (tab !== authTab) {
      void Haptics.selectionAsync().catch(() => undefined);
      setAuthTab(tab);
    }
  };

  const statusBarStyle: "light" | "dark" = t.scheme === "dark" ? "light" : "dark";
  const stackScreenOptions = useMemo(
    () => ({ statusBarStyle, statusBarHidden: false }),
    [statusBarStyle],
  );

  if (token) return <Redirect href="/" />;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await signIn(server, email, password);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitPair = async (raw?: string) => {
    const link = (raw ?? pairInput).trim();
    if (!link) return;
    setBusy(true);
    setError(null);
    try {
      await pairFromUrl(link);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const pasteAndPair = async () => {
    setError(null);
    try {
      const clip = (await Clipboard.getStringAsync()).trim();
      if (!clip) {
        setError("剪贴板为空，请先在电脑端点击「复制配对链接」");
        return;
      }
      setPairInput(clip);
      await submitPair(clip);
    } catch (e) {
      setError(describeError(e));
    }
  };

  const inputStyle = (name: FocusField) => {
    const focused = focusedField === name;
    return {
      fontSize: 16,
      minHeight: 48,
      color: t.fg1,
      backgroundColor: t.surface,
      borderRadius: radius.control,
      ...IOS_CONTINUOUS,
      borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      borderColor: focused ? t.accentPrimary : t.borderStrong,
      paddingHorizontal: 14,
      paddingVertical: 13,
    } as const;
  };

  const groupedCardStyle = {
    backgroundColor: t.surface,
    borderRadius: radius.card,
    ...IOS_CONTINUOUS,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: t.border,
    ...t.shadows.card,
  } as const;

  const segmentTrackBg = t.scheme === "dark" ? t.surface : "rgba(0, 0, 0, 0.055)";
  const minutes = Math.floor(countdown / 60);
  const seconds = countdown % 60;
  const timeFormatted = `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: t.bgGrouped }}>
      <Stack.Screen options={stackScreenOptions} />
      <StatusBar style={statusBarStyle} hidden={false} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingVertical: 28, paddingHorizontal: 18 }}
        >
          <View style={{ alignItems: "center", marginBottom: 24, gap: 8 }}>
            <View
              style={{
                borderRadius: 12,
                shadowColor: t.shadowColor,
                shadowOffset: { width: 0, height: 6 },
                shadowOpacity: t.scheme === "dark" ? 0.42 : 0.16,
                shadowRadius: 14,
                elevation: 6,
              }}
            >
              <MementoMark size={56} />
            </View>
            <Text style={{ fontSize: 24, fontWeight: "700", color: t.fg1, letterSpacing: -0.5, marginTop: 2 }}>Memento</Text>
            <Text style={{ fontSize: 14, color: t.fg3 }}>连接设备，继续上次的对话</Text>
          </View>

          <View style={{ width: "100%", maxWidth: 400, alignSelf: "center" }}>
            {(error || pairingError) && <Note theme={t}>{error || pairingError}</Note>}
            {standaloneProfile && !error && !pairingError && (
              <Note tone="info" theme={t}>已保留「{standaloneProfile.deviceName}」的单机配对信息，登录凭据已过期，请重新扫码配对或切换账号登录</Note>
            )}
          </View>

          <View style={{ width: "100%", maxWidth: 400, alignSelf: "center", gap: 14 }}>
            {/* Segmented Tab Switcher */}
            <View
              style={{
                flexDirection: "row",
                backgroundColor: segmentTrackBg,
                borderRadius: radius.control + 2,
                ...IOS_CONTINUOUS,
                padding: 3,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: t.border,
              }}
            >
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: authTab === "wechat" }}
                onPress={() => selectAuthTab("wechat")}
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  paddingVertical: 10,
                  minHeight: 44,
                  borderRadius: radius.control - 1,
                  ...IOS_CONTINUOUS,
                  backgroundColor: authTab === "wechat" ? t.surfaceControl : "transparent",
                  ...(authTab === "wechat" ? t.shadows.control : {}),
                }}
              >
                <WechatMark size={15} color={authTab === "wechat" ? t.wechatFg : t.fg3} />
                <Text style={{ flexShrink: 1, textAlign: "center", fontSize: 13, fontWeight: authTab === "wechat" ? "600" : "500", color: authTab === "wechat" ? t.fg1 : t.fg3 }}>
                  微信登录
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: authTab === "desktop" }}
                onPress={() => selectAuthTab("desktop")}
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingVertical: 10,
                  minHeight: 44,
                  borderRadius: radius.control - 1,
                  ...IOS_CONTINUOUS,
                  backgroundColor: authTab === "desktop" ? t.surfaceControl : "transparent",
                  ...(authTab === "desktop" ? t.shadows.control : {}),
                }}
              >
                <Text style={{ flexShrink: 1, textAlign: "center", fontSize: 13, fontWeight: authTab === "desktop" ? "600" : "500", color: authTab === "desktop" ? t.fg1 : t.fg3 }}>
                  桌面配对
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: authTab === "password" }}
                onPress={() => selectAuthTab("password")}
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingVertical: 10,
                  minHeight: 44,
                  borderRadius: radius.control - 1,
                  ...IOS_CONTINUOUS,
                  backgroundColor: authTab === "password" ? t.surfaceControl : "transparent",
                  ...(authTab === "password" ? t.shadows.control : {}),
                }}
              >
                <Text style={{ flexShrink: 1, textAlign: "center", fontSize: 13, fontWeight: authTab === "password" ? "600" : "500", color: authTab === "password" ? t.fg1 : t.fg3 }}>
                  密码登录
                </Text>
              </Pressable>
            </View>

            {/* WeChat Login Tab Content */}
            {authTab === "wechat" ? (
              <View style={{ gap: 12 }}>
                {/* Passcode Box */}
                <Pressable
                  onPress={() => void copyToClipboard(ticket)}
                  style={({ pressed }) => ({
                    ...groupedCardStyle,
                    borderWidth: copied ? 1.5 : StyleSheet.hairlineWidth,
                    borderColor: copied ? t.wechatBorder : t.borderStrong,
                    padding: 18,
                    alignItems: "center",
                    gap: 8,
                    opacity: pressed ? 0.88 : 1,
                    transform: [{ scale: pressed ? 0.99 : 1 }],
                  })}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", width: "100%" }}>
                    <Text style={{ fontSize: 12.5, color: t.fg3, fontWeight: "600" }}>登录口令</Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {copied ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                          <Icon name="check" size={13} color={t.wechatFg} strokeWidth={2.4} />
                          <Text style={{ fontSize: 12, color: t.wechatFg, fontWeight: "600" }}>已复制到剪贴板</Text>
                        </View>
                      ) : (
                        <Text style={{ fontSize: 12, color: t.accent }}>轻触可直接复制</Text>
                      )}
                      <Text style={{ fontSize: 12, color: t.fg3, fontVariant: ["tabular-nums"] }}>
                        {ticketStatus === "pending" && !ticketLoading ? ` · ${timeFormatted}` : ""}
                      </Text>
                    </View>
                  </View>

                  <Text
                    selectable
                    style={{
                      fontSize: 32,
                      fontWeight: "700",
                      fontFamily: PASSCODE_FONT_FAMILY,
                      fontVariant: ["tabular-nums"],
                      color: ticketStatus === "expired" ? t.fg4 : copied ? t.wechatFg : t.accent,
                      letterSpacing: 4,
                      paddingVertical: 4,
                    }}
                  >
                    {ticketLoading ? "••••••" : ticket ? ticket.split("").join(" ") : "------"}
                  </Text>

                  {ticketStatus === "expired" && (
                    <Button theme={t} variant="ghost" small onPress={fetchNewTicket}>
                      口令已过期，点击刷新
                    </Button>
                  )}
                </Pressable>

                {/* Action Buttons: Copy & Open WeChat */}
                {ticketStatus === "pending" && (
                  <View style={{ gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={handleOpenWeChat}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 8,
                        minHeight: 48,
                        backgroundColor: t.wechat,
                        borderRadius: radius.control,
                        ...IOS_CONTINUOUS,
                        paddingHorizontal: 16,
                        paddingVertical: 12,
                        opacity: pressed ? 0.86 : 1,
                        transform: [{ scale: pressed ? 0.985 : 1 }],
                        ...t.shadows.control,
                      })}
                    >
                      <WechatMark size={20} color={t.onWechat} />
                      <Text style={{ color: t.onWechat, fontSize: 15, fontWeight: "600" }}>
                        {copied ? "口令已复制，前往微信粘贴" : "复制口令并打开微信"}
                      </Text>
                    </Pressable>

                    <Pressable
                      onPress={() => void copyToClipboard(ticket)}
                      style={({ pressed }) => ({
                        alignItems: "center",
                        justifyContent: "center",
                        paddingVertical: 6,
                        opacity: pressed ? 0.6 : 1,
                      })}
                    >
                      <Text style={{ fontSize: 12.5, color: copied ? t.wechatFg : t.fg3 }}>
                        {copied ? "口令已就绪，直接在公众号粘贴发送即可" : "不想跳转？点击仅复制 6 位口令"}
                      </Text>
                    </Pressable>
                  </View>
                )}

                {/* Guide steps */}
                <View style={{ ...groupedCardStyle, padding: 14, gap: 8 }}>
                  <Text style={{ fontSize: 12, color: t.fg2, lineHeight: 18 }}>
                    1) 微信关注公众号「<Text style={{ fontWeight: "700", color: t.fg1 }}>深度部署</Text>」
                  </Text>
                  <Text style={{ fontSize: 12, color: t.fg2, lineHeight: 18 }}>
                    2) 点击上方按钮前往微信，<Text style={{ fontWeight: "700", color: t.wechatFg }}>口令已自动写入剪贴板</Text>，在公众号中直接<Text style={{ fontWeight: "600", color: t.fg1 }}>长按粘贴发送</Text>
                  </Text>
                  <Text style={{ fontSize: 12, color: t.fg2, lineHeight: 18 }}>
                    3) 返回 Memento，<Text style={{ fontWeight: "700", color: t.accent }}>等待登录完成</Text>
                  </Text>
                </View>
              </View>
            ) : authTab === "desktop" ? (
              /* Standalone Desktop Pairing Tab */
              <View style={{ gap: 12 }}>
                <View style={{ ...groupedCardStyle, padding: 16, gap: 8 }}>
                  <Text style={{ fontSize: 14, fontWeight: "700", color: t.fg1 }}>免建服直连你的电脑</Text>
                  <Text style={{ fontSize: 12.5, color: t.fg2, lineHeight: 19 }}>
                    1) 电脑端 Memento 点头像打开用户菜单，选「连接手机 App」，屏幕上会出现二维码{"\n"}
                    2) 点下面「扫码连接电脑」对准二维码，自动完成配对和登录{"\n"}
                    3) 在同一网络下优先直连，外出时自动切换到远程连接
                  </Text>
                </View>

                <Button theme={t} icon="scan" onPress={() => setScanning(true)} busy={busy || pairingBusy}>
                  扫码连接电脑
                </Button>

                <Button theme={t} variant="soft" onPress={() => void pasteAndPair()} disabled={busy || pairingBusy}>
                  从剪贴板粘贴配对链接
                </Button>

                <TextInput
                  accessibilityLabel="桌面配对链接"
                  value={pairInput}
                  onChangeText={setPairInput}
                  onFocus={() => setFocusedField("pair")}
                  onBlur={() => setFocusedField((prev) => (prev === "pair" ? null : prev))}
                  placeholder="或手动粘贴 memento://pair?v=1&..."
                  placeholderTextColor={t.fg4}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={inputStyle("pair")}
                />
                {pairInput.trim().length > 0 && (
                  <Button theme={t} variant="ghost" onPress={() => void submitPair()} busy={busy || pairingBusy}>
                    使用上方链接连接桌面
                  </Button>
                )}
              </View>
            ) : (
              /* Password Login Tab Content */
              <View style={{ ...groupedCardStyle, padding: 16, gap: 12 }}>
                <TextInput
                  accessibilityLabel="邮箱"
                  value={email}
                  onChangeText={setEmail}
                  onFocus={() => setFocusedField("email")}
                  onBlur={() => setFocusedField((prev) => (prev === "email" ? null : prev))}
                  placeholder="邮箱"
                  placeholderTextColor={t.fg4}
                  autoCapitalize="none"
                  keyboardType="email-address"
                  autoComplete="email"
                  style={inputStyle("email")}
                />
                <View style={{ position: "relative", justifyContent: "center" }}>
                  <TextInput
                    accessibilityLabel="密码"
                    value={password}
                    onChangeText={setPassword}
                    onFocus={() => setFocusedField("password")}
                    onBlur={() => setFocusedField((prev) => (prev === "password" ? null : prev))}
                    placeholder="密码"
                    placeholderTextColor={t.fg4}
                    secureTextEntry={!showPassword}
                    autoComplete="password"
                    onSubmitEditing={submit}
                    style={[inputStyle("password"), { paddingRight: 46 }]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? "隐藏密码" : "显示密码"}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => undefined);
                      setShowPassword((v) => !v);
                    }}
                    hitSlop={8}
                    style={({ pressed }) => ({
                      position: "absolute",
                      right: 10,
                      width: 34,
                      height: 34,
                      borderRadius: 17,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: pressed ? 0.6 : 1,
                    })}
                  >
                    <Icon name={showPassword ? "eye_off" : "eye"} size={18} color={t.fg3} />
                  </Pressable>
                </View>
                <Button theme={t} onPress={submit} busy={busy} disabled={!email.trim() || !password}>
                  登录
                </Button>
              </View>
            )}

            {showServer && (
              <TextInput
                accessibilityLabel="服务器地址"
                value={server}
                onChangeText={setServer}
                onFocus={() => setFocusedField("server")}
                onBlur={() => setFocusedField((prev) => (prev === "server" ? null : prev))}
                placeholder={DEFAULT_SERVER}
                placeholderTextColor={t.fg4}
                autoCapitalize="none"
                keyboardType="url"
                style={inputStyle("server")}
              />
            )}

            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 16 }}>
              <Text accessibilityRole="link" onPress={() => void Linking.openURL(`${baseServer}/auth/register`)} style={{ paddingVertical: 12, fontSize: 14, color: t.accent }}>
                注册账号
              </Text>
              <Text
                accessibilityRole="button"
                accessibilityState={{ expanded: showServer }}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setShowServer((v) => !v);
                }}
                style={{ paddingVertical: 12, fontSize: 14, color: t.fg3 }}
              >
                {showServer ? "收起服务器地址" : "自建服务器？"}
              </Text>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      <PairScanner
        visible={scanning}
        onClose={() => setScanning(false)}
        onScanned={(link) => {
          setScanning(false);
          setPairInput(link);
          void submitPair(link);
        }}
      />
    </SafeAreaView>
  );
}
