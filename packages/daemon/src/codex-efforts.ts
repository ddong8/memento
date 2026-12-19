/** Codex's on-disk catalog mirrors model/list, using snake_case. Keep provider order. */
export function codexEfforts(model: Record<string, unknown>): string[] | undefined {
  const raw = model.supported_reasoning_levels ?? model.supportedReasoningEfforts;
  if (!Array.isArray(raw)) return undefined;
  const levels = new Set<string>();
  for (const item of raw) {
    const entry = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const value = typeof item === "string" ? item : entry.effort ?? entry.reasoningEffort;
    if (typeof value === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(value)) levels.add(value);
  }
  return levels.size || !raw.length ? [...levels] : undefined;
}
