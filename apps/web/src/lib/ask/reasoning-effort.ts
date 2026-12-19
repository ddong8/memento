import type { AgentCapabilities, AgentEffortOption } from "../api-types";

const captions: Record<string, [string, string]> = {
  low: ["快速", "Fast"],
  medium: ["标准", "Balanced"],
  high: ["深度推理", "Deep reasoning"],
  xhigh: ["超高强度", "Extra high reasoning"],
  max: ["最大推理深度", "Maximum depth"],
  ultra: ["最大深度，自动分派子任务", "Maximum depth with delegation"],
  persistent: ["持续推进长任务", "Keep working on long tasks"],
};

function supported(caps: AgentCapabilities | null | undefined, model: string) {
  if (caps?.tool !== "codex") return undefined;
  return caps.models?.find(m => m.id === model)?.reasoning_efforts ??
    (!model ? caps.models?.find(m => m.id === caps.default_model)?.reasoning_efforts : undefined);
}

export function compatibleEffort(mode: string, caps: AgentCapabilities | null | undefined, model: string, effort: string) {
  const allowed = mode === "codex" ? supported(caps, model) : undefined;
  return allowed && !allowed.includes(effort) ? "" : effort;
}

export function effortChoices(mode: string, caps: AgentCapabilities | null | undefined, model: string, zh: boolean): AgentEffortOption[] {
  const options = caps?.effort_options ?? [];
  if (mode !== "codex" && options.length) return options;
  const levels = mode === "codex" ? supported(caps, model) : undefined;
  // Older clients only advertised a fixed Low–High list. Never extend a model's own catalog.
  const fallback = mode === "codex" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
  const legacy = caps?.tool === mode && !caps.models?.some(m => m.reasoning_efforts)
    ? options.map(o => o.id).filter(Boolean) : [];
  const ids = levels ?? [...new Set([...fallback, ...legacy])];
  return [
    { id: "", name: zh ? "默认思考强度（跟随配置）" : "Default effort" },
    ...ids.map(id => ({
      id,
      name: id === "xhigh" ? "XHigh" : id.charAt(0).toUpperCase() + id.slice(1),
      desc: captions[id]?.[zh ? 0 : 1],
    })),
  ];
}
