import { describe, expect, it } from "vitest";

import {
  buildDeepLinkActionConfirmPrompt,
  emitDeepLinkTarget,
  normalizeDeepLinkTarget,
  parseDeepLinkAction,
  requiresDeepLinkActionConfirmation,
  subscribeDeepLinkTarget,
} from "../src/lib/deeplink";
import { createNotifyDedupe } from "../src/lib/notify-dedupe";

describe("deep links", () => {
  it("custom schemes, wrapped targets and bare paths become a web path", () => {
    expect(normalizeDeepLinkTarget("memento://ask?id=abc&scroll=bottom")).toBe("/ask?id=abc&scroll=bottom");
    expect(normalizeDeepLinkTarget("com.ihasy.memento://tasks")).toBe("/tasks");
    expect(normalizeDeepLinkTarget("memento:///?target=%2Fask%3Fid%3Dabc")).toBe("/ask?id=abc");
    expect(normalizeDeepLinkTarget("ask?id=1")).toBe("/ask?id=1");
    expect(normalizeDeepLinkTarget("https://mem.ihasy.com/ask")).toBe("https://mem.ihasy.com/ask");
  });

  it("the app's own root and not-found screens lead nowhere", () => {
    for (const v of [null, "", "  ", "memento://", "/", "/index", "/+not-found"]) expect(normalizeDeepLinkTarget(v)).toBeNull();
  });

  it("an island action names the conversation and requires explicit confirmation for destructive cancel actions", () => {
    const cancelAction = parseDeepLinkAction("memento://ask?action=Cancel&conversationId=c1");
    expect(cancelAction).toEqual({
      action: "cancel",
      conversationId: "c1",
      targetPath: "/ask?action=Cancel&conversationId=c1",
    });
    expect(requiresDeepLinkActionConfirmation(cancelAction)).toBe(true);
    const prompt = buildDeepLinkActionConfirmPrompt(cancelAction!);
    expect(prompt.title).toContain("停止");
    expect(prompt.confirmText).toBe("停止任务");
    expect(prompt.cancelText).toBe("继续运行");

    // Plain navigation without write action does not require confirmation
    const viewAction = parseDeepLinkAction("memento://ask?id=c1");
    expect(requiresDeepLinkActionConfirmation(viewAction)).toBe(false);
    expect(requiresDeepLinkActionConfirmation(null)).toBe(false);
    expect(parseDeepLinkAction("memento://ask")).toBeNull();
  });

  it("a link that arrives before the web view listens is kept for it; login links are ignored", () => {
    expect(emitDeepLinkTarget("memento://login")).toBeNull();
    expect(emitDeepLinkTarget("memento://ask?id=late")).toBe("/ask?id=late");
    const got: string[] = [];
    const off = subscribeDeepLinkTarget((p) => got.push(p));
    emitDeepLinkTarget("memento://tasks");
    off();
    emitDeepLinkTarget("memento://daily");
    expect(got).toEqual(["/ask?id=late", "/tasks"]);
  });
});

describe("notification dedupe", () => {
  it("drops a repeat by id or by title + body within the window", () => {
    let t = 0;
    const d = createNotifyDedupe(60_000, () => t);
    d.markAsNotified("任务完成", "部署好了", "n1");
    expect(d.isRecentlyNotified("别的标题", "别的内容", "n1")).toBe(true);
    expect(d.isRecentlyNotified(" 任务完成 ", "部署好了 ")).toBe(true);
    expect(d.isRecentlyNotified("任务完成", "另一件事")).toBe(false);
    t = 60_000;
    expect(d.isRecentlyNotified("任务完成", "部署好了", "n1")).toBe(false);
  });
});
