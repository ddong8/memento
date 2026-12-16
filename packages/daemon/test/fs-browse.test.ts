import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDirectory, listDirectories, validateDirectoryName } from "../src/fs-browse.js";
import type { ManagedPolicy } from "../src/managed-policy.js";
import { looksLikeForeignOsPath, resolveWorkingDirStrict } from "../src/task-adapters.js";

describe("fs-browse & strict working directory resolution", () => {
  let root: string;
  let fakeHome: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "memento-fs-browse-"));
    fakeHome = join(root, "home");
    mkdirSync(join(fakeHome, "dev", "memento", ".git"), { recursive: true });
    mkdirSync(join(fakeHome, "dev", "notes"), { recursive: true });
    mkdirSync(join(fakeHome, "dev", ".hidden"), { recursive: true });
    writeFileSync(join(fakeHome, "dev", "readme.txt"), "hello", "utf8");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("validates single directory names and rejects traversal or invalid characters", () => {
    expect(validateDirectoryName("my-new-project")).toEqual({ ok: true, name: "my-new-project" });
    expect(validateDirectoryName("  新项目_123  ")).toEqual({ ok: true, name: "新项目_123" });
    expect(validateDirectoryName("")).toMatchObject({ ok: false });
    expect(validateDirectoryName(".")).toMatchObject({ ok: false });
    expect(validateDirectoryName("..")).toMatchObject({ ok: false });
    expect(validateDirectoryName("a/b")).toMatchObject({ ok: false });
    expect(validateDirectoryName("a\\b")).toMatchObject({ ok: false });
    expect(validateDirectoryName("bad:name")).toMatchObject({ ok: false });
    expect(validateDirectoryName("trailing.")).toMatchObject({ ok: false });
  });

  it("lists subdirectories with git badges, respects showHidden, and creates new folders", async () => {
    const policy: ManagedPolicy = { remoteTasks: "all", allowedRoots: [] };
    const listed = await listDirectories(join(fakeHome, "dev"), { home: fakeHome, policy });
    expect(listed.ok).toBe(true);
    expect(listed.entries?.map((e) => e.name)).toEqual(["memento", "notes"]);
    expect(listed.entries?.find((e) => e.name === "memento")?.has_git).toBe(true);
    expect(listed.entries?.find((e) => e.name === "notes")?.has_git).toBeUndefined();
    expect(listed.parent).toBe(fakeHome);

    const listedHidden = await listDirectories(join(fakeHome, "dev"), { home: fakeHome, policy, showHidden: true });
    expect(listedHidden.ok).toBe(true);
    expect(listedHidden.entries?.map((e) => e.name)).toContain(".hidden");

    const created = await createDirectory(join(fakeHome, "dev"), "123", { home: fakeHome, policy });
    expect(created).toMatchObject({ ok: true, name: "123", created: true, path: join(fakeHome, "dev", "123") });

    // Re-creating an existing folder succeeds idempotently with created: false
    const again = await createDirectory(join(fakeHome, "dev"), "123", { home: fakeHome, policy });
    expect(again).toMatchObject({ ok: true, name: "123", created: false });

    // Creating a folder with the same name as an existing file fails clearly
    const conflict = await createDirectory(join(fakeHome, "dev"), "readme.txt", { home: fakeHome, policy });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toContain("同名文件");
  });

  it("enforces managed-policy allowedRoots for both listing and mkdir", async () => {
    const allowedDir = join(fakeHome, "dev");
    const policy: ManagedPolicy = { remoteTasks: "all", allowedRoots: [allowedDir] };

    const deniedList = await listDirectories(fakeHome, { home: fakeHome, policy });
    expect(deniedList.ok).toBe(false);
    expect(deniedList.error).toContain("管理员策略");

    const deniedMkdir = await createDirectory(fakeHome, "escape", { home: fakeHome, policy });
    expect(deniedMkdir.ok).toBe(false);
    expect(deniedMkdir.error).toContain("管理员策略");

    const okList = await listDirectories("", { home: fakeHome, policy });
    expect(okList.ok).toBe(true);
    expect(okList.path).toBe(allowedDir);
    expect(okList.parent).toBeNull();
  });

  it("refuses missing explicit cwd instead of silently falling back to home, while keeping cross-OS same-name alignment", () => {
    expect(looksLikeForeignOsPath("C:\\Users\\Admin\\Downloads\\123", "darwin")).toBe(true);
    expect(looksLikeForeignOsPath("/Users/haixingdong/dev/memento", "win32")).toBe(true);
    expect(looksLikeForeignOsPath("/Users/haixingdong/dev/memento", "darwin")).toBe(false);

    // Empty cwd defaults to home
    expect(resolveWorkingDirStrict("", () => {}, fakeHome, "darwin")).toEqual({ ok: true, dir: fakeHome });

    // Existing path works directly
    const existing = join(fakeHome, "dev", "notes");
    expect(resolveWorkingDirStrict(existing, () => {}, fakeHome, "darwin")).toEqual({ ok: true, dir: existing });

    // Cross-OS same-name project aligns to local dev/memento
    const aligned = resolveWorkingDirStrict("D:\\dev\\memento", () => {}, fakeHome, "darwin");
    expect(aligned).toEqual({ ok: true, dir: `${fakeHome}/dev/memento`, alignedFrom: "D:\\dev\\memento" });

    // Non-existent foreign Windows path on macOS fails clearly instead of silently falling back to home
    const missing = resolveWorkingDirStrict("C:\\Users\\Admin\\Downloads\\brand-new-999", () => {}, fakeHome, "darwin");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain("brand-new-999");
      expect(missing.error).toContain("Windows 路径");
    }
  });
});
