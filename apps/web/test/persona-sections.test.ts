// The resident profile page's content helpers (lib/persona/sections.ts, split out of the page).
import { describe, expect, it } from "vitest";

import { assembleMarkdown, getRulePriority, lineDiff, parsePersonaSections } from "../src/lib/persona/sections";

const profile = `## 关于我（Memento 长期记忆）

### 沟通
- 始终用中文回复
- 直接给结论

### 铁律
- 修改数据前先备份原表数据
`;

describe("persona sections", () => {
  it("splits the profile by ### headings into typed sections", () => {
    const secs = parsePersonaSections(profile);
    expect(secs.map((s) => [s.title, s.dimension, s.items.length])).toEqual([
      ["沟通", "communication", 2],
      ["铁律", "brain", 1],
    ]);
    expect(parsePersonaSections(undefined)).toEqual([]);
    expect(parsePersonaSections("- 没有标题的条目")[0]?.title).toBe("核心准则");
  });

  it("assembles the sections back with the profile's header", () => {
    const secs = parsePersonaSections(profile);
    const md = assembleMarkdown(secs, profile);
    expect(md.startsWith("## 关于我（Memento 长期记忆）\n\n### 沟通\n- 始终用中文回复")).toBe(true);
    expect(parsePersonaSections(md)).toEqual(secs);
    expect(assembleMarkdown(secs).startsWith("### 沟通")).toBe(true);
  });

  it("diffs a draft's bullet lines against the published profile", () => {
    const draft = profile.replace("- 直接给结论\n", "- 先说结论再给依据\n");
    expect(lineDiff(draft, profile)).toEqual({ added: ["- 先说结论再给依据"], removed: ["- 直接给结论"] });
  });

  it("rates red lines P0 and engineering rules P1", () => {
    expect(getRulePriority("修改数据前先备份", "communication")).toBe("P0");
    expect(getRulePriority("随便一条", "brain")).toBe("P0");
    expect(getRulePriority("重视性能与并发", "execution")).toBe("P1");
    expect(getRulePriority("界面美观大气", "execution")).toBe("P2");
  });
});
