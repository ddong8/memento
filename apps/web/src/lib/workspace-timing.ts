import { logWebDiagIfUnexpected } from "@/lib/diag-log";
// Bounded, local User Timing entries. Never include prompts, device IDs or document IDs.
export function recordTiming(metric: "ask.firstResponse" | "ask.resume" | "memory.search" | "document.load", start: number) {
  const name = "memento." + metric;
  try {
    if (performance.getEntriesByName(name, "measure").length >= 100) performance.clearMeasures(name);
    performance.measure(name, { start, end: performance.now() });
  } catch (err) { logWebDiagIfUnexpected("workspace-timing:recordTiming", err); }
}
