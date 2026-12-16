import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UserRow } from "../src/auth/current-user";
import { loadSettings } from "../src/config";
import type { Deps } from "../src/context";
import type { MachineRow } from "../src/services/device-merge";

const mocks = vi.hoisted(() => ({
  deviceHasFeature: vi.fn(),
  getCachedDeviceCapabilities: vi.fn(),
  requestDevice: vi.fn(),
  runEphemeralShell: vi.fn(),
}));

vi.mock("../src/services/device-reports", () => ({
  deviceHasFeature: mocks.deviceHasFeature,
  getCachedDeviceCapabilities: mocks.getCachedDeviceCapabilities,
}));

vi.mock("../src/services/ws-manager", () => ({
  wsManager: {
    requestDevice: mocks.requestDevice,
  },
}));

vi.mock("../src/routes/git-review", () => ({
  runEphemeralShell: mocks.runEphemeralShell,
}));

const {
  createRemoteDirectory,
  detectCrossOsCwdError,
  listRemoteDirectories,
  validateRemoteDirName,
} = await import("../src/services/device-dirs");

const settings = loadSettings({ MEMENTO_SECRET_KEY: "test-secret", MEMENTO_REMOTE_EXEC: "1" });
const user = { id: "u-1", role: "owner", email: "a@b.com" } as unknown as UserRow;
const deps = { settings } as unknown as Deps;
const macMachine = {
  id: "m-mac",
  name: "haixingdeMac-mini.local (Darwin)",
  collectorTokenHash: "memento-mac-token",
} as unknown as MachineRow;
const winMachine = {
  id: "m-win",
  name: "DESKTOP-KR9IPP4 (Windows)",
  collectorTokenHash: "memento-win-token",
} as unknown as MachineRow;

describe("device-dirs service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCachedDeviceCapabilities.mockReturnValue(null);
    mocks.deviceHasFeature.mockReturnValue(false);
  });

  it("validates remote folder names strictly", () => {
    expect(validateRemoteDirName("demo_01")).toEqual({ ok: true, name: "demo_01" });
    expect(validateRemoteDirName("../hack")).toMatchObject({ ok: false });
    expect(validateRemoteDirName("a/b")).toMatchObject({ ok: false });
    expect(validateRemoteDirName("")).toMatchObject({ ok: false });
  });

  it("detects cross-OS working directory mismatches for known machines", () => {
    expect(detectCrossOsCwdError(macMachine, user, settings, "C:\\Users\\Admin\\Downloads\\123")).toContain("Windows 路径");
    expect(detectCrossOsCwdError(winMachine, user, settings, "/Users/haixingdong/dev/123")).toContain("macOS/Linux 路径");
    expect(detectCrossOsCwdError(macMachine, user, settings, "/Users/haixingdong/dev/123")).toBeNull();
    expect(detectCrossOsCwdError(winMachine, user, settings, "D:\\dev\\123")).toBeNull();
  });

  it("uses native WS RPC when daemon advertises fs_browse", async () => {
    mocks.deviceHasFeature.mockReturnValue(true);
    mocks.requestDevice.mockResolvedValueOnce({
      ok: true,
      path: "/Users/haixingdong/dev",
      parent: "/Users/haixingdong",
      platform: "darwin",
      sep: "/",
      home: "/Users/haixingdong",
      roots: [{ label: "主目录", path: "/Users/haixingdong" }],
      entries: [{ name: "memento", path: "/Users/haixingdong/dev/memento", has_git: true }],
    });

    const listed = await listRemoteDirectories(deps, user, macMachine, ["memento-mac-token"], { path: "/Users/haixingdong/dev" });
    expect(listed.ok).toBe(true);
    expect(listed.entries).toEqual([{ name: "memento", path: "/Users/haixingdong/dev/memento", has_git: true }]);
    expect(mocks.requestDevice).toHaveBeenCalledWith(
      "memento-mac-token",
      { type: "fs_list_dir_req", path: "/Users/haixingdong/dev", show_hidden: false },
      15,
    );
    expect(mocks.runEphemeralShell).not.toHaveBeenCalled();

    mocks.requestDevice.mockResolvedValueOnce({
      ok: true,
      path: "/Users/haixingdong/dev/123",
      name: "123",
      parent: "/Users/haixingdong/dev",
      created: true,
    });
    const created = await createRemoteDirectory(deps, user, macMachine, ["memento-mac-token"], {
      parent: "/Users/haixingdong/dev",
      name: "123",
    });
    expect(created).toEqual({
      ok: true,
      path: "/Users/haixingdong/dev/123",
      name: "123",
      parent: "/Users/haixingdong/dev",
      created: true,
    });
  });

  it("falls back seamlessly to ephemeral shell for older daemons without fs_browse", async () => {
    mocks.deviceHasFeature.mockReturnValue(false);
    mocks.runEphemeralShell.mockResolvedValueOnce([
      0,
      JSON.stringify({
        ok: true,
        path: "/Users/haixingdong/dev",
        parent: "/Users/haixingdong",
        platform: "darwin",
        sep: "/",
        home: "/Users/haixingdong",
        roots: [{ label: "主目录", path: "/Users/haixingdong" }],
        entries: [{ name: "filmkit", path: "/Users/haixingdong/dev/filmkit" }],
      }),
      "",
      null,
    ]);

    const listed = await listRemoteDirectories(deps, user, macMachine, ["memento-mac-token"], { path: "~/dev" });
    expect(listed.ok).toBe(true);
    expect(listed.path).toBe("/Users/haixingdong/dev");
    expect(listed.entries).toEqual([{ name: "filmkit", path: "/Users/haixingdong/dev/filmkit" }]);
    expect(mocks.runEphemeralShell).toHaveBeenCalledTimes(1);

    mocks.runEphemeralShell.mockResolvedValueOnce([
      0,
      JSON.stringify({
        ok: true,
        path: "/Users/haixingdong/dev/new-dir",
        name: "new-dir",
        parent: "/Users/haixingdong/dev",
        created: true,
      }),
      "",
      null,
    ]);
    const created = await createRemoteDirectory(deps, user, macMachine, ["memento-mac-token"], {
      parent: "/Users/haixingdong/dev",
      name: "new-dir",
    });
    expect(created.path).toBe("/Users/haixingdong/dev/new-dir");
    expect(created.created).toBe(true);
  });

  it("rejects invalid folder names with HTTP 400 before touching any device", async () => {
    await expect(
      createRemoteDirectory(deps, user, macMachine, ["memento-mac-token"], { parent: "/Users/haixingdong", name: "../evil" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.requestDevice).not.toHaveBeenCalled();
    expect(mocks.runEphemeralShell).not.toHaveBeenCalled();
  });
});
