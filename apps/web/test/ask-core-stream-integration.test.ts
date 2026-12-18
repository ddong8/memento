import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyDoneToTurn,
  buildAskHistoryPayload,
  buildAttachTurns,
  computeAskPlaceholders,
  matchProjectByCwd,
  normalizeDeviceIdFromList,
  resolveQuestionForAttachments,
} from "../src/lib/ask/page-helpers";

describe("AskStream integration and ask/page.tsx slimdown guards", () => {
  it("delegates Web SSE streaming directly to @memento/core AskStream and removes hand-rolled SSE loops from ask/page.tsx", () => {
    const runnerSrc = readFileSync(join(__dirname, "../src/hooks/ask/useAskStreamRunner.ts"), "utf8");
    const askPageSrc = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");

    expect(runnerSrc).toContain('from "@memento/core"');
    expect(runnerSrc).toContain("AskStream.ask(");
    expect(runnerSrc).toContain("AskStream.attach(");
    expect(runnerSrc).toContain("streamRef?.reconnect()");

    // ask/page.tsx no longer hand-rolls SSE reading or reconnect backoff loops
    expect(askPageSrc).toContain("useAskStreamRunner(");
    expect(askPageSrc).toContain("useAskConversationLoader(");
    expect(askPageSrc).not.toContain("res.body!.getReader()");
    expect(askPageSrc).not.toContain("Stream idle timeout (zombie socket detected)");
    expect(askPageSrc.split("\n").length).toBeLessThan(4600);
  });

  it("extracts pure page helpers cleanly with exact semantics", () => {
    const devices = [
      { id: "db-1", device_id: "dev-mac", name: "MacBook-Pro.local (Darwin)", online: true },
    ] as Parameters<typeof normalizeDeviceIdFromList>[1];

    expect(normalizeDeviceIdFromList("MacBook-Pro", devices)).toBe("dev-mac");
    expect(normalizeDeviceIdFromList("auto", devices)).toBe("auto");

    const projects = [
      { id: "p1", title: "memento", slug: "memento", source_path: "/Users/dev/memento" },
    ] as Parameters<typeof matchProjectByCwd>[0];
    expect(matchProjectByCwd(projects, "/Users/dev/memento/")?.id).toBe("p1");

    expect(resolveQuestionForAttachments("", ["data:image/png;base64,abc"], [], "zh-CN")).toBe("请分析这张图片");
    expect(
      resolveQuestionForAttachments(
        "",
        [],
        [{ id: "a1", name: "spec.pdf", mime: "application/pdf", size: 10, kind: "document", url: "/x" }],
        "en-US",
      ),
    ).toBe("Please analyze attachment: spec.pdf");

    const history = buildAskHistoryPayload([
      { role: "user", content: "q1" },
      { role: "assistant", content: "err", error: true },
      { role: "assistant", content: "a1", toolCalls: [{ id: "tc1", name: "run", args: {}, result: { status: "succeeded", stdout: "x".repeat(3000) } }] },
    ]);
    expect(history).toHaveLength(2);
    expect(history[1]!.tool_calls?.[0]?.stdout?.length).toBe(2000);

    const attached = buildAttachTurns({
      baseTurns: [{ role: "user", content: "hi", created_at: "2026-12-18T00:00:00.000Z" }],
      question: "hi",
      cachedSnap: null,
      resolvedStartedAtMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    expect(attached).toHaveLength(2);
    expect(attached[1]!.role).toBe("assistant");

    const finalized = applyDoneToTurn(
      {
        role: "assistant",
        content: "ok",
        started_at: "2026-12-18T00:00:00.000Z",
        toolCalls: [{ id: "tc1", name: "run", args: {}, result: { status: "queued" } }],
      },
      { assistant_created_at: "2026-12-18T00:00:05.000Z", cached: true },
    );
    expect(finalized.duration_ms).toBe(5000);
    expect(finalized.cached).toBe(true);
    expect(finalized.toolCalls?.[0]?.result?.status).toBe("succeeded");

    const placeholders = computeAskPlaceholders({
      executionMode: "claude",
      selectedDevice: "auto",
      isZh: true,
      labels: { placeholderAgent: "agent", placeholderAskOnly: "ask" },
    });
    expect(placeholders.placeholderText).toContain("Claude Code");
  });
});
