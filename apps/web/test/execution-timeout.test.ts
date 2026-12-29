import { describe, expect, it } from "vitest";
import type { TaskEvent } from "@memento/core";

import { detectSessionTimeoutOverload } from "../src/components/execution-timeout";

describe("detectSessionTimeoutOverload — Codex live transient timeout retries", () => {
  it("recognizes Codex live retry notices and stream disconnected errors while running", () => {
    const liveCodexEvents: TaskEvent[] = [
      { kind: "error", message: "⚠ Codex 请求暂忙或超时，正在自动重试（第 1 次）..." },
      { kind: "error", message: "⚠ Codex 请求暂忙或超时，正在自动重试（第 2 次）..." },
    ];
    expect(detectSessionTimeoutOverload({ events: liveCodexEvents, isRunning: true })).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: true,
    });

    expect(
      detectSessionTimeoutOverload({
        events: [
          {
            kind: "error",
            message: "stream disconnected before completion: connection reset by peer (Reconnecting... 3/5)",
          },
        ],
        isRunning: true,
      }),
    ).toEqual({
      matched: true,
      retryCount: 3,
      isLiveRetrying: true,
    });

    expect(
      detectSessionTimeoutOverload({
        stderr: "⚠ Codex 请求暂忙或超时，正在自动重试（第 4 次，stream disconnected）",
        isRunning: true,
      }),
    ).toEqual({
      matched: true,
      retryCount: 4,
      isLiveRetrying: true,
    });
  });

  it("matches standalone Codex retry banners in stdout/parentContent and trailing crash lines", () => {
    expect(
      detectSessionTimeoutOverload({
        stdout: "⚠ Codex 请求暂忙或超时，正在自动重试（第 2 次）",
        isRunning: true,
      }),
    ).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: true,
    });

    expect(
      detectSessionTimeoutOverload({
        parentContent: "Codex 请求暂忙或超时，正在自动重试（第 3 次）...",
      }),
    ).toEqual({
      matched: true,
      retryCount: 3,
      isLiveRetrying: false,
    });

    expect(
      detectSessionTimeoutOverload({
        parentContent: "stream disconnected before completion: Reconnecting... 2/5",
      }),
    ).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: false,
    });

    const longPartialStdout = `${"正在分析仓库代码...\n".repeat(60)}\n⚠ Codex 请求暂忙或超时，正在自动重试（第 2 次）`;
    expect(longPartialStdout.length).toBeGreaterThan(600);
    expect(detectSessionTimeoutOverload({ stdout: longPartialStdout, isRunning: true })).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: true,
    });
  });

  it("does NOT false-positive on normal assistant prose discussing Codex retries or stream disconnected", () => {
    const shortProse =
      "排查结论：刚才看到的 Codex 请求暂忙或超时，正在自动重试 以及 stream disconnected 是上游流断开导致的。";
    expect(
      detectSessionTimeoutOverload({
        stdout: shortProse,
        parentContent: shortProse,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });

    const proseStartingWithPhrase =
      "Codex 请求暂忙或超时，正在自动重试通常出现在代理链路抖动或上下文过大时。";
    expect(
      detectSessionTimeoutOverload({
        stdout: proseStartingWithPhrase,
        parentContent: proseStartingWithPhrase,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });

    const streamDisconnectedProse = "stream disconnected 是 HTTP/2 长连接被对端断开时的报错。";
    expect(
      detectSessionTimeoutOverload({
        stdout: streamDisconnectedProse,
        parentContent: streamDisconnectedProse,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });

    const fencedExample = [
      "## 常见重试日志",
      "",
      "```text",
      "⚠ Codex 请求暂忙或超时，正在自动重试（第 2 次）",
      "stream disconnected before completion: Reconnecting... 2/5",
      "```",
    ].join("\n");
    expect(
      detectSessionTimeoutOverload({
        stdout: fencedExample,
        parentContent: fencedExample,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });
  });
});
