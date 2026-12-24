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
  Defs: "Defs",
  G: "G",
  LinearGradient: "LinearGradient",
  Path: "Path",
  Rect: "Rect",
  Stop: "Stop",
}));

vi.mock("expo-blur", () => ({
  BlurView: "BlurView",
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  impactAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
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
  resolveCornerRadius,
  resolveMobileGlassMode,
  withAlpha,
} from "../src/components/GlassSurface";
import { Button, MEMENTO_BRAND_COLOR, MEMENTO_ICON_GRADIENT_STOPS, MementoMark } from "../src/components/ui";
import { INJECTED_CLIENT_HELPERS, tabBarInsetScript } from "../src/lib/injected-client-helpers";
import { getTheme, radius } from "../src/lib/theme";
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
    // 1) Disabled glass -> solid View with exact surface color + subtle continuous inner specular ring
    const solidEl = GlassSurface({
      enabled: false,
      dark: false,
      surfaceColor: "#F5F6F9",
      borderColor: "#E0E4EC",
      variant: "card",
      children: "content",
    }) as ReactElement<{ style?: unknown; children?: unknown[] }>;
    expect(solidEl.type).toBe("View");
    const solidStyles = collectStyles(solidEl.props.style);
    expect(solidStyles).toContainEqual(expect.objectContaining({ backgroundColor: "#F5F6F9", borderColor: "#E0E4EC" }));
    const solidRing = (solidEl.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(solidRing.props.style)).toContainEqual(
      expect.objectContaining({ borderRadius: 15.5, borderWidth: 0.5 }),
    );

    // 2) iOS 26+ Liquid Glass -> GlassView with calibrated translucent tint & inner veil + continuous rounded specular ring
    state.os = "ios";
    state.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    const liquidEl = GlassSurface({
      enabled: true,
      dark: true,
      surfaceColor: "#191D2A",
      variant: "tabbar",
      style: { borderRadius: 30 },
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
    expect(liquidEl.props.tintColor).toBe("rgba(25, 29, 42, 0.16)");
    expect(collectStyles(liquidEl.props.style).some((s) => s.opacity === 0)).toBe(false);
    // Inner surface veil matches calibrated liquid-glass alpha (0.44 dark) and wraps pill with continuous rounded specular ring
    const veilEl = (liquidEl.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(veilEl.props.style)).toContainEqual(
      expect.objectContaining({
        backgroundColor: "rgba(25, 29, 42, 0.44)",
        borderRadius: 29.5,
        borderWidth: 0.5,
      }),
    );

    // Dense iOS 26 liquid-glass pill uses dense alphas (tint 0.28, veil 0.72)
    const denseLiquidEl = GlassSurface({
      enabled: true,
      dark: false,
      surfaceColor: "#FFFFFF",
      variant: "tabbar",
      dense: true,
      children: "pill",
    }) as ReactElement<{ tintColor?: string; children?: unknown[] }>;
    expect(denseLiquidEl.props.tintColor).toBe("rgba(255, 255, 255, 0.28)");
    const denseLiquidVeil = (denseLiquidEl.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(denseLiquidVeil.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(255, 255, 255, 0.72)" }),
    );

    // 3) Older iOS -> native BlurView using systemChromeMaterialLight/Dark without Android blurTarget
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
    expect(iosBlurEl.props.tint).toBe("systemChromeMaterialLight");
    expect(iosBlurEl.props.blurMethod).toBeUndefined();

    const iosDarkBlurEl = GlassSurface({
      enabled: true,
      dark: true,
      surfaceColor: "#242426",
      children: "tabs",
    }) as ReactElement<{ tint?: string }>;
    expect(iosDarkBlurEl.props.tint).toBe("systemChromeMaterialDark");

    // Helper resolves explicit or default corner radius cleanly
    expect(resolveCornerRadius([{ borderRadius: 20 }, { borderRadius: 28 }], 16)).toBe(28);
    expect(resolveCornerRadius(undefined, 30)).toBe(30);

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

    // Injected helpers and inset publisher expose the glass tab bar contract and synced Aurora fallback colors
    expect(INJECTED_CLIENT_HELPERS).toContain("memento-glass-tabbar");
    expect(INJECTED_CLIENT_HELPERS).toContain("--aurora-surface-solid");
    expect(INJECTED_CLIENT_HELPERS).toContain("#70BCFF");
    expect(INJECTED_CLIENT_HELPERS).toContain("#0066CC");
    expect(INJECTED_CLIENT_HELPERS).toContain("#1C1C1E");
    expect(INJECTED_CLIENT_HELPERS).toContain("#242426");
    expect(INJECTED_CLIENT_HELPERS).toContain("#FFFFFF");
    expect(INJECTED_CLIENT_HELPERS).toContain("#E5E5EA");
    expect(INJECTED_CLIENT_HELPERS).toContain("#424245");
    expect(INJECTED_CLIENT_HELPERS).toContain("rgba(112, 188, 255, 0.15)");
    expect(INJECTED_CLIENT_HELPERS).toContain("rgba(0, 113, 227, 0.09)");
    expect(INJECTED_CLIENT_HELPERS).toContain("rgba(255, 255, 255, 0.18)");
    expect(INJECTED_CLIENT_HELPERS).toContain("rgba(0, 0, 0, 0.145)");
    expect(INJECTED_CLIENT_HELPERS).not.toContain("#5B45C2");
    expect(INJECTED_CLIENT_HELPERS).not.toContain("#A594F9");
    expect(INJECTED_CLIENT_HELPERS).not.toContain("#6246C9");
    expect(INJECTED_CLIENT_HELPERS).not.toContain("#A78BFA");
    expect(INJECTED_CLIENT_HELPERS).not.toContain("#10121B");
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

  it("uses Aurora Dark #242426 fallback in GlassSurface, official 3-stop App Icon gradient in MementoMark, and solid UI controls", () => {
    expect(DEFAULT_DARK_SURFACE).toBe("#242426");

    // 1) GlassSurface dark fallback (when surfaceColor is omitted) matches Aurora Dark --aurora-surface-solid (#242426)
    const fallbackSolidDark = GlassSurface({
      enabled: false,
      dark: true,
      children: "tabs",
    }) as ReactElement<{ style?: unknown }>;
    expect(collectStyles(fallbackSolidDark.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "#242426" }),
    );

    state.os = "ios";
    state.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    const fallbackLiquidDark = GlassSurface({
      enabled: true,
      dark: true,
      children: "tabs",
    }) as ReactElement<{ tintColor?: string; children?: unknown[] }>;
    expect(fallbackLiquidDark.props.tintColor).toBe("rgba(36, 36, 38, 0.16)");
    const fallbackVeil = (fallbackLiquidDark.props.children as ReactElement<{ style?: unknown }>[])[0]!;
    expect(collectStyles(fallbackVeil.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(36, 36, 38, 0.44)" }),
    );

    const glassSrc = readFileSync(join(__dirname, "../src/components/GlassSurface.tsx"), "utf8");
    expect(glassSrc).toContain("#242426");
    expect(glassSrc).not.toContain("#15131F");

    // 2) MementoMark restores official 3-stop App Icon gradient (#7C3AED / #EC4899 / #06B6D4) with optional solid fallback
    expect(MEMENTO_ICON_GRADIENT_STOPS).toEqual(["#7C3AED", "#EC4899", "#06B6D4"]);
    expect(MEMENTO_BRAND_COLOR).toBe("#0071E3");

    const logoEl = MementoMark({ size: 52 }) as ReactElement<{ children?: (ReactElement<Record<string, unknown>> | false | null)[] }>;
    expect(logoEl.type).toBe("Svg");
    const children = (logoEl.props.children ?? []).filter(Boolean) as ReactElement<Record<string, unknown>>[];
    const defsChild = children.find((child) => child.type === "Defs");
    expect(defsChild).toBeDefined();
    const gradientEl = defsChild?.props.children as ReactElement<{ id?: string; x1?: string; y1?: string; x2?: string; y2?: string; children?: ReactElement<{ offset?: string; stopColor?: string }>[] }>;
    expect(gradientEl.type).toBe("LinearGradient");
    expect(gradientEl.props.id).toBe("memento-app-icon");
    expect(gradientEl.props.x1).toBe("0");
    expect(gradientEl.props.y1).toBe("0");
    expect(gradientEl.props.x2).toBe("1");
    expect(gradientEl.props.y2).toBe("1");
    expect(gradientEl.props.children?.map((s) => [s.props.offset, s.props.stopColor])).toEqual([
      ["0%", "#7C3AED"],
      ["55%", "#EC4899"],
      ["100%", "#06B6D4"],
    ]);
    const rectChild = children.find((child) => child.type === "Rect");
    expect(rectChild?.props.fill).toBe("url(#memento-app-icon)");

    // Explicit color prop still falls back to monochrome solid fill
    const monoLogoEl = MementoMark({ size: 52, color: MEMENTO_BRAND_COLOR }) as ReactElement<{ children?: (ReactElement<Record<string, unknown>> | false | null)[] }>;
    const monoChildren = (monoLogoEl.props.children ?? []).filter(Boolean) as ReactElement<Record<string, unknown>>[];
    expect(monoChildren.find((child) => child.type === "Defs")).toBeUndefined();
    expect(monoChildren.find((child) => child.type === "Rect")?.props.fill).toBe("#0071E3");

    // 3) UI controls (Button / Note) stay strictly solid with zero decorative gradients and synced palette
    expect(radius.card).toBe(16);
    const lightTheme = getTheme("light");
    const darkTheme = getTheme("dark");
    expect(lightTheme.bg).toBe("#FFFFFF");
    expect(lightTheme.bgGrouped).toBe("#F5F5F7");
    expect(lightTheme.surface).toBe("#FFFFFF");
    expect(lightTheme.surfaceElevated).toBe("#FFFFFF");
    expect(lightTheme.surfaceControl).toBe("#FFFFFF");
    expect(lightTheme.surfaceMute).toBe("#F5F5F7");
    expect(lightTheme.wechat).toBe("#058240");
    expect(lightTheme.border).toBe("rgba(0, 0, 0, 0.08)");
    expect(lightTheme.borderSubtle).toBe("rgba(0, 0, 0, 0.055)");
    expect(lightTheme.borderStrong).toBe("rgba(0, 0, 0, 0.145)");
    expect(lightTheme.scrim).toBe("rgba(0, 0, 0, 0.42)");
    expect(lightTheme.shadowColor).toBe("#000000");
    expect(lightTheme.fg1).toBe("#1D1D1F");
    expect(lightTheme.fg2).toBe("#424245");
    expect(lightTheme.fg3).toBe("#515154");
    expect(lightTheme.fg4).toBe("#6E6E73");
    expect(lightTheme.accent).toBe("#0066CC");
    expect(lightTheme.accentPrimary).toBe("#0071E3");
    expect(lightTheme.accentSoft).toBe("rgba(0, 113, 227, 0.09)");
    expect(lightTheme.success).toBe("#007D4F");
    expect(lightTheme.successSoft).toBe("rgba(0, 125, 79, 0.09)");
    expect(lightTheme.info).toBe("#0071A4");
    expect(lightTheme.infoSoft).toBe("rgba(0, 113, 164, 0.09)");
    expect(lightTheme.infoBorder).toBe("rgba(0, 113, 164, 0.22)");
    expect(lightTheme.danger).toBe("#D70015");
    expect(lightTheme.dangerSoft).toBe("rgba(215, 0, 21, 0.09)");
    expect(lightTheme.dangerBorder).toBe("rgba(215, 0, 21, 0.22)");
    expect(lightTheme.warn).toBe("#AD5200");
    expect(lightTheme.warnSoft).toBe("rgba(173, 82, 0, 0.095)");
    expect(lightTheme.warnBorder).toBe("rgba(173, 82, 0, 0.22)");
    expect(lightTheme.code).toBe("#F5F5F7");
    expect(darkTheme.bg).toBe("#1C1C1E");
    expect(darkTheme.bgGrouped).toBe("#161618");
    expect(darkTheme.surface).toBe("#242426");
    expect(darkTheme.surfaceElevated).toBe("#2C2C2E");
    expect(darkTheme.surfaceControl).toBe("#3A3A3C");
    expect(darkTheme.surfaceMute).toBe("#2C2C2E");
    expect(darkTheme.wechat).toBe("#067A3B");
    expect(darkTheme.border).toBe("rgba(255, 255, 255, 0.10)");
    expect(darkTheme.borderSubtle).toBe("rgba(255, 255, 255, 0.06)");
    expect(darkTheme.borderStrong).toBe("rgba(255, 255, 255, 0.18)");
    expect(darkTheme.fg1).toBe("#F5F5F7");
    expect(darkTheme.fg2).toBe("#E5E5EA");
    expect(darkTheme.fg3).toBe("#C7C7CC");
    expect(darkTheme.fg4).toBe("#B6B6BC");
    expect(darkTheme.accent).toBe("#70BCFF");
    expect(darkTheme.accentPrimary).toBe("#0071E3");
    expect(darkTheme.accentSoft).toBe("rgba(112, 188, 255, 0.15)");
    expect(darkTheme.code).toBe("#161618");
    expect(darkTheme.info).toBe("#64D2FF");
    expect(darkTheme.infoSoft).toBe("rgba(100, 210, 255, 0.14)");
    expect(darkTheme.infoBorder).toBe("rgba(100, 210, 255, 0.28)");
    expect(darkTheme.danger).toBe("#FF8C82");
    expect(darkTheme.dangerSoft).toBe("rgba(255, 140, 130, 0.15)");
    expect(darkTheme.dangerBorder).toBe("rgba(255, 140, 130, 0.28)");
    expect(darkTheme.warn).toBe("#FFB340");
    expect(darkTheme.warnSoft).toBe("rgba(255, 179, 64, 0.14)");
    expect(darkTheme.warnBorder).toBe("rgba(255, 179, 64, 0.28)");
    expect(darkTheme.success).toBe("#34D860");
    expect(darkTheme.successSoft).toBe("rgba(52, 216, 96, 0.14)");

    const lightPrimaryBtn = Button({ variant: "primary", theme: lightTheme, children: "继续" }) as ReactElement<{
      style: (s: { pressed: boolean }) => Record<string, unknown>;
    }>;
    expect(lightPrimaryBtn.type).toBe("Pressable");
    expect(lightPrimaryBtn.props.style({ pressed: false }).backgroundColor).toBe("#0071E3");

    const darkPrimaryBtn = Button({ variant: "primary", theme: darkTheme, children: "继续" }) as ReactElement<{
      style: (s: { pressed: boolean }) => Record<string, unknown>;
    }>;
    expect(darkPrimaryBtn.props.style({ pressed: false }).backgroundColor).toBe("#0071E3");

    const uiSrc = readFileSync(join(__dirname, "../src/components/ui.tsx"), "utf8");
    const controlsSection = uiSrc.slice(uiSrc.indexOf("export function Button"));
    expect(controlsSection).not.toMatch(/LinearGradient|linear-gradient|radial-gradient/i);
  });
});
