// What an agent or Memento itself puts into a session's user messages is not the user's bubble: Codex writes the
// AGENTS.md it loads ("# AGENTS.md instructions"), WorkBuddy gets Memento's context ahead of the question in the same
// message. The user, 2026-12-09: "为什么 codex、workbuddy 等 agent 回答时，会把红框里的内容带出来？"
import { describe, expect, it } from "vitest";

import { parseConversationLine } from "../src/services/conversation-parser";
import { isAgentInjectedMessage, stripMementoContext } from "../src/services/injected-context";
import { stripInjectedContext } from "../src/services/ingest-service";
import { messagesToTurns, normalizeTimeline } from "../src/services/session-timeline";

const AGENTS = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\n<!-- memento:begin v70 -->\n## 关于我（Memento 长期记忆）\n\n### 沟通\n- 始终用中文回复\n<!-- memento:end -->\n</INSTRUCTIONS>";
const AGENTS_OLD = "# AGENTS.md instructions for /Users/me/dev/memento\n\n<INSTRUCTIONS>\n规则\n</INSTRUCTIONS>";
const MIND =
  "【心领神会·默契前置激活层 (Mind Resonance)】\n识别场景：工程研发 ｜ 核心心智模型：直接给结论\n\n【高频顽固红线 · 输出前强制自检】：\n- 日报通俗\n\n知识图谱前置热激活实体网络：\n- 实体「Memento」\n\n心领神会行动要求：严格基于上述心智模型与图谱关联展开工作，不反问用户，直达终局。";
const ENV = "【目标设备就绪环境指纹画像】\n系统平台: darwin (arm64) | 默认 Shell: /bin/zsh\n已就绪工具链: git, node";
const RULES = "【回复约束（每条给用户看的文字都要遵守）】\n- 始终用中文回复\n- 编号统一用 1),2),3)";
const CWD = "【工作目录】本任务的工作目录是 /Users/me/WorkBuddy。读写文件请用这个目录下的绝对路径，执行命令前先 cd 到这个目录。";
const BP = "[架构心智指引] 当前项目根目录有随提交更新的代码蓝图。\n[业务心智指引] 同目录的业务蓝图写着规则。";

describe("agents' injected instructions", () => {
  it("knows Codex's AGENTS.md and environment blocks, not the user's words", () => {
    expect(isAgentInjectedMessage(AGENTS)).toBe(true);
    expect(isAgentInjectedMessage(AGENTS_OLD)).toBe(true);
    expect(isAgentInjectedMessage("<user_instructions>\n规则\n</user_instructions>")).toBe(true);
    expect(isAgentInjectedMessage("<environment_context>\n<cwd>/x</cwd>\n</environment_context>")).toBe(true);
    expect(isAgentInjectedMessage("这个项目是做什么的")).toBe(false);
    expect(isAgentInjectedMessage("帮我看看 AGENTS.md instructions 这段怎么写")).toBe(false);
  });

  it("drops them when parsing a Codex session", () => {
    const line = (text: string) => JSON.stringify({ timestamp: "2026-12-09T08:35:00Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    expect(parseConversationLine(line(AGENTS), "codex")).toBeNull();
    expect(parseConversationLine(line("这个项目是做什么的"), "codex")?.content).toBe("这个项目是做什么的");
  });
});

describe("Memento's context ahead of a question", () => {
  it("keeps only the question after every kind of context block (sessions before the tag)", () => {
    expect(stripMementoContext([MIND, ENV, RULES, BP, CWD, "在吗"].join("\n\n"))).toBe("在吗");
    expect(stripMementoContext([MIND, "你是谁"].join("\n\n"))).toBe("你是谁");
    expect(stripMementoContext([ENV, RULES, "做一个 RSI 最新进展的 PPT\n\n要 10 页"].join("\n\n"))).toBe("做一个 RSI 最新进展的 PPT\n\n要 10 页");
    expect(stripMementoContext([MIND, ENV].join("\n\n"))).toBe("");
  });

  it("removes the tagged block (1.0.197 on)", () => {
    expect(stripMementoContext(`<memento_context>\n${MIND}\n\n${CWD}\n</memento_context>\n\n你是什么模型`)).toBe("你是什么模型");
  });

  it("leaves the user's own text alone", () => {
    for (const t of ["在吗", "【重要】先看日志", "请按【回复约束】改一下这段话", "- 列表\n\n第二段"]) expect(stripMementoContext(t)).toBe(t);
    expect(stripInjectedContext([MIND, "在吗"].join("\n\n"))).toBe("在吗");
  });

  it("WorkBuddy messages are stored without it", () => {
    const msg = parseConversationLine(JSON.stringify({ type: "message", role: "user", timestamp: "2026-12-09T08:00:00Z", content: [{ type: "input_text", text: [MIND, CWD, "我是谁"].join("\n\n") }] }), "workbuddy");
    expect(msg?.content).toBe("我是谁");
  });
});

describe("conversations synced from a session", () => {
  const row = (lineNumber: number, role: string, content: string) => ({ lineNumber, role, messageType: "message", content, metadata: {}, timestamp: `2026-12-09T08:0${lineNumber}:00Z` });

  it("a session's messages become turns without the injected ones", () => {
    const turns = messagesToTurns(
      [row(1, "user", AGENTS), row(2, "user", "这个项目是做什么的"), row(3, "assistant", "是一个部署仓库"), row(4, "user", [MIND, CWD, "在吗"].join("\n\n")), row(5, "assistant", "在")] as never,
      "codex",
    );
    expect(turns.filter((t) => t.role === "user").map((t) => t.content)).toEqual(["这个项目是做什么的", "在吗"]);
  });

  it("conversations that already have them are cleaned on the next sync", () => {
    const stored = [
      { role: "user", content: "这个项目是做什么的", created_at: "2026-12-09T08:35:43Z" },
      { role: "assistant", content: "是一个部署仓库", created_at: "2026-12-09T08:36:10Z" },
      { role: "user", content: AGENTS, created_at: "2026-12-09T08:36:20Z", line_number: 3 },
      { role: "user", content: [MIND, ENV, "你是谁"].join("\n\n"), created_at: "2026-12-09T08:40:00Z", line_number: 9 },
      { role: "assistant", content: "我是 WorkBuddy", created_at: "2026-12-09T08:40:30Z" },
    ];
    const { turns, changed } = normalizeTimeline(stored as never);
    expect(changed).toBe(true);
    expect(turns.map((t) => [t.role, t.content])).toEqual([
      ["user", "这个项目是做什么的"],
      ["assistant", "是一个部署仓库"],
      ["user", "你是谁"],
      ["assistant", "我是 WorkBuddy"],
    ]);
    expect(normalizeTimeline(turns as never).changed).toBe(false);
  });
});
