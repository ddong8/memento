import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";

import { refreshAntigravityMcpServers } from "./antigravity.js";
import {
  applyRemoteBlueprintScript,
  blueprintStatusReport,
  discoverLocalGitRepositories,
  ensureProjectBlueprint,
  findGitRoot,
  isBlueprintAutoEnabled,
  needsRemoteBlueprintSync,
  removeAllProjectBlueprints,
  setBlueprintAutoEnabled,
  syncLocalUserBlueprint,
} from "./blueprint-auto.js";
import { homeDir, loadConfig, mementoDir, saveConfig, withRemoteExecKey, type CollectorConfig } from "./config.js";
import { logDaemonDiagIfUnexpected, setDaemonDiagForwarder } from "./diag-log.js";
import { discoverAll, toolReport, type DiscoveredTool } from "./discovery.js";
import { resetExecutionEnvironmentCache, waitForPendingProcessKills } from "./exec-env.js";
import { geminiApiKeyFile, syncLocalGeminiApiKey } from "./gemini-env.js";
import { checkStop, GUARD_TOOLS, type GuardTool, type StopInput, type Verdict } from "./guard.js";
import { applyGuards } from "./guard-inject.js";
import { IngestClient, type ConditionalJsonResult, type GeminiCliRuntimeKeyPayload } from "./ingest.js";
import { applyMcpRegistration, bundledMcpLauncher, MCP_ADD_TOOLS, MCP_AUTO_ADD_DESKTOP_TOOLS } from "./mcp-register.js";
import { applyProfileInjection, PROFILE_SYNC_MS } from "./profile-inject.js";
import { resetQuotasReportCache } from "./quotas.js";
import {
  RemoteDesktopBridge,
  type RemoteDesktopHostRegisterResult,
  type RemoteDesktopHostRegistration,
} from "./remote-desktop-bridge.js";
import { contentHash } from "./sanitizer.js";
import { ServerRoute } from "./server-route.js";
import { renameLocalSession } from "./session-sync.js";
import { applySkillInjection } from "./skill-inject.js";
import { FileWatcher, type CollectStats } from "./watcher.js";
import { TaskWorktree } from "./worktree.js";
import { WsTaskClient, type WsProbeResult } from "./ws-client.js";

export interface DaemonStatus {
  running: boolean;
  online: boolean;
  deviceName: string;
  deviceId: string;
  serverUrl: string;
  tools: Record<string, Record<string, unknown>>;
  runningTasks: string[];
  startedAt: string | null;
  /** How collection is going (null until the watcher runs) */
  collect: CollectStats | null;
}

const COMMAND_POLL_MS = 30_000;
// Also how the server learns how collection is going here (backlog, failures), shown on the devices page
const HEARTBEAT_MS = 2 * 60_000;
/** While WS is connected and remoteExecKey is held, idle HTTP heartbeats only run every 15 minutes unless collect stats changed. */
const HEARTBEAT_IDLE_WS_MS = 15 * 60_000;
/** Gentle self-heal cadence for local profile/skill/blueprint reconciliation when server returns HTTP 304. */
const SELF_HEAL_RECONCILE_MS = 60 * 60_000;
/** Cache local workspace Git repo discovery for 30 minutes between scans. */
const REPO_DISCOVERY_TTL_MS = 30 * 60_000;
/** Lines of the app's log file sent with upload_logs (the server keeps 600 in all). */
const DEVICE_LOG_FILE_LINES = 400;
/** Max trailing bytes read from desktop-daemon.log so multi-tens-of-MB logs never load whole into RAM. */
const DEVICE_LOG_TAIL_BYTES = 256 * 1024;
const WORKBUDDY_GATEWAY_SWEEP_MS = 5 * 60_000;
const LOG_LIMIT = 200;

const sameReport = (a: Record<string, string>, b: Record<string, string> | undefined) =>
  !!b && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

/**
 * The daemon's lifecycle: registers the device, reports its tools, watches their
 * session files, keeps the task socket up, polls control commands, and keeps
 * the resident profile and skills in each enabled tool.
 *
 * Emits "status" (DaemonStatus) and "log" (line) for the desktop app and local API.
 */
export class Daemon extends EventEmitter {
  private config: CollectorConfig | undefined;
  private ingest: IngestClient | undefined;
  private watcher: FileWatcher | undefined;
  private ws: WsTaskClient | undefined;
  private timers: NodeJS.Timeout[] = [];
  private tools: Record<string, DiscoveredTool> = {};
  private online = false;
  private running = false;
  private startedAt: Date | undefined;
  private readonly logs: string[] = [];
  private lastProfileReport: Record<string, string> | undefined;
  private lastSkillReport: Record<string, string> | undefined;
  private lastGuardReport: Record<string, string> | undefined;
  private lastMcpReport: Record<string, string> | undefined;
  /** Tools the server turned the completion check on for. */
  private guardTools = new Set<GuardTool>();
  private syncing = false;
  private commandPollTimer: NodeJS.Timeout | null = null;
  private blueprintHashes = new Map<string, string>();
  private blueprintFileStats = new Map<string, { mtimeMs: number; size: number; hash: string }>();
  private lastRepoDiscoveryAt = 0;
  private cachedLocalGitRepos: { name: string; path: string }[] = [];
  private lastHttpHeartbeatAt = 0;
  private lastHeartbeatCollectSig: string | undefined;
  private lastProfileReconcileAt = 0;
  private lastSkillReconcileAt = 0;
  private lastUserBlueprintReconcileAt = 0;
  private lastMcpReconcileAt = 0;
  private lastGeminiKeyReconcileAt = 0;
  private lastGeminiKeyConfigured: boolean | undefined;
  /** The automatic-blueprint switch last applied (undefined until the first profile sync). */
  private blueprintAuto: boolean | undefined;
  private blueprintCycle: Promise<boolean> | undefined;
  /** The blueprint status last reported, so an unchanged pass is not sent again. */
  private lastBlueprintReport: string | undefined;
  private _remoteDesktopBridge: RemoteDesktopBridge = this.createRemoteDesktopBridge();

  private createRemoteDesktopBridge(): RemoteDesktopBridge {
    const bridge = new RemoteDesktopBridge({
      log: (msg) => this.log(msg),
      onAvailabilityChange: () => {
        if (this.ws?.connected) {
          void this.ws.reportCapabilities(true);
        }
      },
    });
    bridge.on("remote_desktop", (frame: Record<string, unknown>) => {
      this.emit("remote_desktop", frame);
    });
    return bridge;
  }

  get remoteDesktopBridge(): RemoteDesktopBridge {
    return this._remoteDesktopBridge;
  }

  registerRemoteDesktopHost(input: RemoteDesktopHostRegistration): RemoteDesktopHostRegisterResult {
    if (this._remoteDesktopBridge.isDisposed) {
      this._remoteDesktopBridge = this.createRemoteDesktopBridge();
    }
    return this._remoteDesktopBridge.registerHost(input);
  }

  replyRemoteDesktop(reqId: string, payload: Record<string, unknown>): boolean {
    return this._remoteDesktopBridge.handleHostReply(
      reqId,
      payload,
      this.ws ? (m) => this.ws?.sendJson(m) : undefined,
    );
  }

  emitRemoteDesktopEvent(event: Record<string, unknown>): boolean {
    return this._remoteDesktopBridge.handleHostEmit(event, (m) => this.ws?.sendJson(m));
  }

  get status(): DaemonStatus {
    return {
      running: this.running,
      online: this.online,
      deviceName: this.config?.deviceName ?? hostname(),
      deviceId: this.config?.deviceId ?? "unknown",
      serverUrl: this.config?.serverUrl ?? "",
      tools: Object.fromEntries(Object.entries(this.tools).map(([k, t]) => [k, toolReport(t)])),
      runningTasks: this.ws?.runner.runningTaskIds ?? [],
      startedAt: this.startedAt?.toISOString() ?? null,
      collect: this.watcher?.stats() ?? null,
    };
  }

  get recentLogs(): readonly string[] {
    return this.logs;
  }

  log = (message: string): void => {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
    this.logs.push(line);
    if (this.logs.length > LOG_LIMIT) this.logs.shift();
    this.emit("log", line);
  };

  private notify(): void {
    this.emit("status", this.status);
  }

  async start(configOverride?: CollectorConfig): Promise<void> {
    if (this.running) return;
    setDaemonDiagForwarder(this.log);
    this.log("Starting Memento daemon (Node)...");
    let config = configOverride ?? (await loadConfig());
    if (!config.token) throw new Error("没有 collector token：先在应用里登录，或设置 MEMENTO_SERVER_TOKEN");
    this.config = config;
    this.running = true;
    this.startedAt = new Date();
    this.notify();

    const ingest = new IngestClient(config, this.log);
    this.ingest = ingest;
    // On the server's LAN (as the heartbeat tells), uploads and the task socket skip the public entry
    const route = new ServerRoute(config.serverUrl, config.deviceId, this.log, () => this.ws?.reroute());
    ingest.useRoute(route);

    // Heartbeat first, then start the task WebSocket right away (in parallel with tool discovery):
    // waiting for discoverAll() + reportDiscovery() delayed WS connection by several seconds on Mac/Windows,
    // leaving standalone /api/agent/quotas and device status showing offline right after switching servers.
    this.log(`Connecting to server ${config.serverUrl}...`);
    config = (await this.adoptExecKey(await ingest.sendHeartbeat())) ?? config;
    this.lastHttpHeartbeatAt = Date.now();
    this.lastHeartbeatCollectSig = undefined;
    if (!this.running) return;

    if (this._remoteDesktopBridge.isDisposed) {
      this._remoteDesktopBridge = this.createRemoteDesktopBridge();
    }
    let hadDisconnect = false;
    this.ws = new WsTaskClient(config, this.log, (online) => {
      const wasOnline = this.online;
      this.online = online;
      this.notify();
      // When WS disconnects, immediately check HTTP fallback and poll more frequently
      if (!online) {
        if (wasOnline) hadDisconnect = true;
        this.scheduleCommandPoll(5_000);
      } else if (hadDisconnect) {
        hadDisconnect = false;
        // Catch up immediately on any local session files modified while disconnected or asleep
        this.watcher?.rescanNow();
      }
    }, { remoteDesktopBridge: this._remoteDesktopBridge });
    this.ws.useRoute(route);
    // Refused (4003): most often a key from the other server after a switch. Ask for this server's key now
    // instead of at the next heartbeat (up to two minutes away), and reconnect at once when it changed.
    this.ws.onUnauthorized(async () => {
      const next = await this.adoptExecKey(await ingest.sendHeartbeat(this.watcher?.stats()));
      return next !== null;
    });
    // Commands are queued for HTTP polling; the server nudges over the socket so they don't wait for it
    this.ws.onCommandsPending(() => this.scheduleCommandPoll(0));
    void this.ws.start();

    this.log(`Discovering installed AI tools on ${config.deviceName}...`);
    this.tools = await discoverAll();
    if (!this.running) return;
    this.log(`Discovered ${Object.keys(this.tools).length} tools: ${Object.keys(this.tools).join(", ")}`);
    await ingest.reportDiscovery(this.tools);
    if (!this.running) return;

    this.watcher = new FileWatcher(config, ingest, this.log);
    void this.watcher.start(this.tools);
    this.timers.push(
      setInterval(() => {
        // Remote execution turned on after this started: the key comes with a later heartbeat, and the task
        // socket (refused without one, retried with backoff) connects with it at its next attempt.
        // While WS is online and remoteExecKey is present, skip redundant idle HTTP heartbeats until
        // collect status actually changes or 15 minutes have elapsed.
        void this.maybeSendPeriodicHeartbeat().catch(() => {});
        this.notify();
      }, HEARTBEAT_MS),
    );
    // Back onto the LAN when it reappears, and move the socket over once no task is running
    this.timers.push(
      setInterval(() => {
        void route.maybeProbe().then(() => this.ws?.reroute());
      }, 60_000),
    );

    // Control commands over HTTP: adaptive fallback channel (checks every 10 min while WS is online, 30s when offline)
    this.scheduleCommandPoll(5_000);
    // The resident profile and published skills, kept in each enabled tool.
    void this.syncProfileAndSkills();
    this.timers.push(setInterval(() => void this.syncProfileAndSkills(), PROFILE_SYNC_MS));

    // Clean up stale git worktrees and cache artifacts in background periodically
    const runWorktreeGc = () => {
      void TaskWorktree.cleanupStale().then((count) => {
        if (count > 0) this.log(`Cleaned up ${count} stale worktree/cache artifact(s)`);
      }).catch(() => {});
    };
    runWorktreeGc();
    const WORKTREE_GC_INTERVAL_MS = 60 * 60 * 1000;
    this.timers.push(setInterval(runWorktreeGc, WORKTREE_GC_INTERVAL_MS));
    // WorkBuddy gateways (one per task directory) that sat idle, also ones left from before a restart.
    this.timers.push(setInterval(() => this.ws?.runner.sweepIdleGateways(), WORKBUDDY_GATEWAY_SWEEP_MS));

    this.log("Memento daemon is running.");
    this.notify();
  }

  /** Sends periodic HTTP heartbeat only when WS is offline, remoteExecKey is missing, collect stats changed, or >=15m elapsed. */
  async maybeSendPeriodicHeartbeat(now = Date.now()): Promise<boolean> {
    const ingest = this.ingest;
    if (!ingest) return false;
    const stats = this.watcher?.stats();
    const sig = JSON.stringify(stats ?? null);
    const wsHealthy = this.online && Boolean(this.ws?.connected);
    const hasExecKey = Boolean(this.config?.remoteExecKey);
    const unchanged = this.lastHeartbeatCollectSig !== undefined && sig === this.lastHeartbeatCollectSig;
    const withinIdleWindow = this.lastHttpHeartbeatAt > 0 && now - this.lastHttpHeartbeatAt < HEARTBEAT_IDLE_WS_MS;
    if (wsHealthy && hasExecKey && unchanged && withinIdleWindow) {
      return false;
    }
    this.lastHttpHeartbeatAt = now;
    this.lastHeartbeatCollectSig = sig;
    const key = await ingest.sendHeartbeat(stats);
    await this.adoptExecKey(key);
    return true;
  }

  /** Takes a remote-exec key a heartbeat returned; the new config when it was a new key, else null. */
  private async adoptExecKey(key: string | undefined): Promise<CollectorConfig | null> {
    if (!this.config) return null;
    const next = withRemoteExecKey(this.config, key);
    if (!next) return null;
    this.config = next;
    this.ingest?.updateConfig(next);
    this.ws?.updateConfig(next);
    await saveConfig(next, undefined, { freshExecKey: true }).catch(() => {});
    this.log("Enrolled for remote execution (key verified)");
    return next;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.log("Stopping Memento daemon...");
    if (this.commandPollTimer) {
      clearTimeout(this.commandPollTimer);
      this.commandPollTimer = null;
    }
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.watcher?.dispose();
    this.watcher = undefined;
    this.ws?.dispose();
    this.ws = undefined;
    this._remoteDesktopBridge.dispose();
    await waitForPendingProcessKills(1_500);
    this.ingest = undefined;
    this.running = false;
    this.online = false;
    this.lastHttpHeartbeatAt = 0;
    this.lastHeartbeatCollectSig = undefined;
    this.lastProfileReconcileAt = 0;
    this.lastSkillReconcileAt = 0;
    this.lastUserBlueprintReconcileAt = 0;
    this.lastMcpReconcileAt = 0;
    this.lastGeminiKeyReconcileAt = 0;
    this.lastGeminiKeyConfigured = undefined;
    this.lastRepoDiscoveryAt = 0;
    this.cachedLocalGitRepos = [];
    this.blueprintFileStats.clear();
    setDaemonDiagForwarder(null);
    this.notify();
    this.log("Daemon stopped.");
  }

  /** Discover tools again and tell the server (after installing a tool, say). */
  async rediscover(): Promise<void> {
    resetExecutionEnvironmentCache();
    this.lastRepoDiscoveryAt = 0;
    this.tools = await discoverAll();
    if (this.blueprintAuto) this.startBlueprintCycle();
    await this.ingest?.reportDiscovery(this.tools);
    void this.ws?.refreshCapabilitiesAndQuotas();
    this.notify();
  }

  /** One blueprint pass in the background; a pass still running is reused, not doubled. */
  private startBlueprintCycle(profileBlock?: string | null, force = false): void {
    if (!isBlueprintAutoEnabled()) return;
    if (this.blueprintCycle) {
      // A new generator arrived mid-pass: run the forced pass right after
      if (force) void this.blueprintCycle.then(() => this.startBlueprintCycle(profileBlock, true));
      return;
    }
    this.blueprintCycle = this.ensureDiscoveredBlueprints(this.tools, profileBlock, force)
      .catch((e: unknown) => {
        this.log(`Blueprint pass failed: ${e instanceof Error ? e.message : e}`);
        return false;
      })
      .finally(() => {
        this.blueprintCycle = undefined;
      });
  }

  /** Follow the user's automatic-blueprint switch: on keeps repos current, off takes back what was set up. */
  private async applyBlueprintSwitch(
    ingest: IngestClient,
    profile: { block?: string | null; blueprint?: { auto?: boolean } | null; blueprint_generator?: { version?: number; hash?: string } | null },
  ): Promise<void> {
    const auto = profile.blueprint?.auto !== false;
    const previous = this.blueprintAuto;
    this.blueprintAuto = auto;
    setBlueprintAutoEnabled(auto);
    if (!auto) {
      // Once per switch-off; after a restart only while the generator's records are still there
      if (previous === false) return;
      if (previous === undefined && !existsSync(join(mementoDir(homeDir()), "blueprint_repos"))) return;
      await this.blueprintCycle;
      this.blueprintHashes.clear();
      this.blueprintFileStats.clear();
      await removeAllProjectBlueprints(this.log);
      await this.reportBlueprintPass([]);
      return;
    }
    let force = false;
    if (await needsRemoteBlueprintSync(profile.blueprint_generator)) {
      const remoteBp = await ingest.fetchBlueprintGenerator();
      if (await applyRemoteBlueprintScript(remoteBp, { log: this.log })) {
        force = true;
        this.log(`Blueprint generator synced from server (v${remoteBp?.version ?? 1}, ${remoteBp?.hash ?? ""})`);
      }
    }
    this.startBlueprintCycle(profile.block, force);
  }

  /** Ensure living blueprints and git hooks for all discovered projects, two repos at a time */
  private async ensureDiscoveredBlueprints(
    tools: Record<string, DiscoveredTool>,
    profileBlock?: string | null,
    force = false,
  ): Promise<boolean> {
    const seen = new Set<string>();
    const candidates: { toolId: string; name: string; path: string }[] = [];
    const addCandidate = (toolId: string, name: string, rawPath: string) => {
      if (!rawPath) return;
      const gitRoot = findGitRoot(rawPath) || rawPath;
      if (seen.has(gitRoot)) return;
      seen.add(gitRoot);
      candidates.push({ toolId, name, path: gitRoot });
    };

    for (const tool of Object.values(tools)) {
      for (const proj of tool.projects || []) {
        if (proj.path) {
          addCandidate(tool.id, proj.name, proj.path);
        }
      }
    }
    if (profileBlock) {
      for (const m of profileBlock.matchAll(/^####\s+([^\s（(]+)[（(]`([^`]+)`[）)]/gm)) {
        const pname = m[1]?.trim();
        const ppath = m[2]?.trim();
        if (pname && ppath) {
          addCandidate("claude_code", pname, ppath);
        }
      }
    }
    const now = Date.now();
    if (force || this.lastRepoDiscoveryAt === 0 || now - this.lastRepoDiscoveryAt >= REPO_DISCOVERY_TTL_MS) {
      this.cachedLocalGitRepos = await discoverLocalGitRepositories();
      this.lastRepoDiscoveryAt = now;
    }
    for (const repo of this.cachedLocalGitRepos) {
      addCandidate("claude_code", repo.name, repo.path);
    }

    let anyUpdated = false;
    const ensureOne = async (proj: (typeof candidates)[number]) => {
      if (!isBlueprintAutoEnabled()) return;
      const ok = await ensureProjectBlueprint(proj.path, { force, log: this.log });
      if (!ok || !this.ingest) return;
      const gitRoot = findGitRoot(proj.path) || proj.path;
      // The code blueprint, and the business blueprint next to it when the repo has one (written by people
      // and agents, its check refreshed by the same generator run)
      for (const file of ["CODE_BLUEPRINT.md", "BUSINESS_BLUEPRINT.md"]) {
        const bpFile = join(gitRoot, file);
        let st: Awaited<ReturnType<typeof stat>>;
        try {
          st = await stat(bpFile);
        } catch {
          continue;
        }
        const cachedStat = this.blueprintFileStats.get(bpFile);
        if (cachedStat && cachedStat.mtimeMs === st.mtimeMs && cachedStat.size === st.size) {
          if (this.blueprintHashes.get(bpFile) === cachedStat.hash) continue;
        }
        const content = await readFile(bpFile, "utf8");
        const hash = contentHash(content);
        this.blueprintFileStats.set(bpFile, { mtimeMs: st.mtimeMs, size: st.size, hash });
        if (this.blueprintHashes.get(bpFile) === hash) continue;
        // Named after the repo folder, as the server and MCP look projects up by the path's last segment
        const name = basename(gitRoot);
        const res = await this.ingest.ingestDocument({
          toolId: proj.toolId,
          category: "identity",
          contentType: "md",
          relativePath: `${name}/${file}`,
          content,
          contentHash: hash,
          fileSize: st.size,
          mtimeMs: st.mtimeMs,
          mode: "full",
          offset: 0,
          metadata: { project_path: gitRoot, project_name: name, project_hash: name },
        });
        if (res.ok) {
          this.blueprintHashes.set(bpFile, hash);
          anyUpdated = true;
        }
      }
    };
    const queue = [...candidates];
    await Promise.allSettled(
      [0, 1].map(async () => {
        for (let proj = queue.shift(); proj; proj = queue.shift()) {
          await ensureOne(proj).catch(() => {});
        }
      }),
    );
    if (anyUpdated && this.ingest) {
      const ubp = await this.ingest.fetchUserBlueprint();
      await syncLocalUserBlueprint(ubp?.markdown);
    }
    if (isBlueprintAutoEnabled()) await this.reportBlueprintPass(candidates.map((c) => c.path));
    return anyUpdated;
  }

  /** Tell the server how the pass went (shown on the devices page), when it differs from the last report. */
  private async reportBlueprintPass(gitRoots: string[]): Promise<void> {
    if (!this.ingest) return;
    const report = await blueprintStatusReport(gitRoots);
    const key = JSON.stringify(report);
    if (key === this.lastBlueprintReport) return;
    if (await this.ingest.reportBlueprintStatus(report)) this.lastBlueprintReport = key;
  }

  async resync(): Promise<void> {
    await this.watcher?.resync();
  }

  /** Actively probes the task WebSocket (used after OS sleep/resume via LocalApi POST /ws/probe). */
  async probeWs(): Promise<WsProbeResult> {
    if (!this.ws) return { ok: false, action: "not_started" };
    return this.ws.probeConnection();
  }

  private scheduleCommandPoll(delayMs = COMMAND_POLL_MS): void {
    if (this.commandPollTimer) clearTimeout(this.commandPollTimer);
    if (!this.running) return;
    this.commandPollTimer = setTimeout(() => {
      void this.pollCommands().finally(() => {
        // While WebSocket is online and active, HTTP command polling is purely a fallback (every 10 minutes).
        // When WebSocket drops offline, poll every 30s to pick up commands promptly.
        const nextDelay = this.online && this.ws?.connected ? 600_000 : COMMAND_POLL_MS;
        this.scheduleCommandPoll(nextDelay);
      });
    }, delayMs);
  }

  private async pollCommands(): Promise<void> {
    const commands = (await this.ingest?.pollCommands()) ?? [];
    for (const cmd of commands) {
      const action = String(cmd.action ?? "");
      this.log(`Server command: ${action}`);
      if (action === "resync") await this.watcher?.resync();
      else if (action === "rediscover") await this.rediscover();
      else if (action === "upload_logs") await this.uploadLogs();
      else if (action === "resync_files") {
        const files = (cmd.payload as { files?: unknown } | undefined)?.files;
        if (Array.isArray(files)) {
          await this.watcher?.resyncFiles(
            files.filter((f): f is { tool: string; relative_path: string } =>
              !!f && typeof (f as { tool?: unknown }).tool === "string" && typeof (f as { relative_path?: unknown }).relative_path === "string"),
          );
        }
      } else if (action === "session_rename") {
        const p = (cmd.payload ?? {}) as Record<string, unknown>;
        const tool = String(p.tool ?? "").trim().toLowerCase();
        const sid = String(p.session_id ?? "").trim();
        const title = String(p.title ?? "").trim();
        if (tool && sid && title) {
          const r = await renameLocalSession(tool, sid, title).catch(() => ({ updated: false, detail: undefined }));
          if (r.updated) {
            this.log(`Applied queued rename for ${tool} session ${sid.slice(0, 8)} -> ${title.slice(0, 40)} (${r.detail ?? "ok"})`);
          }
        }
      } else if (action === "sync_gemini_key") {
        await this.syncGeminiCliKey(this.ingest, { force: true }).catch((e: unknown) => {
          this.log(`Gemini CLI key sync skipped: ${e instanceof Error ? e.message : e}`);
        });
      }
    }
  }

  /**
   * The device's log for whoever asked (the device page, or an agent through MCP's device_logs): the tail of
   * the desktop app's log file (its decisions about this daemon, kept across restarts and server switches)
   * and this daemon's recent lines.
   */
  async uploadLogs(): Promise<void> {
    let fileLines: string[] = [];
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(join(mementoDir(homeDir()), "logs", "desktop-daemon.log"), "r");
      const { size } = await handle.stat();
      const readLen = Math.min(size, DEVICE_LOG_TAIL_BYTES);
      if (readLen > 0) {
        const start = size - readLen;
        const buf = Buffer.allocUnsafe(readLen);
        const { bytesRead } = await handle.read(buf, 0, readLen, start);
        let text = buf.subarray(0, bytesRead).toString("utf8");
        if (start > 0) {
          const nl = text.indexOf("\n");
          if (nl !== -1) text = text.slice(nl + 1);
        }
        fileLines = text.split("\n").filter(Boolean).slice(-DEVICE_LOG_FILE_LINES);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("daemon.uploadLogs.readAppLog", err);
    } finally {
      await handle?.close().catch(() => {});
    }
    const lines = [...fileLines, "---- daemon (this run) ----", ...this.logs];
    const ok = await this.ingest?.uploadDeviceLog(lines);
    this.log(ok ? `Uploaded ${lines.length} log lines` : "Uploading the log failed");
  }

  /**
   * A Stop hook from Claude Code or Codex (local API): block a "done" without a
   * passing check. Every claim it saw is reported, so the server can count how
   * often agents claim without checking and whether they check when sent back.
   */
  async checkStop(tool: GuardTool, input: StopInput): Promise<Verdict> {
    const idle: Verdict = { block: false, outcome: "no_claim", claim: null, deploy: false, followup: false, check: null };
    if (!this.guardTools.has(tool)) return idle;
    let verdict: Verdict;
    try {
      verdict = await checkStop(tool, input);
    } catch (e) {
      this.log(`Completion check skipped: ${e instanceof Error ? e.message : e}`);
      return idle;
    }
    if (verdict.outcome === "no_claim") return verdict;
    if (verdict.block) this.log(`Completion check (${tool}): sent back, ${verdict.outcome}`);
    void this.ingest?.reportGuardEvent({
      tool,
      session_id: input.session_id ?? null,
      cwd: input.cwd ?? null,
      outcome: verdict.outcome,
      blocked: verdict.block,
      followup: verdict.followup,
      deploy: verdict.deploy,
      claim: verdict.claim,
      check: verdict.check,
      at: new Date().toISOString(),
    });
    return verdict;
  }

  async syncProfileAndSkills(now = Date.now()): Promise<void> {
    const ingest = this.ingest;
    if (!ingest || this.syncing) return;
    this.syncing = true;
    // Profile targets also get the memento-memory MCP entry; without the profile only broken ones are repaired
    let mcpAdd: string[] = [];
    let profileReconciled = false;
    try {
      const profileRes = await ingest.fetchProfileInjectionConditional();
      const profile = profileRes.data;
      if (profile) {
        const profileTargets = profile.targets ?? [];
        const baseMcpAdd = profileTargets.filter((t) => (MCP_ADD_TOOLS as readonly string[]).includes(t));
        mcpAdd = profileTargets.length > 0 ? [...new Set([...baseMcpAdd, ...MCP_AUTO_ADD_DESKTOP_TOOLS])] : baseMcpAdd;
        const needProfileReconcile =
          !profileRes.notModified ||
          this.lastProfileReconcileAt === 0 ||
          now - this.lastProfileReconcileAt >= SELF_HEAL_RECONCILE_MS;
        if (needProfileReconcile) {
          profileReconciled = true;
          this.lastProfileReconcileAt = now;
          const results = await applyProfileInjection({ version: profile.version, block: profile.block, targets: profile.targets ?? [] });
          for (const [tool, outcome] of Object.entries(results)) if (outcome !== "unchanged") this.log(`Profile ${tool}: ${outcome}`);
          if (!sameReport(results, this.lastProfileReport)) {
            await ingest.reportProfileInjection(profile.version, results);
            this.lastProfileReport = results;
          }
          const wanted = (profile.guards?.completion_evidence ?? []).filter((t): t is GuardTool => (GUARD_TOOLS as readonly string[]).includes(t));
          this.guardTools = new Set(wanted);
          const guards = await applyGuards({ tools: wanted });
          for (const [tool, outcome] of Object.entries(guards)) if (outcome !== "unchanged") this.log(`Completion check ${tool}: ${outcome}`);
          if (!sameReport(guards, this.lastGuardReport)) {
            await ingest.reportGuardStatus(guards);
            this.lastGuardReport = guards;
          }
          await this.applyBlueprintSwitch(ingest, profile);
        }
        const userBpRes = await ingest.fetchUserBlueprintConditional();
        const needUserBpReconcile =
          Boolean(userBpRes.data?.markdown) &&
          (!userBpRes.notModified ||
            this.lastUserBlueprintReconcileAt === 0 ||
            now - this.lastUserBlueprintReconcileAt >= SELF_HEAL_RECONCILE_MS);
        if (needUserBpReconcile) {
          this.lastUserBlueprintReconcileAt = now;
          if (await syncLocalUserBlueprint(userBpRes.data?.markdown)) {
            this.log("User cognitive & domain blueprint synced to ~/.memento/USER_BLUEPRINT.md");
          }
        }
      }
      const skillsRes = await ingest.fetchSkillInjectionConditional();
      const skills = skillsRes.data;
      if (skills) {
        const needSkillReconcile =
          !skillsRes.notModified ||
          this.lastSkillReconcileAt === 0 ||
          now - this.lastSkillReconcileAt >= SELF_HEAL_RECONCILE_MS;
        if (needSkillReconcile) {
          this.lastSkillReconcileAt = now;
          const results = await applySkillInjection({ skills: skills.skills ?? [], targets: skills.targets ?? [] });
          for (const [what, outcome] of Object.entries(results)) if (outcome !== "unchanged") this.log(`Skill ${what}: ${outcome}`);
          if (!sameReport(results, this.lastSkillReport)) {
            await ingest.reportSkillInjection(results);
            this.lastSkillReport = results;
          }
        }
      }
    } catch (e) {
      this.log(`Profile/skill sync skipped: ${e instanceof Error ? e.message : e}`);
    }
    try {
      const needMcpReconcile =
        profileReconciled ||
        this.lastMcpReconcileAt === 0 ||
        now - this.lastMcpReconcileAt >= SELF_HEAL_RECONCILE_MS;
      if (needMcpReconcile) {
        this.lastMcpReconcileAt = now;
        await this.syncMcpRegistration(ingest, mcpAdd);
      }
    } catch (e) {
      this.log(`MCP registration skipped: ${e instanceof Error ? e.message : e}`);
    }
    try {
      await this.syncGeminiCliKey(ingest, { now });
    } catch (e) {
      this.log(`Gemini CLI key sync skipped: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.syncing = false;
    }
  }

  /** Syncs the server-managed Gemini CLI API key to ~/.memento/gemini-cli.env and refreshes quota cache on change. */
  private async syncGeminiCliKey(
    ingest: IngestClient | undefined = this.ingest,
    opts?: { force?: boolean; now?: number; home?: string },
  ): Promise<void> {
    if (!ingest) return;
    const now = opts?.now ?? Date.now();
    const home = opts?.home ?? homeDir();
    const localFileMissingBefore = this.lastGeminiKeyConfigured === true && !existsSync(geminiApiKeyFile(home));
    const forceFetch = Boolean(opts?.force || localFileMissingBefore);

    let res: ConditionalJsonResult<GeminiCliRuntimeKeyPayload>;
    if (typeof ingest.fetchGeminiCliRuntimeKeyConditional === "function") {
      res = await ingest.fetchGeminiCliRuntimeKeyConditional({ force: forceFetch });
    } else if (typeof ingest.fetchGeminiCliRuntimeKey === "function") {
      res = { data: await ingest.fetchGeminiCliRuntimeKey({ force: forceFetch }), notModified: false };
    } else {
      return;
    }
    if (!res.data) return;

    const configured = Boolean(res.data.configured && res.data.api_key);
    this.lastGeminiKeyConfigured = configured;
    const localFileMissing = configured && !existsSync(geminiApiKeyFile(home));
    const needReconcile =
      Boolean(opts?.force) ||
      !res.notModified ||
      localFileMissing ||
      this.lastGeminiKeyReconcileAt === 0 ||
      now - this.lastGeminiKeyReconcileAt >= SELF_HEAL_RECONCILE_MS;
    if (!needReconcile) return;

    const outcome = await syncLocalGeminiApiKey(res.data.api_key, home);
    this.lastGeminiKeyReconcileAt = now;
    if (outcome === "updated") {
      this.log("Gemini CLI API key synced from server");
      resetQuotasReportCache();
      void this.ws?.refreshCapabilitiesAndQuotas();
    } else if (outcome === "removed") {
      this.log("Gemini CLI API key removed");
      resetQuotasReportCache();
      void this.ws?.refreshCapabilitiesAndQuotas();
    }
  }

  /** Each AI tool's memento-memory entry pointed at the MCP server bundled with the desktop app (see mcp-register.ts). */
  private async syncMcpRegistration(ingest: IngestClient, add: string[]): Promise<void> {
    const results = await applyMcpRegistration({ launcher: bundledMcpLauncher(), add });
    if (!Object.keys(results).length) return;
    for (const [tool, outcome] of Object.entries(results)) {
      if (outcome === "added" || outcome === "repaired" || outcome.startsWith("error")) this.log(`MCP ${tool}: ${outcome}`);
    }
    // A running Antigravity doesn't notice its file changed (Claude Code and Codex read theirs per session)
    if (results.antigravity === "added" || results.antigravity === "repaired") {
      if (await refreshAntigravityMcpServers()) this.log("MCP antigravity: reloaded in the running app");
    }
    if (!sameReport(results, this.lastMcpReport)) {
      await ingest.reportMcpStatus(results);
      this.lastMcpReport = results;
    }
  }
}
