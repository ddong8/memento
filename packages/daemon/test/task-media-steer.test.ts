import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { probeCapabilities } from "../src/capabilities.js";
import { resolveAttachmentBaseDir, resolveImageBaseDir, TaskRunner, type TaskInputMediaOptions } from "../src/task-runner.js";
import { WsTaskClient } from "../src/ws-client.js";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_B64}`;

interface TaskRunnerInternals {
  steerInputs: Map<string, PassThrough>;
  runnerTasks: Set<string>;
  claudeTasks: Set<string>;
  outputs: Map<string, { stdout: string; stderr: string }>;
  cancelledTasks: Set<string>;
}

function readAllWritten(stream: PassThrough): string {
  const chunks: Buffer[] = [];
  let chunk: Buffer | null;
  while ((chunk = stream.read() as Buffer | null) !== null) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function waitForStreamChunk(stream: PassThrough, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const existing = readAllWritten(stream);
    if (existing) {
      resolve(existing);
      return;
    }
    const timer = setTimeout(() => {
      stream.off("data", onData);
      reject(new Error("timed out waiting for stdin write"));
    }, timeoutMs);
    const onData = (buf: Buffer | string) => {
      clearTimeout(timer);
      resolve(typeof buf === "string" ? buf : buf.toString("utf8"));
    };
    stream.once("data", onData);
  });
}

describe("daemon mid-run media steer & multiline steering", () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length) {
      const dir = dirsToClean.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("advertises media_steer alongside chat_attachments in capabilities", async () => {
    const caps = await probeCapabilities(undefined, { force: true });
    const features = caps.environment?.features as string[] | undefined;
    expect(features).toContain("chat_attachments");
    expect(features).toContain("media_steer");
  });

  it("materializes steer images to disk, writes single-line memento_steer JSON, and keeps steer event/echo clean", () => {
    const convId = `test-img-steer-${Date.now()}`;
    const expectedDir = join(resolveImageBaseDir(), convId);
    dirsToClean.push(expectedDir);

    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((m) => sent.push(m as Record<string, unknown>));
    const stdin = new PassThrough();
    const internal = runner as unknown as TaskRunnerInternals;
    internal.steerInputs.set("t-img", stdin);
    internal.runnerTasks.add("t-img");
    internal.outputs.set("t-img", { stdout: "正在处理", stderr: "" });

    const agentPrompt = [
      "【用户上传了图片 #1】",
      `本地文件路径: /tmp/memento_images/${convId}/image_steer_1.png`,
      "提示: 请使用视觉工具查看图片。",
      "",
      "帮我看下这张报错截图",
    ].join("\n");

    runner.input("t-img", agentPrompt, undefined, {
      displayText: "帮我看下这张报错截图",
      conversationId: convId,
      images: [PNG_1X1_DATA_URL],
      imageNames: ["image_steer_1.png"],
      displayImages: ["/api/media/image/images/ab/steer_1.png"],
    });

    // Image was written to disk with exact decoded bytes
    const writtenImgPath = join(expectedDir, "image_steer_1.png");
    expect(existsSync(writtenImgPath)).toBe(true);
    expect(readFileSync(writtenImgPath)).toEqual(Buffer.from(PNG_1X1_B64, "base64"));

    // Stdin received a single JSON line (never split across newlines)
    const rawStdin = readAllWritten(stdin);
    const lines = rawStdin.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as { type: string; text: string; display_text?: string };
    expect(parsed.type).toBe("memento_steer");
    expect(parsed.text).toContain("image_steer_1.png");
    expect(parsed.text).toContain("帮我看下这张报错截图");
    expect(parsed.display_text).toBe("帮我看下这张报错截图");

    // Steer event & stdout echo use clean displayText without image system preamble, and include displayImages
    const steerEvents = sent
      .filter((m) => m.type === "agent_event")
      .map((m) => m.event as Record<string, unknown>);
    expect(steerEvents).toEqual([
      expect.objectContaining({
        kind: "steer",
        text: "帮我看下这张报错截图",
        status: "sent",
        images: ["/api/media/image/images/ab/steer_1.png"],
      }),
    ]);
    const chunks = sent
      .filter((m) => m.type === "task_chunk" && m.stream === "stdout")
      .map((m) => String(m.text));
    expect(chunks).toEqual(["\n\n[输入] 帮我看下这张报错截图\n\n"]);
  });

  it("materializes steer attachments asynchronously and guards against cancellation or closed sink", async () => {
    const convId = `test-att-steer-${Date.now()}`;
    const expectedDir = join(resolveAttachmentBaseDir(), convId);
    dirsToClean.push(expectedDir);

    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((m) => sent.push(m as Record<string, unknown>));
    runner.downloadServerFile = async (url, destPath) => {
      expect(url).toContain("/api/media/file/");
      writeFileSync(destPath, "downloaded-log-payload", "utf8");
      return 22;
    };

    const stdin = new PassThrough();
    const internal = runner as unknown as TaskRunnerInternals;
    internal.steerInputs.set("t-att", stdin);
    internal.runnerTasks.add("t-att");
    internal.outputs.set("t-att", { stdout: "", stderr: "" });

    const agentPrompt = [
      "【用户上传了附件 #1（文本/代码）】",
      `本地文件路径: /tmp/memento_attachments/${convId}/att_steer_1.log`,
      "",
      "分析这个日志",
    ].join("\n");

    const displayAtt = {
      id: "a1",
      name: "app.log",
      mime: "text/plain",
      size: 22,
      kind: "text",
      url: "/api/media/file/files/u/u1/ab/a1.log",
    };

    runner.input("t-att", agentPrompt, undefined, {
      displayText: "分析这个日志",
      conversationId: convId,
      attachments: [
        {
          ...displayAtt,
          disk_name: "att_steer_1.log",
          url: "/api/media/file/files/u/u1/ab/a1.log?exp=9999999999&sig=ok",
        },
      ],
      displayAttachments: [displayAtt],
    });

    const written = await waitForStreamChunk(stdin);
    expect(readFileSync(join(expectedDir, "att_steer_1.log"), "utf8")).toBe("downloaded-log-payload");
    const parsed = JSON.parse(written.trim()) as { type: string; text: string; display_text?: string };
    expect(parsed.type).toBe("memento_steer");
    expect(parsed.text).toContain("att_steer_1.log");
    expect(parsed.display_text).toBe("分析这个日志");

    const steerEvents = sent
      .filter((m) => m.type === "agent_event")
      .map((m) => m.event as Record<string, unknown>);
    expect(steerEvents).toEqual([
      expect.objectContaining({
        kind: "steer",
        text: "分析这个日志",
        status: "sent",
        attachments: [displayAtt],
      }),
    ]);

    // If sink closes while download is in flight, emit steer status:"late" and do not write
    const sentLate: Array<Record<string, unknown>> = [];
    const lateRunner = new TaskRunner((m) => sentLate.push(m as Record<string, unknown>));
    let releaseDownload!: () => void;
    lateRunner.downloadServerFile = async (_url, destPath) => {
      await new Promise<void>((r) => {
        releaseDownload = r;
      });
      writeFileSync(destPath, "late-data", "utf8");
      return 9;
    };
    const lateStdin = new PassThrough();
    const lateInternal = lateRunner as unknown as TaskRunnerInternals;
    lateInternal.steerInputs.set("t-late", lateStdin);
    lateInternal.runnerTasks.add("t-late");

    lateRunner.input("t-late", "【附件】\n晚到了", undefined, {
      displayText: "晚到了",
      conversationId: convId,
      attachments: [
        {
          id: "a2",
          name: "late.txt",
          disk_name: "att_late_1.txt",
          url: "/api/media/file/files/u/u1/ab/a2.txt",
        },
      ],
    });
    // Task ends while download is in flight
    lateInternal.steerInputs.delete("t-late");
    lateStdin.end();
    releaseDownload();
    await new Promise((r) => setTimeout(r, 40));

    expect(
      sentLate.filter((m) => m.type === "agent_event").map((m) => m.event),
    ).toEqual([expect.objectContaining({ kind: "steer", text: "晚到了", status: "late" })]);
  });

  it("keeps single-line plain text backward compatible while wrapping multiline runner steers in memento_steer JSON", () => {
    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((m) => sent.push(m as Record<string, unknown>));
    const runnerStdin = new PassThrough();
    const claudeStdin = new PassThrough();
    const internal = runner as unknown as TaskRunnerInternals;

    internal.steerInputs.set("t-run", runnerStdin);
    internal.runnerTasks.add("t-run");
    internal.steerInputs.set("t-claude", claudeStdin);
    internal.claudeTasks.add("t-claude");

    // Single-line plain text stays raw "<text>\n"
    runner.input("t-run", "先看 README");
    expect(readAllWritten(runnerStdin)).toBe("先看 README\n");

    // Multiline plain text wraps in single-line memento_steer JSON
    runner.input("t-run", "第一行\n第二行");
    const multiRaw = readAllWritten(runnerStdin);
    expect(multiRaw.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(multiRaw.trim())).toEqual({ type: "memento_steer", text: "第一行\n第二行" });

    // Claude tasks still use claudeUserMessage JSON
    runner.input("t-claude", "line A\nline B");
    const claudeMsg = JSON.parse(readAllWritten(claudeStdin).trim()) as {
      type: string;
      message: { role: string; content: string };
    };
    expect(claudeMsg.type).toBe("user");
    expect(claudeMsg.message.content).toBe("line A\nline B");
  });

  it("WsTaskClient forwards task_input media fields to TaskRunner.input and keeps plain task_input undefined media", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;

    const calls: Array<{ taskId: string; input: string; qid?: string; media?: TaskInputMediaOptions }> = [];
    let resolveBoth!: () => void;
    const gotBoth = new Promise<void>((r) => (resolveBoth = r));

    const client = new WsTaskClient({
      serverUrl: `http://127.0.0.1:${port}`,
      token: "t",
      deviceId: "dev-ws",
      deviceName: "dev-ws",
      platform: "test",
      extraWatchDirs: [],
    });
    client.runner.input = (taskId, input, qid, media) => {
      calls.push({ taskId, input, qid, media });
      if (calls.length === 2) resolveBoth();
    };

    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "connected", device_name: "dev-ws" }));
      ws.send(
        JSON.stringify({
          type: "task_input",
          task_id: "t-media",
          input: "【用户上传了图片 #1】\n\n看看",
          display_text: "看看",
          conversation_id: "conv-1",
          images: [PNG_1X1_DATA_URL],
          image_names: ["image_1.png"],
          attachments: [{ id: "a1", disk_name: "att_1.txt", url: "/api/media/file/x" }],
        }),
      );
      ws.send(
        JSON.stringify({
          type: "task_input",
          task_id: "t-plain",
          input: "普通追问",
        }),
      );
    });

    try {
      void client.start();
      await gotBoth;
      expect(calls[0]).toEqual({
        taskId: "t-media",
        input: "【用户上传了图片 #1】\n\n看看",
        qid: undefined,
        media: {
          displayText: "看看",
          conversationId: "conv-1",
          images: [PNG_1X1_DATA_URL],
          imageNames: ["image_1.png"],
          attachments: [{ id: "a1", disk_name: "att_1.txt", url: "/api/media/file/x" }],
        },
      });
      expect(calls[1]).toEqual({
        taskId: "t-plain",
        input: "普通追问",
        qid: undefined,
        media: undefined,
      });
    } finally {
      client.dispose();
      await new Promise((r) => wss.close(r));
    }
  });

  it.skipIf(process.platform === "win32")(
    "agy-acp-runner/main.ts and acp-runner/main.ts parse memento_steer JSON and deliver multiline prompt intact",
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), "memento-runner-steer-"));
      dirsToClean.push(workDir);

      const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
      const agyBundle = join(workDir, "agy_acp_test.mjs");
      const acpBundle = join(workDir, "acp_runner_test.mjs");

      await Promise.all([
        build({
          entryPoints: [join(pkgRoot, "src/agy-acp-runner/main.ts")],
          outfile: agyBundle,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node18",
          logLevel: "silent",
        }),
        build({
          entryPoints: [join(pkgRoot, "src/acp-runner/main.ts")],
          outfile: acpBundle,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node18",
          logLevel: "silent",
        }),
      ]);

      const multilineSteer =
        "【用户上传了图片 #1】\n本地文件路径: /tmp/memento_images/c1/image_1.png\n\n第一行追问\n第二行追问";

      // 1) Verify generic acp-runner/main.ts
      const acpPromptsFile = join(workDir, "acp_prompts.jsonl");
      const fakeAcp = join(workDir, "fake_acp.mjs");
      writeFileSync(
        fakeAcp,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-acp" } });
  else if (m.method === "session/prompt") {
    const text = m.params?.prompt?.[0]?.text ?? "";
    appendFileSync(${JSON.stringify(acpPromptsFile)}, JSON.stringify(text) + "\\n");
    const delay = text === "开始" ? 250 : 20;
    setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), delay);
  }
});
`,
      );
      const acpRes = await new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
        const p = spawn(
          process.execPath,
          [acpBundle, "--cmd", process.execPath, "--arg", fakeAcp, "-C", workDir, "--label", "FakeACP", "--", "开始"],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        const events: Record<string, unknown>[] = [];
        createInterface({ input: p.stdout }).on("line", (line) => {
          const ev = (JSON.parse(line) as { event: Record<string, unknown> }).event;
          events.push(ev);
          if (ev.kind === "session") {
            p.stdin.write(
              `${JSON.stringify({ type: "memento_steer", text: multilineSteer, display_text: "第一行追问\n第二行追问" })}\n`,
            );
          }
        });
        p.on("exit", (code) => resolve({ code, events }));
      });
      expect(acpRes.code).toBe(0);
      const acpPrompts = readFileSync(acpPromptsFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string);
      expect(acpPrompts).toEqual(["开始", multilineSteer]);
      expect(acpRes.events).toContainEqual(
        expect.objectContaining({ kind: "steer", text: "第一行追问\n第二行追问" }),
      );

      // 2) Verify agy-acp-runner/main.ts
      const agyPromptsFile = join(workDir, "agy_prompts.jsonl");
      const fakeAgyJs = join(workDir, "fake_agy.mjs");
      const fakeAgyBin = join(workDir, "agy");
      writeFileSync(
        fakeAgyJs,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-agy", models: { availableModels: [], currentModelId: "" } } });
  else if (m.method === "session/prompt") {
    const text = m.params?.prompt?.[0]?.text ?? "";
    appendFileSync(${JSON.stringify(agyPromptsFile)}, JSON.stringify(text) + "\\n");
    const delay = text === "启动" ? 250 : 20;
    setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } } }), delay);
  }
});
`,
      );
      writeFileSync(fakeAgyBin, `#!/bin/sh\nexec '${process.execPath}' '${fakeAgyJs}' "$@"\n`);
      chmodSync(fakeAgyBin, 0o755);

      const agyRes = await new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
        const p = spawn(
          process.execPath,
          [agyBundle, "--agy", fakeAgyBin, "-C", workDir, "--", "启动"],
          { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: workDir } },
        );
        const events: Record<string, unknown>[] = [];
        createInterface({ input: p.stdout }).on("line", (line) => {
          const ev = (JSON.parse(line) as { event: Record<string, unknown> }).event;
          events.push(ev);
          if (ev.kind === "session") {
            p.stdin.write(
              `${JSON.stringify({ type: "memento_steer", text: multilineSteer, display_text: "看截图" })}\n`,
            );
          }
        });
        p.on("exit", (code) => resolve({ code, events }));
      });
      expect(agyRes.code).toBe(0);
      const agyPrompts = readFileSync(agyPromptsFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string);
      expect(agyPrompts).toEqual(["启动", multilineSteer]);
    },
    30_000,
  );
});
