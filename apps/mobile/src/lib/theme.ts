import { useColorScheme } from "react-native";

/** Unified Aurora palette paired with the Memento App Icon, synced 1:1 with Web & Desktop (zero UI gradients). */
const light = {
  bg: "#F6F5FA",
  surface: "#FFFFFF",
  surfaceMute: "#EFEBF8",
  border: "rgba(24, 18, 42, 0.085)",
  borderStrong: "rgba(24, 18, 42, 0.14)",
  fg1: "#14121E",
  fg2: "#3A354B",
  fg3: "#625C75",
  fg4: "#746E88",
  accent: "#7C3AED",
  accentPrimary: "#7C3AED",
  accentSoft: "rgba(124, 58, 237, 0.10)",
  onAccent: "#FFFFFF",
  info: "#5B21B6",
  infoSoft: "rgba(124, 58, 237, 0.09)",
  infoBorder: "rgba(124, 58, 237, 0.22)",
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
  code: "#F3F1F9",
};

const dark: typeof light = {
  bg: "#0B0A12",
  surface: "#15131F",
  surfaceMute: "#1B1827",
  border: "rgba(255, 255, 255, 0.10)",
  borderStrong: "rgba(255, 255, 255, 0.16)",
  fg1: "#F5F4FA",
  fg2: "#CBC7DB",
  fg3: "#9993AD",
  fg4: "#817B96",
  accent: "#A78BFA",
  accentPrimary: "#7C3AED",
  accentSoft: "rgba(167, 139, 250, 0.15)",
  onAccent: "#FFFFFF",
  info: "#DDD6FE",
  infoSoft: "rgba(167, 139, 250, 0.14)",
  infoBorder: "rgba(167, 139, 250, 0.28)",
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
