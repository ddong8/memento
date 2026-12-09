// Issue #30: stale facts kept in the profile, skills merged under their first title and project, one-off task
// instructions turned into standing rules.
import { describe, expect, it } from "vitest";

import { AUTO_ACCEPT_MIN_SPAN_MS, shouldAutoAccept } from "../src/services/correction-service";
import { profileAfterSupersede } from "../src/services/memory-lifecycle";
import { pendingUpdateFields } from "../src/services/skills";

const mem = (content: string, source: string) => ({ content, source }) as never;

describe("superseded memories in the profile", () => {
  const profile = "## 关于我\n\n### 铁律\n- 那台机器是 4C24G\n- 回复用中文\n";

  it("a line the user wrote over replaces the old one in the published profile", () => {
    const out = profileAfterSupersede(profile, [[mem("那台机器是 2C12G", "manual"), mem("那台机器是 4C24G", "correction")]], false);
    expect(out).toContain("- 那台机器是 2C12G");
    expect(out).not.toContain("4C24G");
  });

  it("an automatic summary takes the old line out of the published profile and goes into the draft", () => {
    const pair: [never, never] = [mem("实测已是 2C12G", "dreaming"), mem("那台机器是 4C24G", "correction")];
    const published = profileAfterSupersede(profile, [pair], false);
    expect(published).not.toContain("4C24G");
    expect(published).not.toContain("实测已是 2C12G");
    expect(published).toContain("- 回复用中文");
    expect(profileAfterSupersede(profile, [pair], true)).toContain("- 实测已是 2C12G");
  });
});

describe("merging a skill's pending update", () => {
  const sk = { title: "ARM64 全新重装", description: "旧描述", body: "旧正文", project: "vps", pendingUpdate: null as unknown };

  it("carries the new title and project with the new text", () => {
    const next = pendingUpdateFields({ ...sk, pendingUpdate: { title: "ARM64 原地升级", project: "oci-arm", description: "新描述", body: "新正文步骤", reason: "流程换了" } });
    expect(next).toEqual({ title: "ARM64 原地升级", project: "oci-arm", description: "新描述", body: "新正文步骤" });
  });

  it("keeps the current title and project for updates stored before they were carried", () => {
    expect(pendingUpdateFields({ ...sk, pendingUpdate: { description: "新描述", body: "新正文" } })).toEqual({ title: "ARM64 全新重装", project: "vps", description: "新描述", body: "新正文" });
    expect(pendingUpdateFields({ ...sk, pendingUpdate: null })).toBeNull();
  });
});

describe("corrections taken as rules on their own", () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h)).toISOString();

  it("said once, even with a strong word, waits for the user", () => {
    expect(shouldAutoAccept({ statement: "必须给机器加 reality 支持", times: 1, firstAt: at(1), lastAt: at(1) })).toBe(false);
  });

  it("said twice in the same session doesn't count as repeated", () => {
    expect(shouldAutoAccept({ statement: "回复用中文", times: 3, firstAt: at(1), lastAt: at(2) })).toBe(false);
  });

  it("said again in another session (6 hours apart or more) is a standing rule", () => {
    expect(AUTO_ACCEPT_MIN_SPAN_MS).toBe(6 * 3600_000);
    expect(shouldAutoAccept({ statement: "回复用中文", times: 2, firstAt: at(1), lastAt: at(8) })).toBe(true);
    expect(shouldAutoAccept({ statement: "好", times: 5, firstAt: at(1), lastAt: at(20) })).toBe(false);
  });
});
