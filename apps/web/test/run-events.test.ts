// How a run's stream events change the reply being written (lib/ask/run-events.ts, split out of the ask page).
import { describe, expect, it } from "vitest";

import {
  MAX_STREAM_CHARS,
  concreteDeviceOf,
  mergeFinalStdout,
  parseRunFrame,
  splitRunFrames,
  withTaskChunk,
  withTaskEvent,
  withTaskProgress,
  withToolCall,
  withToolResult,
} from "../src/lib/ask/run-events";
import type { Turn } from "../src/lib/ask/turns";

const reply = (toolCalls: Turn["toolCalls"] = []): Turn => ({ role: "assistant", content: "", toolCalls } as Turn);

describe("run stream frames", () => {
  it("reads the id and the event", () => {
    expect(parseRunFrame('id: 12\ndata: {"type":"delta","text":"hi"}')).toEqual({ id: 12, evt: { type: "delta", text: "hi" } });
  });

  it("keeps the id of a frame without data, drops bad JSON and events without a type", () => {
    expect(parseRunFrame("id: 3\n: keepalive")).toEqual({ id: 3, evt: null });
    expect(parseRunFrame("data: {oops")).toEqual({ id: null, evt: null });
    expect(parseRunFrame('data: {"text":"x"}')).toEqual({ id: null, evt: null });
    expect(parseRunFrame('id: 0\ndata: {"type":"done"}').id).toBeNull();
  });

  it("splits whole frames off and keeps the incomplete rest", () => {
    expect(splitRunFrames("a\n\nb\n\nc")).toEqual({ frames: ["a", "b"], rest: "c" });
    expect(splitRunFrames("a\n\n")).toEqual({ frames: ["a"], rest: "" });
    expect(splitRunFrames("")).toEqual({ frames: [], rest: "" });
  });

  it("treats placeholder devices as none", () => {
    expect(concreteDeviceOf("auto")).toBeNull();
    expect(concreteDeviceOf("ALL")).toBeNull();
    expect(concreteDeviceOf("")).toBeNull();
    expect(concreteDeviceOf("mac-1")).toBe("mac-1");
  });
});

describe("events applied to the reply", () => {
  it("adds a tool call once per id", () => {
    let t = withToolCall(reply(), { type: "tool_call", id: "c1", name: "run_on_device", args: { binary: "claude" } });
    t = withToolCall(t, { type: "tool_call", id: "c1", name: "run_on_device" });
    expect(t.toolCalls).toEqual([{ id: "c1", name: "run_on_device", args: { binary: "claude" }, device_name: undefined }]);
    expect(withToolCall(reply(), { type: "tool_call", name: "x" }, 42).toolCalls?.[0]?.id).toBe("call_42");
  });

  it("puts a task's progress on its call, else on the last open device call", () => {
    const calls = [
      { id: "a", name: "run_on_device", result: { status: "succeeded" } },
      { id: "b", name: "run_on_device" },
      { id: "c", name: "search_memory" },
    ] as Turn["toolCalls"];
    const t = withTaskProgress(reply(calls), { type: "task_progress", task_id: "t1", status: "running", device_name: "Mac" });
    expect(t.toolCalls?.[1]?.result).toMatchObject({ task_id: "t1", status: "running", device_name: "Mac" });
    expect(t.toolCalls?.[0]?.result).toEqual({ status: "succeeded" });
    const again = withTaskProgress(t, { type: "task_progress", task_id: "t1", status: "still_running" });
    expect(again.toolCalls?.[1]?.result?.status).toBe("still_running");
  });

  it("appends live output by stream and keeps only its tail", () => {
    const calls = [{ id: "a", name: "run_on_device", result: { task_id: "t1", status: "running" } }] as Turn["toolCalls"];
    let t = withTaskChunk(reply(calls), { type: "task_chunk", task_id: "t1", text: "out1 " });
    t = withTaskChunk(t, { type: "task_chunk", task_id: "t1", text: "err", stream: "stderr" });
    t = withTaskChunk(t, { type: "task_chunk", task_id: "t1", text: "out2" });
    expect(t.toolCalls?.[0]?.result).toMatchObject({ stdout: "out1 out2", stderr: "err", status: "running" });
    const big = withTaskChunk(t, { type: "task_chunk", task_id: "t1", text: "x".repeat(MAX_STREAM_CHARS + 10) });
    expect(big.toolCalls?.[0]?.result?.stdout?.length).toBe(MAX_STREAM_CHARS);
  });

  it("keeps the live output and event log when the final result lacks them", () => {
    expect(mergeFinalStdout("", "final")).toBe("final");
    expect(mergeFinalStdout("live", "")).toBe("live");
    expect(mergeFinalStdout("line1\nline2\nline3", "line3")).toBe("line1\nline2\nline3");
    expect(mergeFinalStdout("a long live log", "summary")).toBe("a long live log\n\nsummary");
    expect(mergeFinalStdout("short", "a longer final output")).toBe("a longer final output");

    const calls = [{ id: "a", name: "run_on_device", result: { task_id: "t1", status: "running", stdout: "live output", events: [{ kind: "tool" }] } }] as unknown as Turn["toolCalls"];
    const t = withToolResult(reply(calls), { type: "tool_result", result: { task_id: "t1", status: "succeeded", stdout: "" } });
    expect(t.toolCalls?.[0]?.result).toMatchObject({ status: "succeeded", stdout: "live output", events: [{ kind: "tool" }] });
  });

  it("a result for no known call lands on the last call", () => {
    const calls = [{ id: "a", name: "search_memory", result: { status: "succeeded" } }] as Turn["toolCalls"];
    const t = withToolResult(reply(calls), { type: "tool_result", result: { status: "failed" } });
    expect(t.toolCalls?.[0]?.result?.status).toBe("failed");
  });

  it("logs a task event on its call and adds thinking text once", () => {
    const calls = [{ id: "a", name: "run_on_device", result: { task_id: "t1" } }] as Turn["toolCalls"];
    const evt = { type: "task_event", task_id: "t1", event: { kind: "thinking", text: "step 1" } } as never;
    let t = withTaskEvent(reply(calls), evt);
    t = withTaskEvent(t, evt);
    expect(t.thinking).toBe("step 1");
    t = withTaskEvent(t, { type: "task_event", task_id: "t1", event: { kind: "thinking", text: "step 2" } } as never);
    expect(t.thinking).toBe("step 1\nstep 2");
    expect(t.toolCalls?.[0]?.result?.events?.length).toBeGreaterThan(0);
  });
});
