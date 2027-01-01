import type { ComponentRef, ReactNode, RefObject } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";

import { parseCssRgbColor } from "../lib/webview-bridge";

export type MobileGlassMode = "solid" | "liquid-glass" | "ios-blur" | "android-blur";

/** Aurora Dark `--aurora-surface-solid` fallback so native glass/status bars never show a dark-purple seam. */
export const DEFAULT_DARK_SURFACE = "#242426";

/**
 * Pure platform resolver for native frosted / liquid glass surfaces:
 * - User disabled glass -> solid
 * - iOS 26+ with Liquid Glass API -> native GlassView (UIVisualEffectView Liquid Glass)
 * - iOS 16-25 -> native BlurView
 * - Android -> BlurView with dimezisBlurViewSdk31Plus, or solid frosted tint while scrolling
 *   (`suspendAndroidBlur: true`) to avoid continuous WebView GPU blur readback overhead.
 */
export function resolveMobileGlassMode(
  platform: string,
  liquidGlassAvailable: boolean,
  enabled: boolean,
  suspendAndroidBlur = false,
): MobileGlassMode {
  if (!enabled) return "solid";
  if (platform === "ios") {
    return liquidGlassAvailable ? "liquid-glass" : "ios-blur";
  }
  if (platform === "android") {
    return suspendAndroidBlur ? "solid" : "android-blur";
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

/** Resolve effective borderRadius from a RN StyleProp (compatible with both runtime StyleSheet.flatten and test mocks). */
export function resolveCornerRadius(style: StyleProp<ViewStyle>, fallback: number): number {
  if (typeof StyleSheet.flatten === "function") {
    const flat = StyleSheet.flatten(style);
    if (flat && typeof flat.borderRadius === "number") return flat.borderRadius;
    return fallback;
  }
  if (!style) return fallback;
  const queue: unknown[] = Array.isArray(style) ? [...style] : [style];
  let resolved: number | undefined;
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) continue;
    if (Array.isArray(item)) {
      queue.unshift(...item);
    } else if (typeof item === "object") {
      const br = (item as ViewStyle).borderRadius;
      if (typeof br === "number") resolved = br;
    }
  }
  return typeof resolved === "number" ? resolved : fallback;
}

export interface GlassSurfaceProps {
  enabled: boolean;
  dark: boolean;
  /** Exact surface color synced from web `--aurora-surface-solid` so bottom tab bar matches top bar & composer. */
  surfaceColor?: string;
  /** Exact border color synced from web `--aurora-border-strong`. */
  borderColor?: string;
  blurTarget?: RefObject<ComponentRef<typeof View> | null>;
  /** Pause Android hardware BlurView readback during active scroll gestures using a translucent frosted tint. */
  suspendAndroidBlur?: boolean;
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
  suspendAndroidBlur = false,
  variant = "tabbar",
  dense = false,
  style,
  children,
}: GlassSurfaceProps) {
  const mode = resolveMobileGlassMode(
    Platform.OS,
    enabled ? safeIsLiquidGlassAvailable() : false,
    enabled,
    suspendAndroidBlur,
  );
  const baseSurface = surfaceColor || (dark ? DEFAULT_DARK_SURFACE : "#FFFFFF");
  const borderColor = borderProp || (dark ? "rgba(255, 255, 255, 0.18)" : "rgba(0, 0, 0, 0.145)");
  const cornerRadius = resolveCornerRadius(style, variant === "tabbar" ? 30 : 16);
  const innerRadius = Math.max(0, cornerRadius - StyleSheet.hairlineWidth);
  const specularRing = dark ? "rgba(255, 255, 255, 0.12)" : "rgba(255, 255, 255, 0.78)";
  const solidSpecularRing = dark ? "rgba(255, 255, 255, 0.06)" : "rgba(255, 255, 255, 0.72)";
  const continuousCurve = Platform.OS === "ios" ? ({ borderCurve: "continuous" } as const) : null;
  const liquidVeilAlpha = dense ? 0.72 : dark ? 0.44 : 0.48;
  const liquidVeil = withAlpha(baseSurface, liquidVeilAlpha);
  const blurVeilAlpha = dense ? 0.88 : dark ? 0.76 : 0.78;
  const blurVeil = withAlpha(baseSurface, blurVeilAlpha);

  if (mode === "solid") {
    const solidBg =
      Platform.OS === "android" && enabled && suspendAndroidBlur
        ? withAlpha(baseSurface, dark ? 0.92 : 0.94)
        : baseSurface;
    return (
      <View
        style={[
          styles.base,
          continuousCurve,
          {
            backgroundColor: solidBg,
            borderColor,
          },
          style,
        ]}
      >
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            continuousCurve,
            {
              borderRadius: innerRadius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: solidSpecularRing,
            },
          ]}
        />
        {children}
      </View>
    );
  }

  if (mode === "liquid-glass") {
    // Use `clear` + calibrated translucent tint & inner veil matching `--aurora-surface-solid`:
    // keeps genuine iOS 26 Liquid Glass refraction while preserving exact skin hue parity
    // and wrapping the pill with a continuous rounded specular ring instead of a clipped top line.
    return (
      <GlassView
        glassEffectStyle="clear"
        colorScheme={dark ? "dark" : "light"}
        isInteractive={variant === "tabbar"}
        tintColor={withAlpha(baseSurface, dense ? 0.28 : dark ? 0.16 : 0.20)}
        style={[styles.base, continuousCurve, { borderColor }, style]}
      >
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            continuousCurve,
            {
              backgroundColor: liquidVeil,
              borderRadius: innerRadius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: specularRing,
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
        tint={dark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
        style={[styles.base, continuousCurve, { borderColor }, style]}
      >
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            continuousCurve,
            {
              backgroundColor: blurVeil,
              borderRadius: innerRadius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: specularRing,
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
            backgroundColor: blurVeil,
            borderRadius: innerRadius,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: specularRing,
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
