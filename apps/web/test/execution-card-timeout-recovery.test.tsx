// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskEvent } from "@memento/core";
import ExecutionCard, {
  detectSessionTimeoutOverload as detectFromCard,
  type ToolCallItem,
} from "../src/components/ExecutionCard";
import { detectSessionTimeoutOverload } from "../src/components/execution-timeout";
import { I18nContext, createSafeTranslationsProxy } from "../src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FILMKIT_TIMEOUT_BANNER =
  "⚠ agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded";

describe("detectSessionTimeoutOverload", () => {
  it("is re-exported identically from ExecutionCard and execution-timeout", () => {
    expect(detectFromCard).toBe(detectSessionTimeoutOverload);
  });

  it("matches the exact production filmkit banner across parentContent, stdout, error, and stderr", () => {
    for (const input of [
      { parentContent: FILMKIT_TIMEOUT_BANNER },
      { stdout: FILMKIT_TIMEOUT_BANNER },
      { error: FILMKIT_TIMEOUT_BANNER },
      { stderr: FILMKIT_TIMEOUT_BANNER },
    ]) {
      expect(detectSessionTimeoutOverload(input)).toEqual({
        matched: true,
        retryCount: 1,
        isLiveRetrying: false,
      });
    }
  });

  it("extracts retryCount from live kind:error events, English attempt numbers, and event counts", () => {
    const liveEvents: TaskEvent[] = [
      { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试...）" },
      { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 3 次重试...）" },
    ];
    expect(detectSessionTimeoutOverload({ events: liveEvents, isRunning: true })).toEqual({
      matched: true,
      retryCount: 3,
      isLiveRetrying: true,
    });

    // Falls back to count of timeout error events when no explicit attempt number is present
    const unnumberedEvents: TaskEvent[] = [
      { kind: "error", message: "stream idle timeout (5m0s): context deadline exceeded" },
      { kind: "error", message: "stream idle timeout (5m0s): context deadline exceeded" },
    ];
    expect(detectSessionTimeoutOverload({ events: unnumberedEvents, isRunning: false })).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: false,
    });

    // Supports English "attempt N" phrasing and "次超时" Chinese phrasing
    expect(
      detectSessionTimeoutOverload({
        error: "request failed on attempt 4: stream idle timeout (5m0s): context deadline exceeded",
      }),
    ).toEqual({
      matched: true,
      retryCount: 4,
      isLiveRetrying: false,
    });

    expect(
      detectSessionTimeoutOverload({
        events: [{ kind: "error", message: "Antigravity 连续 2 次超时，即将中止" }],
        isRunning: true,
      }),
    ).toEqual({
      matched: true,
      retryCount: 2,
      isLiveRetrying: true,
    });

    // Matches exact daemon overload notice ("已连续 4 次首字响应超时") and API error attempt format
    expect(
      detectSessionTimeoutOverload({
        events: [
          {
            kind: "error",
            message:
              "⚠ Antigravity 已连续 4 次首字响应超时（单次等待 5m0s，当前会话上下文可能已超载）— 建议停止后点击「压缩上下文并轻装重试」以恢复秒回",
          },
        ],
        isRunning: true,
      }),
    ).toEqual({
      matched: true,
      retryCount: 4,
      isLiveRetrying: true,
    });

    expect(
      detectSessionTimeoutOverload({
        parentContent:
          "API error (attempt 8): request failed: stream idle timeout (5m0s): context deadline exceeded",
      }),
    ).toEqual({
      matched: true,
      retryCount: 8,
      isLiveRetrying: false,
    });

    // Transient 503 capacity jitter alone must NOT trigger stream-timeout overload banner
    expect(
      detectSessionTimeoutOverload({
        events: [{ kind: "error", message: "⚠ Antigravity 接口暂时波动（第 2 次自动重试中）…" }],
        isRunning: true,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });
  });

  it("does NOT false-positive on normal long or short assistant markdown replies discussing timeouts", () => {
    const longProseReply = [
      "## 流式空闲超时排查说明",
      "",
      "当 Antigravity 会话累积了过多未缓存上下文或高清视频帧时，底层 gRPC 流可能会出现以下报错：",
      "",
      "```text",
      FILMKIT_TIMEOUT_BANNER,
      "```",
      "",
      "这并非网络中断，而是单次推理超过 5 分钟没有输出首字触发了 `stream idle timeout (5m0s): context deadline exceeded`。",
      "建议处理步骤：",
      "1. 使用智能压缩上下文功能将历史消息提炼为紧凑摘要；",
      "2. 避免在同一个长会话中连续附加多张未压缩的 4K 截图或视频切片；",
      "3. 如需继续排查 `agent executor error` 与 `首字响应超时` 日志，可以在本地检查 daemon 日志文件。",
      "补充说明：".repeat(45),
    ].join("\n");

    expect(longProseReply.length).toBeGreaterThan(600);
    expect(
      detectSessionTimeoutOverload({
        parentContent: longProseReply,
        stdout: longProseReply,
        events: [
          { kind: "tool", id: "t1", name: "Bash", detail: "rg 'stream idle timeout' src/", status: "done" },
          { kind: "error", message: "ENOENT: no such file or directory" },
        ],
        isRunning: false,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });

    // Short prose explanation (<= 600 chars) should also never false-positive
    const shortProse =
      "排查结论：刚才看到的 agent executor error 与 stream idle timeout (5m0s): context deadline exceeded 是上下文过大引起的。";
    expect(shortProse.length).toBeLessThan(600);
    expect(
      detectSessionTimeoutOverload({
        parentContent: shortProse,
        stdout: shortProse,
      }),
    ).toEqual({
      matched: false,
      retryCount: 0,
      isLiveRetrying: false,
    });
  });

  it("matches a long partial stdout that terminates with an unquoted executor crash line", () => {
    const partialStdout = `${"正在逐帧分析素材...\n".repeat(60)}\n${FILMKIT_TIMEOUT_BANNER}`;
    expect(partialStdout.length).toBeGreaterThan(600);
    expect(detectSessionTimeoutOverload({ stdout: partialStdout })).toEqual({
      matched: true,
      retryCount: 1,
      isLiveRetrying: false,
    });
  });
});

describe("ExecutionCard stream-timeout overload banner & recovery", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("immediately shows the recovery card & one-click compact button even when collapsed by parentContent", () => {
    const onSmartCompactAndRetry = vi.fn();
    const call: ToolCallItem = {
      id: "call-filmkit-timeout",
      name: "run_on_device",
      device_name: "Mac-Studio",
      args: {
        action: "agent",
        binary: "agy",
        cwd: "/Users/me/dev/filmkit",
        prompt: "继续优化分镜视频导出",
        session_id: "sess-args-fallback",
      },
      result: {
        action: "agent",
        status: "succeeded",
        exit_code: 0,
        session_id: "sess-filmkit-99",
        stdout: FILMKIT_TIMEOUT_BANNER,
      },
    };

    act(() => {
      root.render(
        <ExecutionCard
          call={call}
          parentContent={FILMKIT_TIMEOUT_BANNER}
          userPrompt="继续优化分镜视频导出"
          onSmartCompactAndRetry={onSmartCompactAndRetry}
        />,
      );
    });

    // Card defaults to collapsed because parentContent is set
    const headerBtn = container.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
    expect(headerBtn).toBeTruthy();
    expect(headerBtn!.getAttribute("aria-expanded")).toBe("false");

    // Recovery banner and CTA button are immediately visible outside collapsed details
    const banner = container.querySelector('[data-testid="execution-timeout-recovery-banner"]');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain("会话上下文过载");
    expect(banner!.textContent).toContain("压缩上下文并轻装重试");

    const compactBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("压缩上下文并轻装重试"),
    ) as HTMLButtonElement | undefined;
    expect(compactBtn).toBeTruthy();

    act(() => {
      compactBtn!.click();
    });

    expect(onSmartCompactAndRetry).toHaveBeenCalledTimes(1);
    expect(onSmartCompactAndRetry).toHaveBeenCalledWith("sess-filmkit-99");
    // Clicking the CTA stops propagation and does not expand the collapsed card
    expect(headerBtn!.getAttribute("aria-expanded")).toBe("false");
  });

  it("falls back to args.session_id and suppresses duplicate red failure bar when failed with timeout", () => {
    const onSmartCompactAndRetry = vi.fn();
    const call: ToolCallItem = {
      id: "call-failed-timeout",
      name: "run_on_device",
      args: {
        action: "agent",
        binary: "agy",
        prompt: "生成分析",
        session_id: "sess-from-args",
      },
      result: {
        action: "agent",
        status: "failed",
        exit_code: 1,
        error: FILMKIT_TIMEOUT_BANNER,
        events: [
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试...）" },
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 3 次重试...）" },
        ],
      },
    };

    act(() => {
      root.render(<ExecutionCard call={call} onSmartCompactAndRetry={onSmartCompactAndRetry} />);
    });

    const banner = container.querySelector('[data-testid="execution-timeout-recovery-banner"]');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain("已重试 3 次");
    // Generic red "请求执事分析并修复" bar must not duplicate the timeout recovery banner
    expect(container.textContent).not.toContain("请求执事分析并修复");

    const compactBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("压缩上下文并轻装重试"),
    ) as HTMLButtonElement;
    act(() => {
      compactBtn.click();
    });
    expect(onSmartCompactAndRetry).toHaveBeenCalledWith("sess-from-args");
  });

  it("shows calm live retry notice immediately without expanding while running with timeout retry events", () => {
    const call: ToolCallItem = {
      id: "call-live-retry",
      name: "run_on_device",
      args: {
        action: "agent",
        binary: "agy",
        cwd: "/Users/me/dev/filmkit",
        prompt: "处理素材",
      },
      result: {
        action: "agent",
        status: "running",
        task_id: "t-live-1",
        events: [
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试中）" },
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 2 次重试中）" },
        ],
      },
    };

    // Pass non-empty parentContent so the card defaults to collapsed while still running
    act(() => {
      root.render(
        <ExecutionCard
          call={call}
          parentContent="已开始分析素材..."
          onSmartCompactAndRetry={vi.fn()}
        />,
      );
    });

    const headerBtn = container.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(headerBtn.getAttribute("aria-expanded")).toBe("false");

    const liveBanner = container.querySelector('[data-testid="execution-timeout-live-banner"]');
    expect(liveBanner).toBeTruthy();
    expect(liveBanner!.textContent).toContain("第 2 次");
    expect(liveBanner!.textContent).toContain("单次 5 分钟超时");
    expect(liveBanner!.textContent).toContain("瘦身续接");

    // Terminal recovery banner must NOT render while still running
    expect(container.querySelector('[data-testid="execution-timeout-recovery-banner"]')).toBeNull();
  });

  it("renders full English copy in en-US locale for both live retry and terminal recovery banners", () => {
    const onSmartCompactAndRetry = vi.fn();
    const enValue = {
      locale: "en-US" as const,
      t: createSafeTranslationsProxy({}),
      setLocale: () => {},
    };

    const runningCall: ToolCallItem = {
      name: "run_on_device",
      args: { action: "agent", binary: "agy", prompt: "analyze" },
      result: {
        action: "agent",
        status: "running",
        events: [{ kind: "error", message: "request failed on attempt 2: stream idle timeout (5m0s)" }],
      },
    };

    act(() => {
      root.render(
        <I18nContext.Provider value={enValue}>
          <ExecutionCard call={runningCall} onSmartCompactAndRetry={onSmartCompactAndRetry} />
        </I18nContext.Provider>,
      );
    });
    const liveBanner = container.querySelector('[data-testid="execution-timeout-live-banner"]');
    expect(liveBanner).toBeTruthy();
    expect(liveBanner!.textContent).toContain("attempt 2");

    const terminalCall: ToolCallItem = {
      name: "run_on_device",
      args: { action: "agent", binary: "agy", prompt: "analyze", session_id: "sess-en-1" },
      result: {
        action: "agent",
        status: "succeeded",
        exit_code: 0,
        stdout: FILMKIT_TIMEOUT_BANNER,
      },
    };

    act(() => {
      root.render(
        <I18nContext.Provider value={enValue}>
          <ExecutionCard
            call={terminalCall}
            parentContent={FILMKIT_TIMEOUT_BANNER}
            onSmartCompactAndRetry={onSmartCompactAndRetry}
          />
        </I18nContext.Provider>,
      );
    });
    const recoveryBanner = container.querySelector('[data-testid="execution-timeout-recovery-banner"]');
    expect(recoveryBanner).toBeTruthy();
    expect(recoveryBanner!.textContent).toContain("Compact context & retry");
    const btn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Compact context & retry"),
    ) as HTMLButtonElement;
    act(() => {
      btn.click();
    });
    expect(onSmartCompactAndRetry).toHaveBeenCalledWith("sess-en-1");
  });

  it("never conflicts or duplicates with Claude Code isPromptTooLong", () => {
    const call: ToolCallItem = {
      name: "run_on_device",
      args: { action: "agent", binary: "claude", prompt: "continue" },
      result: {
        action: "agent",
        status: "failed",
        exit_code: 1,
        error_type: "prompt_too_long",
        stdout: "Prompt is too long",
        stderr: "stream idle timeout (5m0s): context deadline exceeded",
      },
    };

    act(() => {
      root.render(<ExecutionCard call={call} onSmartCompactAndRetry={vi.fn()} />);
    });

    expect(container.textContent).toContain("Claude Code 历史会话超出上下文上限");
    expect(container.querySelector('[data-testid="execution-timeout-recovery-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="execution-timeout-live-banner"]')).toBeNull();
  });

  it("renders no timeout banner on normal long markdown explanations discussing stream idle timeout", () => {
    const explanation =
      "## 超时机制解析\n\n当会话上下文过大时可能触发 `stream idle timeout (5m0s): context deadline exceeded`。\n" +
      "详细优化方法包括上下文摘要与媒体按需读取。".repeat(35);

    const call: ToolCallItem = {
      name: "run_on_device",
      args: { action: "agent", binary: "agy", prompt: "解释一下为什么超时" },
      result: {
        action: "agent",
        status: "succeeded",
        exit_code: 0,
        stdout: explanation,
      },
    };

    act(() => {
      root.render(
        <ExecutionCard
          call={call}
          parentContent={explanation}
          onSmartCompactAndRetry={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="execution-timeout-recovery-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="execution-timeout-live-banner"]')).toBeNull();
  });

  it("clears the live retry banner immediately after normal model/tool activity resumes and resets streak across turns", () => {
    // 1) After timeout -> tool/text recovery -> background polling, live banner MUST NOT stay stuck
    const recoveredRunningCall: ToolCallItem = {
      id: "call-filmkit-recovered-running",
      name: "run_on_device",
      args: { action: "agent", binary: "agy", cwd: "/Users/me/dev/filmkit", prompt: "修复全部问题" },
      result: {
        action: "agent",
        status: "running",
        events: [
          { kind: "thinking", text: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）\n" },
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）" },
          { kind: "tool", id: "t1", name: "edit_file", detail: "scripts/test_a.py", status: "done" },
          { kind: "thinking", text: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）\n" },
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）" },
          { kind: "text_delta", text: "已完成全部 6 项问题的代码修复..." },
          { kind: "tool", id: "t2", name: "run_command", detail: "pytest", status: "running" },
          { kind: "background", tasks: [{ id: "bg1", description: "pytest" }] },
        ],
      },
    };

    act(() => {
      root.render(
        <ExecutionCard
          call={recoveredRunningCall}
          parentContent="已完成全部 6 项问题的代码修复，正在后台执行全量离线 pytest 回归。"
          onSmartCompactAndRetry={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="execution-timeout-live-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="execution-timeout-recovery-banner"]')).toBeNull();

    // 2) New retry on a later turn after an earlier recovered turn reports attempt 1 (not accumulated 2)
    expect(
      detectSessionTimeoutOverload({
        isRunning: true,
        events: [
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）" },
          { kind: "tool", id: "t1", name: "edit_file", detail: "scripts/test_a.py", status: "done" },
          { kind: "thinking", text: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）\n" },
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）" },
          { kind: "background", tasks: [{ id: "bg0", description: "watcher" }] },
        ],
      }),
    ).toEqual({
      matched: true,
      retryCount: 1,
      isLiveRetrying: true,
    });

    // 3) Task that recovered from mid-run transient timeouts and succeeded must NOT show terminal overload error banner
    const recoveredSucceededCall: ToolCallItem = {
      id: "call-filmkit-recovered-done",
      name: "run_on_device",
      args: { action: "agent", binary: "agy", cwd: "/Users/me/dev/filmkit", prompt: "修复全部问题" },
      result: {
        action: "agent",
        status: "succeeded",
        exit_code: 0,
        stdout: "全部 6 项修复与全量测试回归均已通过。",
        events: [
          { kind: "error", message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）" },
          { kind: "tool", id: "t1", name: "edit_file", detail: "scripts/test_a.py", status: "done" },
          { kind: "text", text: "全部 6 项修复与全量测试回归均已通过。" },
        ],
      },
    };

    act(() => {
      root.render(
        <ExecutionCard
          call={recoveredSucceededCall}
          parentContent="全部 6 项修复与全量测试回归均已通过。"
          onSmartCompactAndRetry={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="execution-timeout-live-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="execution-timeout-recovery-banner"]')).toBeNull();
  });
});
