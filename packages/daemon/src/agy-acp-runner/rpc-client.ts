// JSON-RPC 2.0 stdio transport (`AcpStdioClient`) and interactive permission approval
// bridge (`PermissionBridge`) for Memento's Antigravity ACP runner (`agy acp --stdio`).
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import {
  autoPermissionOption,
  chosenPermissionOption,
  toolDetail as permToolDetail,
  type PermissionMode,
  type PermissionOption,
} from "../acp-runner/protocol.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { clip, isObj, shouldSkipAgyPermissions, str, type Json } from "./helpers.js";

export interface AcpStdioSpawnOptions {
  bin: string;
  flags: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
}

export interface AcpStdioHandlers {
  onServerRequest: (msg: Json) => void;
  onNotification: (msg: Json) => void;
  onStderr: (text: string) => void;
  onError: (err: Error) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingRpc {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Drops routine `agy acp` stderr chatter that is not an actionable error. */
export function filterAgyStderr(text: string): string {
  const kept = text
    .split(/\r?\n/)
    .filter((l) => !/root agent idle;\s*waiting/i.test(l))
    .join("\n");
  if (!kept.trim()) return "";
  return kept.endsWith("\n") ? kept : `${kept}\n`;
}

/**
 * JSON-RPC 2.0 client over stdio driving Google's `agy acp --stdio` subprocess,
 * with NDJSON stdout framing, stderr noise filtering, EPIPE-safe stdin writes,
 * request timeouts, and cross-platform tree termination.
 */
export class AcpStdioClient {
  private server: ChildProcessWithoutNullStreams | undefined;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, PendingRpc>();

  constructor(private readonly handlers: AcpStdioHandlers) {}

  get child(): ChildProcessWithoutNullStreams | undefined {
    return this.server;
  }

  spawn(opts: AcpStdioSpawnOptions): void {
    const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(opts.bin);
    const proc = viaShell
      ? spawn(`"${opts.bin}" ${opts.flags.join(" ")}`, {
          cwd: opts.cwd || undefined,
          env: opts.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: true,
        })
      : spawn(opts.bin, opts.flags, {
          cwd: opts.cwd || undefined,
          env: opts.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

    this.server = proc;
    // Prevent unhandled EPIPE error events if the child exits while a JSON-RPC write is in flight.
    proc.stdin.on("error", () => {});
    proc.on("error", (e) => this.handlers.onError(e));
    proc.on("exit", (code, signal) => this.handlers.onExit(code, signal));
    proc.stderr.on("data", (chunk: Buffer) => {
      const kept = filterAgyStderr(chunk.toString("utf8"));
      if (kept) this.handlers.onStderr(kept);
    });
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
      this.handleStdoutLine(line);
    });
  }

  handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isObj(msg)) return;
    if (msg.id != null && typeof msg.method === "string") {
      this.handlers.onServerRequest(msg);
      return;
    }
    if (msg.id != null && typeof msg.id === "number" && this.pendingRpc.has(msg.id)) {
      const waiter = this.pendingRpc.get(msg.id)!;
      this.pendingRpc.delete(msg.id);
      if (isObj(msg.error)) {
        const em = str(msg.error.message) || JSON.stringify(msg.error);
        waiter.reject(new Error(em));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      this.handlers.onNotification(msg);
    }
  }

  safeWriteStdin(line: string): boolean {
    const stdin = this.server?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return false;
    try {
      stdin.write(line);
      return true;
    } catch {
      return false;
    }
  }

  request(method: string, params?: Json, timeoutMs = 0): Promise<Json> {
    const id = this.nextRpcId++;
    const payload = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    if (!this.safeWriteStdin(`${JSON.stringify(payload)}\n`)) {
      return Promise.reject(new Error(`Antigravity ACP stdin closed before sending ${method}`));
    }
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pendingRpc.delete(id)) return;
          reject(new Error(`Antigravity ACP "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }
      this.pendingRpc.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(isObj(v) ? v : {});
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
        timer,
      });
    });
  }

  notify(method: string, params?: Json): void {
    const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.safeWriteStdin(`${JSON.stringify(payload)}\n`);
  }

  respond(id: unknown, result: Json): void {
    this.safeWriteStdin(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  respondError(id: unknown, code: number, message: string): void {
    this.safeWriteStdin(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
  }

  /**
   * Gracefully closes the child subprocess and forces tree termination across Windows
   * (`taskkill /F /T /PID` + SIGKILL fallback) and POSIX (`SIGTERM` -> `SIGKILL`).
   */
  shutdown(onDone: () => void): void {
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardFallback: NodeJS.Timeout | undefined;
    const done = () => {
      if (exited) return;
      exited = true;
      if (killTimer) clearTimeout(killTimer);
      if (hardFallback) clearTimeout(hardFallback);
      onDone();
    };
    const proc = this.server;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      done();
      return;
    }
    proc.once("exit", done);
    try {
      proc.stdin.end();
    } catch (err) {
      logDaemonDiagIfUnexpected("agy-acp.rpc.endStdin", err);
    }
    if (process.platform === "win32") {
      const pid = proc.pid;
      killTimer = setTimeout(() => {
        if (pid && pid > 0) {
          hardFallback = setTimeout(done, 1_500);
          hardFallback.unref();
          execFile("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true }, () => {
            if (hardFallback) clearTimeout(hardFallback);
            try {
              proc.kill("SIGKILL");
            } catch (err) {
              logDaemonDiagIfUnexpected("agy-acp.rpc.winSigkill", err);
            }
            done();
          });
        } else {
          try {
            proc.kill("SIGKILL");
          } catch (err) {
            logDaemonDiagIfUnexpected("agy-acp.rpc.winSigkillNoPid", err);
          }
          done();
        }
      }, 150);
      killTimer.unref();
      return;
    }
    try {
      proc.kill("SIGTERM");
    } catch (err) {
      logDaemonDiagIfUnexpected("agy-acp.rpc.sigterm", err);
    }
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch (err) {
        logDaemonDiagIfUnexpected("agy-acp.rpc.sigkill", err);
      }
      done();
    }, 150);
    killTimer.unref();
  }
}

export interface PermissionBridgeDeps {
  permissionMode: string;
  respond: (id: unknown, result: Json) => void;
  emit: (event: Json) => void;
}

interface PendingPermission {
  rpcId: unknown;
  options: PermissionOption[];
  kind: string;
}

/**
 * Bridges ACP `session/request_permission` server requests to either automatic policy
 * approval (respecting `permissionMode` and per-run `allowAll` grants) or Memento's
 * interactive approval card events.
 */
export class PermissionBridge {
  private readonly pendingPerms = new Map<string, PendingPermission>();
  private readonly permAllowedKinds = new Set<string>();

  constructor(private readonly deps: PermissionBridgeDeps) {}

  get pendingCount(): number {
    return this.pendingPerms.size;
  }

  handlePermissionRequest(rpcId: unknown, params: Json): void {
    const opts = Array.isArray(params.options) ? params.options.filter(isObj) : [];
    const options: PermissionOption[] = opts.map((o) => ({
      optionId: str(o.optionId),
      name: str(o.name),
      kind: str(o.kind),
    }));
    const tc = isObj(params.toolCall) ? params.toolCall : {};
    const kind = str(tc.kind) || "other";
    // Full access (memento's default) allows as before; other modes ask what the mode leaves open
    const mode = this.deps.permissionMode;
    const effectivePerm: PermissionMode = shouldSkipAgyPermissions(mode)
      ? "full"
      : mode === "supervised" || mode === "auto_edits" || mode === "auto"
        ? mode
        : "auto";
    const auto = this.permAllowedKinds.has(kind)
      ? autoPermissionOption(options, kind, "full")
      : autoPermissionOption(options, kind, effectivePerm);
    if (auto || !options.length) {
      const allow = opts.find((o) => str(o.kind).startsWith("allow")) ?? opts[0];
      this.deps.respond(rpcId, {
        outcome: { outcome: "selected", optionId: auto ?? (str(allow?.optionId) || "allow") },
      });
      return;
    }
    const qid = `agy-perm-${String(rpcId)}`;
    this.pendingPerms.set(qid, { rpcId, options, kind });
    this.deps.emit({
      kind: "question",
      id: qid,
      tool: kind,
      header: "需要你批准",
      question: `Antigravity 想要：${permToolDetail(tc)}`,
      options: [
        { label: "允许" },
        { label: `本次都允许 ${kind}`, description: "这次运行里同类操作不再询问" },
        { label: "拒绝" },
      ],
      is_multi_select: false,
      approval: true,
      status: "waiting",
    });
  }

  answerPermission(qid: string | undefined, text: string): boolean {
    const key =
      qid && this.pendingPerms.has(qid)
        ? qid
        : !qid && this.pendingPerms.size
          ? [...this.pendingPerms.keys()][0]!
          : "";
    const w = key ? this.pendingPerms.get(key) : undefined;
    if (!w) return false;
    this.pendingPerms.delete(key);
    const choice = chosenPermissionOption(w.options, text);
    if (choice?.allowAll) this.permAllowedKinds.add(w.kind);
    this.deps.respond(w.rpcId, {
      outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" },
    });
    this.deps.emit({ kind: "question", id: key, status: "answered", answer: clip(text, 200) });
    return true;
  }
}
