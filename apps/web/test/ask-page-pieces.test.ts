// Pieces split out of the ask page (app/ask/page.tsx): keyboard shortcuts and reading a conversation's
// configuration back from its turns.
import { describe, expect, it } from "vitest";

import { agentBrandColor, effectiveConversationMode, inferAgentFromTurns } from "../src/lib/ask/conversation-agent";
import { inferConfigFromTurns } from "../src/lib/ask/infer-turn-config";
import { hasBlockingAskOverlay, resolveAskShortcut } from "../src/lib/ask/shortcuts";
import type { Turn } from "../src/lib/ask/turns";

const key = (
  k: string,
  mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; isComposing?: boolean; defaultPrevented?: boolean; keyCode?: number } = {},
) => ({
  key: k,
  metaKey: Boolean(mods.meta),
  ctrlKey: Boolean(mods.ctrl),
  shiftKey: Boolean(mods.shift),
  isComposing: mods.isComposing,
  defaultPrevented: mods.defaultPrevented,
  keyCode: mods.keyCode,
});
const idle = { historyOpen: false, canStop: false, permissionModes: false };

describe("ask page shortcuts", () => {
  it("maps Cmd and Ctrl the same", () => {
    expect(resolveAskShortcut(key("o", { meta: true, shift: true }), idle)).toBe("new-chat");
    expect(resolveAskShortcut(key("O", { ctrl: true, shift: true }), idle)).toBe("new-chat");
    expect(resolveAskShortcut(key("e", { meta: true, shift: true }), idle)).toBe("export-markdown");
    expect(resolveAskShortcut(key("h", { meta: true, shift: true }), idle)).toBe("toggle-history");
    expect(resolveAskShortcut(key("s", { meta: true, shift: true }), idle)).toBe("toggle-history");
    expect(resolveAskShortcut(key("g", { meta: true, shift: true }), idle)).toBe("open-git");
    expect(resolveAskShortcut(key("j", { meta: true }), idle)).toBe("open-terminal");
    expect(resolveAskShortcut(key("/", { meta: true }), idle)).toBe("toggle-shortcuts");
  });

  it("leaves plain keys and unknown combinations to the page", () => {
    expect(resolveAskShortcut(key("o"), idle)).toBeNull();
    expect(resolveAskShortcut(key("j", { meta: true, shift: true }), idle)).toBeNull();
    expect(resolveAskShortcut(key("x", { meta: true }), idle)).toBeNull();
    expect(resolveAskShortcut(key("Escape"), idle)).toBeNull();
  });

  it("cycles permission modes only for agents that have them", () => {
    expect(resolveAskShortcut(key("a", { meta: true, shift: true }), idle)).toBeNull();
    expect(resolveAskShortcut(key("a", { meta: true, shift: true }), { ...idle, permissionModes: true })).toBe("cycle-permission-mode");
  });

  it("stops a running reply only with explicit Cmd/Ctrl+. and never bare Escape", () => {
    expect(resolveAskShortcut(key(".", { meta: true }), idle)).toBeNull();
    expect(resolveAskShortcut(key(".", { meta: true }), { ...idle, canStop: true })).toBe("stop-run");
    expect(resolveAskShortcut(key(".", { ctrl: true }), { ...idle, canStop: true })).toBe("stop-run");
    // Bare Escape must never cancel a running agent task (dismissing quota/git/share modals or IME would kill it).
    expect(resolveAskShortcut(key("Escape"), { ...idle, canStop: true })).toBeNull();
    expect(resolveAskShortcut(key("Escape"), { ...idle, canStop: true, hasOpenOverlay: true })).toBeNull();
  });

  it("ignores IME composition and already-handled key events", () => {
    expect(resolveAskShortcut(key(".", { meta: true, isComposing: true }), { ...idle, canStop: true })).toBeNull();
    expect(resolveAskShortcut(key(".", { meta: true, keyCode: 229 }), { ...idle, canStop: true })).toBeNull();
    expect(resolveAskShortcut(key("Escape", { defaultPrevented: true }), { historyOpen: true, canStop: true, permissionModes: false })).toBeNull();
  });

  it("Escape closes history only when no higher overlay is open; Cmd+K focuses its search while open", () => {
    const open = { historyOpen: true, canStop: true, permissionModes: false };
    expect(resolveAskShortcut(key("Escape"), open)).toBe("close-history");
    expect(resolveAskShortcut(key("Escape"), { ...open, hasOpenOverlay: true })).toBeNull();
    expect(resolveAskShortcut(key("k", { meta: true }), open)).toBe("focus-search");
    expect(resolveAskShortcut(key("k", { meta: true }), idle)).toBe("focus-input");
    expect(resolveAskShortcut(key("k", { meta: true, shift: true }), idle)).toBe("focus-input");
  });

  it("detects blocking overlays while excluding the history drawer itself", () => {
    const mockDoc = (matched: boolean, fullscreen = false) =>
      ({ fullscreenElement: fullscreen ? {} : null, querySelector: () => (matched ? {} : null) }) as unknown as Document;
    expect(hasBlockingAskOverlay(mockDoc(false, false))).toBe(false);
    expect(hasBlockingAskOverlay(mockDoc(true, false))).toBe(true);
    expect(hasBlockingAskOverlay(mockDoc(false, true))).toBe(true);
    expect(hasBlockingAskOverlay(null)).toBe(false);
  });
});

describe("inferConfigFromTurns", () => {
  const turn = (toolCalls: unknown[]): Turn => ({ role: "assistant", content: "", toolCalls } as unknown as Turn);

  it("reads agent, device, folder, project, session, model and effort from a run_on_device call", () => {
    const got = inferConfigFromTurns([
      turn([
        {
          name: "run_on_device",
          args: { binary: "claude", cwd: "/Users/me/dev/memento", project_id: "p1", model: "claude-opus-5-5", effort: "high" },
          result: { session_id: "s1", device_id: "mac-1" },
        },
      ]),
    ]);
    expect(got).toEqual({ executionMode: "claude", cwd: "/Users/me/dev/memento", projectId: "p1", sessionId: "s1", model: "claude-opus-5-5", effort: "high", deviceId: "mac-1" });
  });

  it("takes the newest value of each field and parses JSON-string args and results", () => {
    const got = inferConfigFromTurns([
      turn([{ name: "run_on_device", args: { binary: "codex", project_id: "old" }, result: { device_id: "old-dev" } }]),
      turn([{ name: "run_on_device", args: JSON.stringify({ binary: "agy", project_id: "new" }), result: JSON.stringify({ device_id: "new-dev", session_id: "s2" }) }]),
    ]);
    expect(got.executionMode).toBe("antigravity");
    expect(got.projectId).toBe("new");
    expect(got.deviceId).toBe("new-dev");
    expect(got.sessionId).toBe("s2");
  });

  it("ignores placeholder devices and shell calls count as shell", () => {
    const got = inferConfigFromTurns([turn([{ name: "run_on_device", args: { command: "ls" }, result: { device_id: "auto" } }])]);
    expect(got.executionMode).toBe("shell");
    expect(got.deviceId).toBeUndefined();
  });

  it("is empty for turns without tool calls", () => {
    expect(inferConfigFromTurns([{ role: "user", content: "hi" } as unknown as Turn])).toEqual({});
  });
});

describe("conversation agent from turns", () => {
  const t = (o: Record<string, unknown>) => o as unknown as Turn;

  it("takes the newest recorded mode, and the newest model on the way", () => {
    expect(inferAgentFromTurns([t({ execution_mode: "codex" }), t({ execution_mode: "Claude", model: "claude-opus-5-5" })])).toEqual({ mode: "claude", model: "claude-opus-5-5" });
    expect(inferAgentFromTurns([t({ execution_mode: "codex", model: "gpt-5.6-sol" }), t({ role: "user" })])).toEqual({ mode: "codex", model: "gpt-5.6-sol" });
  });

  it("reads older turns from their device calls' binary", () => {
    expect(inferAgentFromTurns([t({ toolCalls: [{ name: "run_on_device", args: { binary: "agy" } }] })]).mode).toBe("antigravity");
    expect(inferAgentFromTurns([t({ tool_calls: [{ binary: "cursor-agent" }] })]).mode).toBe("cursor");
    expect(inferAgentFromTurns([t({ content: "plain" })])).toEqual({ mode: "", model: "" });
  });

  it("an AI 编排 answer's mode wins over the agent it dispatched", () => {
    expect(inferAgentFromTurns([t({ execution_mode: "ai", toolCalls: [{ args: { binary: "claude" } }] })]).mode).toBe("ai");
  });

  it("the picked agent shows unless it is AI 编排", () => {
    expect(effectiveConversationMode("codex", "claude", { execution_mode: "antigravity" })).toBe("codex");
    expect(effectiveConversationMode("ai", "claude", {})).toBe("claude");
    expect(effectiveConversationMode("ai", "ai", { execution_mode: "codex" })).toBe("ai");
    expect(effectiveConversationMode("ai", "", { execution_mode: "codex" })).toBe("codex");
    expect(effectiveConversationMode(undefined, "", { executionMode: "ai" })).toBe("ai");
  });

  it("brand colors", () => {
    expect(agentBrandColor({ brandId: "claude_code", id: "claude" } as never)).toBe("#D97757");
    expect(agentBrandColor({ brandId: "", id: "shell" } as never)).toBe("#38BDF8");
    expect(agentBrandColor({ brandId: "", id: "other" } as never)).toBe("var(--aurora-accent)");
  });
});
