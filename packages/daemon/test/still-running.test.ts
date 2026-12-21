import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectStillRunning } from "../src/task-runner.js";
import { evaluateTaskOutcome } from "../src/task-runner-retries.js";
import { ClaudeStreamParser, CodexStreamParser, UniversalStreamParser } from "../src/agent-stream.js";

describe("detectStillRunning", () => {
  it("detects Antigravity active background task", () => {
    const stdout = `
⚡ [Running tests]
Tool is running as a background task with task id: eebfe902/task-73
Task logs are available at: task-73.log
⏳ [等待后台任务 task-73 完成...]
`;
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(true);
  });

  it("recognizes Antigravity completed background task", () => {
    const stdout = `
⚡ [Running tests]
Tool is running as a background task with task id: eebfe902/task-73
✅ [后台任务 task-73 执行完毕，已接收运行结果]
测试全部通过，共 76 个测试用例。
`;
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(false);
  });

  it("recognizes Antigravity canceled background task", () => {
    const stdout = `
⚡ [Running tests]
Tool is running as a background task with task id: eebfe902/task-73
⏹️ [后台任务 task-73 已取消/终止]
已确认取消无用的后台任务。
`;
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(false);
  });

  it("recognizes Antigravity agent killed background task", () => {
    const stdout = `
⚡ [Running tests]
Tool is running as a background task with task id: eebfe902/task-73
⏹️ [后台任务 task-73 已由 Agent 主动终止]
已终止任务。
`;
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(false);
  });

  it("detects STATUS_STILL_RUNNING marker", () => {
    const stdout = "一些输出...\n[STATUS_STILL_RUNNING: tasks=task-102]\n";
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(true);
  });

  it("detects Claude stream parser isStillRunning flag", () => {
    const parser = new ClaudeStreamParser();
    parser.isStillRunning = true;
    expect(detectStillRunning("正常输出", "", parser, 0)).toBe(true);
  });

  it("does not turn a completed Codex answer into still_running from background wording", () => {
    const parser = new CodexStreamParser();
    parser.feed('{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"nohup npm test &","aggregated_output":"[1] 12345","exit_code":0,"status":"completed"}}');
    parser.feed('{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"测试已完成，后台命令也已退出。"}}');
    expect(detectStillRunning("测试已完成，后台命令也已退出。", "", parser, 0)).toBe(false);
  });

  it("trusts Claude's task events over the answer's wording", () => {
    const parser = new ClaudeStreamParser();
    parser.feed('{"type":"system","subtype":"task_started","task_id":"b1","task_type":"local_bash"}');
    parser.feed('{"type":"system","subtype":"task_notification","task_id":"b1","status":"completed","output_file":"","summary":""}');
    parser.feed('{"type":"result","result":"构建已在后台启动，现已完成"}');
    expect(detectStillRunning("构建已在后台启动，正在后台运行中，现已完成。", "", parser, 0)).toBe(false);
  });

  it("detects Chinese background text patterns", () => {
    const stdout = "任务已提交，已经在后台启动编译脚本，正在后台运行。";
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(true);
  });

  it("ignores non-zero exit code (failure)", () => {
    const stdout = "已经在后台启动编译脚本";
    expect(detectStillRunning(stdout, "Error occurred", undefined, 1)).toBe(false);
  });

  it("normal finished task is not still running", () => {
    const stdout = "所有文件构建完毕，dist 目录生成成功。";
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(false);
  });

  it("does not misclassify completed structured task when final answer mentions background keywords", () => {
    const stdout = `
⚡ [Running tests]
⏳ [后台任务启动: task-31968，持续追踪执行进度...]
⏳ [后台任务 task-31968 持续执行中，持续追踪进度...]
✅ [后台任务 task-31968 执行完毕，已接收运行结果]
已彻底解决此前后台任务已启动或正在后台运行时提前退出的问题。
`;
    expect(detectStillRunning(stdout, "", undefined, 0)).toBe(false);
  });

  it("trusts clean Antigravity ACP exit instead of overriding with stale transcript rows, while keeping genuine daemons and active snapshots", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "eval-agy-acp-"));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const sid = "a4a7f9c5-6ebe-4320-b86a-e92697a15efa";
    try {
      const logsDir = join(tmpHome, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const nowIso = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      writeFileSync(
        join(logsDir, "transcript.jsonl"),
        JSON.stringify({
          step_index: 3860,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${sid}/task-3860\nTask Description: Timer: 12m, Prompt: 巡检`,
        }) + "\n",
      );
      process.env.HOME = tmpHome;
      process.env.USERPROFILE = tmpHome;

      // 1) Clean ACP exit: background snapshot cleared -> must NOT be marked still_running
      const cleanParser = new UniversalStreamParser({ sessionFromStdout: false });
      cleanParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "session", session_id: sid } }));
      cleanParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "background", tasks: [{ id: "task-3860" }] } }));
      cleanParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "background", tasks: [] } }));
      cleanParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "text", text: "全部完成。" } }));

      const cleanOutcome = evaluateTaskOutcome({
        taskId: "t-clean",
        action: "agent",
        binary: "antigravity",
        isAntigravity: true,
        officialAgy: true,
        isAgyAcp: true,
        agyAcpAppDataDir: "antigravity",
        isRunnerTask: true,
        startedAt: Date.now() - 5000,
        exitCode: 0,
        out: { stdout: "", stderr: `session id: ${sid}\n` },
        runFrom: 0,
        parser: cleanParser,
        log: () => {},
        notice: () => {},
      });
      expect(cleanOutcome.isStillRunning).toBe(false);

      // 2) ACP exit with genuine daemon tag [STATUS_STILL_RUNNING] -> still_running stays true
      const daemonOutcome = evaluateTaskOutcome({
        taskId: "t-daemon",
        action: "agent",
        binary: "antigravity",
        isAntigravity: true,
        officialAgy: true,
        isAgyAcp: true,
        agyAcpAppDataDir: "antigravity",
        isRunnerTask: true,
        startedAt: Date.now() - 5000,
        exitCode: 0,
        out: { stdout: "", stderr: `session id: ${sid}\n[STATUS_STILL_RUNNING: tasks=dev-server]\n` },
        runFrom: 0,
        parser: cleanParser,
        log: () => {},
        notice: () => {},
      });
      expect(daemonOutcome.isStillRunning).toBe(true);

      // 3) ACP exit while UniversalStreamParser still has open background task -> still_running stays true
      const openParser = new UniversalStreamParser({ sessionFromStdout: false });
      openParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "session", session_id: sid } }));
      openParser.feed(JSON.stringify({ type: "memento_event", event: { kind: "background", tasks: [{ id: "task-3860" }] } }));
      const openOutcome = evaluateTaskOutcome({
        taskId: "t-open",
        action: "agent",
        binary: "antigravity",
        isAntigravity: true,
        officialAgy: true,
        isAgyAcp: true,
        agyAcpAppDataDir: "antigravity",
        isRunnerTask: true,
        startedAt: Date.now() - 5000,
        exitCode: 0,
        out: { stdout: "", stderr: `session id: ${sid}\n` },
        runFrom: 0,
        parser: openParser,
        log: () => {},
        notice: () => {},
      });
      expect(openOutcome.isStillRunning).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
