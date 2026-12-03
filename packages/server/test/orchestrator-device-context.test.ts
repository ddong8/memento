import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { analyzeContinuation, deviceContextSection, followUpPrompt } from "../src/services/ask-prompt";

// AI orchestration lost, in the TS port, what the Python server told the model about the device: the one the page
// chose ("直接针对该设备调用 run_on_device，无需再调用 list_devices"), else the one the last answer worked on, and
// that "把它杀了" is to be run for real on it (api/ask.py, ask_prompt.build_messages). Restored 2026-12-04.
const history = [
  { role: "user", content: "帮我看看 Mac mini 上有什么进程运行" },
  {
    role: "assistant",
    content: "已检查 Mac mini 上的进程状态：\n1. PPT 生成任务 (PID 3839) : slidep-start ...\n如果你不再需要它，可以告诉我帮你清理。",
    toolCalls: [{ name: "run_on_device", device_name: "haixingdeMac-mini.local (Darwin)", args: { device_id: "memento-mini", action: "shell", command: "ps aux" } }],
  },
];

describe("which device the orchestrator works on", () => {
  it("the device the page chose, with its folder, and no listing devices first", () => {
    const s = deviceContextSection({ chosen: { name: "DESKTOP-KR9IPP4 (Windows)", deviceId: "memento-65d4" }, previous: null, cwd: "D:\\dev\\pubchem" });
    expect(s).toContain("【用户已指定操作设备】");
    expect(s).toContain('"DESKTOP-KR9IPP4 (Windows)"（device_id: "memento-65d4"');
    expect(s).toContain("无需再调用 list_devices");
    expect(s).toContain('cwd 设为 "D:\\dev\\pubchem"');
  });

  it("no device chosen: the one the last answer ran on, for a follow-up", () => {
    const [isCont, isAction, ctx] = analyzeContinuation("把它杀了", history);
    expect([isCont, isAction]).toEqual([true, true]);
    expect(ctx.device_id).toBe("memento-mini");
    expect(ctx.entities).toContain("PID 3839");
    const s = deviceContextSection({ chosen: null, previous: ctx });
    expect(s).toContain("【上下文前序操作设备】");
    expect(s).toContain("haixingdeMac-mini.local (Darwin)");
    const q = followUpPrompt("把它杀了", isCont, isAction, ctx);
    expect(q).toContain("【跟进操作指令】");
    expect(q).toContain("涉及对象: PID 3839");
    expect(q).toContain("run_on_device");
  });

  it("a new question isn't rewritten, and with only a folder the folder is said", () => {
    const [isCont, isAction, ctx] = analyzeContinuation("明天北京天气怎么样", history);
    expect([isCont, isAction]).toEqual([false, false]);
    expect(followUpPrompt("明天北京天气怎么样", isCont, isAction, ctx)).toBe("明天北京天气怎么样");
    expect(deviceContextSection({ chosen: null, previous: null, cwd: "/repo" })).toContain("【默认工作目录】");
    expect(deviceContextSection({ chosen: null, previous: null })).toBe("");
  });

  it("the ask route hands the page's device and folder to the orchestrator", () => {
    const src = readFileSync(new URL("../src/routes/ask.ts", import.meta.url), "utf8");
    expect(src).toMatch(/runAgentLoop\(runDeps, runUser, \{[\s\S]{0,900}deviceId: deviceIdRaw \|\| null,\s*\n\s*cwd:/);
  });
});
