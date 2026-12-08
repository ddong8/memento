import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { devicesSignature, type PolledDevice } from "../src/lib/ask/device-polling";
import { cleanProjectPath } from "../src/lib/ask/devices";

// "登录进来后检测不到agent工具，和找不到项目目录" (2026-12-08):
// 1. devicesSignature only hashed device_id/online/last_heartbeat, silently ignoring newly reported
//    tools, acp_agents, and agent_login once the device was already online.
// 2. cleanProjectPath used ASCII-only [a-zA-Z0-9_.-]+, truncating Windows paths containing Chinese or spaces.
// 3. live-events / ask page / devices / projects must react to device_discovery & device_capabilities SSE,
//    invalidate `/api/projects` (no trailing slash), fall back to cross-tool local projects when empty,
//    and expose native desktop folder picking in AskEnvironmentToolbelt.
describe("standalone tool detection & project directory sync", () => {
  it("changes devicesSignature when tools, acp_agents, or agent_login arrive on an already-online device", () => {
    const before: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: [], acp_agents: [], agent_login: false },
    ];
    const afterTools: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: ["claude_code", "codex"], acp_agents: [], agent_login: false },
    ];
    const afterAcp: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: ["claude_code", "codex"], acp_agents: ["opencode"], agent_login: true },
    ];

    expect(devicesSignature(before)).not.toBe(devicesSignature(afterTools));
    expect(devicesSignature(afterTools)).not.toBe(devicesSignature(afterAcp));
  });

  it("preserves Chinese characters and spaces in Windows and POSIX project paths via cleanProjectPath", () => {
    expect(cleanProjectPath("C:\\Users\\张三\\Desktop\\我的项目")).toBe("C:\\Users\\张三\\Desktop\\我的项目");
    expect(cleanProjectPath("D:\\My Projects\\demo-app\\")).toBe("D:\\My Projects\\demo-app");
    expect(cleanProjectPath("/Users/alice/工作目录/web app")).toBe("/Users/alice/工作目录/web app");
    expect(cleanProjectPath('"/Users/alice/my repo", extra')).toBe("/Users/alice/my repo");
  });

  it("wires device_capabilities and device_discovery live invalidation, cross-tool project fallback, and native folder picker", () => {
    const liveEventsSrc = readFileSync(join(__dirname, "../src/lib/live-events.ts"), "utf8");
    expect(liveEventsSrc).toContain('event.type === "device_capabilities"');
    expect(liveEventsSrc).toContain('event.type === "device_discovery"');
    expect(liveEventsSrc).toContain('invalidateApiCache("/api/projects")');

    const askSrc = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");
    expect(askSrc).not.toContain('invalidateApiCache("/api/projects/")');
    expect(askSrc).toContain('onLiveEvent("device_discovery"');
    expect(askSrc).toContain('onLiveEvent("device_capabilities"');
    expect(askSrc).toContain("api.listProjects(undefined, listDev)");

    const toolbeltSrc = readFileSync(join(__dirname, "../src/components/ask/AskEnvironmentToolbelt.tsx"), "utf8");
    expect(toolbeltSrc).toContain("pickDirectory");
  });
});
