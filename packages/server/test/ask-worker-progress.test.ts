import { expect, it } from "vitest";
import { inspectRunFrame, type FrameInspectTarget } from "../src/services/ask-run-remote";

it("keeps nested tool calls in background and resumes foreground on the parent's next call", () => {
  const state: FrameInspectTarget = { title: "", checkpoint: {}, currentStep: "", stepType: "", stepCount: 0, lastToolName: null };
  const send = (event: Record<string, string>) => inspectRunFrame(state, "data: " + JSON.stringify({ type: "task_event", event }) + "\n\n");
  expect(send({ kind: "tool", name: "build", subagent_id: "id", subagent_name: "Worker E" }).liveActivityStatus).toBe("background");
  expect(state.currentStep).toContain("Worker E");
  expect(state.currentStep).toContain("build");
  expect(send({ kind: "tool", name: "check" }).liveActivityStatus).toBe("running");
  expect(state.stepCount).toBe(2);
});
