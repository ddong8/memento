import { useColorScheme } from "react-native";

/** Unified Aurora palette paired with the Memento App Icon, synced 1:1 with Web & Desktop (zero UI gradients). */
const light = {
  bg: "#F5F6F9",
  surface: "#FFFFFF",
  surfaceMute: "#EDF1F7",
  border: "rgba(24, 18, 42, 0.085)",
  borderStrong: "rgba(24, 18, 42, 0.14)",
  fg1: "#141824",
  fg2: "#343D52",
  fg3: "#59657B",
  fg4: "#657088",
  accent: "#5B45C2",
  accentPrimary: "#1D2230",
  accentSoft: "rgba(91, 69, 194, 0.085)",
  onAccent: "#FFFFFF",
  info: "#5B21B6",
  infoSoft: "rgba(91, 69, 194, 0.085)",
  infoBorder: "rgba(91, 69, 194, 0.22)",
  danger: "#DC2626",
  dangerSoft: "rgba(220, 38, 38, 0.09)",
  dangerBorder: "rgba(220, 38, 38, 0.20)",
  warn: "#B45309",
  warnSoft: "rgba(217, 119, 6, 0.10)",
  warnBorder: "rgba(217, 119, 6, 0.22)",
  success: "#059669",
  successSoft: "rgba(5, 150, 105, 0.10)",
  wechat: "#07C160",
  wechatFg: "#058240",
  wechatBorder: "#07C160",
  onWechat: "#FFFFFF",
  code: "#F0F3F8",
};

const dark: typeof light = {
  bg: "#131620",
  surface: "#191D2A",
  surfaceMute: "#212636",
  border: "rgba(255, 255, 255, 0.10)",
  borderStrong: "rgba(255, 255, 255, 0.16)",
  fg1: "#F5F4FA",
  fg2: "#CDD4E3",
  fg3: "#A6B1C6",
  fg4: "#94A0B8",
  accent: "#A594F9",
  accentPrimary: "#5648B8",
  accentSoft: "rgba(165, 148, 249, 0.14)",
  onAccent: "#FFFFFF",
  info: "#DDD6FE",
  infoSoft: "rgba(165, 148, 249, 0.14)",
  infoBorder: "rgba(165, 148, 249, 0.28)",
  danger: "#F87171",
  dangerSoft: "rgba(248, 113, 113, 0.14)",
  dangerBorder: "rgba(248, 113, 113, 0.26)",
  warn: "#FBBF24",
  warnSoft: "rgba(251, 191, 36, 0.14)",
  warnBorder: "rgba(251, 191, 36, 0.26)",
  success: "#34D399",
  successSoft: "rgba(52, 211, 153, 0.14)",
  wechat: "#07B85B",
  wechatFg: "#34D37C",
  wechatBorder: "#34D37C",
  onWechat: "#FFFFFF",
  code: "#13111C",
};

export type Theme = typeof light & { scheme: "light" | "dark" };

export function getTheme(scheme: "light" | "dark"): Theme {
  return { ...(scheme === "dark" ? dark : light), scheme };
}

export function useTheme(): Theme {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  return getTheme(scheme);
}

export const radius = { card: 14, control: 10, chip: 8 };
