/** Thinking levels an agent model id can end with ("gemini-4-argon-medium"). */
export const MODEL_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * The quota family of a model: Claude models by line (opus/sonnet/...), Antigravity models without their thinking
 * level ("gemini-4-argon-medium" → "gemini-4-argon", the levels share one quota), others as is.
 */
export function modelFamily(agent: string, model: string): string {
  const m = (model || "").trim().toLowerCase();
  if (agent === "claude") {
    for (const f of ["fable", "opus", "sonnet", "haiku"]) if (m.includes(f)) return f;
    return m;
  }
  if (agent === "antigravity") {
    const parts = m.split("-");
    if (parts.length > 1 && MODEL_EFFORTS.has(parts[parts.length - 1]!)) return parts.slice(0, -1).join("-");
    return m;
  }
  return m;
}
