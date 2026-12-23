import { useColorScheme } from "react-native";

/** Unified Apple-inspired Aurora palette paired with the Memento App Icon, synced 1:1 with Web & Desktop (zero UI gradients). */
const light = {
  bg: "#FFFFFF",
  bgGrouped: "#F5F5F7",
  surface: "#FFFFFF",
  surfaceElevated: "#FFFFFF",
  surfaceControl: "#FFFFFF",
  surfaceMute: "#F5F5F7",
  border: "rgba(0, 0, 0, 0.08)",
  borderSubtle: "rgba(0, 0, 0, 0.055)",
  borderStrong: "rgba(0, 0, 0, 0.145)",
  hairline: "rgba(255, 255, 255, 0.88)",
  scrim: "rgba(0, 0, 0, 0.42)",
  shadowColor: "#000000",
  fg1: "#1D1D1F",
  fg2: "#424245",
  fg3: "#515154",
  fg4: "#6E6E73",
  accent: "#0066CC",
  accentPrimary: "#0071E3",
  accentSoft: "rgba(0, 113, 227, 0.09)",
  onAccent: "#FFFFFF",
  info: "#0071A4",
  infoSoft: "rgba(0, 113, 164, 0.09)",
  infoBorder: "rgba(0, 113, 164, 0.22)",
  danger: "#D70015",
  dangerSoft: "rgba(215, 0, 21, 0.09)",
  dangerBorder: "rgba(215, 0, 21, 0.22)",
  warn: "#AD5200",
  warnSoft: "rgba(173, 82, 0, 0.095)",
  warnBorder: "rgba(173, 82, 0, 0.22)",
  success: "#007D4F",
  successSoft: "rgba(0, 125, 79, 0.09)",
  wechat: "#058240",
  wechatFg: "#058240",
  wechatBorder: "#058240",
  onWechat: "#FFFFFF",
  code: "#F5F5F7",
};

const dark: typeof light = {
  bg: "#1C1C1E",
  bgGrouped: "#161618",
  surface: "#242426",
  surfaceElevated: "#2C2C2E",
  surfaceControl: "#3A3A3C",
  surfaceMute: "#2C2C2E",
  border: "rgba(255, 255, 255, 0.10)",
  borderSubtle: "rgba(255, 255, 255, 0.06)",
  borderStrong: "rgba(255, 255, 255, 0.18)",
  hairline: "rgba(255, 255, 255, 0.08)",
  scrim: "rgba(0, 0, 0, 0.56)",
  shadowColor: "#000000",
  fg1: "#F5F5F7",
  fg2: "#E5E5EA",
  fg3: "#C7C7CC",
  fg4: "#B6B6BC",
  accent: "#70BCFF",
  accentPrimary: "#0071E3",
  accentSoft: "rgba(112, 188, 255, 0.15)",
  onAccent: "#FFFFFF",
  info: "#64D2FF",
  infoSoft: "rgba(100, 210, 255, 0.14)",
  infoBorder: "rgba(100, 210, 255, 0.28)",
  danger: "#FF8C82",
  dangerSoft: "rgba(255, 140, 130, 0.15)",
  dangerBorder: "rgba(255, 140, 130, 0.28)",
  warn: "#FFB340",
  warnSoft: "rgba(255, 179, 64, 0.14)",
  warnBorder: "rgba(255, 179, 64, 0.28)",
  success: "#34D860",
  successSoft: "rgba(52, 216, 96, 0.14)",
  wechat: "#067A3B",
  wechatFg: "#34D37C",
  wechatBorder: "#34D37C",
  onWechat: "#FFFFFF",
  code: "#161618",
};

export interface ShadowPreset {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
}

export interface ThemeShadows {
  control: ShadowPreset;
  card: ShadowPreset;
  popover: ShadowPreset;
}

const lightShadows: ThemeShadows = {
  control: {
    shadowColor: light.shadowColor,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 3,
    elevation: 1,
  },
  card: {
    shadowColor: light.shadowColor,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.07,
    shadowRadius: 12,
    elevation: 2,
  },
  popover: {
    shadowColor: light.shadowColor,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.16,
    shadowRadius: 28,
    elevation: 8,
  },
};

const darkShadows: ThemeShadows = {
  control: {
    shadowColor: dark.shadowColor,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.28,
    shadowRadius: 3,
    elevation: 1,
  },
  card: {
    shadowColor: dark.shadowColor,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.36,
    shadowRadius: 18,
    elevation: 3,
  },
  popover: {
    shadowColor: dark.shadowColor,
    shadowOffset: { width: 0, height: 16 },
    shadowOpacity: 0.52,
    shadowRadius: 32,
    elevation: 10,
  },
};

export type Theme = typeof light & {
  scheme: "light" | "dark";
  shadows: ThemeShadows;
};

export function getTheme(scheme: "light" | "dark"): Theme {
  const palette = scheme === "dark" ? dark : light;
  const shadows = scheme === "dark" ? darkShadows : lightShadows;
  return { ...palette, scheme, shadows };
}

export function useTheme(): Theme {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  return getTheme(scheme);
}

export const radius = { card: 16, control: 10, chip: 8, sheet: 20, pill: 9999 };
