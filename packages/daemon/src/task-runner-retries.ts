import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AcpAgent } from "./acp-runner/protocol.js";
import {
  AgyCliStreamParser,
  ClaudeStreamParser,
  CodexStreamParser,
  UniversalStreamParser,
  cleanSessionId,
  type AgentStreamParser,
} from "./agent-stream.js";
import {
  agyCliOpenBackgroundTasks,
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  antigravityDesktopTranscriptContext,
  discoverAntigravityEnv,
  ensureOfficialAgyCli,
  isAppAuthRejection,
  type AntigravityAppDataDir,
} from "./antigravity.js";
import { isAgyModelCatalogUnavailableError } from "./agy-acp-runner/helpers.js";
import { agyQuotaMessage, listAgyModels, nextAgyModel, noteDefaultModel, noteQuotaExhausted, quotaResetMs } from "./agy-models.js";
import { ensureProjectBlueprint, findGitRoot } from "./blueprint-auto.js";
import {
  CLAUDE_MODELS,
  claudeModelLimit,
  codexModelLimit,
  codexModels,
  nextModel,
  noteDefaultModel as noteAgentDefault,
  noteModelLimit,
  type LimitAgent,
} from "./model-limits.js";
import {
  TIMED_OUT,
  agentLoginHint,
  antigravityArgs,
  appQuotaFallbacks,
  claudeArgs,
  claudeSessionName,
  codexArgs,
  detectStillRunning,
  isSessionNotFound,
  smartTruncateOutput,
  stripRuntimeWarnings,
  usageLimitMessage,
  type PermissionMode,
  type RunSpec,
} from "./task-adapters.js";

export const ANTIGRAVITY_CLI_INSTALL_HELP =
  "💡 本机的 Antigravity 应用不对外开放会话接口（2.34 起不再提供 CSRF 令牌），也没能自动装上 Google 官方 agy 命令行。\n\n" +
  "macOS / Linux：在终端运行 curl -fsSL https://antigravity.google/cli/install.sh | bash\n" +
  "Windows：在 PowerShell 运行 irm https://antigravity.google/cli/install.ps1 | iex\n" +
  "装好后它会沿用 Antigravity 应用的登录（没有桌面的服务器在终端里运行一次 agy 完成登录），之后任务自动改用它。";

/** Builds an actionable installation hint when an agent executable cannot be found on this device. */
export function missingAgentCliTip(binary: string, isAntigravity: boolean, isWorkbuddy: boolean, acp?: AcpAgent): string {
  if (isAntigravity) {
    return "\n💡 Antigravity 运行脚本没能写入 ~/.gemini/antigravity/bin（检查该目录的写权限和磁盘空间），并请保持 Antigravity 应用运行；处理后重启 Memento。";
  }
  if (isWorkbuddy) {
    return "\n💡 未检测到 CodeBuddy/WorkBuddy 命令行工具。请运行 npm install -g @tencent-ai/codebuddy-code 进行安装，并确保腾讯 WorkBuddy 客户端保持启动。";
  }
  if (binary.includes("claude")) {
    return "\n💡 请运行 npm install -g @anthropic-ai/claude-code 安装 Claude Code CLI";
  }
  if (binary.includes("codex")) {
    return "\n💡 请运行 npm install -g @openai/codex 或参考 Codex 官方文档安装 Codex CLI";
  }
  if (acp) {
    return `\n💡 这台设备上没找到 ${acp.label}（${acp.bins.join(" / ")}），装好并登录后再试`;
  }
  return "";
}

/**
 * Refreshes the living blueprint before the agent starts:
 * - If a blueprint already exists on disk, refreshes asynchronously in the background so the turn starts immediately.
 * - Only waits briefly (up to 800 ms) when the repo has no blueprint yet.
 */
export async function refreshRepoBlueprintBeforeRun(workDir: string, log: (message: string) => void): Promise<void> {
  const bpRoot = findGitRoot(workDir) || workDir;
  const hasExistingBlueprint =
    existsSync(join(bpRoot, "CODE_BLUEPRINT.md")) || existsSync(join(bpRoot, "PROJECT_BLUEPRINT.md"));
  const ensuring = ensureProjectBlueprint(workDir, { log }).catch(() => false);
  if (!hasExistingBlueprint) {
    await Promise.race([ensuring, new Promise((r) => setTimeout(r, 800).unref?.())]);
  }
}

/** Appends architecture & business blueprint guidance into `sysAppend` on a brand-new conversation turn. */
export function appendRepoBlueprintGuidance(workDir: string, sysAppend: string): string {
  const bpRoot = findGitRoot(workDir) || workDir;
  const bpFile = ["CODE_BLUEPRINT.md", "PROJECT_BLUEPRINT.md"].map((f) => join(bpRoot, f)).find((f) => existsSync(f)) ?? "";
  if (
    !bpFile ||
    sysAppend.includes("CODE_BLUEPRINT.md") ||
    sysAppend.includes("PROJECT_BLUEPRINT.md") ||
    sysAppend.includes("[架构心智指引]")
  ) {
    return sysAppend;
  }
  let bpHint = `[架构心智指引] 当前项目根目录有随提交更新的代码蓝图 (${bpFile})。新会话或跨模块排查前先读它开头的「0. 速览与章节索引」，再按索引里的行号只读需要的章节，不要整份读入。`;
  const bizFile = join(bpRoot, "BUSINESS_BLUEPRINT.md");
  if (existsSync(bizFile)) {
    bpHint += `\n[业务心智指引] 同目录的业务蓝图 (${bizFile}) 写着用户定下的业务规则、术语、流程和状态归属，每条挂了代码位置和测试。动手前先看开头索引里和这次改动相关的条目；改了条目「代码」里列的文件，确认这条规则还成立；用户提出新的长期规则时，按文件里的格式补一条并挂上代码和测试。`;
  }
  return sysAppend ? `${sysAppend}\n\n${bpHint}` : bpHint;
}

/**
 * Legacy non-ACP print mode (`agy -p`) keeps its own trajectory store (`~/.gemini/antigravity-cli`) separate
 * from the Desktop app (`~/.gemini/antigravity`). Bridges a desktop-only conversation's recent transcript once.
 */
export function bridgeLegacyDesktopAgySession(opts: {
  taskId: string;
  sessionId: string;
  prompt: string;
  log: (message: string) => void;
  notice: (text: string) => void;
}): { sessionId: string; prompt: string } {
  const { taskId, sessionId, log, notice } = opts;
  let { prompt } = opts;
  if (sessionId && !antigravityCliHasConversation(sessionId) && antigravityDesktopHasConversation(sessionId)) {
    const desktopSid = sessionId;
    const alreadyHasHistory = prompt.includes("【前文对话历史") || prompt.includes("【前序会话核心记忆快照");
    const ctx = alreadyHasHistory ? undefined : antigravityDesktopTranscriptContext(desktopSid);
    if (ctx) {
      prompt = `${ctx}\n【当前用户指令】\n${prompt}`;
    }
    log(`Task ${taskId}: session ${desktopSid} is in Antigravity desktop store only (non-ACP CLI); starting bridged agy CLI session`);
    notice(
      `\n⚡ [会话接续] 原会话 ${desktopSid.slice(0, 8)} 属于 Antigravity 桌面应用，当前 agy 版本不支持 ACP 共享会话库；${ctx ? "已自动携带最近对话上下文" : "已自动"}在 agy 中开启续接会话，后续对话将在新会话里原样继续。\n\n`,
    );
    return { sessionId: "", prompt };
  }
  return { sessionId, prompt };
}

export interface RetryState {
  exitCode: number;
  exe: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  parser: AgentStreamParser | undefined;
  model: string;
  agyModel: string;
  prompt: string;
  officialAgy: boolean;
  agyAcp: { runner: string; agy: string; appDataDir: AntigravityAppDataDir } | undefined;
}

export interface RetryContext {
  taskId: string;
  action: string;
  binary: string;
  isAntigravity: boolean;
  wbRunner: string | undefined;
  codex: { runner: string; codex: string } | undefined;
  workDir: string | undefined;
  sessionId: string;
  effort: string;
  permissionMode: PermissionMode;
  sysAppend: string;
  imagePaths?: string[];
  codexDevInstructionsFile?: string;
  claudeSettings: string | undefined;
  stdinPrompt: string | undefined;
  consoleEncoding: string | null | undefined;
  timeoutSeconds: number;
  forkRequested: boolean;
  titleText: string;
  userQuestionText: string;
  out: { stdout: string; stderr: string };
  getRunFrom: () => number;
  isCancelled: () => boolean;
  log: (message: string) => void;
  notice: (text: string) => void;
  reportModelLimits: () => void;
  toOfficialCli: (cli: string) => Promise<{ args: string[]; parser: AgentStreamParser }>;
  agyRun: (o: Omit<Parameters<typeof antigravityArgs>[0], "official">) => { args: string[]; parser: AgentStreamParser };
  resetAgyAcpAppDataDir: () => void;
  run: (spec: Omit<RunSpec, "exe" | "cwd" | "env">) => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_AGY_CATALOG_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export function parseAgyCatalogRetryDelaysMs(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env.MEMENTO_AGY_CATALOG_RETRY_DELAYS_MS?.trim();
  if (!raw) return [...DEFAULT_AGY_CATALOG_RETRY_DELAYS_MS];
  const parsed = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 60_000);
  return parsed.length ? parsed : [...DEFAULT_AGY_CATALOG_RETRY_DELAYS_MS];
}

async function waitRetryDelay(ms: number, isCancelled: () => boolean, sleepFn?: (ms: number) => Promise<void>): Promise<void> {
  if (ms <= 0 || isCancelled()) return;
  if (sleepFn) {
    await sleepFn(ms);
    return;
  }
  const deadline = Date.now() + ms;
  while (!isCancelled()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((r) => setTimeout(r, Math.min(remaining, 250)));
  }
}

/** Runs all self-healing recovery retries (CSRF fallback, quota model switches, 503 downgrade, Codex lock fork, missing session reset). */
export async function runAgentRecoveryRetries(state: RetryState, ctx: RetryContext): Promise<void> {
  const errScan = () => `${ctx.out.stderr}\n${state.parser?.errors ?? ""}`;
  const lastErrors = () => `${ctx.out.stderr.slice(ctx.getRunFrom())}\n${state.parser?.errors ?? ""}`;
  const codexDevFile = (): string | undefined => {
    if (!ctx.codexDevInstructionsFile) return undefined;
    if (!existsSync(ctx.codexDevInstructionsFile) && ctx.sysAppend) {
      try {
        writeFileSync(ctx.codexDevInstructionsFile, ctx.sysAppend, { encoding: "utf8", mode: 0o600 });
      } catch {
        return undefined;
      }
    }
    return ctx.codexDevInstructionsFile;
  };
  const runAgy = (o: Omit<Parameters<typeof antigravityArgs>[0], "official">) => {
    const spec = ctx.agyRun(o);
    state.parser = spec.parser;
    return ctx.run(spec);
  };
  if (state.officialAgy && !state.model && state.parser?.model) noteDefaultModel(state.parser.model);

  // Retry 0.1: the Antigravity app's language server turned the runner away (no CSRF token for other
  // programs since 2.34): the same task on Google's CLI, which shares the app's sign-in
  if (state.exitCode !== 0 && ctx.isAntigravity && !state.officialAgy && isAppAuthRejection(lastErrors()) && !ctx.isCancelled()) {
    const cli = await ensureOfficialAgyCli();
    if (cli) {
      ctx.log(`Task ${ctx.taskId}: Antigravity app refused agentapi (CSRF), retrying on Google's agy CLI at ${cli}`);
      ctx.notice("\n⚡ [环境自愈] Antigravity 应用不再对外开放会话接口，已自动改用 Google 官方 agy 命令行（沿用同一账号登录）重新执行...\n\n");
      const first = await ctx.toOfficialCli(cli);
      state.parser = first.parser;
      state.agyModel = state.model;
      state.exitCode = await ctx.run({ args: first.args, parser: state.parser, stdinPrompt: ctx.stdinPrompt, consoleEncoding: ctx.consoleEncoding });
    }
  }

  // Retry 0.25: Antigravity CLI failed to load Google's cloud model catalog at startup (transient proxy /
  // network blip -> availableModels=[], Unknown model ID, or "failed to construct executor: unknown model
  // key MODEL_PLACEHOLDER_..."). Back off and retry while PRESERVING the user's requested model instead of
  // falsely downgrading to the CLI default.
  if (state.exitCode !== 0 && state.officialAgy && !ctx.isCancelled() && isAgyModelCatalogUnavailableError(lastErrors())) {
    const delays = parseAgyCatalogRetryDelaysMs(state.env);
    const preservedModel = state.agyModel || state.model;
    for (let i = 0; i < delays.length && state.exitCode !== 0 && !ctx.isCancelled() && isAgyModelCatalogUnavailableError(lastErrors()); i++) {
      const delayMs = delays[i]!;
      const delayLabel = delayMs >= 1000 ? `${Math.round(delayMs / 100) / 10}s` : `${delayMs}ms`;
      ctx.notice(
        `\n⚡ [云端目录重试] Antigravity 启动拉取模型目录失败（网络或代理短暂波动），等待 ${delayLabel} 后保留原模型${preservedModel ? `（${preservedModel}）` : ""}第 ${i + 1}/${delays.length} 次重试...\n\n`,
      );
      await waitRetryDelay(delayMs, ctx.isCancelled, ctx.sleep);
      if (ctx.isCancelled()) break;
      state.agyModel = preservedModel;
      state.exitCode = await runAgy({
        sessionId: ctx.sessionId,
        model: preservedModel,
        effort: ctx.effort,
        timeoutSeconds: ctx.timeoutSeconds,
        prompt: state.prompt,
      });
    }
  }

  // Retry 0.4: Google's CLI ran out of this model's quota (each model has its own): go on with another
  for (let switches = 0; state.exitCode !== 0 && state.officialAgy && switches < 3 && !ctx.isCancelled(); switches++) {
    const quota = agyQuotaMessage(lastErrors());
    if (!quota) break;
    const models = await listAgyModels(state.agyAcp?.agy ?? state.exe, state.env);
    // No model asked for and the CLI failed before naming it: its default, which `agy models` lists first
    const failed = state.agyModel || state.parser?.model || models[0]?.id || "";
    if (!state.agyModel) noteDefaultModel(failed);
    noteQuotaExhausted(failed, quota);
    ctx.reportModelLimits();
    const next = nextAgyModel(models, failed, ctx.effort);
    if (!next) break;
    const reset = quotaResetMs(quota);
    ctx.notice(
      `\n⚡ [模型切换] ${failed || "默认模型"} 的额度用完了${reset ? `（约 ${Math.ceil(reset / 3_600_000)} 小时后恢复）` : ""}，改用 ${next.label} 继续。\n\n`,
    );
    state.agyModel = next.id;
    state.exitCode = await runAgy({ sessionId: ctx.sessionId, model: state.agyModel, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
  }

  // Retry 0.42: the Antigravity app's model ran out of quota (each has its own; the default heavy model
  // runs out first, Flash still answers): a new session on the runner's other tiers
  if (state.exitCode !== 0 && ctx.isAntigravity && !state.officialAgy && !ctx.isCancelled() && agyQuotaMessage(lastErrors())) {
    for (const tier of appQuotaFallbacks(state.model)) {
      if (ctx.isCancelled()) break;
      const quota = agyQuotaMessage(lastErrors())!;
      const reset = quotaResetMs(quota);
      ctx.notice(
        `\n⚡ [模型切换] ${state.model || "默认模型"} 的额度用完了${reset ? `（约 ${Math.ceil(reset / 3_600_000)} 小时后恢复）` : ""}，改用 ${tier.toUpperCase()} 档位继续。\n\n`,
      );
      state.model = tier;
      state.exitCode = await runAgy({ model: state.model, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
      if (state.exitCode === 0 || !agyQuotaMessage(lastErrors())) break;
    }
  }

  // Retry 0.45: Claude Code's or Codex's model ran out (a limit of the model, not the account's): go on with another
  const limitAgent: LimitAgent | undefined =
    ctx.action !== "agent" ? undefined : ctx.binary.includes("claude") ? "claude" : ctx.binary.includes("codex") ? "codex" : undefined;
  if (limitAgent && !state.model) noteAgentDefault(limitAgent, state.parser?.model);
  for (let switches = 0; limitAgent && switches < 3 && !ctx.isCancelled(); switches++) {
    const choices = limitAgent === "claude" ? CLAUDE_MODELS : await codexModels();
    const current = state.model || state.parser?.model || "";
    const hit =
      limitAgent === "claude"
        ? claudeModelLimit(lastErrors(), current, state.parser instanceof ClaudeStreamParser ? state.parser.rejectedLimit : undefined)
        : codexModelLimit(lastErrors(), current, choices);
    if (!hit) break;
    noteModelLimit(limitAgent, hit.model, hit.message, hit.until);
    ctx.reportModelLimits();
    const next = nextModel(limitAgent, choices, hit.model || current, ctx.effort);
    if (!next) break;
    const hours = hit.until ? Math.ceil((hit.until - Date.now()) / 3_600_000) : 0;
    ctx.notice(
      hit.unsupported
        ? `\n⚡ [模型切换] 这个账号用不了 ${hit.model || current || "默认模型"}，改用 ${next.label} 继续。\n\n`
        : `\n⚡ [模型切换] ${hit.model || current || "默认模型"} 的额度用完了${hours > 0 ? `（约 ${hours} 小时后恢复）` : ""}，改用 ${next.label} 继续。\n\n`,
    );
    state.model = next.id;
    if (limitAgent === "claude") {
      state.parser = new ClaudeStreamParser({ approvals: ctx.permissionMode !== "full" });
      const sessionName = claudeSessionName(ctx.titleText, ctx.userQuestionText, state.prompt);
      state.exitCode = await ctx.run({
        args: claudeArgs({
          sessionId: ctx.sessionId,
          sysAppend: ctx.sysAppend,
          model: state.model,
          settingsJson: ctx.claudeSettings,
          sessionName,
          permissionMode: ctx.permissionMode,
        }),
        parser: state.parser,
        stdinPrompt: state.prompt,
      });
    } else {
      state.parser = new CodexStreamParser();
      state.exitCode = await ctx.run({
        args: codexArgs({
          ...ctx.codex!,
          workDir: ctx.workDir,
          sessionId: ctx.sessionId,
          fork: ctx.forkRequested,
          effort: ctx.effort,
          model: state.model,
          permissionMode: ctx.permissionMode,
          developerInstructionsFile: codexDevFile(),
          images: ctx.imagePaths,
          prompt: state.prompt,
        }),
        parser: state.parser,
      });
    }
  }

  // Retry 0: Antigravity's language server moved.
  if (state.exitCode !== 0 && ctx.isAntigravity && !ctx.isCancelled() && (ctx.out.stderr + ctx.out.stdout).includes("ANTIGRAVITY_LS_ADDRESS is not set")) {
    ctx.notice("\n⚡ [环境自愈] 正在重新检测并绑定本地 Antigravity 运行端口...\n\n");
    const ag = await discoverAntigravityEnv(true);
    if (ag && !ctx.isCancelled()) {
      Object.assign(state.env, ag);
      state.parser = state.agyAcp
        ? new UniversalStreamParser({ sessionFromStdout: false })
        : state.officialAgy
          ? new AgyCliStreamParser()
          : new UniversalStreamParser({ sessionFromStdout: false });
      state.exitCode = await ctx.run({ args: state.args, parser: state.parser });
    }
  }

  // Retry 0.5: Antigravity model capacity unavailable (503 / RESOURCE_EXHAUSTED): fallback model / tier
  if (
    state.exitCode !== 0 &&
    ctx.isAntigravity &&
    !ctx.isCancelled() &&
    /No capacity available|UNAVAILABLE.*503|RESOURCE_EXHAUSTED|code 503/i.test(lastErrors()) &&
    !agyQuotaMessage(lastErrors())
  ) {
    if (state.officialAgy) {
      const errs = lastErrors();
      const models = await listAgyModels(state.agyAcp?.agy ?? state.exe, state.env);
      const failed = state.agyModel || state.parser?.model || models[0]?.id || "";
      if (!state.agyModel && failed) noteDefaultModel(failed);
      const quota = agyQuotaMessage(errs) ?? (/RESOURCE_EXHAUSTED/i.test(errs) && quotaResetMs(errs) ? errs.trim() : undefined);
      if (quota && failed) {
        noteQuotaExhausted(failed, quota);
        ctx.reportModelLimits();
      }
      const next = nextAgyModel(models, failed, ctx.effort);
      if (next) {
        ctx.notice(
          `\n⚡ [模型容灾降级] 检测到当前模型容量不足 (${failed || "默认模型"})，已自动切换至 ${next.label} 无缝重试...\n\n`,
        );
        state.agyModel = next.id;
        state.exitCode = await runAgy({ sessionId: ctx.sessionId, model: state.agyModel, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
      } else if (!models.length && state.agyModel) {
        ctx.notice(
          `\n⚡ [模型容灾降级] 检测到当前模型容量不足 (503 No capacity)，已自动切换至默认模型全新会话无缝重试...\n\n`,
        );
        state.agyModel = "";
        state.exitCode = await runAgy({ model: "", effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
      }
    } else {
      const currentModel = (state.model || "").toLowerCase();
      const fallbackModel = currentModel.includes("pro") ? "flash_lite" : "pro";
      ctx.notice(
        `\n⚡ [模型容灾降级] 检测到当前模型容量不足 (503 No capacity)，已自动切换至 ${fallbackModel.toUpperCase()} 档位全新会话无缝重试...\n\n`,
      );
      state.exitCode = await runAgy({ model: fallbackModel, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
    }
  }

  // Retry 0.6: Google's CLI genuinely doesn't recognize the model ID (catalog WAS loaded, e.g. memento's legacy
  // tier alias or a model retired by Google): fall back to its default. Never downgrade when the failure was a
  // transient cloud model-catalog load outage (handled above by Retry 0.25 with original model preserved).
  if (
    state.exitCode !== 0 &&
    state.officialAgy &&
    state.model &&
    !ctx.isCancelled() &&
    !isAgyModelCatalogUnavailableError(lastErrors()) &&
    /invalid model selection|not recognized as a known model|unknown model id/i.test(lastErrors())
  ) {
    ctx.notice(`\n⚡ [模型自适应] agy 不认识模型 ${state.model}，已改用它的默认模型重试...\n\n`);
    state.agyModel = "";
    state.exitCode = await runAgy({ sessionId: ctx.sessionId, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
  }

  // Retry 1: the ChatGPT app holds the Codex session's writer lock, so fork it instead.
  if (state.exitCode !== 0 && ctx.binary.includes("codex") && ctx.sessionId && !ctx.forkRequested && !ctx.isCancelled() && errScan().includes("already has an active writer")) {
    ctx.notice("\n⚡ [自动重试] 该会话当前正被 ChatGPT 客户端占用锁定，已自动无缝切换为 Fork 分支模式重新执行（完整继承上下文记忆）...\n\n");
    state.parser = new CodexStreamParser();
    state.exitCode = await ctx.run({
      args: codexArgs({
        ...ctx.codex!,
        workDir: ctx.workDir,
        sessionId: ctx.sessionId,
        fork: true,
        effort: ctx.effort,
        model: state.model,
        permissionMode: ctx.permissionMode,
        developerInstructionsFile: codexDevFile(),
        images: ctx.imagePaths,
        prompt: state.prompt,
      }),
      parser: state.parser,
    });
  }

  // Retry 2: the session to resume isn't on this device (common when dispatching across devices): start fresh.
  const sessionNotFoundDetected = isSessionNotFound(errScan());
  if (
    !ctx.isCancelled() &&
    (state.exitCode !== 0 || (!ctx.out.stdout.trim() && !state.parser?.finalText?.trim())) &&
    ctx.action !== "shell" &&
    ctx.sessionId &&
    sessionNotFoundDetected
  ) {
    ctx.notice("\n⚡ [自动自愈] 本地未找到历史会话（跨设备远程调度或会话过期常见），已自动重置为全新会话重新执行...\n\n");
    if (ctx.binary.includes("claude")) {
      state.parser = new ClaudeStreamParser({ approvals: ctx.permissionMode !== "full" });
      const sessionName = claudeSessionName(ctx.titleText, ctx.userQuestionText, state.prompt);
      state.exitCode = await ctx.run({
        args: claudeArgs({
          sysAppend: ctx.sysAppend,
          model: state.model,
          settingsJson: ctx.claudeSettings,
          sessionName,
          permissionMode: ctx.permissionMode,
        }),
        parser: state.parser,
        stdinPrompt: state.prompt,
      });
    } else if (ctx.binary.includes("codex")) {
      state.parser = new CodexStreamParser();
      state.exitCode = await ctx.run({
        args: codexArgs({
          ...ctx.codex!,
          workDir: ctx.workDir,
          effort: ctx.effort,
          model: state.model,
          permissionMode: ctx.permissionMode,
          developerInstructionsFile: codexDevFile(),
          images: ctx.imagePaths,
          prompt: state.prompt,
        }),
        parser: state.parser,
      });
    } else if (ctx.binary.includes("workbuddy") || ctx.binary.includes("codebuddy")) {
      const isNativeCodebuddy = !ctx.wbRunner && state.exe.toLowerCase().includes("codebuddy");
      if (!isNativeCodebuddy) {
        state.parser = new UniversalStreamParser({ sessionFromStdout: false });
        state.exitCode = await ctx.run({
          args: [
            ...(state.model ? ["--model", state.model] : []),
            ...(ctx.effort ? ["--effort", ctx.effort] : []),
            ...(ctx.sysAppend ? ["--append-system-prompt", ctx.sysAppend] : []),
            "-p",
            state.prompt,
          ],
          parser: state.parser,
        });
      } else {
        // Native CodeBuddy runs with -y and has no stdio approval channel: never open approval cards
        state.parser = new ClaudeStreamParser();
        state.exitCode = await ctx.run({
          args: [
            "--output-format",
            "stream-json",
            "-y",
            ...(state.model ? ["--model", state.model] : []),
            ...(ctx.effort ? ["--effort", ctx.effort] : []),
            ...(ctx.sysAppend ? ["--append-system-prompt", ctx.sysAppend] : []),
            "-p",
            state.prompt,
          ],
          parser: state.parser,
        });
      }
    } else if (ctx.isAntigravity) {
      if (state.agyAcp) {
        ctx.resetAgyAcpAppDataDir();
      }
      if ((state.officialAgy || state.agyAcp) && ctx.sessionId && !state.prompt.includes("【前文对话历史") && !state.prompt.includes("【前序会话核心记忆快照")) {
        const desktopCtx = antigravityDesktopTranscriptContext(ctx.sessionId);
        if (desktopCtx) state.prompt = `${desktopCtx}\n【当前用户指令】\n${state.prompt}`;
      }
      state.exitCode = await runAgy({ model: state.agyModel, effort: ctx.effort, timeoutSeconds: ctx.timeoutSeconds, prompt: state.prompt });
    } else {
      state.parser = new UniversalStreamParser();
      state.exitCode = await ctx.run({ args: [...(state.model ? ["--model", state.model] : []), "-p", state.prompt], parser: state.parser });
    }
  }
}

export interface TaskOutcomeInput {
  taskId: string;
  action: string;
  binary: string;
  isAntigravity: boolean;
  officialAgy: boolean;
  isAgyAcp?: boolean;
  agyAcpAppDataDir: AntigravityAppDataDir | undefined;
  isRunnerTask: boolean;
  startedAt: number;
  exitCode: number;
  out: { stdout: string; stderr: string };
  runFrom: number;
  parser: AgentStreamParser | undefined;
  log: (message: string) => void;
  notice: (text: string) => void;
}

export interface TaskOutcome {
  fullOut: string;
  fullErr: string;
  safeErr: string;
  streamErrors: string;
  timedOut: boolean;
  isStillRunning: boolean;
  promptTooLong: boolean;
  loginHint: string | undefined;
  sid: string | undefined;
  sessionFailedFinal: boolean;
  usageLimit: string | undefined;
  effectiveExitCode: number;
}

/** Evaluates final stdout/stderr, session id, quota/login errors, and still-running status after all runs finish. */
export function evaluateTaskOutcome(input: TaskOutcomeInput): TaskOutcome {
  const { taskId, action, binary, isAntigravity, officialAgy, isAgyAcp, agyAcpAppDataDir, isRunnerTask, startedAt, exitCode, out, runFrom, parser, log, notice } =
    input;
  const errScan = `${out.stderr}\n${parser?.errors ?? ""}`;
  const lastErrors = `${out.stderr.slice(runFrom)}\n${parser?.errors ?? ""}`;

  if (exitCode !== 0 && process.platform === "darwin" && /Operation not permitted|Permission denied/.test(out.stderr)) {
    notice("\n💡 [权限提示] 检测到 macOS 磁盘访问受限。请在「系统设置 -> 隐私与安全性 -> 完全磁盘访问权限」中添加并开启 Memento。\n");
  }
  // Only the agent's errors are scanned, not its answer, which may well discuss logins.
  const loginHint = exitCode !== 0 ? agentLoginHint(binary, errScan) : undefined;
  if (loginHint) notice(`\n🔑 [登录失效] ${loginHint}\n`);

  const fullErr = stripRuntimeWarnings(out.stderr).trim();
  // A structured run's answer includes all intermediate thoughts and final conclusions from the parser
  const answer = parser?.finalText?.trim();
  const fullOut = smartTruncateOutput(answer || out.stdout.trim());
  const safeErr = smartTruncateOutput(fullErr, 80_000, 20_000, 60_000);
  const streamErrors = parser?.errors.trim() ?? "";
  const timedOut = exitCode === TIMED_OUT;
  const hasStillRunningTag = out.stdout.includes("STATUS_STILL_RUNNING") || fullErr.includes("STATUS_STILL_RUNNING");
  // Google's agy CLI in legacy print mode (`agy -p`, non-ACP): its conversation's transcript says which
  // background tasks ended because stream-json stdout doesn't reliably report endings (2026-11-19).
  // In ACP mode (`agy_acp.mjs`), the runner tracks live ACP `tool_call_update` + transcript + SQLite Cascade
  // state directly and emits `background` snapshots + `[STATUS_STILL_RUNNING: ...]` if any daemon or open
  // background task actually remains on exit; never override a clean ACP exit with lossy transcript replay
  // (2026-12-21: Antigravity silently cancels TimerCondition timers via ACP without writing a transcript end line).
  const agyOpen = officialAgy && !isAgyAcp && parser?.sessionId
    ? (parser instanceof AgyCliStreamParser ? parser.transcriptOpenIds : undefined)
      ?? agyCliOpenBackgroundTasks(parser.sessionId, startedAt, undefined, agyAcpAppDataDir)
    : undefined;
  const isStillRunning = hasStillRunningTag
    ? true
    : agyOpen
      ? agyOpen.length > 0
      : !timedOut && detectStillRunning(out.stdout, fullErr, parser, exitCode);
  if (agyOpen?.length) log(`Task ${taskId}: Antigravity left background tasks running: ${agyOpen.join(", ")}`);
  const promptTooLong = errScan.includes("Prompt is too long") || fullOut.includes("Prompt is too long");

  // memento's runners report the session on stderr, a "session id: <id>" line per run, the last one being
  // the run that counts. Their stdout is the agent's answer and tool output, never read for it: it may
  // quote any id (2026-11-16: a file's `session_id: ""` became the session and no turn after it resumed).
  const reportedSid = [...fullErr.matchAll(/^session id:\s*(\S+)/gim)]
    .map((m) => cleanSessionId(m[1]))
    .filter((s): s is string => !!s)
    .pop();
  const sid = isRunnerTask
    ? reportedSid
    : (cleanSessionId(/session id:\s*([0-9a-fA-F-]+)/i.exec(fullOut)?.[1]) ??
      reportedSid ??
      cleanSessionId(/thread[_-]id:\s*([0-9a-fA-F-]+)/i.exec(fullOut)?.[1]));

  const sessionFailedFinal = !fullOut && (isSessionNotFound(fullErr) || isSessionNotFound(streamErrors));
  // Out of quota: the run stopped there, whatever background work it had open or however it exited
  const usageLimit =
    action !== "agent"
      ? undefined
      : // The last run's: a model that ran out before another one went on doesn't count
        (usageLimitMessage(lastErrors) ?? (isAntigravity && exitCode !== 0 ? agyQuotaMessage(lastErrors) : undefined));
  const catalogBannerFailed =
    isAntigravity &&
    exitCode === 0 &&
    Boolean(fullOut) &&
    fullOut.length <= 500 &&
    isAgyModelCatalogUnavailableError(fullOut);
  const effectiveExitCode = (sessionFailedFinal || usageLimit || catalogBannerFailed) && exitCode === 0 ? 1 : exitCode;

  return {
    fullOut,
    fullErr,
    safeErr,
    streamErrors,
    timedOut,
    isStillRunning,
    promptTooLong,
    loginHint,
    sid,
    sessionFailedFinal,
    usageLimit,
    effectiveExitCode,
  };
}
