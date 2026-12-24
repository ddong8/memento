import * as Haptics from "expo-haptics";
import type { ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";

import { radius, useTheme, type Theme } from "../lib/theme";
import { Icon, type IconName } from "./Icon";

/** Official Memento App Icon gradient stops (1:1 parity with apps/mobile/assets/icon.png & apps/web/public/favicon.svg). */
export const MEMENTO_ICON_GRADIENT_STOPS = ["#7C3AED", "#EC4899", "#06B6D4"] as const;

/** Unified solid Memento brand accent matching Web & Desktop (used for monochrome fallback and UI accents). */
export const MEMENTO_BRAND_COLOR = "#0071E3";

export function MementoMark({ size = 60, color }: { size?: number; color?: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      {!color && (
        <Defs>
          <LinearGradient id="memento-app-icon" x1="0" y1="0" x2="1" y2="1">
            <Stop offset="0%" stopColor="#7C3AED" />
            <Stop offset="55%" stopColor="#EC4899" />
            <Stop offset="100%" stopColor="#06B6D4" />
          </LinearGradient>
        </Defs>
      )}
      <Rect x={0} y={0} width={64} height={64} rx={14.4} fill={color ?? "url(#memento-app-icon)"} />
      <G transform="translate(32, 32) scale(1.45) translate(-14, -11.5)" fill="none" stroke="#FFFFFF" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <Path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" />
        <Path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z" />
      </G>
    </Svg>
  );
}

export function Button({
  children,
  onPress,
  variant = "primary",
  icon,
  disabled,
  busy,
  small,
  theme,
}: {
  children?: ReactNode;
  onPress?: () => void;
  variant?: "primary" | "ghost" | "soft" | "danger";
  icon?: IconName;
  disabled?: boolean;
  busy?: boolean;
  small?: boolean;
  theme?: Theme;
}) {
  const defaultTheme = useTheme();
  const t = theme ?? defaultTheme;
  const bg =
    variant === "primary"
      ? t.accentPrimary
      : variant === "soft"
        ? t.accentSoft
        : variant === "danger"
          ? t.dangerSoft
          : "transparent";
  const fg =
    variant === "primary"
      ? t.onAccent
      : variant === "danger"
        ? t.danger
        : variant === "ghost"
          ? t.fg2
          : t.accent;
  const handlePress = () => {
    if (disabled || busy) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    onPress?.();
  };
  return (
    <Pressable
      onPress={onPress ? handlePress : undefined}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled || !!busy, busy: !!busy }}
      disabled={disabled || busy}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        backgroundColor: bg,
        borderRadius: radius.control,
        ...(Platform.OS === "ios" ? { borderCurve: "continuous" as const } : {}),
        paddingHorizontal: small ? 12 : 16,
        paddingVertical: small ? 8 : 12,
        minHeight: small ? 42 : 48,
        opacity: disabled ? 0.45 : pressed ? 0.84 : 1,
        transform: [{ scale: pressed && !disabled ? 0.985 : 1 }],
        borderWidth: variant === "ghost" ? StyleSheet.hairlineWidth : 0,
        borderColor: t.borderStrong,
        ...(variant === "primary" && !disabled ? t.shadows.control : {}),
      })}
    >
      {busy ? <ActivityIndicator size="small" color={fg} /> : icon ? <Icon name={icon} size={small ? 14 : 16} color={fg} /> : null}
      {children != null && <Text style={{ color: fg, flexShrink: 1, textAlign: "center", fontSize: small ? 13 : 15, fontWeight: "600" }}>{children}</Text>}
    </Pressable>
  );
}

export function Note({ children, tone = "danger", theme }: { children: ReactNode; tone?: "danger" | "warn" | "info"; theme?: Theme }) {
  const defaultTheme = useTheme();
  const t = theme ?? defaultTheme;
  const [bg, fg, border] =
    tone === "danger"
      ? [t.dangerSoft, t.danger, t.dangerBorder]
      : tone === "warn"
        ? [t.warnSoft, t.warn, t.warnBorder]
        : [t.infoSoft, t.info, t.infoBorder];
  return (
    <View
      style={{
        backgroundColor: bg,
        borderColor: border,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: radius.control,
        ...(Platform.OS === "ios" ? { borderCurve: "continuous" as const } : {}),
        padding: 12,
        marginBottom: 12,
      }}
    >
      <Text style={{ color: fg, fontSize: 13.5, lineHeight: 20 }}>{children}</Text>
    </View>
  );
}
