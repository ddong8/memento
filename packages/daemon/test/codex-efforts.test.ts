import { codexConfigValues } from "../src/capabilities.js";
import { nextModel } from "../src/model-limits.js";
import { expect, it } from "vitest";
import { codexEfforts } from "../src/codex-efforts.js";
import { codexArgs } from "../src/task-adapters.js";

it("retains advertised efforts and passes them to new and resumed Codex turns unchanged", () => {
  const ids = ["low", "high", "xhigh", "max", "ultra", "persistent", "future"];
  expect(codexEfforts({ supported_reasoning_levels: ids.map(effort => ({ effort })) })).toEqual(ids);
  expect(codexEfforts({ supportedReasoningEfforts: ids.map(reasoningEffort => ({ reasoningEffort })) })).toEqual(ids);
  for (const effort of ids) {
    for (const sessionId of ["", "existing"]) {
      const args = codexArgs({ runner: "runner", codex: "codex", effort, prompt: "test", sessionId });
      expect(args[args.indexOf("--effort") + 1]).toBe(effort);
    }
  }
  expect(codexEfforts({ supported_reasoning_levels: ["high", null, "high", "--flag"] })).toEqual(["high"]);
  expect(codexEfforts({ supported_reasoning_levels: [] })).toEqual([]);
});

it("reads the active top-level configuration and skips incompatible quota fallback models", () => {
  const cfg = codexConfigValues('model="alpha" # top\nmodel_reasoning_effort = "ultra"\n[profiles.alt]\nmodel = "beta"');
  expect(cfg).toEqual({ model: "alpha", effort: "ultra" });
  const choices = [
    { id: "beta", label: "Beta", reasoning_efforts: ["low", "high"] },
    { id: "gamma", label: "Gamma", reasoning_efforts: ["ultra"] },
  ];
  expect(nextModel("codex", choices, cfg.model, cfg.effort)?.id).toBe("gamma");
  expect(nextModel("codex", choices, cfg.model, "persistent")).toBeUndefined();
});
