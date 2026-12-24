import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildDeepLinkActionConfirmPrompt,
  createDeepLinkDeduper,
  DEEPLINK_DEDUPE_TTL_MS,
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

  it("safely decodes conversationId once without double-decoding, deduplicates +native-intent/Linking within 1.5s, and buffers cold-start actions in index.tsx", () => {
    // 1) Decodes encoded conversationId exactly once (avoiding double-encoding on fetch cancel URL)
    const encoded = parseDeepLinkAction("memento://ask?action=cancel&conversationId=conv%2F123%3Aabc");
    expect(encoded?.action).toBe("cancel");
    expect(encoded?.conversationId).toBe("conv/123:abc");

    // Already double-encoded input is decoded only once (not recursively)
    const doubleEncoded = parseDeepLinkAction("memento://ask?action=cancel&conversationId=conv%252F123");
    expect(doubleEncoded?.conversationId).toBe("conv%2F123");

    // Malformed percent encoding never throws
    const malformed = parseDeepLinkAction("memento://ask?action=cancel&conversationId=bad%ZZid");
    expect(malformed?.conversationId).toBe("bad%ZZid");

    // 2) Deduplicates normalized +native-intent path and raw Linking URL within 1.5s TTL
    expect(DEEPLINK_DEDUPE_TTL_MS).toBe(1_500);
    let clock = 10_000;
    const deduper = createDeepLinkDeduper(DEEPLINK_DEDUPE_TTL_MS, () => clock);
    expect(deduper.isDuplicate("/ask?action=cancel&conversationId=c1")).toBe(false);
    clock += 120;
    expect(deduper.isDuplicate("memento://ask?action=cancel&conversationId=c1")).toBe(true);
    clock += DEEPLINK_DEDUPE_TTL_MS;
    // After TTL expires, an intentional second tap is allowed through
    expect(deduper.isDuplicate("memento://ask?action=cancel&conversationId=c1")).toBe(false);

    // 3) index.tsx buffers cold-start actions in pendingActionRef until ready && token hydrate
    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(indexSrc).toContain("pendingActionRef");
    expect(indexSrc).toContain("createDeepLinkDeduper()");
    expect(indexSrc).toContain("deepLinkDeduperRef.current.isDuplicate");
    expect(indexSrc).toContain("if (!readyRef.current || !tokenRef.current)");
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
