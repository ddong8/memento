import type { ComponentRef, ReactNode, RefObject } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";

import { parseCssRgbColor } from "../lib/webview-bridge";

export type MobileGlassMode = "solid" | "liquid-glass" | "ios-blur" | "android-blur";

/** Aurora Dark `--aurora-surface-solid` fallback so native glass/status bars never show a dark-purple seam. */
export const DEFAULT_DARK_SURFACE = "#191D2A";

/**
 * Pure platform resolver for native frosted / liquid glass surfaces:
 * - User disabled glass -> solid
 * - iOS 26+ with Liquid Glass API -> native GlassView (UIVisualEffectView Liquid Glass)
 * - iOS 16-25 -> native BlurView
 * - Android -> BlurView with dimezisBlurViewSdk31Plus (hardware blur on Android 12+, clean tint on <=11)
 */
export function resolveMobileGlassMode(
  platform: string,
  liquidGlassAvailable: boolean,
  enabled: boolean,
): MobileGlassMode {
  if (!enabled) return "solid";
  if (platform === "ios") {
    return liquidGlassAvailable ? "liquid-glass" : "ios-blur";
  }
  if (platform === "android") {
    return "android-blur";
  }
  return "solid";
}

/** Converts #RGB, #RRGGBB, or rgb()/rgba() to rgba(r, g, b, alpha) so native bars match web CSS tokens 1:1. */
export function withAlpha(color: string, alpha: number): string {
  const c = (color || "").trim();
  const parsed = parseCssRgbColor(c);
  if (!parsed) return c;
  return `rgba(${parsed[0]}, ${parsed[1]}, ${parsed[2]}, ${alpha})`;
}

let cachedLiquidGlassAvailable: boolean | null = null;

/** @internal Exposed for unit tests to reset cached iOS Liquid Glass availability. */
export function resetLiquidGlassAvailabilityCacheForTest(): void {
  cachedLiquidGlassAvailable = null;
}

function safeIsLiquidGlassAvailable(): boolean {
  if (Platform.OS !== "ios") return false;
  if (cachedLiquidGlassAvailable !== null) return cachedLiquidGlassAvailable;
  try {
    cachedLiquidGlassAvailable = Boolean(isLiquidGlassAvailable());
  } catch {
    cachedLiquidGlassAvailable = false;
  }
  return cachedLiquidGlassAvailable;
}

export interface GlassSurfaceProps {
  enabled: boolean;
  dark: boolean;
  /** Exact surface color synced from web `--aurora-surface-solid` so bottom tab bar matches top bar & composer. */
  surfaceColor?: string;
  /** Exact border color synced from web `--aurora-border-strong`. */
  borderColor?: string;
  blurTarget?: RefObject<ComponentRef<typeof View> | null>;
  variant?: "tabbar" | "card";
  /** A small surface with text right behind it (the shrunk tab pill): denser veil so text underneath stays clean. */
  dense?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export function GlassSurface({
  enabled,
  dark,
  surfaceColor,
  borderColor: borderProp,
  blurTarget,
  variant = "tabbar",
  dense = false,
  style,
  children,
}: GlassSurfaceProps) {
  const mode = resolveMobileGlassMode(Platform.OS, enabled ? safeIsLiquidGlassAvailable() : false, enabled);
  const baseSurface = surfaceColor || (dark ? DEFAULT_DARK_SURFACE : "#FFFFFF");
  const borderColor = borderProp || (dark ? "rgba(255, 255, 255, 0.14)" : "rgba(20, 24, 36, 0.145)");
  const specularTop = dark ? "rgba(255, 255, 255, 0.10)" : "rgba(255, 255, 255, 0.85)";
  const veilAlpha = dense ? 0.88 : dark ? 0.76 : 0.78;
  const surfaceVeil = withAlpha(baseSurface, veilAlpha);

  if (mode === "solid") {
    return (
      <View
        style={[
          styles.base,
          {
            backgroundColor: baseSurface,
            borderColor,
          },
          style,
        ]}
      >
        {children}
      </View>
    );
  }

  if (mode === "liquid-glass") {
    // Use `clear` (not `regular`) + a calibrated inner surface veil matching `--aurora-surface-solid`:
    // Apple's UIGlassEffect(.regular) desaturates & shifts high-opacity tintColor toward neutral grey,
    // which clashed visibly with the crisp top bar and solid composer card right above the tab bar.
    // Mounting the veil inside GlassView's contentView keeps native iOS 26 press interaction & rounded
    // continuous corner clipping while locking exact color parity across all skins and light/dark themes.
    return (
      <GlassView
        glassEffectStyle="clear"
        colorScheme={dark ? "dark" : "light"}
        isInteractive={variant === "tabbar"}
        tintColor={withAlpha(baseSurface, dense ? 0.42 : dark ? 0.30 : 0.36)}
        style={[styles.base, { borderColor }, style]}
      >
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: surfaceVeil,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: specularTop,
            },
          ]}
        />
        {children}
      </GlassView>
    );
  }

  if (mode === "ios-blur") {
    return (
      <BlurView
        intensity={dark ? 60 : 70}
        tint={dark ? "dark" : "light"}
        style={[styles.base, { borderColor }, style]}
      >
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: surfaceVeil,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: specularTop,
            },
          ]}
        />
        {children}
      </BlurView>
    );
  }

  return (
    <BlurView
      blurTarget={blurTarget}
      blurMethod="dimezisBlurViewSdk31Plus"
      blurReductionFactor={4}
      intensity={dark ? 60 : 70}
      tint={dark ? "dark" : "light"}
      style={[styles.base, { borderColor }, style]}
    >
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          {
            backgroundColor: surfaceVeil,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: specularTop,
          },
        ]}
      />
      {children}
    </BlurView>
  );
}

const styles = StyleSheet.create({
  base: {
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
  },
});
