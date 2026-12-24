"use client";

import type { CSSProperties } from "react";

/**
 * Memento official App Icon mark — 1:1 parity with public/favicon.svg and native App Icons
 * (solid Apple Studio Blue #0071E3 rounded-square emblem with double white four-point sparkles).
 */
export const MEMENTO_BRAND_COLOR = "#0071E3";

export function MementoMark({
  size = 32,
  radius,
  tone = "accent",
  style,
}: {
  size?: number;
  radius?: number;
  /** "accent" renders the official Apple Blue App Icon tile; "mono" renders bare sparkles in currentColor. */
  tone?: "accent" | "mono";
  style?: CSSProperties;
}) {
  if (tone === "mono") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, display: "block", ...style }}
      >
        <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" />
        <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z" />
      </svg>
    );
  }

  const r = radius ?? Math.round(size * 0.225);
  const svgR = Math.round((r / size) * 64);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      style={{ flexShrink: 0, display: "block", ...style }}
    >
      <rect x="0" y="0" width="64" height="64" rx={svgR} fill={MEMENTO_BRAND_COLOR} />
      <g
        transform="translate(32, 32) scale(1.45) translate(-14, -11.5)"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" />
        <path d="M19 14l.7 2.3L22 17l-2.3.7L19 20l-.7-2.3L16 17l2.3-.7z" />
      </g>
    </svg>
  );
}
