"use client";

import { useTheme } from "@/lib/theme-context";

/**
 * Restrained macOS-style atmospheric ambient canvas harmonized with the Memento App Icon
 * (violet #7C3AED, soft rose #EC4899, whisper cyan #06B6D4).
 *
 * Static diffused light fields (zero continuous keyframe animation / zero GPU drain) give
 * frosted glass cards, sidebars, and headers genuine macOS translucency and depth to refract.
 * Hidden automatically in Arc/Baseline skins or when the user disables frosted glass.
 */
export function AuroraBackdrop() {
  const { skin, theme, glass } = useTheme();
  if (skin !== "aurora" || !glass) return null;

  const isDark = theme === "dark";
  // Pre-diffused single-hue radial fields avoid real-time CSS `filter: blur(130-145px)` GPU passes,
  // which previously pushed Electron's GPU process to ~55% CPU during live streaming updates while
  // keeping the exact same subtle ambient translucency behind frosted glass surfaces.
  const violetAlpha = isDark ? 0.14 : 0.075;
  const roseAlpha = isDark ? 0.095 : 0.052;
  const cyanAlpha = isDark ? 0.085 : 0.048;

  return (
    <div
      aria-hidden="true"
      className="memento-aurora-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: -1,
        pointerEvents: "none",
        overflow: "hidden",
        contain: "strict",
        backgroundImage: [
          `radial-gradient(640px circle at 12% 8%, rgba(124, 58, 237, ${violetAlpha}) 0%, rgba(124, 58, 237, 0) 68%)`,
          `radial-gradient(560px circle at 88% 28%, rgba(236, 72, 153, ${roseAlpha}) 0%, rgba(236, 72, 153, 0) 68%)`,
          `radial-gradient(600px circle at 52% 96%, rgba(6, 182, 212, ${cyanAlpha}) 0%, rgba(6, 182, 212, 0) 68%)`,
        ].join(", "),
      }}
    />
  );
}
