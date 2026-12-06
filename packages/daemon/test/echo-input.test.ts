import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { TaskRunner } from "../src/task-runner.js";

describe("TaskRunner follow-up echo spacing", () => {
  it("surrounds echoed [输入] lines with blank lines so markdown never glues follow-up text onto reply text", () => {
    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((msg) => sent.push(msg as Record<string, unknown>));
    const stdin = new PassThrough();
    // Wire internal running state for unit testing input() -> echoInput()
    const internal = runner as unknown as {
      steerInputs: Map<string, PassThrough>;
      outputs: Map<string, { stdout: string; stderr: string }>;
    };
    internal.steerInputs.set("t-echo", stdin);
    internal.outputs.set("t-echo", { stdout: "前半段回复", stderr: "" });

    runner.input("t-echo", "进度怎么样了");

    const chunks = sent.filter((m) => m.type === "task_chunk" && m.stream === "stdout").map((m) => String(m.text));
    expect(chunks).toEqual(["\n\n[输入] 进度怎么样了\n\n"]);
    expect(internal.outputs.get("t-echo")?.stdout).toBe("前半段回复\n\n[输入] 进度怎么样了\n\n");
  });

  it("omits leading blank lines when stdout is currently empty", () => {
    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((msg) => sent.push(msg as Record<string, unknown>));
    const stdin = new PassThrough();
    const internal = runner as unknown as {
      steerInputs: Map<string, PassThrough>;
      outputs: Map<string, { stdout: string; stderr: string }>;
    };
    internal.steerInputs.set("t-empty", stdin);
    internal.outputs.set("t-empty", { stdout: "", stderr: "" });

    runner.input("t-empty", "先看状态");

    const chunks = sent.filter((m) => m.type === "task_chunk" && m.stream === "stdout").map((m) => String(m.text));
    expect(chunks).toEqual(["[输入] 先看状态\n\n"]);
  });
});
