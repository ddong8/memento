import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createAcpToolAdapter,
  createDefaultToolAdapterRegistry,
  defaultToolRegistry,
  ToolAdapterRegistry,
  type ToolAdapter,
} from "../src/adapters/tool-adapter.js";

describe("ToolAdapterRegistry", () => {
  it("normalizes canonical tool IDs, aliases, paths, and Windows/POSIX wrapper filenames", () => {
    const reg = createDefaultToolAdapterRegistry();

    expect(reg.normalizeId("claude")).toBe("claude_code");
    expect(reg.normalizeId("CLAUDE-CODE")).toBe("claude_code");
    expect(reg.normalizeId("claude_code")).toBe("claude_code");
    expect(reg.normalizeId("agy")).toBe("antigravity");
    expect(reg.normalizeId("antigravity-cli")).toBe("antigravity");
    expect(reg.normalizeId("codebuddy")).toBe("workbuddy");
    expect(reg.normalizeId("workbuddy-cli")).toBe("workbuddy");
    expect(reg.normalizeId("cursor-agent")).toBe("cursor");
    expect(reg.normalizeId("kiro-cli")).toBe("kiro");
    expect(reg.normalizeId("gemini-cli")).toBe("gemini");
    expect(reg.normalizeId("github-copilot")).toBe("copilot");
    expect(reg.normalizeId("unknown-tool")).toBeUndefined();

    // Full paths, Windows executables, and wrapper script names resolve via resolveByBinary
    expect(reg.resolveByBinary("/usr/local/bin/claude")?.id).toBe("claude_code");
    expect(reg.resolveByBinary("C:\\Users\\Admin\\AppData\\Local\\bin\\codex.exe")?.id).toBe("codex");
    expect(reg.resolveByBinary("workbuddy_cli.mjs")?.id).toBe("workbuddy");
    expect(reg.resolveByBinary("C:\\Tools\\agy.cmd")?.id).toBe("antigravity");
    expect(reg.resolveByBinary("cursor-agent")?.id).toBe("cursor");
    // Generic binary names containing "agent" must not falsely match Cursor's "agent" bin
    expect(reg.resolveByBinary("plainagent-memento")).toBeUndefined();
    expect(reg.resolveByBinary("agent")).toBeUndefined();
    expect(reg.resolveByBinary("")).toBeUndefined();
  });

  it("lists built-in adapters by category and provides actionable missing-executable hints", () => {
    const nativeIds = defaultToolRegistry.ids({ category: "native_agent" });
    expect(nativeIds).toEqual(["claude_code", "codex", "antigravity", "workbuddy"]);

    const acpIds = defaultToolRegistry.ids({ category: "acp_agent" });
    expect(acpIds).toEqual(["opencode", "gemini", "cursor", "kiro", "copilot"]);

    expect(defaultToolRegistry.ids({ category: "knowledge" })).toEqual(["obsidian"]);
    expect(defaultToolRegistry.getMissingExecutableHint("claude")).toContain("@anthropic-ai/claude-code");
    expect(defaultToolRegistry.getMissingExecutableHint("codex")).toContain("@openai/codex");
    expect(defaultToolRegistry.getMissingExecutableHint("workbuddy")).toContain("codebuddy-code");
    expect(defaultToolRegistry.getMissingExecutableHint("antigravity")).toContain("Antigravity");
    expect(defaultToolRegistry.getMissingExecutableHint("opencode")).toContain("OpenCode");
    expect(defaultToolRegistry.getMissingExecutableHint("does-not-exist")).toBe("");
  });

  it("supports registering, replacing, unregistering, and rejecting duplicate IDs/aliases", () => {
    const reg = new ToolAdapterRegistry();
    const custom: ToolAdapter = {
      id: "MyTool",
      label: "My Tool",
      category: "native_agent",
      aliases: ["mt", "my-tool"],
      executableCandidates: ["mytool"],
      missingExecutableHint: "install mytool",
      steerMode: "none",
      resolveSessionDirs: ({ home }) => [join(home, ".mytool", "sessions")],
      sessionFileMeta: { extensions: [".jsonl"], supportsProjectDiscovery: true },
    };

    reg.register(custom);
    expect(reg.has("mytool")).toBe(true);
    expect(reg.has("MT")).toBe(true);
    expect(reg.get("my-tool")?.id).toBe("mytool");

    // Duplicate registration without replace throws
    expect(() => reg.register(custom)).toThrow(/already registered/);

    // Alias collision with a different adapter throws
    expect(() =>
      reg.register({
        ...custom,
        id: "other_tool",
        aliases: ["mt"],
      }),
    ).toThrow(/already bound/);

    // Replace cleans up stale aliases and binds the new ones
    reg.register({ ...custom, aliases: ["my-tool-v2"] }, { replace: true });
    expect(reg.has("mt")).toBe(false);
    expect(reg.normalizeId("my-tool-v2")).toBe("mytool");

    expect(reg.unregister("my-tool-v2")).toBe(true);
    expect(reg.has("mytool")).toBe(false);
    expect(reg.unregister("mytool")).toBe(false);
  });

  it("overlays user-defined custom ACP agents without mutating the base registry", () => {
    const base = createDefaultToolAdapterRegistry();
    const overlay = base.withCustomAcpAgents([
      { id: "qwen", label: "Qwen Code", bins: ["qwen-code", "qwen"], args: ["acp"] },
    ]);

    expect(base.has("qwen")).toBe(false);
    expect(overlay.has("qwen")).toBe(true);
    expect(overlay.normalizeId("qwen-code")).toBe("qwen");
    expect(overlay.get("qwen")?.acp).toEqual({ id: "qwen", label: "Qwen Code", bins: ["qwen-code", "qwen"], args: ["acp"] });
    expect(overlay.getMissingExecutableHint("qwen")).toContain("Qwen Code");
    expect(overlay.getMissingExecutableHint("qwen")).toContain("qwen-code / qwen");

    // Helper createAcpToolAdapter normalizes ID and copies bins/args defensively
    const direct = createAcpToolAdapter({ id: "Aider", label: "Aider ACP", bins: ["aider"], args: ["--acp"] });
    expect(direct.id).toBe("aider");
    expect(direct.category).toBe("acp_agent");
    expect(direct.steerMode).toBe("runner_stdio");
  });

  it("probes executables through custom detectors, prepare hooks, and extra bin dirs", async () => {
    const reg = new ToolAdapterRegistry();
    const prepare = vi.fn(async () => {});
    const finder = vi.fn(async (candidates: string[], _env?: NodeJS.ProcessEnv, _p?: NodeJS.Platform, extra?: string[]) => {
      if (candidates.includes("wb-bin") && extra?.length) return join(extra[0]!, "wb-bin");
      return undefined;
    });

    reg.register({
      id: "custom_wb",
      label: "Custom WB",
      category: "native_agent",
      aliases: ["cwb"],
      executableCandidates: ["wb-bin"],
      prepareExecutable: prepare,
      extraBinDirs: ({ home }) => [join(home, ".custom_wb", "bin")],
      missingExecutableHint: "install cwb",
      steerMode: "runner_stdio",
      resolveSessionDirs: ({ home }) => [join(home, ".custom_wb", "projects")],
      sessionFileMeta: { extensions: [".jsonl"], supportsProjectDiscovery: true },
    });

    reg.register({
      id: "custom_detector",
      label: "Detector Tool",
      category: "native_agent",
      aliases: ["det"],
      executableCandidates: [],
      detectExecutable: async () => "/opt/bin/detector",
      missingExecutableHint: "install det",
      steerMode: "none",
      resolveSessionDirs: () => [],
      sessionFileMeta: { extensions: [], supportsProjectDiscovery: false },
    });

    const home = join("/virtual", "home");
    const probed = await reg.probeExecutable("cwb", { home, findExecutable: finder as never });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(probed?.adapter.id).toBe("custom_wb");
    expect(probed?.executable).toBe(join(home, ".custom_wb", "bin", "wb-bin"));

    // skipPrepare suppresses prepareExecutable during passive capability checks
    await reg.probeExecutable("cwb", { home, findExecutable: finder as never, skipPrepare: true });
    expect(prepare).toHaveBeenCalledTimes(1);

    const detected = await reg.probeExecutable("det");
    expect(detected?.executable).toBe("/opt/bin/detector");

    expect(await reg.probeExecutable("unknown-agent")).toBeNull();
  });

  it("resolves cross-platform session directories for all built-in tools", () => {
    const home = join("/virtual", "user");
    const winDirs = defaultToolRegistry.resolveAllSessionDirs({
      home,
      platform: "win32",
      env: { CLAUDE_CONFIG_DIR: join(home, "custom-claude"), CODEX_HOME: join(home, "custom-codex"), APPDATA: join(home, "AppData", "Roaming") },
    });

    expect(winDirs.get("claude_code")).toEqual([join(home, "custom-claude", "projects"), join(home, "custom-claude", "plans")]);
    expect(winDirs.get("codex")).toEqual([join(home, "custom-codex", "sessions")]);
    expect(winDirs.get("antigravity")).toEqual([
      join(home, ".gemini", "antigravity", "brain"),
      join(home, ".gemini", "antigravity-cli", "brain"),
    ]);
    expect(winDirs.get("workbuddy")).toHaveLength(3);
    expect(winDirs.get("gemini")).toEqual([join(home, ".gemini", "tmp")]);
    expect(winDirs.get("cursor")).toEqual([join(home, ".cursor", "projects")]);
    expect(winDirs.get("copilot")).toEqual([join(home, ".copilot", "session-state")]);
    expect(winDirs.get("kiro")).toEqual([join(home, "AppData", "Roaming", "kiro-cli")]);

    const macKiro = defaultToolRegistry.resolveSessionDirs("kiro", { home, platform: "darwin" });
    expect(macKiro).toEqual([join(home, "Library", "Application Support", "kiro-cli")]);
  });
});
