import { type ComponentRef, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Easing,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";

import { GlassSurface } from "./GlassSurface";
import { Icon, type IconName } from "./Icon";
import { Button, MementoMark } from "./ui";
import { routeModeLabel, type RouteMode, type StandaloneProfile } from "../lib/standalone-route";
import type { Theme } from "../lib/theme";
import { FULL_TAB_BAR_HEIGHT, type MobileTabId, type OfflineSnapshotItem } from "../lib/webview-bridge";

export const TABS: Array<{ id: MobileTabId; label: string; icon: IconName; path: string }> = [
  { id: "ask", label: "AI 执事", icon: "message", path: "/ask" },
  { id: "memory", label: "认知大脑", icon: "brain", path: "/memory" },
  { id: "daily", label: "作息节律", icon: "clock", path: "/daily" },
  { id: "inbox", label: "工作待办", icon: "layers", path: "/inbox" },
  { id: "profile", label: "个人中心", icon: "user", path: "/profile" },
];

/** Full bar height: close to iOS 26's own floating tab bar, with 50pt touch targets inside. */
export const FULL_TAB_HEIGHT = FULL_TAB_BAR_HEIGHT;
export const FULL_TAB_RADIUS = FULL_TAB_HEIGHT / 2;
const TAB_ROW_PADDING_H = 5;
const TAB_ROW_GAP = 2;

export function buildTabPressScript(tabPath: string, origin: string): string {
  return `(() => {
    let targetPath = ${JSON.stringify(tabPath)};
    if (targetPath === "/ask") {
      if (window.location.pathname.startsWith("/ask")) {
        return;
      }
      const lastId = localStorage.getItem("memento_last_ask_conv_id");
      if (lastId) targetPath = "/ask?id=" + encodeURIComponent(lastId);
    }
    if (typeof window.__memento_client_push === "function") {
      window.__memento_client_push(targetPath);
    } else {
      window.location.assign(${JSON.stringify(origin)} + targetPath);
    }
  })(); true;`;
}

export function SplashHandoffView({
  bg,
  accent,
  labelColor,
  dark,
  absolute = false,
  label = "正在连接…",
}: {
  bg: string;
  accent: string;
  labelColor: string;
  dark: boolean;
  absolute?: boolean;
  label?: string;
}) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(enter, {
      toValue: 1,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [enter]);
  const scale = enter.interpolate({ inputRange: [0, 1], outputRange: [0.95, 1] });
  const opacity = enter.interpolate({ inputRange: [0, 1], outputRange: [0.72, 1] });

  return (
    <View style={[absolute ? StyleSheet.absoluteFill : null, styles.centerScreen, { backgroundColor: bg }]}>
      <Animated.View style={{ alignItems: "center", gap: 18, opacity, transform: [{ scale }] }}>
        <View
          style={{
            borderRadius: 19,
            shadowColor: "#000000",
            shadowOffset: { width: 0, height: 8 },
            shadowOpacity: dark ? 0.42 : 0.14,
            shadowRadius: 18,
            elevation: 6,
          }}
        >
          <MementoMark size={84} />
        </View>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={accent} />
          <Text style={[styles.loadingText, { color: labelColor }]}>{label}</Text>
        </View>
      </Animated.View>
    </View>
  );
}

export function OfflineFallbackView({
  pageBg,
  insetBottom,
  effectiveTheme,
  offlineTheme,
  dark,
  surface,
  tabBorder,
  tabActiveColor,
  origin,
  standaloneProfile,
  routeMode,
  offlineSnapshot,
  reconnecting,
  onReconnect,
  onEscapeToLogin,
}: {
  pageBg: string;
  insetBottom: number;
  effectiveTheme: Theme;
  offlineTheme: Theme;
  dark: boolean;
  surface: string;
  tabBorder: string;
  tabActiveColor: string;
  origin: string;
  standaloneProfile: StandaloneProfile | null;
  routeMode: RouteMode;
  offlineSnapshot: OfflineSnapshotItem[] | null;
  reconnecting: boolean;
  onReconnect: () => void;
  onEscapeToLogin: () => void;
}) {
  const hasSnapshot = Boolean(offlineSnapshot && offlineSnapshot.length > 0);
  return (
    <ScrollView
      style={[StyleSheet.absoluteFill, { backgroundColor: pageBg, zIndex: 20 }]}
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        padding: 24,
        paddingBottom: Math.max(insetBottom, 24),
      }}
    >
      <View style={{ alignItems: "center", gap: 8, maxWidth: 340 }}>
        <MementoMark size={48} />
        <Text style={{ fontSize: 17, fontWeight: "600", color: effectiveTheme.fg1, marginTop: 4 }}>
          {hasSnapshot ? "连不上 Memento（离线状态）" : "连不上 Memento"}
        </Text>
        <Text style={{ fontSize: 13.5, lineHeight: 20, color: effectiveTheme.fg3, textAlign: "center" }}>
          {hasSnapshot
            ? "网络暂时断开，已载入最近本地快照："
            : standaloneProfile
              ? `无法连接到「${standaloneProfile.deviceName}」（${routeModeLabel(routeMode)}），请确认电脑端已运行`
              : `检查网络后重试（${origin}）`}
        </Text>
      </View>

      {offlineSnapshot && offlineSnapshot.length > 0 ? (
        // Never pass blurTarget inside BlurTargetView subtree (Android 12+ self-nested blur cycle).
        <GlassSurface
          enabled={false}
          dark={dark}
          surfaceColor={surface}
          borderColor={tabBorder}
          variant="card"
          style={[styles.offlineCard, effectiveTheme.shadows.card]}
        >
          {offlineSnapshot.slice(0, 5).map((item, idx) => (
            <View
              key={item.id || idx}
              style={{
                paddingVertical: 7,
                paddingHorizontal: 8,
                borderBottomWidth: idx < Math.min(offlineSnapshot.length - 1, 4) ? StyleSheet.hairlineWidth : 0,
                borderBottomColor: effectiveTheme.border,
              }}
            >
              <Text style={{ fontSize: 13.5, color: effectiveTheme.fg1, fontWeight: "500" }} numberOfLines={1}>
                {item.title || "未命名会话"}
              </Text>
              {item.time ? (
                <Text style={{ fontSize: 11.5, color: effectiveTheme.fg3, marginTop: 2 }}>{item.time}</Text>
              ) : null}
            </View>
          ))}
        </GlassSurface>
      ) : null}

      <View style={{ width: "100%", maxWidth: 320, gap: 10 }}>
        <Button theme={offlineTheme} onPress={onReconnect} busy={reconnecting} disabled={reconnecting}>
          {reconnecting ? "正在重连…" : standaloneProfile ? "切换通道并重连" : "重新连接"}
        </Button>
        <Button theme={offlineTheme} variant="ghost" onPress={onEscapeToLogin} disabled={reconnecting}>
          切换服务器 / 退出登录
        </Button>
        {!reconnecting ? (
          <View style={styles.offlineAutoProbeRow}>
            <View style={[styles.offlineAutoProbeDot, { backgroundColor: tabActiveColor }]} />
            <Text style={[styles.offlineAutoProbeText, { color: effectiveTheme.fg4 }]}>正在后台自动检测连接…</Text>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

export function FloatingTabBar({
  activeTab,
  tabBarHidden,
  tabBarBottom,
  transitionDurationMs = 180,
  glassEnabled,
  suspendAndroidBlur = false,
  dark,
  surface,
  tabBorder,
  tabActiveColor,
  tabActiveBg,
  tabInactiveColor,
  shadowColor,
  blurTargetRef,
  onSelectTab,
}: {
  activeTab: MobileTabId | null;
  tabBarHidden: boolean;
  tabBarBottom: number;
  transitionDurationMs?: number;
  glassEnabled: boolean;
  suspendAndroidBlur?: boolean;
  dark: boolean;
  surface: string;
  tabBorder: string;
  tabActiveColor: string;
  tabActiveBg: string;
  tabInactiveColor: string;
  shadowColor: string;
  blurTargetRef: RefObject<ComponentRef<typeof View> | null>;
  onSelectTab: (tabId: MobileTabId, tabPath: string) => void;
}) {
  const [tabRowWidth, setTabRowWidth] = useState(0);
  const indicatorX = useRef(new Animated.Value(0)).current;
  const indicatorOpacity = useRef(new Animated.Value(activeTab ? 1 : 0)).current;
  const indicatorInitializedRef = useRef(false);
  const prevActiveIndexRef = useRef<number>(activeTab ? TABS.findIndex((item) => item.id === activeTab) : -1);
  const tabBarVisibility = useRef(new Animated.Value(tabBarHidden ? 0 : 1)).current;

  const activeTabIndex = activeTab ? TABS.findIndex((item) => item.id === activeTab) : -1;
  const tabItemWidth = useMemo(() => {
    if (tabRowWidth <= 0) return 0;
    const available = Math.max(0, tabRowWidth - TAB_ROW_PADDING_H * 2);
    return (available - TAB_ROW_GAP * (TABS.length - 1)) / TABS.length;
  }, [tabRowWidth]);

  const handleTabRowLayout = useCallback((e: LayoutChangeEvent) => {
    const nextW = e.nativeEvent.layout.width;
    if (nextW > 0) {
      setTabRowWidth((prev) => (Math.abs(prev - nextW) > 0.5 ? nextW : prev));
    }
  }, []);

  // Animate the floating active pill smoothly between the 5 tabs using native driver spring physics
  useEffect(() => {
    if (tabItemWidth <= 0) return;
    if (activeTabIndex < 0) {
      prevActiveIndexRef.current = -1;
      Animated.timing(indicatorOpacity, {
        toValue: 0,
        duration: 140,
        useNativeDriver: true,
      }).start();
      return;
    }
    const targetX = activeTabIndex * (tabItemWidth + TAB_ROW_GAP);
    const sameTabResized = indicatorInitializedRef.current && prevActiveIndexRef.current === activeTabIndex;
    if (!indicatorInitializedRef.current || sameTabResized) {
      indicatorInitializedRef.current = true;
      prevActiveIndexRef.current = activeTabIndex;
      indicatorX.setValue(targetX);
      indicatorOpacity.setValue(1);
      return;
    }
    prevActiveIndexRef.current = activeTabIndex;
    Animated.parallel([
      Animated.spring(indicatorX, {
        toValue: targetX,
        stiffness: 340,
        damping: 28,
        mass: 0.85,
        useNativeDriver: true,
      }),
      Animated.timing(indicatorOpacity, {
        toValue: 1,
        duration: 140,
        useNativeDriver: true,
      }),
    ]).start();
  }, [activeTabIndex, tabItemWidth, indicatorX, indicatorOpacity]);

  // Smooth fade + translateY dock transition synchronized with native keyboard timing
  useEffect(() => {
    if (tabBarHidden) {
      Animated.timing(tabBarVisibility, {
        toValue: 0,
        duration: transitionDurationMs,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    } else {
      Animated.spring(tabBarVisibility, {
        toValue: 1,
        stiffness: 320,
        damping: 28,
        mass: 0.85,
        useNativeDriver: true,
      }).start();
    }
  }, [tabBarHidden, tabBarVisibility, transitionDurationMs]);

  const tabBarTranslateY = tabBarVisibility.interpolate({
    inputRange: [0, 1],
    outputRange: [24, 0],
  });

  return (
    <Animated.View
      pointerEvents={tabBarHidden ? "none" : "box-none"}
      accessibilityElementsHidden={tabBarHidden}
      importantForAccessibility={tabBarHidden ? "no-hide-descendants" : "auto"}
      style={[
        styles.tabBarDockWrapFull,
        {
          bottom: tabBarBottom,
          opacity: tabBarVisibility,
          transform: [{ translateY: tabBarTranslateY }],
        },
      ]}
    >
      {/* Outer shadow wrapper without overflow: "hidden" on iOS; Android omits transparent elevation to avoid dirty halo */}
      <View
        style={[
          styles.tabBarShadow,
          Platform.OS === "ios"
            ? {
                shadowColor,
                shadowOpacity: dark ? 0.42 : 0.1,
              }
            : null,
        ]}
      >
        <GlassSurface
          enabled={glassEnabled && (Platform.OS !== "android" || !tabBarHidden)}
          dark={dark}
          surfaceColor={surface}
          borderColor={tabBorder}
          blurTarget={Platform.OS === "android" && !tabBarHidden ? blurTargetRef : undefined}
          suspendAndroidBlur={suspendAndroidBlur}
          variant="tabbar"
          style={styles.tabBarDock}
        >
          <View style={styles.tabBarRow} onLayout={handleTabRowLayout}>
            {tabItemWidth > 0 ? (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.tabActivePill,
                  {
                    width: tabItemWidth,
                    backgroundColor: tabActiveBg,
                    opacity: indicatorOpacity,
                    transform: [{ translateX: indicatorX }],
                  },
                ]}
              />
            ) : null}
            {TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              // Follow the web page's exact active skin & light/dark tokens (`tabActiveColor`/`tabInactiveColor`),
              // never the OS color scheme (`t.accent`), so bottom tabs match the top bar and composer 1:1.
              const color = isActive ? tabActiveColor : tabInactiveColor;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="tab"
                  accessibilityLabel={tab.label}
                  accessibilityState={{ selected: isActive }}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    onSelectTab(tab.id, tab.path);
                  }}
                  style={({ pressed }) => [
                    styles.tabItem,
                    isActive && tabItemWidth <= 0
                      ? {
                          backgroundColor: tabActiveBg,
                        }
                      : null,
                    { opacity: pressed ? 0.72 : 1, transform: [{ scale: pressed ? 0.94 : 1 }] },
                  ]}
                  hitSlop={{ top: 5, bottom: 5 }}
                >
                  <Icon name={tab.icon} size={21} color={color} strokeWidth={isActive ? 2.2 : 1.85} />
                  <Text
                    adjustsFontSizeToFit
                    minimumFontScale={0.85}
                    style={[styles.tabLabel, { color, fontWeight: isActive ? "600" : "500" }]}
                    numberOfLines={1}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </GlassSurface>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  centerScreen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  loadingText: {
    fontSize: 14,
    fontWeight: "500",
  },
  offlineCard: {
    width: "100%",
    maxWidth: 380,
    maxHeight: 240,
    borderRadius: 16,
    padding: 8,
    gap: 6,
  },
  offlineAutoProbeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingTop: 4,
  },
  offlineAutoProbeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    opacity: 0.75,
  },
  offlineAutoProbeText: {
    fontSize: 12,
    fontWeight: "500",
  },
  tabBarDockWrapFull: {
    position: "absolute",
    left: 10,
    right: 10,
    zIndex: 40,
    alignItems: "center",
  },
  tabBarShadow: {
    width: "100%",
    maxWidth: 460,
    alignSelf: "center",
    borderRadius: FULL_TAB_RADIUS,
    backgroundColor: "transparent",
    ...(Platform.OS === "ios"
      ? {
          shadowOffset: { width: 0, height: 4 },
          shadowRadius: 12,
        }
      : {}),
  },
  tabBarDock: {
    borderRadius: FULL_TAB_RADIUS,
  },
  tabBarRow: {
    position: "relative",
    height: FULL_TAB_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: TAB_ROW_PADDING_H,
    gap: TAB_ROW_GAP,
  },
  tabActivePill: {
    position: "absolute",
    left: TAB_ROW_PADDING_H,
    top: 5,
    height: FULL_TAB_HEIGHT - 10,
    borderRadius: (FULL_TAB_HEIGHT - 10) / 2,
    ...(Platform.OS === "ios" ? { borderCurve: "continuous" as const } : {}),
  },
  tabItem: {
    flex: 1,
    height: FULL_TAB_HEIGHT - 10,
    borderRadius: (FULL_TAB_HEIGHT - 10) / 2,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    paddingHorizontal: 2,
    minWidth: 0,
  },
  tabLabel: {
    fontSize: 11.5,
    lineHeight: 15,
    letterSpacing: -0.2,
  },
});
