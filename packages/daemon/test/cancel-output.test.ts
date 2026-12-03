import { describe, expect, it, vi } from "vitest";

import { TaskRunner } from "../src/task-runner.js";

// Stopping a run used to send only "cancelled": the reply streamed so far was lost whenever the server's run
// had moved replicas (deploys), leaving "⏹ 任务已被用户停止" in the conversation (2026-12-03).
describe("stopping a task", () => {
  it("sends the reply so far with the cancelled result", () => {
    const send = vi.fn();
    const runner = new TaskRunner(send);
    runner.sendChunk("t1", "stdout", "根因：单机网页默认设备是自动，");
    runner.sendChunk("t1", "stderr", "warn: something");
    runner.sendChunk("t1", "stdout", "服务端把 auto 当设备名。");
    runner.cancel("t1");
    const finished = send.mock.calls.map((c) => c[0] as Record<string, unknown>).find((m) => m.type === "task_finished");
    expect(finished).toMatchObject({ status: "cancelled", stdout: "根因：单机网页默认设备是自动，服务端把 auto 当设备名。" });
  });

  it("nothing streamed yet: just cancelled", () => {
    const send = vi.fn();
    new TaskRunner(send).cancel("t2");
    const finished = send.mock.calls.map((c) => c[0] as Record<string, unknown>).find((m) => m.type === "task_finished");
    expect(finished).toMatchObject({ status: "cancelled" });
    expect(finished).not.toHaveProperty("stdout");
  });
});
