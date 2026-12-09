import { describe, expect, it } from "vitest";

import { extractUserTitleFromText } from "../src/antigravity.js";
import { stripMementoContext, wrapMementoContext } from "../src/memento-context.js";

const MIND = "【心领神会·默契前置激活层 (Mind Resonance)】\n识别场景：工程研发\n\n心领神会行动要求：严格基于上述心智模型与图谱关联展开工作，不反问用户，直达终局。";
const CWD = "【工作目录】本任务的工作目录是 /Users/me/WorkBuddy。读写文件请用这个目录下的绝对路径，执行命令前先 cd 到这个目录。";

describe("Memento's context ahead of a question (WorkBuddy, ACP agents)", () => {
  it("is wrapped so the question can be told apart, and stripped back", () => {
    const sent = wrapMementoContext(`${MIND}\n\n${CWD}`, "做一个 PPT");
    expect(sent.startsWith("<memento_context>\n")).toBe(true);
    expect(stripMementoContext(sent)).toBe("做一个 PPT");
  });

  it("sessions from before the tag: everything up to the last context paragraph goes", () => {
    expect(stripMementoContext(`${MIND}\n\n${CWD}\n\n我是谁`)).toBe("我是谁");
    expect(stripMementoContext("在吗")).toBe("在吗");
  });

  it("session titles come from the question, not the context", () => {
    expect(extractUserTitleFromText(`${MIND}\n\n${CWD}\n\n帮我做个 AI 大模型发展的视频介绍`)).toBe("帮我做个 AI 大模型发展的视频介绍");
    expect(extractUserTitleFromText(wrapMementoContext(MIND, "混元模型怎么样"))).toBe("混元模型怎么样");
  });
});
