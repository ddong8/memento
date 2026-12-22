import { useColorScheme } from "react-native";

/** Unified Aurora palette paired with the Memento App Icon, synced 1:1 with Web & Desktop (zero UI gradients). */
const light = {
  bg: "#FFFFFF",
  surface: "#FFFFFF",
  surfaceElevated: "#FFFFFF",
  surfaceMute: "#F4F6FA",
  border: "rgba(20, 24, 36, 0.085)",
  borderSubtle: "rgba(20, 24, 36, 0.055)",
  borderStrong: "rgba(20, 24, 36, 0.145)",
  hairline: "rgba(255, 255, 255, 0.88)",
  scrim: "rgba(15, 23, 42, 0.45)",
  shadowColor: "#0F172A",
  fg1: "#0F172A",
  fg2: "#334155",
  fg3: "#475569",
  fg4: "#64748B",
  accent: "#0071E3",
  accentPrimary: "#0071E3",
  accentSoft: "rgba(0, 113, 227, 0.085)",
  onAccent: "#FFFFFF",
  info: "#027A9E",
  infoSoft: "rgba(2, 122, 158, 0.09)",
  infoBorder: "rgba(2, 122, 158, 0.22)",
  danger: "#D92D20",
  dangerSoft: "rgba(217, 45, 32, 0.09)",
  dangerBorder: "rgba(217, 45, 32, 0.22)",
  warn: "#B95B00",
  warnSoft: "rgba(185, 91, 0, 0.095)",
  warnBorder: "rgba(185, 91, 0, 0.22)",
  success: "#0A7B56",
  successSoft: "rgba(10, 123, 86, 0.09)",
  wechat: "#07C160",
  wechatFg: "#058240",
  wechatBorder: "#07C160",
  onWechat: "#FFFFFF",
  code: "#F4F7FB",
};

const dark: typeof light = {
  bg: "#161920",
  surface: "#1E222B",
  surfaceElevated: "#262B36",
  surfaceMute: "#212630",
  border: "rgba(255, 255, 255, 0.10)",
  borderSubtle: "rgba(255, 255, 255, 0.06)",
  borderStrong: "rgba(255, 255, 255, 0.16)",
  hairline: "rgba(255, 255, 255, 0.08)",
  scrim: "rgba(0, 0, 0, 0.56)",
  shadowColor: "#000000",
  fg1: "#F8FAFC",
  fg2: "#D8E1EC",
  fg3: "#AAB6C8",
  fg4: "#94A3B8",
  accent: "#409CFF",
  accentPrimary: "#0071E3",
  accentSoft: "rgba(64, 156, 255, 0.14)",
  onAccent: "#FFFFFF",
  info: "#38BDF8",
  infoSoft: "rgba(56, 189, 248, 0.14)",
  infoBorder: "rgba(56, 189, 248, 0.28)",
  danger: "#FF6961",
  dangerSoft: "rgba(255, 105, 97, 0.14)",
  dangerBorder: "rgba(255, 105, 97, 0.28)",
  warn: "#FFB340",
  warnSoft: "rgba(255, 179, 64, 0.14)",
  warnBorder: "rgba(255, 179, 64, 0.28)",
  success: "#30D158",
  successSoft: "rgba(48, 209, 88, 0.14)",
  wechat: "#07B85B",
  wechatFg: "#34D37C",
  wechatBorder: "#34D37C",
  onWechat: "#FFFFFF",
  code: "#11141B",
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
