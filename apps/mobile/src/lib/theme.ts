import { useColorScheme } from "react-native";

/** Unified Aurora palette paired with the Memento App Icon, synced 1:1 with Web & Desktop (zero UI gradients). */
const light = {
  bg: "#F8F8FA",
  surface: "#FFFFFF",
  surfaceElevated: "#FFFFFF",
  surfaceMute: "#EFF0F3",
  border: "rgba(20, 24, 36, 0.085)",
  borderSubtle: "rgba(20, 24, 36, 0.055)",
  borderStrong: "rgba(20, 24, 36, 0.145)",
  hairline: "rgba(255, 255, 255, 0.88)",
  scrim: "rgba(15, 23, 42, 0.45)",
  shadowColor: "#0F172A",
  fg1: "#14161B",
  fg2: "#373C47",
  fg3: "#575E6E",
  fg4: "#666E80",
  accent: "#2B4C7E",
  accentPrimary: "#181A20",
  accentSoft: "rgba(43, 76, 126, 0.085)",
  onAccent: "#FFFFFF",
  info: "#3B6EA5",
  infoSoft: "rgba(59, 110, 165, 0.09)",
  infoBorder: "rgba(59, 110, 165, 0.22)",
  danger: "#B83232",
  dangerSoft: "rgba(184, 50, 50, 0.085)",
  dangerBorder: "rgba(184, 50, 50, 0.20)",
  warn: "#9A5B13",
  warnSoft: "rgba(154, 91, 19, 0.09)",
  warnBorder: "rgba(154, 91, 19, 0.22)",
  success: "#16654A",
  successSoft: "rgba(22, 101, 74, 0.085)",
  wechat: "#07C160",
  wechatFg: "#058240",
  wechatBorder: "#07C160",
  onWechat: "#FFFFFF",
  code: "#EFF1F5",
};

const dark: typeof light = {
  bg: "#121418",
  surface: "#181B21",
  surfaceElevated: "#20242C",
  surfaceMute: "#1D2028",
  border: "rgba(255, 255, 255, 0.10)",
  borderSubtle: "rgba(255, 255, 255, 0.06)",
  borderStrong: "rgba(255, 255, 255, 0.16)",
  hairline: "rgba(255, 255, 255, 0.08)",
  scrim: "rgba(0, 0, 0, 0.56)",
  shadowColor: "#000000",
  fg1: "#F3F4F6",
  fg2: "#C8CDD6",
  fg3: "#9DA4B2",
  fg4: "#8B93A3",
  accent: "#93B1D8",
  accentPrimary: "#2F5284",
  accentSoft: "rgba(147, 177, 216, 0.13)",
  onAccent: "#FFFFFF",
  info: "#7AA7D8",
  infoSoft: "rgba(122, 167, 216, 0.13)",
  infoBorder: "rgba(122, 167, 216, 0.26)",
  danger: "#E07A7A",
  dangerSoft: "rgba(224, 122, 122, 0.13)",
  dangerBorder: "rgba(224, 122, 122, 0.26)",
  warn: "#E0B06A",
  warnSoft: "rgba(224, 176, 106, 0.13)",
  warnBorder: "rgba(224, 176, 106, 0.26)",
  success: "#6EC4A3",
  successSoft: "rgba(110, 196, 163, 0.13)",
  wechat: "#07B85B",
  wechatFg: "#34D37C",
  wechatBorder: "#34D37C",
  onWechat: "#FFFFFF",
  code: "#0F1115",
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

export const radius = { card: 14, control: 10, chip: 8, sheet: 20, pill: 9999 };
