import { expect, it } from "vitest";
import { effortChoices, compatibleEffort } from "../src/lib/ask/reasoning-effort";

const caps = {
  tool: "codex", default_model: "a", default_effort: "", supports_effort: true,
  models: [
    { id: "a", name: "A", reasoning_efforts: ["high", "xhigh", "max", "ultra", "persistent"] },
    { id: "b", name: "B", reasoning_efforts: ["low", "high"] },
    { id: "c", name: "C", reasoning_efforts: [] },
  ],
  effort_options: [{ id: "high", name: "High" }],
};

it("uses each model's catalog for defaults, switches and handoffs", () => {
  const ids = (model: string) => effortChoices("codex", caps, model, true).map(opt => opt.id);
  expect(ids("")).toEqual(["", "high", "xhigh", "max", "ultra", "persistent"]);
  expect(ids("b")).toEqual(["", "low", "high"]);
  expect(ids("c")).toEqual([""]);
  expect(compatibleEffort("codex", caps, "b", "ultra")).toBe("");
  expect(compatibleEffort("codex", caps, "", "ultra")).toBe("ultra");
  expect(effortChoices("codex", null, "", false).at(-1)?.id).toBe("xhigh");
  expect(effortChoices("claude", { ...caps, tool: "claude" }, "", false)).toEqual(caps.effort_options);
});
