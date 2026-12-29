import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  detectStandaloneAgyTimeoutBanner,
  formatAgyRetryNotice,
  isTransientAgyError,
  parseAgyRetryableError,
} from "../src/agy-acp-runner/helpers.js";

const DAEMON_ROOT = fileURLToPath(new URL("..", import.meta.url));
const AGY_ACP_RUNNER = join(DAEMON_ROOT, "assets", "agy_acp.mjs");
const AGY_ACP_MAIN_SRC = join(DAEMON_ROOT, "src", "agy-acp-runner", "main.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity timeout observability & recovery helpers", () => {
  it("classifies stream idle timeout, deadline exceeded, and 503 as transient while keeping quota exhaustion false", () => {
    expect(
      isTransientAgyError(
        "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded",
      ),
    ).toBe(true);
    expect(isTransientAgyError("request failed: stream idle timeout (5m0s): context deadline exceeded")).toBe(true);
    expect(isTransientAgyError("stream idle timeout")).toBe(true);
    expect(isTransientAgyError("context deadline exceeded")).toBe(true);
    expect(isTransientAgyError("deadline exceeded")).toBe(true);
    expect(isTransientAgyError("503 No capacity available")).toBe(true);
    expect(isTransientAgyError("503 Service Unavailable (attempt 2)")).toBe(true);

    // Quota exhaustion must NEVER be classified as transient retryable
    expect(
      isTransientAgyError("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 10h."),
    ).toBe(false);
    expect(
      isTransientAgyError("429: 5-hour third-party usage limit reached. Resets in 1h59m13s."),
    ).toBe(false);
    expect(isTransientAgyError("RESOURCE_EXHAUSTED: quota exhausted")).toBe(false);
    expect(isTransientAgyError("Individual quota reached: context deadline exceeded")).toBe(false);
    expect(isTransientAgyError("invalid argument")).toBe(false);
  });

  it("parses retryable errors and formats notices for attempt 1, attempt 3+ overload, and transient 503", () => {
    const attempt1Msg =
      "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded";
    expect(parseAgyRetryableError(attempt1Msg)).toEqual({
      isStreamTimeout: true,
      isTransient: true,
      attempt: 1,
      idleWindow: "5m0s",
    });
    expect(formatAgyRetryNotice(attempt1Msg, 1)).toBe(
      "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）— 上下文较长或含高清图/视频时会变慢，正在自动重试…",
    );

    const attempt3Msg =
      "API error (attempt 3): request failed: stream idle timeout (5m0s): context deadline exceeded";
    expect(parseAgyRetryableError(attempt3Msg)).toEqual({
      isStreamTimeout: true,
      isTransient: true,
      attempt: 3,
      idleWindow: "5m0s",
    });
    const overloadNotice = formatAgyRetryNotice(attempt3Msg, 3);
    expect(overloadNotice).toBe(
      "⚠ Antigravity 已连续 3 次首字响应超时（单次等待 5m0s，当前会话上下文可能已超载）— 建议停止后点击「压缩上下文并轻装重试」以恢复秒回",
    );
    expect(overloadNotice).toContain("压缩上下文并轻装重试");

    // Also suggests overload when consecutiveTimeouts >= 3 even if message omits attempt number
    const bareDeadline = "request failed: stream idle timeout (5m0s): context deadline exceeded";
    expect(parseAgyRetryableError(bareDeadline)).toEqual({
      isStreamTimeout: true,
      isTransient: true,
      idleWindow: "5m0s",
    });
    expect(formatAgyRetryNotice(bareDeadline, 4)).toBe(
      "⚠ Antigravity 已连续 4 次首字响应超时（单次等待 5m0s，当前会话上下文可能已超载）— 建议停止后点击「压缩上下文并轻装重试」以恢复秒回",
    );

    // Transient 503 with and without attempt count
    const err503WithAttempt = "503 No capacity available (attempt 2)";
    expect(parseAgyRetryableError(err503WithAttempt)).toEqual({
      isStreamTimeout: false,
      isTransient: true,
      attempt: 2,
    });
    expect(formatAgyRetryNotice(err503WithAttempt, 0)).toBe(
      "⚠ Antigravity 接口暂时波动（第 2 次自动重试中）…",
    );

    const err503Bare = "503 Service Unavailable";
    expect(parseAgyRetryableError(err503Bare)).toEqual({
      isStreamTimeout: false,
      isTransient: true,
    });
    expect(formatAgyRetryNotice(err503Bare, 0)).toBe("⚠ Antigravity 接口暂时波动（自动重试中）…");

    // Non-transient quota exhaustion
    expect(parseAgyRetryableError("RESOURCE_EXHAUSTED (code 429): Individual quota reached")).toEqual({
      isStreamTimeout: false,
      isTransient: false,
    });
  });

  it("detects standalone filmkit-style timeout banners and strictly rejects normal prose", () => {
    const prodFilmkitBanner =
      "⚠ agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded";
    expect(detectStandaloneAgyTimeoutBanner(prodFilmkitBanner)).toBe(
      "agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded",
    );

    expect(
      detectStandaloneAgyTimeoutBanner(
        "⚠️ API error (attempt 8): request failed: stream idle timeout (5m0s): context deadline exceeded",
      ),
    ).toBe("API error (attempt 8): request failed: stream idle timeout (5m0s): context deadline exceeded");

    expect(
      detectStandaloneAgyTimeoutBanner("error: request failed: context deadline exceeded"),
    ).toBe("request failed: context deadline exceeded");

    expect(
      detectStandaloneAgyTimeoutBanner(
        "⚠ agent executor error: generating and executing:\nrequest failed: stream idle timeout (5m0s): context deadline exceeded",
      ),
    ).toBe(
      "agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded",
    );

    // Must NEVER false-positive on normal prose replies mentioning stream idle timeout / context deadline exceeded
    expect(
      detectStandaloneAgyTimeoutBanner(
        "I inspected the filmkit session logs and found repeated stream idle timeout (5m0s): context deadline exceeded errors.\nI recommend compacting the context before retrying.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyTimeoutBanner(
        "⚠ agent executor error: request failed: stream idle timeout (5m0s): context deadline exceeded\nAbove is the exact error we observed in production; here is the fix.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyTimeoutBanner(
        "API error handling for stream idle timeout (5m0s): context deadline exceeded has been improved.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyTimeoutBanner("⚠ agent executor error: invalid tool arguments"),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyTimeoutBanner(
        "⚠ agent executor error: generating and executing:\nrequest failed: stream idle timeout (5m0s)\ncontext deadline exceeded\nPlease try again.",
      ),
    ).toBeUndefined();
    expect(detectStandaloneAgyTimeoutBanner("")).toBeUndefined();
    expect(detectStandaloneAgyTimeoutBanner("   \n\t  ")).toBeUndefined();
    expect(
      detectStandaloneAgyTimeoutBanner(
        `⚠ agent executor error: request failed: stream idle timeout (5m0s): ${"x".repeat(600)}`,
      ),
    ).toBeUndefined();
  });

  it("evaluates pathological inputs in strictly linear time (< 25ms)", () => {
    const inputs = [
      `❌${"⚠️".repeat(5000)}`,
      `API error (${"(".repeat(200)} stream idle timeout (${"5".repeat(200)}`,
      `stream${" ".repeat(4000)}idle${" ".repeat(4000)}timeout`,
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      expect(detectStandaloneAgyTimeoutBanner(input)).toBeUndefined();
      parseAgyRetryableError(input);
      formatAgyRetryNotice(input, 2);
      isTransientAgyError(input);
      expect(performance.now() - t0).toBeLessThan(25);
    }
  });
});

describe("agy-acp-runner/main.ts structural & live runtime timeout observability", () => {
  it("structurally verifies pollParentTranscript runs periodically during inFlightPrompts > 0 and emits live retry notices", () => {
    const src = readFileSync(AGY_ACP_MAIN_SRC, "utf8");

    // 1) pollTimer unconditionally invokes pollParentTranscript() without gating on inFlightPrompts === 0
    const pollTimerBlock = /pollTimer\s*=\s*setInterval\(\(\)\s*=>\s*\{[\s\S]*?\},\s*POLL_INTERVAL_MS\);/.exec(src)?.[0];
    expect(pollTimerBlock).toBeTruthy();
    expect(pollTimerBlock).toContain("pollParentTranscript()");
    expect(pollTimerBlock).not.toMatch(/inFlightPrompts\s*===\s*0[\s\S]*pollParentTranscript/);
    expect(src).toContain("clearInterval(pollTimer)");

    // 2) ERROR_MESSAGE branch parses retryable errors, deduplicates, increments consecutiveStreamTimeouts, and emits live events
    expect(src).toContain("seenErrorSteps = new Set<number>()");
    expect(src).toContain("consecutiveStreamTimeouts = 0");
    expect(src).toContain("parseAgyRetryableError(errMsg)");
    expect(src).toContain("formatAgyRetryNotice(errMsg, consecutiveStreamTimeouts)");
    expect(src).toContain('emit({ kind: "thinking", text: `${notice}\\n` })');
    expect(src).toContain('kind: "error"');
    expect(src).toContain('transient: true');
    expect(src).toContain('retry_group: "reconnect"');
    expect(src).toContain("if (!isTransientAgyError(errMsg) && awaitingWakeup)");

    // 3) Standalone timeout banner turns terminal end_turn banner into fail(..., 1)
    expect(src).toContain("detectStandaloneAgyTimeoutBanner(currentTurnText)");
    expect(src).toContain("if (standaloneTimeout) {");
  });

  it("emits live in-flight ERROR_MESSAGE retry notices without duplicates and fails on standalone terminal timeout banner", async () => {
    const dir = makeTempDir("agy-timeout-e2e-");
    const fakeHome = join(dir, "home");
    const cid = "11111111-2222-4333-8444-555555556666";
    const logsDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fakeJs = join(dir, "fake-agy.mjs");
    const fakeBin = join(dir, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy");

    writeFileSync(
      fakeJs,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const transcriptPath = ${JSON.stringify(transcriptPath)};
const cid = ${JSON.stringify(cid)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: cid, update: u } });

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  const msg = JSON.parse(raw);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: cid, models: { availableModels: [], currentModelId: "gemini-3.5-pro" } } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text || "";
    const now = new Date().toISOString();
    if (promptText === "TIMEOUT_BANNER_CASE") {
      // Write attempt 1 (twice with same step_index: RUNNING then DONE), transient 503, and attempt 3 WHILE session/prompt stays in-flight
      setTimeout(() => {
        const err1 = "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded";
        appendFileSync(transcriptPath, JSON.stringify({ step_index: 10, type: "ERROR_MESSAGE", status: "RUNNING", created_at: now, content: err1 }) + "\\n");
        appendFileSync(transcriptPath, JSON.stringify({ step_index: 10, type: "ERROR_MESSAGE", status: "DONE", created_at: now, content: err1 }) + "\\n");
      }, 100);
      setTimeout(() => {
        const err503 = "503 No capacity available (attempt 2)";
        appendFileSync(transcriptPath, JSON.stringify({ type: "ERROR_MESSAGE", status: "DONE", created_at: now, content: err503 }) + "\\n");
        appendFileSync(transcriptPath, JSON.stringify({ type: "ERROR_MESSAGE", status: "DONE", created_at: now, content: err503 }) + "\\n");
      }, 350);
      setTimeout(() => {
        const err3 = "API error (attempt 3): request failed: stream idle timeout (5m0s): context deadline exceeded";
        appendFileSync(transcriptPath, JSON.stringify({ step_index: 12, type: "ERROR_MESSAGE", status: "DONE", created_at: now, content: err3 }) + "\\n");
      }, 600);
      setTimeout(() => {
        update({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "⚠ agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded",
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 491000, outputTokens: 20 } } });
      }, 950);
      return;
    }
    if (promptText === "RETRY_THEN_SUCCEED_CASE") {
      setTimeout(() => {
        const err1 = "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded";
        appendFileSync(transcriptPath, JSON.stringify({ step_index: 20, type: "ERROR_MESSAGE", status: "DONE", created_at: now, content: err1 }) + "\\n");
      }, 100);
      setTimeout(() => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "重试后成功返回正文。" } });
        appendFileSync(transcriptPath, JSON.stringify({ step_index: 21, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now, content: "重试后成功返回正文。" }) + "\\n");
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 10 } } });
      }, 450);
      return;
    }
  }
});
`,
    );
    writeFileSync(
      fakeBin,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${fakeJs}" %*\r\n`
        : `#!/bin/sh\nexec '${process.execPath}' '${fakeJs}' "$@"\n`,
    );
    if (process.platform !== "win32") chmodSync(fakeBin, 0o755);

    const runRunner = (prompt: string) =>
      new Promise<{ code: number | null; events: Array<{ at: number; event: Record<string, unknown> }>; stderr: string }>(
        (resolve, reject) => {
          const started = Date.now();
          const child = spawn(process.execPath, [AGY_ACP_RUNNER, "--agy", fakeBin, "--", prompt], {
            env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
            stdio: ["pipe", "pipe", "pipe"],
          });
          const events: Array<{ at: number; event: Record<string, unknown> }> = [];
          let buf = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const l of lines) {
              const t = l.trim();
              if (!t) continue;
              const parsed = JSON.parse(t) as { type?: string; event?: Record<string, unknown> };
              if (parsed.type === "memento_event" && parsed.event) {
                events.push({ at: Date.now() - started, event: parsed.event });
              }
            }
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, events, stderr }));
        },
      );

    // 1) In-flight retries + deduplication + terminal standalone timeout banner => exit 1 (failed)
    const failRun = await runRunner("TIMEOUT_BANNER_CASE");
    expect(failRun.code).toBe(1);
    const thinkingNotices = failRun.events
      .filter((e) => e.event.kind === "thinking")
      .map((e) => String(e.event.text));
    const errorNotices = failRun.events
      .filter((e) => e.event.kind === "error")
      .map((e) => String(e.event.message));

    // Attempt 1 deduplicated across RUNNING+DONE; attempt 3 emits overload hint; 503 emits error only (not thinking)
    expect(thinkingNotices).toHaveLength(2);
    expect(thinkingNotices[0]).toContain("第 1 次重试，单次等待 5m0s");
    expect(thinkingNotices[1]).toContain("已连续 3 次首字响应超时");
    expect(thinkingNotices[1]).toContain("压缩上下文并轻装重试");

    // 3 live retry errors (attempt 1, 503 deduped, attempt 3) + 1 final terminal failure error
    expect(errorNotices).toHaveLength(4);
    expect(errorNotices[0]).toContain("第 1 次重试，单次等待 5m0s");
    expect(errorNotices[1]).toBe("⚠ Antigravity 接口暂时波动（第 2 次自动重试中）…");
    expect(errorNotices[2]).toContain("已连续 3 次首字响应超时");
    expect(errorNotices[3]).toContain("agent executor error: generating and executing: request failed: stream idle timeout (5m0s): context deadline exceeded");

    // Verify first retry notice arrived live while prompt was still in flight (well before final banner at ~950ms)
    const firstRetryAt = failRun.events.find((e) => e.event.kind === "thinking")?.at ?? 0;
    const finalBannerAt = failRun.events.find((e) => e.event.kind === "text_delta")?.at ?? 0;
    expect(finalBannerAt - firstRetryAt).toBeGreaterThan(250);

    // 2) In-flight retry followed by real reply succeeds cleanly with exit 0
    const okRun = await runRunner("RETRY_THEN_SUCCEED_CASE");
    expect(okRun.code).toBe(0);
    expect(okRun.events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ kind: "thinking", text: expect.stringContaining("第 1 次重试，单次等待 5m0s") }),
      }),
    );
    expect(okRun.events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ kind: "text_delta", text: "重试后成功返回正文。" }),
      }),
    );
  }, 20_000);
});
