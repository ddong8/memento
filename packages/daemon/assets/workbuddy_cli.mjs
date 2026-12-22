#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";

// How long a task waits for the user to finish signing in through the printed link.
const LOGIN_WAIT_MS = 10 * 60 * 1000;

// Set once a session runs, so an interruption can stop it on the gateway too.
let activeCancel = null;
let terminating = false;

// SIGINT_SIGTERM_HANDLER: Graceful cancellation on system interruption
const cleanupAndExit = async (sig) => {
  terminating = true;
  try {
    process.stderr.write(`\n⏹️ [收到终止信号 (${sig})，已主动停止 WorkBuddy 任务]\n\n`);
  } catch {}
  // memento's gateway outlives this process: tell it to stop the session as well.
  if (activeCancel) {
    try {
      // Inside the 800 ms the daemon allows before SIGKILL.
      await Promise.race([activeCancel().catch(() => {}), new Promise((r) => setTimeout(r, 600))]);
    } catch {}
  }
  process.exit(130);
};
process.on("SIGINT", () => void cleanupAndExit("SIGINT"));
process.on("SIGTERM", () => void cleanupAndExit("SIGTERM"));

function parseArgs(argv) {
  const out = {
    resumeId: "",
    model: "",
    effort: "",
    sysAppend: "",
    timeout: 1800,
    prompt: "",
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--resume" || a === "-r") && i + 1 < argv.length) {
      out.resumeId = String(argv[++i] ?? "").trim();
    } else if (a.startsWith("--resume=")) {
      out.resumeId = a.slice("--resume=".length).trim();
    } else if (a === "--resume-create-missing") {
      out.resumeCreateMissing = true;
    } else if ((a === "--session-id" || a === "-s") && i + 1 < argv.length) {
      out.resumeId = String(argv[++i] ?? "").trim();
    } else if (a.startsWith("--session-id=")) {
      out.resumeId = a.slice("--session-id=".length).trim();
    } else if ((a === "--output-format" || a === "-o") && i + 1 < argv.length) {
      out.outputFormat = String(argv[++i] ?? "").trim();
    } else if (a.startsWith("--output-format=")) {
      out.outputFormat = a.slice("--output-format=".length).trim();
    } else if ((a === "--model" || a === "-m") && i + 1 < argv.length) {
      out.model = String(argv[++i] ?? "").trim();
    } else if (a.startsWith("--model=")) {
      out.model = a.slice("--model=".length).trim();
    } else if (a === "--effort" && i + 1 < argv.length) {
      out.effort = String(argv[++i] ?? "").trim();
    } else if (a.startsWith("--effort=")) {
      out.effort = a.slice("--effort=".length).trim();
    } else if (a === "--append-system-prompt" && i + 1 < argv.length) {
      out.sysAppend = String(argv[++i] ?? "").trim();
    } else if (a === "--timeout" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.timeout = n;
    } else if (a.startsWith("--timeout=")) {
      const n = Number(a.slice("--timeout=".length));
      if (Number.isFinite(n) && n > 0) out.timeout = n;
    } else if ((a === "-p" || a === "--print") && i + 1 < argv.length) {
      positional.push(String(argv[++i] ?? ""));
    } else if (!a.startsWith("-")) {
      positional.push(a);
    }
  }
  out.prompt = positional.join(" ").trim();
  return out;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function probeEndpoint(endpoint, authHeaders = {}) {
  try {
    const res = await fetch(`${endpoint}/api/v1/acp/connect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...authHeaders,
      },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && typeof data.connectionId === "string") {
      return { endpoint, connectionId: data.connectionId, authHeaders, managed: Object.keys(authHeaders).length > 0 };
    }
  } catch {
    // unreachable
  }
  return null;
}

/**
 * The files of the gateways memento's daemon serves on WorkBuddy ≥ 5.8 (see src/workbuddy.ts), in the order
 * to try them. MEMENTO_GATEWAY_FILE GATEWAY_PER_CWD: the daemon starts one per task directory and names its
 * file in MEMENTO_WORKBUDDY_GATEWAY_FILE; the shared one is the fallback.
 */
function mementoGatewayFiles(home) {
  const shared = join(home, ".memento", "workbuddy-gateway.json");
  const own = process.env.MEMENTO_WORKBUDDY_GATEWAY_FILE;
  return own && own !== shared ? [own, shared] : [shared];
}

function mementoGateway(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw?.endpoint === "string" && typeof raw?.password === "string") {
      return {
        endpoint: raw.endpoint.replace(/\/+$/, ""),
        authHeaders: { Authorization: `Bearer ${raw.password}`, "x-codebuddy-request": "1" },
        // It saves the login in a credential file of its own, so signing in once lasts across restarts.
        keepsLogin: raw.credentials === "own-file",
        // The directory its sessions run in (unset: memento's own folder).
        cwd: typeof raw.cwd === "string" ? raw.cwd : "",
      };
    }
  } catch {
    // not serving one
  }
  return null;
}

/** Whether two paths name the same directory. */
function sameDir(a, b) {
  if (!a || !b) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// PID_ALIVE_CHECK: skip stale pre-5.8 session/gateway files whose process already exited (avoids ~2s/port Windows TCP SYN hangs).
function pidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function discoverGateway(home) {
  for (const file of mementoGatewayFiles(home)) {
    const managed = mementoGateway(file);
    if (!managed) continue;
    const ok = await probeEndpoint(managed.endpoint, managed.authHeaders);
    if (ok) return { ...ok, keepsLogin: managed.keepsLogin, cwd: managed.cwd };
  }
  const candidates = [];
  const lgState = join(home, ".workbuddy", "local-gateway", "state.json");
  try {
    if (existsSync(lgState)) {
      const raw = JSON.parse(readFileSync(lgState, "utf8"));
      if (typeof raw?.port === "number" && raw.port > 0 && (typeof raw?.pid !== "number" || pidAlive(raw.pid))) {
        candidates.push({
          endpoint: `http://127.0.0.1:${raw.port}`,
          startedAt: Number(statSync(lgState).mtimeMs ?? Date.now()),
        });
      }
    }
  } catch {
    // ignore
  }

  const sessionsDir = join(home, ".workbuddy", "sessions");
  try {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith(".json")) continue;
      const full = join(sessionsDir, f);
      try {
        const raw = JSON.parse(readFileSync(full, "utf8"));
        if (typeof raw?.pid === "number" && raw.pid > 0 && !pidAlive(raw.pid)) continue;
        if (typeof raw?.endpoint === "string" && raw.endpoint.startsWith("http://127.0.0.1:")) {
          candidates.push({
            endpoint: raw.endpoint.replace(/\/+$/, ""),
            startedAt: Number(raw.startedAt ?? statSync(full).mtimeMs ?? 0),
          });
        }
      } catch {
        // ignore broken session file
      }
    }
  } catch {
    // no sessions dir
  }
  candidates.sort((a, b) => b.startedAt - a.startedAt);
  for (const c of candidates) {
    const ok = await probeEndpoint(c.endpoint);
    if (ok) return ok;
  }
  return null;
}

async function ensureGatewayRunning(home) {
  let gw = await discoverGateway(home);
  if (gw) return gw;
  // GATEWAY_ERROR_ENV: daemon found WorkBuddy >= 5.8 CLI but starting its managed gateway failed; surface that directly.
  if (process.env.MEMENTO_WORKBUDDY_GATEWAY_ERROR) return null;
  // WorkBuddy ≥ 5.8: memento's daemon serves the gateway; launching the app won't bring one up.
  if (mementoGatewayFiles(home).some((f) => existsSync(f))) return null;

  const appSpawnEnv = { ...process.env };
  delete appSpawnEnv.ELECTRON_RUN_AS_NODE;

  // Try launching WorkBuddy desktop app if installed so its local gateway boots up
  if (process.platform === "darwin") {
    const macApps = ["/Applications/WorkBuddy.app", join(home, "Applications", "WorkBuddy.app")];
    for (const appPath of macApps) {
      if (existsSync(appPath)) {
        try {
          const child = spawn("open", ["-g", "-a", appPath], { detached: true, stdio: "ignore", env: appSpawnEnv });
          child.unref();
        } catch {
          // ignore
        }
        break;
      }
    }
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    const winCandidates = [
      join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe"),
      join(localAppData, "WorkBuddy", "WorkBuddy.exe"),
      join(appData, "WorkBuddy", "WorkBuddy.exe"),
      "C:\\Program Files\\WorkBuddy\\WorkBuddy.exe",
      "C:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe",
      "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe",
      "D:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe",
      "D:\\WorkBuddy\\WorkBuddy.exe",
      "E:\\Program Files\\WorkBuddy\\WorkBuddy.exe",
      "E:\\WorkBuddy\\WorkBuddy.exe",
    ];
    for (const exe of winCandidates) {
      if (existsSync(exe)) {
        try {
          const child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true, env: appSpawnEnv });
          child.unref();
        } catch {
          // ignore
        }
        break;
      }
    }
  } else if (process.platform === "linux") {
    const linuxCandidates = [
      "/opt/WorkBuddy/workbuddy",
      "/opt/workbuddy/workbuddy",
      "/usr/bin/workbuddy-app",
      "/usr/local/bin/workbuddy-app",
      join(home, ".local", "share", "WorkBuddy", "workbuddy"),
    ];
    for (const bin of linuxCandidates) {
      if (existsSync(bin)) {
        try {
          const child = spawn(bin, [], { detached: true, stdio: "ignore", env: appSpawnEnv });
          child.unref();
        } catch {
          // ignore
        }
        break;
      }
    }
  }

  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 500));
    gw = await discoverGateway(home);
    if (gw) return gw;
  }
  return null;
}

/** Asks memento's gateway for a WorkBuddy sign-in link, prints it, and waits until the user has signed in. */
async function signIn(gw) {
  const headers = { "Content-Type": "application/json", Accept: "application/json", ...gw.authHeaders };
  let authUrl = "";
  try {
    const res = await fetch(`${gw.endpoint}/api/v1/auth/account/login`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(30000),
    });
    authUrl = (await res.json())?.data?.authUrl ?? "";
  } catch {
    // reported below
  }
  if (!authUrl) {
    process.stderr.write("WorkBuddy 需要登录，但没能取到登录链接，请稍后重试。\n");
    return false;
  }
  const minutes = Math.round(LOGIN_WAIT_MS / 60000);
  process.stdout.write(
    `\n🔐 WorkBuddy 需要登录一次：新版 WorkBuddy（5.8 起）不再允许其他程序沿用桌面端的登录。\n` +
      `已在这台设备的浏览器打开登录页，浏览器里已登录 WorkBuddy 时会自动完成；也可以在手机上打开下面的链接登录。` +
      (gw.keepsLogin
        ? `登录后任务会自动继续（${minutes} 分钟内有效）。登录会保存在这台设备上，之后 Memento 或电脑重启都不用再登录：\n\n${authUrl}\n\n`
        : `登录后任务会自动继续（${minutes} 分钟内有效；设备重启后需要重新登录）：\n\n${authUrl}\n\n`),
  );
  const deadline = Date.now() + LOGIN_WAIT_MS;
  let lastNote = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const res = await fetch(`${gw.endpoint}/api/v1/auth/account/status`, { headers, signal: AbortSignal.timeout(5000) });
      const data = (await res.json())?.data;
      if (data?.authenticated) {
        process.stdout.write("✅ WorkBuddy 已登录，继续执行任务…\n\n");
        return true;
      }
      if (data?.loginError) {
        process.stderr.write(`WorkBuddy 登录没有完成：${data.loginError}\n`);
        return false;
      }
    } catch {
      // keep waiting
    }
    if (Date.now() - lastNote > 120000) {
      lastNote = Date.now();
      process.stdout.write("⏳ 仍在等待 WorkBuddy 登录…\n");
    }
  }
  process.stderr.write("等待 WorkBuddy 登录超时，请重新发起任务。\n");
  return false;
}

// What a tool step shows in memento's timeline (as packages/daemon/src/agent-stream.ts does for the
// other agents): what the call works on, its status, and the head and tail of its output.
const TOOL_DETAIL_KEYS = [
  "file_path", "filePath", "notebook_path", "path", "target_file", "command", "cmd", "url", "query",
  "pattern", "description", "task_id", "skill", "prompt", "name",
];
const firstLine = (text) => String(text).trim().split("\n")[0] ?? "";
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}…`);

function clipOutput(text, head = 1200, tail = 600) {
  const t = String(text).trim();
  if (t.length <= head + tail + 40) return t;
  const lines = t.slice(head, t.length - tail).split("\n").length - 1;
  return `${t.slice(0, head)}\n… 省略 ${t.length - head - tail} 字${lines > 0 ? `（${lines} 行）` : ""} …\n${t.slice(-tail)}`;
}

function toolNameOf(upd) {
  const meta = upd?._meta ?? {};
  return String(meta["codebuddy.ai/toolName"] ?? meta["codebuddy.ai"]?.toolName ?? upd?.name ?? upd?.title ?? upd?.kind ?? "tool");
}

/** The file, command or query a call works on: from its arguments, else where it points, else its title. */
function toolDetailOf(upd, name) {
  const input = upd?.rawInput && typeof upd.rawInput === "object" ? upd.rawInput : {};
  let detail = "";
  for (const k of TOOL_DETAIL_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) {
      detail = v;
      break;
    }
  }
  if (detail && name === "Grep" && typeof input.path === "string" && input.path && detail !== input.path) detail = `${detail}  ${input.path}`;
  const where = Array.isArray(upd?.locations) ? upd.locations.find((l) => typeof l?.path === "string" && l.path) : null;
  if (!detail && where) detail = where.path;
  if (!detail && typeof upd?.title === "string" && upd.title.trim() && upd.title !== name) {
    // "Read: Read README.md" and "Read README.md": the title repeats the tool's name
    detail = upd.title.trim();
    for (const prefix of [`${name}:`, `${name} `]) if (detail.startsWith(prefix)) detail = detail.slice(prefix.length).trim();
  }
  return clip(firstLine(detail), 200);
}

/** A finished call's output: the text it sent back, else the file it changed, else its raw output. */
function toolOutputOf(upd) {
  const parts = [];
  for (const c of Array.isArray(upd?.content) ? upd.content : []) {
    if (c?.type === "content" && typeof c.content?.text === "string") parts.push(c.content.text);
    else if (c?.type === "diff" && typeof c.path === "string") parts.push(c.path);
  }
  if (!parts.length) {
    const raw = upd?.rawOutput;
    if (typeof raw === "string") parts.push(raw);
    else if (raw && typeof raw === "object") {
      const text = raw.output ?? raw.stdout ?? raw.content ?? raw.result;
      if (typeof text === "string") parts.push(text);
    }
  }
  return clipOutput(parts.join("\n"));
}

const TOOL_STATUS = { completed: "done", failed: "failed", cancelled: "failed", in_progress: "running", pending: "running" };

function parseSseFrames(rawText) {
  const results = [];
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const jsonStr = trimmed.slice(5).trim();
    if (!jsonStr.startsWith("{")) continue;
    try {
      results.push(JSON.parse(jsonStr));
    } catch {
      // skip invalid json
    }
  }
  return results;
}

function extractImageBlocks(promptText) {
  const blocks = [];
  const seen = new Set();
  const re = /((?:\/tmp\/memento_images\/|[a-zA-Z]:[\\/][^\s\n\r"'`]*memento_images[\\/])[^\s\n\r"'`]+\.(?:png|jpg|jpeg|webp|gif))/gi;
  for (const m of promptText.matchAll(re)) {
    const imgPath = m[1];
    if (!imgPath || seen.has(imgPath) || !existsSync(imgPath)) continue;
    seen.add(imgPath);
    try {
      const data = readFileSync(imgPath).toString("base64");
      const ext = extname(imgPath).toLowerCase().replace(".", "");
      const mimeType = ext === "jpg" ? "image/jpeg" : `image/${ext || "png"}`;
      blocks.push({ type: "image", data, mimeType });
    } catch {
      // ignore unreadable image
    }
  }
  return blocks;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let prompt = args.prompt;
  if (!prompt) prompt = await readStdin();
  if (!prompt) {
    process.stderr.write("Error: empty prompt\n");
    process.exit(1);
  }

  const home = homedir();
  const cwd = process.cwd();
  const gw = await ensureGatewayRunning(home);
  if (!gw) {
    const gwErr = process.env.MEMENTO_WORKBUDDY_GATEWAY_ERROR;
    process.stderr.write(
      gwErr
        ? `💡 Memento 启动 WorkBuddy 本地网关失败：${gwErr}\n请确认 WorkBuddy 客户端完整安装且可正常打开，然后重试。\n`
        : mementoGatewayFiles(home).some((f) => existsSync(f))
          ? "💡 memento 为 WorkBuddy 启动的本地服务没有响应，请稍后重试；仍不行请重启 Memento 客户端。\n"
          : "💡 未检测到正在运行的 WorkBuddy 本地网关服务（也未找到 WorkBuddy 5.8+ 内置 CLI）。请先启动并登录 WorkBuddy 客户端后重试；若安装在自定义目录，保持 WorkBuddy 运行再试即可自动识别。\n",
    );
    process.exit(1);
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...gw.authHeaders,
    "acp-connection-id": gw.connectionId,
  };

  let reqId = 1;
  const rpcCall = async (method, params, timeoutMs = 15000) => {
    const id = reqId++;
    const res = await fetch(`${gw.endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const frames = parseSseFrames(text);
    const reply = frames.find((f) => f.id === id);
    return { frames, reply };
  };

  await rpcCall("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "1.0.134" },
    // NO_CLIENT_FS_TERMINAL: whatever the client claims, WorkBuddy hands its Read/Write/Edit/Bash to it
    // (fs/*, terminal/* requests) instead of running them itself. This runner doesn't serve those, so it
    // claims none and WorkBuddy runs every tool on its own, in the session's cwd.
    clientCapabilities: {},
  });

  const isAuthError = (reply) => {
    const e = reply?.error;
    return !!e && (e.data?.category === "auth" || /Authentication required/i.test(String(e.message ?? "")));
  };
  const newSession = async () => {
    const created = await rpcCall("session/new", { cwd, mcpServers: [] });
    for (const f of created.frames) {
      const sid = f?.params?.sessionId ?? f?.result?.sessionId;
      if (typeof sid === "string" && sid) return { sessionId: sid, reply: created.reply };
    }
    return { sessionId: "", reply: created.reply };
  };
  const openSession = async () => {
    if (args.resumeId) {
      const resumed = await rpcCall("session/resume", {
        sessionId: args.resumeId,
        cwd,
      });
      if (!resumed.reply?.error) return { sessionId: args.resumeId, reply: resumed.reply };
      if (isAuthError(resumed.reply)) return { sessionId: "", reply: resumed.reply };
      // If resume failed on this device, fall back to a new session
    }
    return newSession();
  };

  let opened = await openSession();
  // memento's own gateway (WorkBuddy ≥ 5.8) needs one sign-in; it lives until the gateway restarts.
  if (!opened.sessionId && gw.managed && isAuthError(opened.reply) && (await signIn(gw))) {
    opened = await openSession();
  }
  const sessionId = opened.sessionId;
  if (!sessionId) {
    const why = opened.reply?.error?.message;
    process.stderr.write(`Error: failed to initialize WorkBuddy ACP session${why ? `: ${why}` : ""}\n`);
    process.exit(1);
  }
  activeCancel = () =>
    fetch(`${gw.endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }),
      signal: AbortSignal.timeout(1500),
    });

  process.stderr.write(`session id: ${sessionId}\n`);

  await rpcCall("session/set_mode", {
    sessionId,
    modeId: "bypassPermissions",
  }).catch(() => {});

  if (args.model) {
    await rpcCall("session/set_model", {
      sessionId,
      modelId: args.model,
    }).catch(() => {});
    await rpcCall("session/set_config_option", {
      sessionId,
      configId: "model",
      value: args.model,
    }).catch(() => {});
  }

  if (args.effort) {
    await rpcCall("session/set_config_option", {
      sessionId,
      configId: "thought_level",
      value: args.effort,
    }).catch(() => {});
  }

  // TASK_CWD_NOTE: a gateway runs every session in its own directory (session/new's cwd is ignored). One started
  // in the task's directory needs no note; any other (the shared one, the desktop app's) gets told where it is.
  const cwdNote = sameDir(gw.cwd, cwd)
    ? ""
    : `【工作目录】本任务的工作目录是 ${cwd}。读写文件请用这个目录下的绝对路径，执行命令前先 cd 到这个目录。`;
  // WorkBuddy has no system prompt: Memento's context goes ahead of the question in the same message, tagged so the
  // session synced back shows the question alone (the server strips <memento_context>, injected-context.ts)
  const context = [args.sysAppend, cwdNote].filter(Boolean).join("\n\n");
  const finalPrompt = context ? `<memento_context>\n${context}\n</memento_context>\n\n${prompt}` : prompt;
  const promptBlocks = [...extractImageBlocks(finalPrompt), { type: "text", text: finalPrompt }];

  const promptId = reqId++;
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), args.timeout * 1000);

  let printedText = false;
  let thoughtShown = false;

  // Questions WorkBuddy holds open for the user. Its AskUserQuestion comes as session/request_permission
  // (the questions in toolCall.rawInput) and is answered through _codebuddy.ai/resolveInterruption, as the
  // WorkBuddy app answers it; other permission requests take the option the user picks.
  const asks = new Map(); // ask id -> { rpcId, toolCallId, kind, questions, options, answers }
  const openQuestions = []; // [question id, ask id, index]
  const emit = (event) => process.stdout.write(`\n${JSON.stringify({ type: "memento_event", event })}\n`);

  // Each tool call is a row in the timeline. WorkBuddy announces it (tool_call, often with only the
  // tool's name), streams its arguments, then sends the complete ones and its status and output
  // (tool_call_update). The thinking row ends at the next step.
  const tools = new Map(); // toolCallId -> { id, name, detail, status }
  let thought = "";
  const endThought = () => {
    if (thought) emit({ kind: "tool", id: thought, status: "done" });
    thought = "";
  };
  const onToolUpdate = (upd, announced) => {
    const key = String(upd.toolCallId ?? "");
    if (!key) return;
    endThought();
    let t = tools.get(key);
    const status = TOOL_STATUS[upd.status];
    // Arguments still streaming in can be cut off mid-path: only complete ones, or once it's under way
    const argsReady = announced || upd.status != null || upd._meta?.["codebuddy.ai/toolArgumentsComplete"] === true;
    if (!t) {
      const name = toolNameOf(upd);
      t = { id: `wb_${key}`, name, detail: argsReady ? toolDetailOf(upd, name) : "", status: "running" };
      tools.set(key, t);
      emit({ kind: "tool", id: t.id, name: t.name, detail: t.detail, status: t.status });
    }
    const event = { kind: "tool", id: t.id };
    const detail = argsReady ? toolDetailOf(upd, t.name) : "";
    if (detail && detail !== t.detail) event.detail = t.detail = detail;
    if (status && status !== "running" && t.status === "running") {
      event.status = t.status = status;
      const output = toolOutputOf(upd);
      if (output) event.output = output;
    }
    if (Object.keys(event).length > 2) emit(event);
  };
  const closeTools = () => {
    endThought();
    for (const t of tools.values()) {
      if (t.status !== "running") continue;
      t.status = "done";
      emit({ kind: "tool", id: t.id, status: "done" });
    }
  };
  const reply = (id, result) =>
    fetch(`${gw.endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, result }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
  const replyError = (id, error) =>
    fetch(`${gw.endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, error }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);

  const onPermissionRequest = (obj) => {
    const p = obj.params ?? {};
    const tc = p.toolCall ?? {};
    const toolName = String(tc._meta?.["codebuddy.ai/toolName"] ?? "");
    const askId = `wb_${String(tc.toolCallId ?? obj.id)}`;
    const options = Array.isArray(p.options) ? p.options : [];
    const questions = toolName === "AskUserQuestion" && Array.isArray(tc.rawInput?.questions) ? tc.rawInput.questions : [];
    if (questions.length) {
      asks.set(askId, { rpcId: obj.id, toolCallId: tc.toolCallId, kind: "ask", questions, options, answers: {} });
      questions.forEach((q, i) => {
        openQuestions.push([`${askId}:${i}`, askId, i]);
        emit({
          kind: "question",
          id: `${askId}:${i}`,
          tool: "AskUserQuestion",
          ...(q.header ? { header: String(q.header) } : {}),
          question: String(q.question ?? "请选择或确认下一步操作"),
          options: (q.options ?? []).map((o) =>
            typeof o === "string" ? o : { label: String(o.label ?? ""), ...(o.description ? { description: String(o.description) } : {}) },
          ),
          is_multi_select: Boolean(q.multiSelect),
          status: "waiting",
        });
      });
      return;
    }
    asks.set(askId, { rpcId: obj.id, kind: "permission", options, answers: {} });
    openQuestions.push([`${askId}:0`, askId, 0]);
    const detail = tc.rawInput?.command ?? tc.rawInput?.target ?? (toolDetailOf(tc, toolName) || tc.title) ?? "";
    emit({
      kind: "question",
      id: `${askId}:0`,
      tool: toolName || "permission",
      question: `WorkBuddy 请求授权：${toolName || "操作"}${detail ? `\n${detail}` : ""}`,
      options: options.map((o) => String(o.name ?? o.optionId)),
      is_multi_select: false,
      status: "waiting",
    });
  };

  const answerQuestion = async (questionId, text) => {
    const at = openQuestions.findIndex(([id]) => !questionId || id === questionId);
    if (at < 0) return false;
    const [, askId, index] = openQuestions.splice(at, 1)[0];
    const a = asks.get(askId);
    a.answers[index] = text;
    if (a.kind === "permission") {
      asks.delete(askId);
      const chosen = a.options.find((o) => String(o.name ?? o.optionId) === text.trim()) ?? a.options.find((o) => String(o.kind ?? "").startsWith("reject"));
      await reply(a.rpcId, chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } });
      return true;
    }
    if (Object.keys(a.answers).length < a.questions.length) return true;
    asks.delete(askId);
    const answers = {};
    a.questions.forEach((q, i) => {
      answers[String(q.question ?? `q_${i}`)] = a.answers[i];
    });
    const { reply: r } = await rpcCall("_codebuddy.ai/resolveInterruption", { sessionId, toolCallId: a.toolCallId, decision: "allow", answers }).catch(
      () => ({}),
    );
    if (!r?.result?.resolved) {
      // Answers not taken: decline the request rather than leave WorkBuddy waiting on it
      process.stderr.write(`\n⚠️ [WorkBuddy 没有收下这次回答${r?.error?.message ? `：${r.error.message}` : ""}]\n`);
      await reply(a.rpcId, { outcome: { outcome: "cancelled" } });
    }
    return true;
  };

  // stdin, one line each: a memento_answer for a question above, else a follow-up for the session
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async (line) => {
    const raw = line.trim();
    if (!raw) return;
    let qid;
    let text = raw;
    let displayText;
    if (raw.startsWith("{")) {
      try {
        const m = JSON.parse(raw);
        if (m?.type === "memento_answer") {
          qid = m.question_id || undefined;
          text = String(m.answer ?? "");
        } else if (m?.type === "memento_steer") {
          text = String(m.text ?? "");
          displayText = typeof m.display_text === "string" && m.display_text.trim() ? m.display_text : undefined;
        }
      } catch {
        // plain text after all
      }
    }
    if (await answerQuestion(qid, text)) return;
    const shown = displayText || text;
    await rpcCall("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    })
      // Refused: the page sends it as the next message. A timeout only means the follow-up's own turn runs long.
      .then(({ reply }) => reply?.error && emit({ kind: "steer", text: shown, status: "late" }))
      .catch((e) => e?.name !== "TimeoutError" && emit({ kind: "steer", text: shown, status: "late" }));
  });

  try {
    const res = await fetch(`${gw.endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: promptId,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: promptBlocks,
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      process.stderr.write(`WorkBuddy ACP HTTP error: ${res.status}\n`);
      process.exit(1);
    }

    const decoder = new TextDecoder("utf8");
    let buffer = "";
    let answered = false;
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr.startsWith("{")) continue;
        let obj;
        try {
          obj = JSON.parse(jsonStr);
        } catch {
          continue;
        }

        if (obj.method === "session/request_permission" && obj.id != null) {
          onPermissionRequest(obj);
          continue;
        }
        // UNHANDLED_CLIENT_REQUEST: any other request waits on this client for good unless refused.
        if (typeof obj.method === "string" && obj.id != null) {
          void replyError(obj.id, { code: -32601, message: `Method not found: ${obj.method} (memento does not serve it)` });
          continue;
        }

        if (obj.method === "session/update" && obj.params?.update) {
          const upd = obj.params.update;
          const kind = upd.sessionUpdate;
          if (kind === "agent_thought_chunk") {
            const t = upd.content?.text ?? "";
            if (t && !thoughtShown) {
              const clean = t.replace(/\s+/g, " ").trim().slice(0, 60);
              if (clean) {
                thoughtShown = true;
                thought = "wb_thought";
                emit({ kind: "tool", id: thought, name: "深度思考", detail: `${clean}…`, status: "running" });
              }
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            onToolUpdate(upd, kind === "tool_call");
          } else if (kind === "agent_message_chunk") {
            const t = upd.content?.text ?? "";
            if (t) {
              endThought();
              if (!printedText && (thoughtShown || tools.size)) {
                process.stdout.write("\n");
              }
              printedText = true;
              process.stdout.write(t);
            }
          }
        } else if (obj.id === promptId) {
          if (obj.error) {
            process.stderr.write(`\nWorkBuddy Error: ${obj.error.message || JSON.stringify(obj.error)}\n`);
            process.exit(1);
          }
          if (obj.result?.errorMessage) {
            process.stderr.write(`\nWorkBuddy Error: ${obj.result.errorMessage}\n`);
            if (!printedText) process.exit(1);
          }
          // The prompt's own response is the last frame; the gateway may keep the stream open after it.
          answered = true;
          break;
        }
      }
      if (answered) break;
    }
    // The prompt is over: steps WorkBuddy never closed (TodoWrite sends no result) are too
    closeTools();
    if (printedText) process.stdout.write("\n");
    if (!terminating) {
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {}
      process.exit(0);
    }
  } catch (err) {
    if (controller.signal.aborted) {
      process.stderr.write(`\n[Agent timeout: 任务执行已达到安全上限（${args.timeout}s）]\n`);
      process.exit(124);
    }
    process.stderr.write(`\nWorkBuddy execution error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  } finally {
    clearTimeout(timeoutTimer);
  }
}

main();
