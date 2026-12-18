import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const discoverAntigravityEnvMock = vi.fn<(...args: unknown[]) => Promise<Record<string, string> | null>>();
const antigravityExecutableMock = vi.fn<() => Promise<string | undefined>>();

vi.mock("../src/antigravity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/antigravity.js")>();
  return {
    ...actual,
    discoverAntigravityEnv: (...args: unknown[]) => discoverAntigravityEnvMock(...args),
    antigravityExecutable: () => antigravityExecutableMock(),
  };
});

const { TaskRunner } = await import("../src/task-runner.js");

describe("TaskRunner Antigravity Retry 0 parser preservation", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "memento-agy-retry0-"));
    discoverAntigravityEnvMock.mockReset();
    antigravityExecutableMock.mockReset();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("rebuilds and passes parser on Retry 0 so memento_event JSON never leaks into reply text", async () => {
    const attemptFile = join(dir, "attempts.txt");
    const fakeRunner = join(dir, "fake_agy_cli.mjs");
    const sid = "11111111-2222-4333-8444-555555555555";

    writeFileSync(
      fakeRunner,
      `import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(attemptFile)};
if (!existsSync(marker)) {
  writeFileSync(marker, "1", "utf8");
  process.stderr.write("ANTIGRAVITY_LS_ADDRESS is not set\\n");
  process.exit(1);
}
if (process.env.ANTIGRAVITY_LS_ADDRESS !== "127.0.0.1:45678") {
  process.stderr.write("missing refreshed port\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: "memento_event", event: { kind: "session", session_id: ${JSON.stringify(sid)} } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "memento_event", event: { kind: "text_delta", text: "端口切换重试成功" } }) + "\\n");
process.exit(0);
`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(fakeRunner, 0o755);

    antigravityExecutableMock.mockResolvedValue(fakeRunner);
    discoverAntigravityEnvMock
      .mockResolvedValueOnce({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:11111" })
      .mockResolvedValueOnce({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:45678" });

    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((msg) => sent.push(msg), () => {});

    try {
      await runner.execute({
        id: "task-retry0-1",
        action: "agent",
        payload: {
          binary: "antigravity",
          prompt: "测试端口变更重试",
          cwd: dir,
        },
        timeoutSeconds: 30,
      });

      const finished = sent.find((m) => m.type === "task_finished");
      expect(finished).toBeDefined();
      expect(finished?.status).toBe("succeeded");
      expect(finished?.session_id).toBe(sid);
      expect(String(finished?.stdout ?? "")).toContain("端口切换重试成功");
      expect(String(finished?.stdout ?? "")).not.toContain("memento_event");

      const chunks = sent
        .filter((m) => m.type === "task_chunk" && m.stream === "stdout")
        .map((m) => String(m.text ?? ""))
        .join("");
      expect(chunks).toContain("端口切换重试成功");
      expect(chunks).not.toContain("memento_event");
      expect(readFileSync(attemptFile, "utf8")).toBe("1");
      expect(discoverAntigravityEnvMock).toHaveBeenCalledTimes(2);
      expect(discoverAntigravityEnvMock).toHaveBeenNthCalledWith(2, true);
    } finally {
      runner.dispose();
    }
  }, 15_000);
});
