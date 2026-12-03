import { describe, expect, it } from "vitest";

import { shouldLogRequest } from "../src/access-log";
import type { Deps } from "../src/context";
import { cleanLogLines, loadDeviceLog, MAX_LOG_LINES, storeDeviceLog } from "../src/services/device-logs";

// The TS server logged nothing; a device that went offline left no trace (2026-12-03).
describe("request log", () => {
  it("logs device and API calls, failures and slow answers; not health checks or busy polling that went fine", () => {
    expect(shouldLogRequest("POST", "/api/ingest/heartbeat", 200, 12)).toBe(true);
    expect(shouldLogRequest("POST", "/api/ask", 200, 30)).toBe(true);
    expect(shouldLogRequest("GET", "/health", 200, 1)).toBe(false);
    expect(shouldLogRequest("POST", "/api/ingest/file", 200, 40)).toBe(false);
    expect(shouldLogRequest("POST", "/api/ingest/file", 500, 40)).toBe(true);
    expect(shouldLogRequest("GET", "/api/ask/conversations/abc/run", 200, 5)).toBe(false);
    expect(shouldLogRequest("GET", "/api/devices", 200, 2500)).toBe(true);
    expect(shouldLogRequest("GET", "/_next/static/x.js", 200, 3)).toBe(false);
    expect(shouldLogRequest("GET", "/ask", 502, 3)).toBe(true);
  });
});

describe("device log", () => {
  it("keeps the latest lines, cleaned, per device (memory without Redis)", async () => {
    const deps = { redis: () => null } as unknown as Deps;
    const many = Array.from({ length: MAX_LOG_LINES + 50 }, (_, i) => `line ${i}`);
    const lines = cleanLogLines([...many, 42, null, "bad\u0000byte"]);
    expect(lines).toHaveLength(MAX_LOG_LINES);
    expect(lines.at(-1)).toBe("badbyte");
    await storeDeviceLog(deps, "m1", lines);
    const back = await loadDeviceLog(deps, "m1");
    expect(back?.lines.at(-1)).toBe("badbyte");
    expect(await loadDeviceLog(deps, "m2")).toBeNull();
  });
});

describe("request log: polling that went fine stays quiet", () => {
  it("studio publish agent, todos badge, quotas", () => {
    expect(shouldLogRequest("POST", "/api/studio/publish/agent/claim", 200, 4)).toBe(false);
    expect(shouldLogRequest("GET", "/api/todos", 304, 4)).toBe(false);
    expect(shouldLogRequest("GET", "/api/agent/quotas", 304, 4)).toBe(false);
    expect(shouldLogRequest("POST", "/api/todos", 200, 4)).toBe(true);
  });
});

import { replyRulesBlock } from "../src/services/profile-read";

// After a compaction the agent replied in English with bold text: the user's reply rules now close the system prompt
describe("reply rules for the agent's system prompt", () => {
  const profile = [
    "## 关于我（Memento 长期记忆）",
    "",
    "### 沟通",
    "- 始终用中文回复，长会话中也不得切换为英文。",
    "- 直接给结论和指令，不绕弯子。",
    "- 回复中不要用 ** 这类 Markdown 加粗符号，编号统一用 1),2),3)。",
    "",
    "### 铁律",
    "- 结论必须有详细调研依据。",
  ].join("\n");

  it("takes the language and format rules of the 沟通 section, nothing else", () => {
    const block = replyRulesBlock(profile);
    expect(block).toContain("始终用中文回复");
    expect(block).toContain("不要用 ** 这类 Markdown 加粗符号");
    expect(block).not.toContain("直接给结论");
    expect(block).not.toContain("调研依据");
    expect(block.startsWith("【回复约束")).toBe(true);
  });

  it("no profile or no such rules: nothing added", () => {
    expect(replyRulesBlock(null)).toBe("");
    expect(replyRulesBlock("### 沟通\n- 直接给结论")).toBe("");
  });
});
