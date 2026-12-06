import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadSettings } from "../src/config";
import { classifyShellCommand } from "../src/services/risk-policy";

// Ported from server/tests/test_workspace_relay.py and test_workspace_relay_faults.py: code on one device, agent on another — the server relays the code
// and the changes between them. Driven through handleWorkspaceRelay (what the executor's socket message reaches),
// reading the reply it sends back (2026-12-04).
const USER = "11111111-1111-4111-8111-111111111111";
const env = vi.hoisted(() => ({
  machine: null as null | Record<string, unknown>,
  online: ((_dev: string) => true) as (dev: string) => boolean,
  answer: {} as Record<string, unknown> | ((dev: string, payload: Record<string, unknown>, timeout: number) => Promise<Record<string, unknown>>),
  chunk: Buffer.from("bundle-bytes") as Buffer | null,
  p2p: { sdp: "v=0 answer" } as Record<string, unknown>,
  features: ((_f: string) => true) as (f: string) => boolean,
  requests: [] as [string, Record<string, unknown>, number][],
  chunks: [] as unknown[][],
  p2ps: [] as unknown[][],
  replies: [] as [string, Record<string, unknown>][],
  sent: [] as [string, Record<string, unknown>][],
  alerts: [] as unknown[][],
  alertResult: { label: "x" } as unknown,
  notes: [] as unknown[][],
}));

vi.mock("../src/services/ws-manager", () => ({
  wsManager: {
    isOnline: (dev: string) => env.online(dev),
    requestDevice: async (dev: string, payload: Record<string, unknown>, timeout: number) => {
      env.requests.push([dev, payload, timeout]);
      return typeof env.answer === "function" ? env.answer(dev, payload, timeout) : env.answer;
    },
    requestFileChunk: async (...a: unknown[]) => (env.chunks.push(a), env.chunk),
    requestP2pAnswer: async (...a: unknown[]) => (env.p2ps.push(a), env.p2p),
    sendJson: async (dev: string, payload: Record<string, unknown>) => {
      (payload.type === "ws_relay_reply" ? env.replies : env.sent).push([dev, payload]);
      return true;
    },
  },
}));
vi.mock("../src/services/user-filter", async (orig) => ({
  ...(await orig<typeof import("../src/services/user-filter")>()),
  findMachineByIdOrHash: async () => env.machine,
}));
vi.mock("../src/services/device-reports", async (orig) => ({
  ...(await orig<typeof import("../src/services/device-reports")>()),
  deviceHasFeature: (_name: string, f: string) => env.features(f),
}));
vi.mock("../src/services/task-alerts", async (orig) => ({
  ...(await orig<typeof import("../src/services/task-alerts")>()),
  raiseAlert: async (...a: unknown[]) => (env.alerts.push(a), env.alertResult),
}));
vi.mock("../src/services/notify", async (orig) => ({
  ...(await orig<typeof import("../src/services/notify")>()),
  notifyUser: async (...a: unknown[]) => void env.notes.push(a),
}));

const wr = await import("../src/services/workspace-relay");

const mac = (over: Record<string, unknown> = {}) => ({ id: "m1", name: "Mac", collectorTokenHash: "tok-mac", userId: USER, isArchived: false, ...over });
let policy = "off";
const deps = () => ({ settings: loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_REMOTE_EXEC_POLICY: policy, MEMENTO_STUN_URLS: "stun:stun.example.com:3478" }), db: null, redis: () => null }) as never;
/** One relay request from the executor "tok-vps"; the reply it got, without the envelope */
const relay = async (op: string, data: Record<string, unknown>, user: string | null = USER) => {
  await wr.handleWorkspaceRelay(deps(), { req_id: "r1", op, ...data }, "tok-vps", user);
  const [to, reply] = env.replies.at(-1)!;
  expect([to, reply.type, reply.req_id]).toEqual(["tok-vps", "ws_relay_reply", "r1"]);
  const { type: _t, req_id: _r, ...rest } = reply;
  return rest;
};
const lastReq = () => env.requests.at(-1)!;
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  Object.assign(env, { machine: mac(), online: () => true, answer: {}, chunk: Buffer.from("bundle-bytes"), p2p: { sdp: "v=0 answer" }, features: () => true, alertResult: { label: "x" } });
  for (const k of ["requests", "chunks", "p2ps", "replies", "sent", "alerts", "notes"] as const) env[k].length = 0;
  policy = "off";
});
afterEach(() => vi.useRealTimers());

describe("handing the code over", () => {
  it("export hands out a token for the bundle, and chunks read it from the source (only this account, never past the end)", async () => {
    const answer = { bundle_path: "/Users/me/.memento/workspace-out/a.bundle", size: 12, head: "h", branch: "main", snapshot: "s", tree: "t", root: "/Users/me/repo", rel: "", up_to_date: false };
    env.answer = answer;
    const out = await relay("export", { source_device_id: "mac", path: "/Users/me/repo", have: ["abc", 3] });
    expect(lastReq().slice(0, 2)).toEqual(["tok-mac", { type: "workspace_export_req", path: "/Users/me/repo", have: ["abc"] }]);
    expect(out.token).toBeTruthy();
    expect(out.branch).toBe("main");
    expect(out).not.toHaveProperty("bundle_path");
    const chunk = await relay("chunk", { token: out.token, offset: 0, length: 999 });
    expect(env.chunks.at(-1)!.slice(0, 4)).toEqual(["tok-mac", answer.bundle_path, 0, 12]);
    expect(chunk.bytes_read).toBe(12);
    expect(Buffer.from(String(chunk.data_b64), "base64").toString()).toBe("bundle-bytes");
    expect((await relay("chunk", { token: out.token, offset: 0 }, "22222222-2222-4222-8222-222222222222")).code).toBe("expired");
    expect(await relay("chunk", { token: out.token, offset: 12 })).toEqual({ data_b64: "", bytes_read: 0 });
  });

  it("a bundle token expires after half an hour (test_workspace_relay_faults)", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    env.answer = { bundle_path: "/b", size: 12, up_to_date: false };
    const out = await relay("export", { source_device_id: "mac", path: "/r" });
    vi.advanceTimersByTime((wr.TOKEN_TTL - 5) * 1000);
    expect((await relay("chunk", { token: out.token, offset: 0 })).bytes_read).toBe(12);
    vi.advanceTimersByTime(10_000);
    expect((await relay("chunk", { token: out.token, offset: 0 })).code).toBe("expired");
  });

  it("an up-to-date clone gets no token", async () => {
    env.answer = { up_to_date: true, snapshot: "s", size: 0 };
    const out = await relay("export", { source_device_id: "mac", path: "/r" });
    expect(out.up_to_date).toBe(true);
    expect(out).not.toHaveProperty("token");
  });

  it.each([
    ["missing", null, true, "找不到"],
    ["another account's", mac({ userId: "33333333-3333-4333-8333-333333333333" }), true, "不属于"],
    ["unlinked", mac({ isArchived: true }), true, "解除关联"],
    ["offline", mac(), false, "不在线"],
  ])("only an online device of the same account is reached: %s", async (_l, machine, online, why) => {
    env.machine = machine;
    env.online = () => online;
    const out = await relay("export", { source_device_id: "mac", path: "/r" });
    expect(out.code).toBe("source_unavailable");
    expect(String(out.error)).toContain(why);
    expect(env.requests).toEqual([]);
  });

  it("a session on another device is handed out like a bundle; one the source lacks, or an offline source, says why", async () => {
    const answer = { path: "/Users/me/.claude/projects/-Users-me-repo/s1.jsonl", size: 20, last_uuid: "u-9" };
    env.answer = answer;
    const out = await relay("session", { source_device_id: "mac", session_id: "s1" });
    expect(lastReq().slice(0, 2)).toEqual(["tok-mac", { type: "session_export_req", session_id: "s1" }]);
    expect([out.size, out.last_uuid]).toEqual([20, "u-9"]);
    expect(out.token).toBeTruthy();
    expect(out).not.toHaveProperty("path");
    expect(out.ice_servers).toEqual(["stun:stun.example.com:3478"]);
    await relay("chunk", { token: out.token, offset: 0, length: 999 });
    expect(env.chunks.at(-1)!.slice(0, 4)).toEqual(["tok-mac", answer.path, 0, 20]);

    // Codex session export forwards tool="codex" and returns relative_path
    const codexAnswer = {
      path: "/Users/me/.codex/sessions/2026/12/06/rollout-2026-12-06T00-00-00-c1.jsonl",
      size: 42,
      last_uuid: "codex:abc123",
      relative_path: "2026/12/06/rollout-2026-12-06T00-00-00-c1.jsonl",
    };
    env.answer = codexAnswer;
    const codexOut = await relay("session", { source_device_id: "mac", session_id: "c1", tool: "codex" });
    expect(lastReq().slice(0, 2)).toEqual(["tok-mac", { type: "session_export_req", session_id: "c1", tool: "codex" }]);
    expect(codexOut).toMatchObject({ size: 42, last_uuid: "codex:abc123", relative_path: codexAnswer.relative_path });
    expect(codexOut.token).toBeTruthy();

    // WorkBuddy session export forwards tool="workbuddy"
    env.answer = { path: "/Users/me/.workbuddy/projects/-repo/wb1.jsonl", size: 64, last_uuid: "wb:def456" };
    const wbOut = await relay("session", { source_device_id: "mac", session_id: "wb1", tool: "workbuddy" });
    expect(lastReq().slice(0, 2)).toEqual(["tok-mac", { type: "session_export_req", session_id: "wb1", tool: "workbuddy" }]);
    expect(wbOut).toMatchObject({ size: 64, last_uuid: "wb:def456" });
    expect(wbOut.token).toBeTruthy();

    env.answer = { error: "这台设备上没有会话 s1", code: "not_found" };
    expect(await relay("session", { source_device_id: "mac", session_id: "s1" })).toEqual({ error: "这台设备上没有会话 s1", code: "not_found" });
    env.online = () => false;
    expect((await relay("session", { source_device_id: "mac", session_id: "s1" })).code).toBe("source_unavailable");
  });

  it("the executor can pull the bundle directly; the path only ever comes from the token", async () => {
    env.answer = { bundle_path: "/Users/me/.memento/workspace-out/a.bundle", size: 12, up_to_date: false };
    const out = await relay("export", { source_device_id: "mac", path: "/Users/me/repo" });
    const got = await relay("p2p", { token: out.token, sdp: "v=0 offer" });
    expect(env.p2ps.at(-1)!.slice(0, 2)).toEqual(["tok-mac", "v=0 offer"]);
    expect(got).toEqual({ sdp: "v=0 answer", path: "/Users/me/.memento/workspace-out/a.bundle" });
    expect((await relay("p2p", { token: out.token, sdp: "x" }, "22222222-2222-4222-8222-222222222222")).code).toBe("expired");
    env.p2p = { error: "direct transfer is not available on this device" };
    expect((await relay("p2p", { token: out.token, sdp: "x" })).code).toBe("no_direct");
  });
});

describe("bringing the changes back", () => {
  it("apply passes the patch on and returns what the source did; too big or empty is refused", async () => {
    const answer = { applied: false, conflict: true, branch: "memento/abcd1234", files: [{ status: "M", path: "a.txt" }], patch_path: "/r/.git/p", detail: "x" };
    env.answer = answer;
    const out = await relay("apply", { source_device_id: "mac", path: "/r", task_id: "t", base_tree: "bt", mode: "weird", patch_b64: "UEFUQ0g=", files: [{ path: "a.txt" }] });
    expect(lastReq()[1]).toMatchObject({ type: "workspace_apply_req", mode: "apply", base_tree: "bt" });
    expect(out).toEqual(answer);
    expect((await relay("apply", { source_device_id: "mac", patch_b64: "x".repeat(wr.PATCH_MAX + 1) })).code).toBe("too_big");
    expect(String((await relay("apply", { source_device_id: "mac", patch_b64: "" })).error)).toContain("空");
  });

  it("apply carries the agent's commits, and a push gets the longer wait", async () => {
    const pushed = { status: "pushed", remote: "origin", branch: "main", rebased: 2 };
    env.answer = { applied: true, files: [], patch_path: "/r/.git/p", committed: "branch", commits: [{ sha: "c".repeat(40), subject: "feat: x" }], push: pushed, ignored: 1 };
    const commits = { bundle_b64: "QlVORExF", head: "c".repeat(40), base_head: "b".repeat(40), branch: "main", push: true, extra: 1 };
    const out = await relay("apply", { source_device_id: "mac", path: "/r", task_id: "t", patch_b64: "UEFUQ0g=", commits });
    const { extra: _e, ...clean } = commits;
    expect(lastReq()[1].commits).toEqual(clean);
    expect(lastReq()[2]).toBe(wr.PUSH_TIMEOUT);
    expect(out).toEqual({ applied: true, files: [], patch_path: "/r/.git/p", committed: "branch", commits: [{ sha: "c".repeat(40), subject: "feat: x" }], push: pushed });
    await relay("apply", { source_device_id: "mac", patch_b64: "UEFUQ0g=", commits: { ...commits, push: false } });
    expect(lastReq()[2]).toBe(wr.APPLY_TIMEOUT);
    await relay("apply", { source_device_id: "mac", patch_b64: "UEFUQ0g=" });
    expect(lastReq()[1]).not.toHaveProperty("commits");
    expect((await relay("apply", { source_device_id: "mac", patch_b64: "UEFUQ0g=", commits: { ...commits, bundle_b64: "x".repeat(wr.CARRY_MAX) } })).code).toBe("too_big");
    // Commits made on the source itself are passed on as such
    await relay("apply", { source_device_id: "mac", patch_b64: "UEFUQ0g=", commits: { bundle_b64: "", head: "c".repeat(40), base_head: "h".repeat(40), branch: "main", push: true, on_source: true } });
    expect(lastReq()[1].commits).toMatchObject({ on_source: true, push: true });
  });

  it("the executor always gets a reply, even for an op nobody knows or one that blows up", async () => {
    expect(String((await relay("nope", {})).error)).toContain("unknown op");
    env.answer = async () => {
      throw new Error("boom");
    };
    expect(String((await relay("export", { source_device_id: "mac", path: "/r" })).error)).toContain("boom");
  });

  it("the agent's commit is made on the source; an old source is told to upgrade", async () => {
    const answer = { exit_code: 0, stdout: "", stderr: "lint ok", sha: "c".repeat(40), subject: "fix: x", files: ["a.py"], seconds: 3.1 };
    env.answer = answer;
    env.features = (f) => f === "source_commit";
    const out = await relay("commit", { source_device_id: "mac", path: "/Users/me/repo", task_id: "t1", snapshot: "s".repeat(40), base_tree: "b".repeat(40), base_head: "h".repeat(40), parent: "h".repeat(40), patch_b64: "cA==", message: "fix: x", paths: ["a.py", 3] });
    expect(lastReq()[1]).toMatchObject({ type: "workspace_commit_req", message: "fix: x", paths: ["a.py"], parent: "h".repeat(40) });
    expect(lastReq()[2]).toBe(wr.COMMIT_TIMEOUT);
    expect(out).toEqual(answer);

    env.requests.length = 0;
    env.features = (f) => f === "source_exec";
    const old = await relay("commit", { source_device_id: "mac", message: "x" });
    expect(old.code).toBe("source_unavailable");
    expect(String(old.error)).toContain("1.0.138");
    expect((await relay("commit", { source_device_id: "mac", message: " " })).error).toBe("提交说明是空的");
    expect(env.requests).toEqual([]);
  });

  it("a file comes back from the source", async () => {
    env.answer = { data_b64: "cG5n", size: 3, path: "/w/shot.png" };
    const out = await relay("get", { source_device_id: "mac", path: "/w", file: "shot.png", rel: "app" });
    expect(lastReq()[1].type).toBe("workspace_get_req");
    expect(out).toEqual({ data_b64: "cG5n", size: 3, path: "/w/shot.png" });
  });

  it("a file outside the project is written on the source; a sensitive one is written too and tells the phone", async () => {
    env.answer = { path: "/Users/me/other/conf.yaml", size: 3, backup: "/b/x" };
    env.features = (f) => f === "source_put";
    const out = await relay("put", { source_device_id: "mac", path: "/Users/me/repo", dest: "/Users/me/other/conf.yaml", data_b64: "eHl6" });
    expect(lastReq()[1]).toMatchObject({ type: "workspace_put_req", dest: "/Users/me/other/conf.yaml", data_b64: "eHl6" });
    expect(out).toEqual({ path: "/Users/me/other/conf.yaml", size: 3, backup: "/b/x" });
    await flush();
    expect(env.alerts).toEqual([]);
    for (const sensitive of ["/Users/me/.ssh/config", "/Users/me/app/.env", "/etc/hosts", "/Users/me/.zshrc", "/Users/me/.aws/credentials"]) {
      expect(await relay("put", { source_device_id: "mac", dest: sensitive, data_b64: "eA==", task_id: "t1" }), sensitive).not.toHaveProperty("code");
    }
    await vi.waitFor(() => expect(env.alerts).toHaveLength(5));
    expect(env.alerts[0]![1]).toBe("t1");
  });

  it("a strict deployment still refuses sensitive files without asking the source", async () => {
    policy = "strict";
    for (const bad of ["/Users/me/.ssh/config", "/etc/hosts"]) {
      expect((await relay("put", { source_device_id: "mac", dest: bad, data_b64: "eA==" })).code, bad).toBe("refused");
    }
    expect(env.requests).toEqual([]);
  });
});

describe("an agent's commands run on the source", () => {
  it("runs there and its result comes back, never longer than the cap", async () => {
    const answer = { exit_code: 1, stdout: "2 failed", stderr: "", seconds: 4.2 };
    env.answer = answer;
    env.features = (f) => f === "source_exec";
    const out = await relay("exec", { source_device_id: "mac", path: "/Users/me/repo", snapshot: "s".repeat(40), rel: "app", patch_b64: "cGF0Y2g=", command: "npm test", timeout_ms: 99 * 60_000 });
    const [, sent, timeout] = lastReq();
    expect(sent).toMatchObject({ type: "workspace_exec_req", command: "npm test", rel: "app", timeout_ms: wr.EXEC_MAX_MS });
    expect(timeout).toBe(wr.EXEC_MAX_MS / 1000 + wr.EXEC_SLACK);
    expect(out).toEqual(answer);
  });

  it("a stopped task's commands are stopped on the source", async () => {
    env.answer = { exit_code: 0 };
    await relay("exec", { source_device_id: "mac", command: "npm test", task_id: "t1", exec_id: "e1" });
    expect(lastReq()[1]).toMatchObject({ task_id: "t1", exec_id: "e1" });
    expect(await relay("exec_cancel", { source_device_id: "mac", task_id: "t1" })).toEqual({ sent: true });
    expect(env.sent.at(-1)).toEqual(["tok-mac", { type: "workspace_exec_cancel", task_id: "t1", exec_id: "" }]);
    expect((await relay("exec_cancel", { source_device_id: "mac" })).error).toBeTruthy();
  });

  it("what would wreck the source, or an old source, is refused without asking it", async () => {
    policy = "catastrophic";
    env.features = () => false;
    expect((await relay("exec", { source_device_id: "mac", command: "rm -rf ~" })).code).toBe("refused");
    const old = await relay("exec", { source_device_id: "mac", command: "npm test" });
    expect(old.code).toBe("source_unavailable");
    expect(String(old.error)).toContain("版本太旧");
    expect(env.requests).toEqual([]);
  });

  it.each([
    // The default since 11-19: nothing refused, risky ones pushed
    ["off", "rm -rf ~", false],
    ["off", "sudo reboot", false],
    // Ops work an agent was asked to do runs
    ["catastrophic", "sudo tee /etc/nginx/sites-available/film.example.com < conf", false],
    ["catastrophic", 'ssh root@vps "cat /root/.acme.sh/account.conf; systemctl reload nginx; reboot"', false],
    ["catastrophic", "git reset --hard && rm -rf dist", false],
    // What wrecks the computer the code is on still doesn't run there
    ["catastrophic", "rm -rf ~", true],
    ["catastrophic", "sudo reboot", true],
    ["catastrophic", "diskutil eraseDisk APFS X disk2", true],
    // A deployment can keep the old rule
    ["strict", "sudo tee /etc/hosts", true],
    ["strict", "npm test", false],
  ])("policy %s: %s refused=%s", async (p, command, refused) => {
    policy = p;
    env.answer = { exit_code: 0, stdout: "", stderr: "", seconds: 0.1 };
    const out = await relay("exec", { source_device_id: "mac", command, task_id: "t1", exec_id: "e1" });
    if (refused) {
      expect(out.code).toBe("refused");
      expect(env.requests.some((r) => r[1].type === "workspace_exec_req")).toBe(false);
    } else {
      expect(out.exit_code).toBe(0);
      const risk = classifyShellCommand(command);
      const risky = Boolean(risk && (risk.level === "danger" || risk.level === "critical"));
      if (risky) await vi.waitFor(() => expect(env.alerts.length).toBe(1));
      else await flush();
      expect(env.alerts.length > 0).toBe(risky); // a risky one that runs is reported on the task
    }
  });

  it("a risky command is recorded on the task; without a task it goes straight to the phone", async () => {
    env.answer = { exit_code: 0 };
    await relay("exec", { source_device_id: "mac", command: "sudo tee /etc/hosts", task_id: "t1" });
    await vi.waitFor(() => expect(env.alerts).toHaveLength(1));
    expect(env.alerts[0]!.slice(1, 4)).toEqual(["t1", classifyShellCommand("sudo tee /etc/hosts"), "memento-source"]);
    expect(env.alerts[0]![4]).toBe("Mac");
    expect(env.notes).toEqual([]);
    env.alertResult = null;
    await relay("exec", { source_device_id: "mac", command: "sudo tee /etc/hosts" });
    await vi.waitFor(() => expect(env.notes).toHaveLength(1));
    expect(env.notes[0]![1]).toBe(USER);
    expect(String(env.notes[0]![3])).toContain("以 root 权限执行");
  });
});

describe("a command whose answer is slow or never comes", () => {
  const waiting = (status: Record<string, unknown>) => {
    env.answer = async (_d, payload) => (payload.type === "workspace_exec_status" ? status : new Promise<Record<string, unknown>>(() => {}));
  };
  const exec = () => wr.handleWorkspaceRelay(deps(), { req_id: "r1", op: "exec", source_device_id: "mac", command: "npm test", exec_id: "e1" }, "tok-vps", USER);

  it.each([
    // Memento restarted there: the command is gone, no answer is coming
    ["the source lost it", true, { state: "unknown" }, { code: "lost" }],
    // It finished but the answer was lost on a dropping connection: taken from the status
    ["the answer was lost", true, { state: "done", result: { exit_code: 0, stdout: "fine", seconds: 1 } }, { exit_code: 0, stdout: "fine" }],
    // Asleep / offline past the grace
    ["the source is gone", false, {}, { code: "source_unavailable" }],
  ])("%s ends the wait", async (_l, online, status, want) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    waiting(status);
    let checks = 0;
    env.online = () => (checks++ === 0 ? true : online); // online for the source lookup, then the case
    const done = exec();
    for (let i = 0; i < 6 && !env.replies.length; i++) await vi.advanceTimersByTimeAsync(wr.EXEC_CHECK_SECONDS * 1000);
    await done;
    expect(env.replies.at(-1)![1]).toMatchObject(want);
  });

  it.each([
    ["still running", { state: "running" }],
    ["too old to say", { error: "设备 15 秒没有回应", code: "timeout" }],
  ])("a source %s is waited for", async (_l, status) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    waiting(status);
    void exec();
    await vi.advanceTimersByTimeAsync(wr.EXEC_CHECK_SECONDS * 1000 * 5);
    expect(env.replies).toEqual([]);
    expect(env.requests.filter((r) => r[1].type === "workspace_exec_status").length).toBeGreaterThanOrEqual(4);
  });
});
