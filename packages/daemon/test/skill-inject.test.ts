import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { applySkillInjection, defaultSkillDirs, isValidSkillName, mementoStamp, type SkillDirTarget } from "../src/skill-inject.js";

const md = (name: string, step: string) => `---\nname: ${name}\ndescription: "deploy it"\n---\n\n# ${name}\n\n1. ${step}\n`;

let tmp: string;
let dirs: Record<string, SkillDirTarget>;
let statePath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "skill_inject_"));
  mkdirSync(join(tmp, ".claude"));
  dirs = {
    claude: { toolHomes: [join(tmp, ".claude")], dir: join(tmp, ".claude", "skills") },
    agents: { toolHomes: [join(tmp, ".codex")], dir: join(tmp, ".agents", "skills") },
  };
  statePath = join(tmp, "state.json");
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (skills: Record<string, unknown>[], targets: string[]) => applySkillInjection({ skills, targets, dirs, statePath });
const skillFile = (dir: string, name: string) => join(tmp, dir, "skills", name, "SKILL.md");

it("names follow the Agent Skills rules", () => {
  expect(isValidSkillName("memento-gitops-deploy")).toBe(true);
  expect(isValidSkillName("Bad Name")).toBe(false);
  expect(isValidSkillName("double--hyphen")).toBe(false);
  expect(isValidSkillName("-leading")).toBe(false);
  expect(isValidSkillName("a".repeat(65))).toBe(false);
});

it("write, update, then remove when unpublished", async () => {
  expect((await run([{ slug: "deploy", version: 1, content: md("deploy", "push main") }], ["claude"]))["claude/deploy"]).toBe("written");
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toContain("push main");
  expect((await run([{ slug: "deploy", version: 1, content: md("deploy", "push main") }], ["claude"]))["claude/deploy"]).toBe("unchanged");
  const upd = await run([{ slug: "deploy", version: 2, content: md("deploy", "push main, then watch fleet") }], ["claude"]);
  expect(upd["claude/deploy"]).toBe("updated");
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toContain("watch fleet");
  expect((await run([], ["claude"]))["claude/deploy"]).toBe("removed");
  expect(existsSync(join(tmp, ".claude", "skills", "deploy"))).toBe(false);
});

it("a same-named skill the user made is never touched", async () => {
  const mine = skillFile(".claude", "deploy");
  mkdirSync(dirname(mine), { recursive: true });
  writeFileSync(mine, "my own skill");
  const out = await run([{ slug: "deploy", version: 1, content: md("deploy", "x") }], ["claude"]);
  expect(out["claude/deploy"]).toMatch(/^skipped/);
  expect(readFileSync(mine, "utf8")).toBe("my own skill");
  await run([], ["claude"]);
  expect(readFileSync(mine, "utf8")).toBe("my own skill");
});

it("a skill edited locally is kept, not overwritten or deleted", async () => {
  await run([{ slug: "deploy", version: 1, content: md("deploy", "a") }], ["claude"]);
  writeFileSync(skillFile(".claude", "deploy"), "edited by hand");
  expect((await run([{ slug: "deploy", version: 2, content: md("deploy", "b") }], ["claude"]))["claude/deploy"]).toBe("kept: edited locally");
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toBe("edited by hand");
  await run([], ["claude"]);
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toBe("edited by hand");
});

it("a folder for a tool that is not installed is skipped", async () => {
  const out = await run([{ slug: "deploy", version: 1, content: md("deploy", "a") }], ["agents"]);
  expect(out.agents).toBe("skipped: tool not installed");
  expect(existsSync(join(tmp, ".agents"))).toBe(false);
});

it("switching a tool off takes its skills back out, other folders stay", async () => {
  mkdirSync(join(tmp, ".codex"));
  const skills = [{ slug: "deploy", version: 1, content: md("deploy", "a") }];
  await run(skills, ["claude", "agents"]);
  expect(existsSync(skillFile(".agents", "deploy"))).toBe(true);
  const out = await run(skills, ["claude"]);
  expect(out["agents/deploy"]).toBe("removed");
  expect(existsSync(skillFile(".claude", "deploy"))).toBe(true);
});

const ID = "d7bc703d-2f35-494e-b8d4-1fe3c99edc02";
const stamped = (name: string, version: number, step: string, id = ID) =>
  `---\nname: ${name}\ndescription: "deploy it"\nmetadata:\n  source: memento\n  memento-id: "${id}"\n  memento-version: ${version}\n---\n\n# ${name}\n\n1. ${step}\n`;
const published = (version: number, step: string) => [{ slug: "deploy", id: ID, version, content: stamped("deploy", version, step) }];
const backups = () => {
  const dir = join(tmp, "backups", "skills");
  return existsSync(dir) ? readdirSync(dir) : [];
};
const state = () => JSON.parse(readFileSync(statePath, "utf8"));

it("reads the memento stamp from a rendered SKILL.md", () => {
  expect(mementoStamp(stamped("deploy", 3, "x"))).toEqual({ id: ID, version: 3 });
  expect(mementoStamp(stamped("deploy", 3, "x").replaceAll("\n", "\r\n"))).toEqual({ id: ID, version: 3 });
  expect(mementoStamp(md("deploy", "x"))).toBeNull();
  expect(mementoStamp("no front matter")).toBeNull();
});

it("an older copy put back over the one we wrote is replaced, not handed over", async () => {
  await run(published(2, "v2 steps"), ["claude"]);
  writeFileSync(skillFile(".claude", "deploy"), stamped("deploy", 1, "v1 steps")); // e.g. restored from a backup
  const out = await run(published(2, "v2 steps"), ["claude"]);
  expect(out["claude/deploy"]).toBe("replaced: older Memento copy v1");
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toContain("v2 steps");
  expect(backups()).toHaveLength(1);
  expect(readFileSync(join(tmp, "backups", "skills", backups()[0]!), "utf8")).toContain("v1 steps");
  expect((await run(published(3, "v3 steps"), ["claude"]))["claude/deploy"]).toBe("updated");
});

it("an untracked older copy of the same Memento skill is taken back", async () => {
  const file = skillFile(".claude", "deploy");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stamped("deploy", 1, "v1 steps")); // left behind with no state record
  const out = await run(published(3, "v3 steps"), ["claude"]);
  expect(out["claude/deploy"]).toBe("replaced: older Memento copy v1");
  expect(readFileSync(file, "utf8")).toContain("v3 steps");
  expect(state().claude.deploy.version).toBe(3);
  expect((await run([], ["claude"]))["claude/deploy"]).toBe("removed");
});

it("a same-version or other skill's Memento copy is left alone", async () => {
  const file = skillFile(".claude", "deploy");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stamped("deploy", 3, "same version"));
  expect((await run(published(3, "v3 steps"), ["claude"]))["claude/deploy"]).toMatch(/^skipped/);
  writeFileSync(file, stamped("deploy", 1, "another skill", "00000000-0000-0000-0000-000000000000"));
  expect((await run(published(3, "v3 steps"), ["claude"]))["claude/deploy"]).toMatch(/^skipped/);
  expect(backups()).toHaveLength(0);
});

it("a copy handed over after a local edit stays the user's when the server moves on", async () => {
  await run(published(1, "v1 steps"), ["claude"]);
  writeFileSync(skillFile(".claude", "deploy"), stamped("deploy", 1, "my tweak"));
  expect((await run(published(1, "v1 steps"), ["claude"]))["claude/deploy"]).toBe("kept: edited locally");
  expect((await run(published(2, "v2 steps"), ["claude"]))["claude/deploy"]).toMatch(/^skipped/);
  expect(readFileSync(skillFile(".claude", "deploy"), "utf8")).toContain("my tweak");
  // Once the user deletes it, the published version is written again.
  rmSync(dirname(skillFile(".claude", "deploy")), { recursive: true });
  expect((await run(published(2, "v2 steps"), ["claude"]))["claude/deploy"]).toBe("written");
  expect(state()._released).toBeUndefined();
});

it("invalid names are refused", async () => {
  const out = await run([{ slug: "../escape", version: 1, content: "x" }], ["claude"]);
  expect(out["claude/../escape"]).toBe("error: invalid skill");
  expect(existsSync(join(tmp, ".claude", "escape", "SKILL.md"))).toBe(false);
});

it("Alma: skills go to ~/.config/alma/skills, next to the user's own, only where Alma is installed", async () => {
  const deploy = { slug: "deploy", version: 1, content: md("deploy", "push main") };
  const almaRun = (skills: Record<string, unknown>[]) => applySkillInjection({ skills, targets: ["alma"], dirs: defaultSkillDirs(tmp), statePath });
  await almaRun([deploy]);
  expect(existsSync(join(tmp, ".config"))).toBe(false);

  const mine = skillFile(join(".config", "alma"), "mine");
  mkdirSync(dirname(mine), { recursive: true });
  writeFileSync(mine, "my own skill");
  const out = await almaRun([deploy, { slug: "mine", version: 1, content: md("mine", "x") }]);
  expect(out["alma/deploy"]).toBe("written");
  expect(out["alma/mine"]).toMatch(/^skipped/);
  expect(readFileSync(skillFile(join(".config", "alma"), "deploy"), "utf8")).toContain("push main");

  expect((await almaRun([]))["alma/deploy"]).toBe("removed");
  expect(readFileSync(mine, "utf8")).toBe("my own skill");
});
