import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ComponentRef, ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  os: "ios" as "ios" | "android" | "web",
  liquidGlassAvailable: false,
  liquidGlassProbeSpy: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return state.os;
    },
  },
  StyleSheet: {
    absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
    hairlineWidth: 0.5,
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
  },
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  useColorScheme: () => "light",
}));

vi.mock("react-native-svg", () => ({
  default: "Svg",
  G: "G",
  Path: "Path",
  Rect: "Rect",
}));

vi.mock("expo-blur", () => ({
  BlurView: "BlurView",
}));

vi.mock("expo-glass-effect", () => ({
  GlassView: "GlassView",
  isLiquidGlassAvailable: () => {
    state.liquidGlassProbeSpy();
    return state.liquidGlassAvailable;
  },
}));

import {
  DEFAULT_DARK_SURFACE,
  GlassSurface,
  resetLiquidGlassAvailabilityCacheForTest,
  resolveMobileGlassMode,
  withAlpha,
} from "../src/components/GlassSurface";
import { MEMENTO_BRAND_COLOR, MementoMark } from "../src/components/ui";
import { INJECTED_CLIENT_HELPERS, tabBarInsetScript } from "../src/lib/injected-client-helpers";
import { matchTabForPath } from "../src/lib/webview-bridge";

function collectStyles(style: unknown): Record<string, unknown>[] {
  if (!style) return [];
  if (Array.isArray(style)) return style.flatMap(collectStyles);
  if (typeof style === "object") return [style as Record<string, unknown>];
  return [];
}

describe("mobile native glass surface", () => {
  beforeEach(() => {
    state.os = "ios";
    state.liquidGlassAvailable = false;
    state.liquidGlassProbeSpy.mockClear();
    resetLiquidGlassAvailabilityCacheForTest();
  });

  it("selects liquid glass on iOS 26+, BlurView on older iOS & Android, and solid when disabled", () => {
    expect(resolveMobileGlassMode("ios", true, true)).toBe("liquid-glass");
    expect(resolveMobileGlassMode("ios", false, true)).toBe("ios-blur");
    expect(resolveMobileGlassMode("android", false, true)).toBe("android-blur");
    expect(resolveMobileGlassMode("web", false, true)).toBe("solid");
    expect(resolveMobileGlassMode("ios", true, false)).toBe("solid");
    expect(resolveMobileGlassMode("android", false, false)).toBe("solid");
  });

  it("converts hex and rgb colors with alpha accurately for 1:1 surface parity", () => {
    expect(withAlpha("#fff", 0.5)).toBe("rgba(255, 255, 255, 0.5)");
    expect(withAlpha("#15131F", 0.76)).toBe("rgba(21, 19, 31, 0.76)");
    expect(withAlpha("rgb(98, 70, 201)", 0.36)).toBe("rgba(98, 70, 201, 0.36)");
    expect(withAlpha("rgba(10, 20, 30, 0.2)", 0.8)).toBe("rgba(10, 20, 30, 0.8)");
  });

  it("renders solid View when disabled, clear GlassView on iOS 26+, BlurView on older iOS, and dimezisBlurViewSdk31Plus on Android", () => {
    // 1) Disabled glass -> solid View with exact surface color
    const solidEl = GlassSurface({
      enabled: false,
      dark: false,
      surfaceColor: "#F7F9FC",
      borderColor: "#E0E4EC",
      children: "content",
    }) as ReactElement<{ style?: unknown }>;
    expect(solidEl.type).toBe("View");
    const solidStyles = collectStyles(solidEl.props.style);
    expect(solidStyles).toContainEqual(expect.objectContaining({ backgroundColor: "#F7F9FC", borderColor: "#E0E4EC" }));

    // 2) iOS 26+ Liquid Glass -> GlassView with glassEffectStyle="clear" (never "regular", never opacity: 0)
    state.os = "ios";
    state.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    const liquidEl = GlassSurface({
      enabled: true,
      dark: true,
      surfaceColor: "#191D2A",
      variant: "tabbar",
      children: "tabs",
    }) as ReactElement<{
      glassEffectStyle?: string;
      colorScheme?: string;
      isInteractive?: boolean;
      tintColor?: string;
      style?: unknown;
      children?: unknown[];
    }>;
    expect(liquidEl.type).toBe("GlassView");
    expect(liquidEl.props.glassEffectStyle).toBe("clear");
    expect(liquidEl.props.colorScheme).toBe("dark");
    expect(liquidEl.props.isInteractive).toBe(true);
    expect(liquidEl.props.tintColor).toBe("rgba(25, 29, 42, 0.3)");
    expect(collectStyles(liquidEl.props.style).some((s) => s.opacity === 0)).toBe(false);
    // Inner surface veil matches calibrated alpha (0.76 dark)
    const veilEl = (liquidEl.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(veilEl.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(25, 29, 42, 0.76)" }),
    );

    // 3) Older iOS -> native BlurView without Android blurTarget
    state.liquidGlassAvailable = false;
    resetLiquidGlassAvailabilityCacheForTest();
    const iosBlurEl = GlassSurface({
      enabled: true,
      dark: false,
      surfaceColor: "#FFFFFF",
      children: "tabs",
    }) as ReactElement<{ intensity?: number; tint?: string; blurMethod?: string }>;
    expect(iosBlurEl.type).toBe("BlurView");
    expect(iosBlurEl.props.intensity).toBe(70);
    expect(iosBlurEl.props.tint).toBe("light");
    expect(iosBlurEl.props.blurMethod).toBeUndefined();

    // 4) Android -> BlurView with dimezisBlurViewSdk31Plus and forwarded blurTarget ref
    state.os = "android";
    const blurTarget = { current: null } as unknown as React.RefObject<ComponentRef<typeof import("react-native").View> | null>;
    const androidBlurEl = GlassSurface({
      enabled: true,
      dark: true,
      surfaceColor: "#15131F",
      blurTarget,
      dense: true,
      children: "card",
    }) as ReactElement<{
      blurMethod?: string;
      blurReductionFactor?: number;
      blurTarget?: unknown;
      tint?: string;
      children?: unknown[];
    }>;
    expect(androidBlurEl.type).toBe("BlurView");
    expect(androidBlurEl.props.blurMethod).toBe("dimezisBlurViewSdk31Plus");
    expect(androidBlurEl.props.blurReductionFactor).toBe(4);
    expect(androidBlurEl.props.blurTarget).toBe(blurTarget);
    expect(androidBlurEl.props.tint).toBe("dark");
    const denseVeil = (androidBlurEl.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(denseVeil.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(21, 19, 31, 0.88)" }),
    );
  });

  it("maps primary and secondary web routes to the right bottom tab and syncs glass CSS variables", () => {
    expect(matchTabForPath("/ask")).toBe("ask");
    expect(matchTabForPath("/ask/123")).toBe("ask");
    expect(matchTabForPath("/memory")).toBe("memory");
    expect(matchTabForPath("/skills")).toBe("memory");
    expect(matchTabForPath("/skills/my-skill")).toBe("memory");
    expect(matchTabForPath("/daily")).toBe("daily");
    expect(matchTabForPath("/inbox")).toBe("inbox");
    expect(matchTabForPath("/tasks/run-1")).toBe("inbox");
    expect(matchTabForPath("/profile")).toBe("profile");
    expect(matchTabForPath("/devices/mac-1")).toBe("profile");
    expect(matchTabForPath("/auth/login")).toBeNull();

    // Injected helpers and inset publisher expose the glass tab bar contract
    expect(INJECTED_CLIENT_HELPERS).toContain("memento-glass-tabbar");
    expect(INJECTED_CLIENT_HELPERS).toContain("--aurora-surface-solid");
    expect(tabBarInsetScript({ inset: 76, compact: false, side: 0, bottom: 8 })).toContain("--memento-tabbar-inset");
  });

  it("caches iOS isLiquidGlassAvailable probe at module level across renders", () => {
    state.os = "ios";
    state.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    state.liquidGlassProbeSpy.mockClear();

    GlassSurface({ enabled: true, dark: false, children: "first" });
    GlassSurface({ enabled: true, dark: true, children: "second" });
    GlassSurface({ enabled: false, dark: false, children: "third" });

    expect(state.liquidGlassProbeSpy).toHaveBeenCalledTimes(1);
  });

  it("uses Aurora Dark #191D2A fallback in GlassSurface and solid #6246C9 brand mark without SVG linearGradient", () => {
    expect(DEFAULT_DARK_SURFACE).toBe("#191D2A");

    // 1) GlassSurface dark fallback (when surfaceColor is omitted) matches Aurora Dark --aurora-surface-solid (#191D2A)
    const fallbackSolidDark = GlassSurface({
      enabled: false,
      dark: true,
      children: "tabs",
    }) as ReactElement<{ style?: unknown }>;
    expect(collectStyles(fallbackSolidDark.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "#191D2A" }),
    );

    state.os = "ios";
    state.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    const fallbackLiquidDark = GlassSurface({
      enabled: true,
      dark: true,
      children: "tabs",
    }) as ReactElement<{ tintColor?: string; children?: unknown[] }>;
    expect(fallbackLiquidDark.props.tintColor).toBe("rgba(25, 29, 42, 0.3)");
    const fallbackVeil = (fallbackLiquidDark.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(fallbackVeil.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(25, 29, 42, 0.76)" }),
    );

    const glassSrc = readFileSync(join(__dirname, "../src/components/GlassSurface.tsx"), "utf8");
    expect(glassSrc).toContain("#191D2A");
    expect(glassSrc).not.toContain("#15131F");

    // 2) MementoMark uses solid #6246C9 brand color with zero SVG gradients
    expect(MEMENTO_BRAND_COLOR).toBe("#6246C9");
    const logoEl = MementoMark({ size: 52 }) as ReactElement<{ children?: ReactElement<{ fill?: string }>[] }>;
    expect(logoEl.type).toBe("Svg");
    const rectChild = logoEl.props.children?.find((child) => child.type === "Rect");
    expect(rectChild?.props.fill).toBe("#6246C9");

    const uiSrc = readFileSync(join(__dirname, "../src/components/ui.tsx"), "utf8");
    expect(uiSrc).not.toMatch(/<LinearGradient\b|<linearGradient\b/);
    expect(uiSrc).toContain("#6246C9");
  });
});
