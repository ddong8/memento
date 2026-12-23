/** Compact ASCII token count for tight UI slots such as calendar cells (always <= 6 chars). */
export function formatTokenCompact(n: number | null | undefined): string {
  const val = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  if (val === 0) return "0";
  if (val >= 1_000_000_000) {
    const b = val / 1_000_000_000;
    return `${b >= 100 ? b.toFixed(0) : b >= 10 ? b.toFixed(1) : b.toFixed(2)}B`;
  }
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    return `${m >= 100 ? m.toFixed(0) : m >= 10 ? m.toFixed(1) : m.toFixed(1)}M`;
  }
  if (val >= 1_000) {
    const k = val / 1_000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}K`;
  }
  return String(val);
}

/** Locale-aware readable token summary for overview cards and single-day breakdowns. */
export function formatTokenReadable(n: number | null | undefined, locale = "zh-CN"): string {
  const val = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  if (val === 0) return "0";
  const isZh = locale.toLowerCase().startsWith("zh");
  if (isZh) {
    if (val >= 100_000_000) {
      const yi = val / 100_000_000;
      return `${yi >= 100 ? yi.toFixed(1) : yi.toFixed(2)} 亿`;
    }
    if (val >= 10_000) {
      const wan = val / 10_000;
      return `${wan >= 100 ? wan.toFixed(0) : wan.toFixed(1)} 万`;
    }
    return val.toLocaleString("zh-CN");
  }
  return formatTokenCompact(val);
}

/** Cache read share across total prompt tokens (input + cache_read + cache_write), in 0..100%. */
export function computeTokenCacheHitPct(input: number, cacheRead: number, cacheWrite: number): number | null {
  const promptTotal = Math.max(0, input) + Math.max(0, cacheRead) + Math.max(0, cacheWrite);
  if (promptTotal <= 0) return null;
  return Math.round((Math.max(0, cacheRead) / promptTotal) * 1000) / 10;
}
