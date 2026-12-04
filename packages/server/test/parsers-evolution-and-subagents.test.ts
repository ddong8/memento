import { describe, expect, it } from "vitest";

import { l1ClearForTests, l1Get, l1Set } from "../src/cache";
import { computeEbbinghausMemoryScore } from "../src/services/ask-retrieval";
import { cleanStderrNoise } from "../src/services/ask-stream";
import { claudeEntrypoint, resumeCost, sessionActivity } from "../src/services/claude-session";
import { parseConversation } from "../src/services/conversation-parser";
import {
  cleanSourcePath,
  extractWorkspaceFromContent,
  isInvalidProjectName,
  parentSessionIdFromContent,
  prettifyProjectName,
} from "../src/services/ingest-service";
import { renderSkillMd, slugify } from "../src/services/skills";

// Ported from server/tests/test_conversation_parser.py, test_subagent_linking.py,
// test_workspace_extraction.py, test_claude_session.py, test_evolution.py,
// test_round24_optimizations.py, and test_round28_optimizations.py.

describe("conversation parser, subagent lineage, and workspace extraction", () => {
  it("parses Claude Code messages while skipping meta/compact/command echoes and extracting tool calls", () => {
    const lines = [
      JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued..." } }),
      JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "帮我检查部署" }, timestamp: "2026-11-10T10:00:00Z" }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "kubectl get pods" } }],
        },
        timestamp: "2026-11-10T10:00:05Z",
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "先看 pod" },
            { type: "text", text: "正在检查" },
          ],
        },
        timestamp: "2026-11-10T10:00:06Z",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "api-1 Running" }],
        },
        timestamp: "2026-11-10T10:00:07Z",
      }),
    ].join("\n");

    const msgs = parseConversation(lines, "claude_code");
    expect(msgs.some((m) => m.content.includes("continued"))).toBe(false);
    expect(msgs.some((m) => m.content === "meta")).toBe(false);
    expect(msgs.some((m) => m.role === "user" && m.content.includes("帮我检查部署"))).toBe(true);
    expect(msgs.some((m) => m.role === "assistant" && m.content.includes("正在检查") && m.thinking.includes("先看 pod"))).toBe(true);
    expect(msgs.some((m) => m.role === "tool" && m.toolName === "Bash")).toBe(true);
    expect(msgs.some((m) => m.role === "tool" && m.content.includes("api-1 Running"))).toBe(true);
  });

  it("parses Codex response_item and Antigravity messages with separate thinking", () => {
    const codex = [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "跑单测" }] },
        timestamp: "2026-11-10T10:00:00Z",
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "全部通过" }] },
        timestamp: "2026-11-10T10:00:05Z",
      }),
    ].join("\n");
    const cMsgs = parseConversation(codex, "codex");
    expect(cMsgs.some((m) => m.role === "user" && m.content.includes("跑单测"))).toBe(true);
    expect(cMsgs.some((m) => m.role === "assistant" && m.content.includes("全部通过"))).toBe(true);

    const agy = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-05T10:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "最终回复" }] },
        response_text: "最终回复",
        thinking_text: "内部推理",
        content_source: "response",
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-05T10:00:05Z",
        message: { role: "assistant", content: [] },
        thinking_text: "仅思考兜底",
        fallback_source: "thinking_fallback",
      }),
    ].join("\n");
    const aMsgs = parseConversation(agy, "antigravity");
    expect(aMsgs[0]?.content).toBe("最终回复");
    expect(aMsgs[0]?.thinking).toBe("内部推理");
    expect(aMsgs[1]?.content).toContain("仅思考兜底");
  });

  it("parentSessionIdFromContent links Claude/WorkBuddy sidechains, Codex thread_spawn, guardian, and Antigravity headers", () => {
    const parentUuid = "11111111-2222-3333-4444-555555555555";
    const claudeSidechain = JSON.stringify({ isSidechain: true, sessionId: parentUuid, type: "user", message: { role: "user", content: "sub" } });
    expect(parentSessionIdFromContent(claudeSidechain)).toBe(parentUuid);

    const codexSpawn = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        source: { subagent: { thread_spawn: { parent_thread_id: parentUuid } } },
      },
    });
    expect(parentSessionIdFromContent(codexSpawn)).toBe(parentUuid);

    expect(parentSessionIdFromContent(`Reviewed Codex session id: ${parentUuid}`)).toBe(parentUuid);
    const agyHeader = JSON.stringify({ parent_conversation_id: parentUuid, steps: [] });
    expect(parentSessionIdFromContent(agyHeader)).toBe(parentUuid);
  });

  it("workspace extraction cleans paths, extracts mac/windows workspaces, and rejects junk names", () => {
    expect(cleanSourcePath("file:///Users/me/dev/memento")).toBe("/Users/me/dev/memento");
    expect(cleanSourcePath("file:///c%3A/Users/me/dev/app")).toBe("c:/Users/me/dev/app");
    expect(prettifyProjectName("-Users-me-dev-memento")).toBeTruthy();
    expect(isInvalidProjectName("12345")).toBe(true);
    expect(isInvalidProjectName("-")).toBe(true);
    expect(isInvalidProjectName("memento")).toBe(false);

    const [pName, pPath] = extractWorkspaceFromContent("Active Workspaces:\n- /Users/me/dev/memento\n");
    expect(pName).toBe("memento");
    expect(pPath).toContain("/Users/me/dev/memento");
  });
});

describe("claude session cost, evolution helpers, stderr noise, and L1 cache", () => {
  it("claude session resumeCost and sessionActivity track warm vs cold cache accurately", () => {
    const now = Date.UTC(2026, 10, 13, 10, 0, 0);
    const warmTs = new Date(now - 10 * 60_000).toISOString();
    const coldTs = new Date(now - 90 * 60_000).toISOString();
    const mkTranscript = (ts: string, tokens: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        entrypoint: "claude-vscode",
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: tokens,
            cache_creation_input_tokens: 0,
          },
        },
      });

    const warmAct = sessionActivity(mkTranscript(warmTs, 150_000));
    expect(warmAct.context_tokens).toBe(150_100);

    const warmCost = resumeCost(warmAct, undefined, now);
    expect(warmCost.cache_cold).toBe(false);
    expect(warmCost.minutes_since_activity).toBe(10);

    const coldAct = sessionActivity(mkTranscript(coldTs, 350_000));
    const coldCost = resumeCost(coldAct, undefined, now);
    expect(coldCost.cache_cold).toBe(true);
    expect(coldCost.heavy).toBe(true);

    expect(claudeEntrypoint({})).toBe("memento");
    expect(claudeEntrypoint({ agent: { claude_memento_client: false } })).toBe("sdk-cli");
  });

  it("evolution helpers: slugify, renderSkillMd frontmatter, ebbinghausWeight, cleanStderrNoise, L1 cache", () => {
    expect(slugify("Deploy To K3s!")).toMatch(/^[a-z0-9-]+$/);
    const md = renderSkillMd({
      id: "sk-1",
      slug: "k3s-deploy",
      title: "K3s Deploy",
      version: 1,
      description: 'Use when: "deploying" to k3s',
      body: "1) run tests\n2) push main",
    });
    expect(md.startsWith("---\n")).toBe(true);
    expect(md).toContain("name: k3s-deploy");
    expect(md).toContain("1) run tests");

    // Ebbinghaus decay: more recent and more frequently recalled memories weigh higher
    const nowMs = Date.UTC(2026, 11, 1);
    const fresh = computeEbbinghausMemoryScore(0.8, new Date(nowMs - 86400_000).toISOString(), 5, new Date(nowMs - 2 * 86400_000).toISOString(), 0.05, nowMs);
    const old = computeEbbinghausMemoryScore(0.8, new Date(nowMs - 90 * 86400_000).toISOString(), 0, new Date(nowMs - 90 * 86400_000).toISOString(), 0.05, nowMs);
    expect(fresh).toBeGreaterThan(old);

    // cleanStderrNoise strips npm warnings & node ExperimentalWarning while keeping real errors
    expect(cleanStderrNoise("npm warn deprecated foo\n(node:123) ExperimentalWarning: bar\nRealError: boom")).toBe("RealError: boom");
    expect(cleanStderrNoise("npm warn deprecated foo\n")).toBe("");

    // L1 cache basic set/get/clear
    l1ClearForTests();
    l1Set("k-test", { ok: 1 }, 10);
    expect(l1Get("k-test")).toEqual({ ok: 1 });
    l1ClearForTests();
    expect(l1Get("k-test")).toBeUndefined();
  });
});
