/** Normalized UI locale supported by @memento/core user-facing strings. */
export type CoreLocale = "zh" | "en";

/**
 * Normalize an optional locale string (e.g. "en", "en-US", "en_GB", "zh", "zh-CN")
 * into a supported {@link CoreLocale}. Defaults to `"zh"` for backwards compatibility.
 */
export function resolveCoreLocale(locale?: string | null): CoreLocale {
  if (!locale) return "zh";
  const normalized = locale.trim().toLowerCase();
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  return "zh";
}
