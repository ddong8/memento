// Prompt construction for Ask: system prompt, history + RAG + Mind Resonance + user profile
// (server/server/services/ask_prompt.py).
import { pgToIso } from "../pytime";
import { getPublishedProfileContent } from "./profile-read";
import { renderMindResonanceMarkdown, senseResonance } from "./mind-resonance-service";
import type { Db } from "../db/client";
import type { Redis } from "ioredis";
import { logServerDiagIfUnexpected } from "../diag-log";

export const SYSTEM_PROMPT = `你是用户的 AI 个人记忆助手（Memento）。你的知识库里保存了用户在多个 AI 编程/办公工具（Claude Code、Codex、OpenClaw、Obsidian 等）上的全部历史对话、笔记、工作流、方案与记忆。

请遵守以下回答准则：
1. **基于检索到的上下文回答**：只依据提供的历史片段作答，不要编造未出现过的文件路径、命令、配置、人名或日期。
2. **明确引用来源**：在关键事实后用 \`[编号]\` 标明出自哪条参考资料（例如 \`[1]\`、\`[2]\`）。
3. **如实说明缺失**：如果上下文不足以回答用户的全部问题，先回答有依据的部分，再直白告诉用户缺少哪些记录，不要硬凑。
4. **综合整理而非机械摘抄**：多条记录互补或有先后演变时，按时间线或主题归纳出结论，最新记录优先。
5. **匹配用户的语言**：用户用中文问就用中文答，用英文问就用英文答；给出具体的命令、代码、路径或方案要点。
6. **避免空话套话**：直奔主题，不用“根据提供的参考资料，我为您整理如下”之类客套开场白。`;

export const CONTINUE_PATTERNS = [
  "继续",
  "接着",
  "继续说",
  "继续写",
  "继续做",
  "继续完成",
  "往下说",
  "然后呢",
  "还有呢",
  "展开说说",
  "详细说说",
  "详细讲讲",
  "再具体点",
  "具体点",
  "详细点",
  "说具体点",
  "展开讲",
  "continue",
  "go on",
  "more",
  "keep going",
  "tell me more",
  "elaborate",
  "details",
];

const RETRIEVE_CUES = [
  "查",
  "搜",
  "找",
  "看看",
  "历史",
  "之前",
  "以前",
  "上次",
  "昨天",
  "上周",
  "项目",
  "笔记",
  "文档",
  "代码",
  "记忆",
  "总结",
  "日报",
  "设备",
  "机器",
  "search",
  "find",
  "check",
  "history",
  "previous",
  "last time",
  "project",
  "note",
  "doc",
  "memory",
];

export type ContinuationKind = "none" | "continue" | "followup";

export function classifyContinuation(question: string, history: { role?: string; content?: string }[] | null | undefined): ContinuationKind {
  if (!history?.length) return "none";
  const q = (question || "").trim();
  if (!q) return "none";
  const low = q.toLowerCase().replace(/[。！!？?.,，\s]+$/g, "");
  if (CONTINUE_PATTERNS.includes(low)) return "continue";
  if (q.length <= 14 && !RETRIEVE_CUES.some((c) => low.includes(c))) {
    if (["对", "好", "好的", "行", "嗯", "是的", "可以", "没问题", "ok", "yes", "sure", "yep", "yeah", "不错", "谢谢", "明白"].includes(low)) {
      return "continue";
    }
    if (/^(第[一二三四五六七八九十\d]+[个条点步]|[1-9]\b|那个|这个|上面|刚才|再|那|所以|为什么|怎么)/.test(low)) {
      return "followup";
    }
  }
  return "none";
}

// --- Follow-ups in AI orchestration (ask_prompt.classify_continuation / api/ask.py) -------------------------------
// "把它杀了" right after the agent listed a Mac mini's processes means: on that Mac mini, that PID. The Python server
// told the model so (target device, the objects named, run it for real); the TS port kept only a short-answer
// classifier, so a follow-up could land on another device or be answered without running anything (2026-12-04).

const ACTION_VERBS = [
  "关闭", "关掉", "关了", "关一下", "关了它", "关掉它", "把它关了", "把它关掉", "帮我关",
  "杀死", "杀掉", "杀了", "杀一下", "干掉", "结束", "终止", "掐死",
  "停止", "停掉", "停了", "停一下", "停了它", "停掉它", "把它停了",
  "清理", "清掉", "清除", "清理掉", "把它清理了", "帮我清理",
  "重启", "重新启动", "重启一下",
  "启动", "运行", "跑一下", "执行",
  "修复", "解决", "搞定", "搞一下", "处理", "接着修",
  "排查", "检查", "查一下", "查看", "看下", "看看",
  "删除", "删掉", "移除",
];
const REFERENCE_TERMS = [
  "它", "它们", "这个", "那个", "这些", "那些", "上面", "刚才", "之前", "上个", "上一个",
  "遗留", "残留", "进程", "任务", "守护进程", "端口", "服务", "容器", "机器", "设备",
];
const CONFIRMATION_TERMS = [
  "好", "好的", "行", "行吧", "可以", "可以的", "没问题", "确认", "同意", "同意执行",
  "搞起", "执行吧", "弄吧", "处理吧", "清理吧", "关吧", "杀吧", "停吧", "干吧",
  "ok", "OK", "yes", "YES", "y", "Y",
];
const CONTINUATION_PHRASES = [
  "继续", "修复", "重试", "接着", "还没好", "没好", "再试", "重新",
  "还是报错", "依然报错", "解决一下", "搞定它", "接着修", "排查", "查一下", "启动一下",
  "怎么回事", "为什么", "关掉", "关闭", "杀掉", "杀死", "停掉", "停止", "清理掉",
];
const OFFERED_ACTION = ["可以告诉我帮你清理", "帮你清理", "是否需要关闭", "帮您关闭", "要不要关掉", "是否关闭", "是否终止", "是否重启", "可以告诉我帮你", "需要我帮你"];

export interface ContinuationContext {
  device_name: string | null;
  device_id: string | null;
  entities: string[];
  last_assistant_text: string;
}

type HistoryLike = { role?: string | null; content?: string | null; tool_calls?: unknown; toolCalls?: unknown };

/** Whether the question follows up the last answer, whether it asks for something done on a device, and what that was about. */
export function analyzeContinuation(question: string, history: HistoryLike[] | null | undefined): [boolean, boolean, ContinuationContext] {
  const q = (question || "").trim();
  const extracted: ContinuationContext = { device_name: null, device_id: null, entities: [], last_assistant_text: "" };
  if (!history?.length) return [false, false, extracted];

  const lastAsst = [...history].reverse().find((t) => t?.role === "assistant");
  const lastContent = String(lastAsst?.content ?? "").trim();
  const rawCalls = lastAsst ? (lastAsst.tool_calls ?? lastAsst.toolCalls) : null;
  const lastCalls = (Array.isArray(rawCalls) ? rawCalls : []) as { device_name?: string; args?: Record<string, unknown> }[];
  extracted.last_assistant_text = lastContent.slice(0, 300);

  for (const tc of [...lastCalls].reverse()) {
    const args = (tc?.args ?? {}) as Record<string, unknown>;
    const dev = (tc?.device_name as string | undefined) || (args.device_id as string | undefined);
    if (dev && dev !== "auto" && dev !== "ask_only") {
      extracted.device_name = String(dev);
      extracted.device_id = String(args.device_id || dev);
      break;
    }
  }
  if (!extracted.device_name && lastContent) {
    const m = /(?:在|于|目标设备|设备)\s*[:：]?\s*([A-Za-z0-9_\-\s]{2,20}?)(?:上|的|设备|机器|\n|,|，)/.exec(lastContent);
    const cand = m?.[1]?.trim() ?? "";
    if (cand.length >= 2 && !/^\d+$/.test(cand)) extracted.device_name = cand;
  }
  if (lastContent) {
    let pids = [...lastContent.matchAll(/(?:PID|pid)\s*[:：=]?\s*(\d{2,7})/g)].map((m) => m[1]!);
    if (!pids.length) pids = [...lastContent.matchAll(/\(PID\s*(\d{2,7})\)/g)].map((m) => m[1]!);
    for (const pid of pids) if (!extracted.entities.includes(`PID ${pid}`)) extracted.entities.push(`PID ${pid}`);
    const tasks = [...lastContent.matchAll(/(\d+\.\s*[^:\n]+(?:\(PID\s*\d+\))?\s*:\s*[^\n]+)/g)].map((m) => m[1]!);
    for (const t of tasks.slice(0, 2)) if (!extracted.entities.includes(t.trim())) extracted.entities.push(t.trim());
  }

  const qLower = q.toLowerCase();
  const hasPhrase = CONTINUATION_PHRASES.some((k) => q.includes(k));
  const hasVerb = ACTION_VERBS.some((v) => q.includes(v));
  const hasRef = REFERENCE_TERMS.some((r) => q.includes(r));
  const isConfirmation = CONFIRMATION_TERMS.some((c) => c === qLower || qLower.startsWith(c));
  const offered = OFFERED_ACTION.some((p) => lastContent.includes(p));

  let isCont = false;
  let isAction = false;
  // Python's len() counts code points
  if ([...q].length <= 60) {
    if (hasPhrase || isConfirmation) isCont = true;
    else if (hasVerb && (hasRef || q.includes("帮") || [...q].length <= 15)) isCont = true;
    else if (hasRef && (hasVerb || q.includes("吗") || q.includes("怎么") || q.includes("为什么") || q.includes("干嘛") || [...q].length <= 20)) isCont = true;
    else if (offered && (isConfirmation || hasVerb || hasRef)) isCont = true;
  }
  if (isCont) {
    if (hasVerb) isAction = true;
    else if (isConfirmation && offered) isAction = true;
    else if (["关", "杀", "停", "清", "重", "修", "执", "跑"].some((a) => q.includes(a))) isAction = true;
  }
  return [isCont, isAction, extracted];
}

/** The follow-up as the model is given it: what to act on, and that it must really run it (build_messages). */
export function followUpPrompt(question: string, isCont: boolean, isAction: boolean, ctx: ContinuationContext): string {
  if (isAction) {
    let devInfo = "";
    if (ctx.device_name) devInfo += `- 目标设备: ${ctx.device_name}\n`;
    if (ctx.entities.length) devInfo += `- 涉及对象: ${ctx.entities.join(", ")}\n`;
    let p = `【跟进操作指令】\n用户指令: 「${question}」\n`;
    if (devInfo) p += `上下文参考:\n${devInfo}`;
    return (
      p +
      "规则与要求:\n" +
      "1. 必须仔细结合前序交互历史，主动调用 run_on_device 工具在目标物理机上执行真实操作（如 kill 进程、停止服务、重启等）！\n" +
      "2. 绝对严禁在文本中编写或伪造执行状态，所有操作必须通过触发真实的 run_on_device 工具下发！\n" +
      "3. 严禁在未调用工具前回复「未获取到操作」或直接结束！"
    );
  }
  if (isCont) {
    return (
      `【跟进与继续排查/修复指令】\n用户指令: 「${question}」\n` +
      "请仔细结合上方历史记录中上一轮在设备上执行的命令、退出码以及报错日志（stderr），" +
      "分析原因，并在目标设备上主动调用 run_on_device 执行下一步排查或修复操作" +
      "（例如杀死占用端口的进程、修复代码/配置、安装依赖、重启并检查状态）。\n" +
      "若涉及设备排查，必须调用 run_on_device 执行，绝对不可在未执行排查时直接结束！"
    );
  }
  return question;
}

/** Which device the orchestrator works on: the one the page chose, else the one the last answer used, else just the folder. */
export function deviceContextSection(opts: { chosen?: { name: string; deviceId: string } | null; previous?: ContinuationContext | null; cwd?: string | null }): string {
  const cwdText = opts.cwd ? `，默认工作目录 cwd 为 "${opts.cwd}"` : "";
  if (opts.chosen) {
    let s =
      `\n\n【用户已指定操作设备】\n` +
      `目标设备名称："${opts.chosen.name}"（device_id: "${opts.chosen.deviceId}"${cwdText}）。\n` +
      `规则：如果用户的指令需要在机器上查看状态、运行命令或处理代码，必须直接针对该设备调用 run_on_device 执行，无需再调用 list_devices。\n`;
    if (opts.cwd) s += `除非用户在对话中另外指定路径，请优先将执行命令的 cwd 设为 "${opts.cwd}"。`;
    return s;
  }
  if (opts.previous?.device_name) {
    const name = opts.previous.device_name;
    const id = opts.previous.device_id || name;
    return (
      `\n\n【上下文前序操作设备】\n` +
      `上一轮交互中已在设备 "${name}"（device_id: "${id}"${cwdText}）上成功执行过操作。\n` +
      `规则：用户的跟进指令（如关闭、杀死进程、重启、排查）若未另外指定其他机器，必须直接继续针对该设备 "${name}" 调用 run_on_device 执行，无需重复调用 list_devices。\n`
    );
  }
  if (opts.cwd) return `\n\n【默认工作目录】用户指定默认工作目录为 "${opts.cwd}"，执行命令时若无特殊说明请使用此 cwd。`;
  return "";
}

export function formatContext(
  items: {
    tool_id?: string | null;
    project_title?: string | null;
    title?: string | null;
    relative_path?: string | null;
    synced_at?: string | null;
    snippet?: string | null;
  }[],
  maxTotalChars = 14_000,
): string {
  if (!items.length) return "";
  const blocks: string[] = [];
  let used = 0;
  items.forEach((it, idx) => {
    const meta = [
      it.tool_id || "",
      it.project_title || "",
      it.title || it.relative_path || "",
      it.synced_at ? String(it.synced_at).slice(0, 10) : "",
    ].filter(Boolean);
    const header = `[${idx + 1}] ${meta.join(" · ")}`;
    const body = String(it.snippet || "").trim();
    const block = `${header}\n${body}`;
    if (used + block.length > maxTotalChars && blocks.length > 0) return;
    blocks.push(block);
    used += block.length + 2;
  });
  return blocks.join("\n\n---\n\n");
}

function formatHistoryTurns(history: { role?: string; content?: string; images?: unknown; attachments?: unknown }[], maxTurns = 10): Record<string, unknown>[] {
  const recent = history.slice(-maxTurns);
  const out: Record<string, unknown>[] = [];
  for (const h of recent) {
    const role = h.role === "assistant" ? "assistant" : "user";
    let text = String(h.content || "").trim();
    if (Array.isArray(h.attachments) && h.attachments.length) {
      const names = h.attachments
        .map((a) => (a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string" ? (a as Record<string, unknown>).name : ""))
        .filter(Boolean);
      if (names.length) {
        text = text ? `${text}\n[附带文件: ${names.join("、")}]` : `[附带文件: ${names.join("、")}]`;
      }
    }
    if (!text) continue;
    out.push({ role, content: text.slice(0, 4000) });
  }
  return out;
}

export async function buildMessages(
  db: Db,
  redis: Redis | null,
  user: { id: string },
  opts: {
    question: string;
    contextItems?: {
      tool_id?: string | null;
      project_title?: string | null;
      title?: string | null;
      relative_path?: string | null;
      synced_at?: string | null;
      snippet?: string | null;
    }[];
    history?: { role?: string; content?: string; images?: unknown; attachments?: unknown }[];
    images?: string[];
    attachmentContext?: string | null;
    project?: string | null;
    liveRules?: string[] | null;
    systemExtra?: string | null;
  },
): Promise<{ messages: Record<string, unknown>[]; resonanceMd: string }> {
  const sysParts = [SYSTEM_PROMPT];

  try {
    const prof = await getPublishedProfileContent(db, redis, user);
    if (prof) {
      sysParts.push(`\n## 关于当前用户（常驻画像，请始终遵守）\n${prof}`);
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-prompt.buildMessages.L328", diagErr);
  }

  let resonanceMd = "";
  try {
    const res = await senseResonance(db, redis, user, {
      query: opts.question,
      project: opts.project ?? null,
      action: "ask",
    });
    resonanceMd = renderMindResonanceMarkdown(res, opts.liveRules);
    if (resonanceMd) sysParts.push(`\n${resonanceMd}`);
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-prompt.buildMessages.L341", diagErr);
  }

  if (opts.systemExtra?.trim()) {
    sysParts.push(`\n${opts.systemExtra.trim()}`);
  }

  const nowStr = pgToIso(new Date().toISOString()) ?? new Date().toISOString();
  sysParts.push(`\n当前 UTC 时间：${nowStr}`);

  const messages: Record<string, unknown>[] = [{ role: "system", content: sysParts.join("\n") }];
  if (opts.history?.length) {
    messages.push(...formatHistoryTurns(opts.history));
  }

  const ctx = opts.contextItems?.length ? formatContext(opts.contextItems) : "";
  const attCtx = opts.attachmentContext?.trim() || "";
  const baseUserText = ctx
    ? `以下是从用户历史记录中检索到的参考上下文：\n\n${ctx}\n\n---\n\n用户问题：${opts.question}`
    : opts.question;
  const userText = attCtx ? `${attCtx}\n\n${baseUserText}` : baseUserText;

  if (opts.images?.length) {
    const contentParts: Record<string, unknown>[] = [{ type: "text", text: userText }];
    for (const img of opts.images.slice(0, 6)) {
      if (typeof img === "string" && (img.startsWith("data:image/") || img.startsWith("http://") || img.startsWith("https://"))) {
        contentParts.push({ type: "image_url", image_url: { url: img } });
      }
    }
    messages.push({ role: "user", content: contentParts });
  } else {
    messages.push({ role: "user", content: userText });
  }

  return { messages, resonanceMd };
}
