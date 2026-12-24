import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedPolicy } from "@memento/daemon";

const electronSpies = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  ipcInvoke: vi.fn(async () => ({ ok: true })),
  ipcOn: vi.fn(),
  ipcSend: vi.fn(),
  ipcRemoveListener: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.218", isPackaged: false, getPath: () => tmpdir() },
  BrowserWindow: { fromWebContents: () => undefined },
  clipboard: { write: vi.fn(), writeText: vi.fn() },
  ClipboardItem: class {},
  contextBridge: { exposeInMainWorld: electronSpies.exposeInMainWorld },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() },
  ipcRenderer: {
    invoke: electronSpies.ipcInvoke,
    on: electronSpies.ipcOn,
    send: electronSpies.ipcSend,
    removeListener: electronSpies.ipcRemoveListener,
  },
  Menu: { buildFromTemplate: vi.fn() },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }),
    createEmpty: () => ({ isEmpty: () => true }),
  },
  net: { fetch: vi.fn() },
  Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0 },
  ShareMenu: vi.fn().mockImplementation(() => ({ popup: vi.fn() })),
  shell: {
    openPath: vi.fn(async () => ""),
    showItemInFolder: vi.fn(),
    openExternal: vi.fn(async () => {}),
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
}));

import {
  executeLocalServerMigration,
  handleRendererServerSet,
  openGuardedLocalPath,
  showGuardedItemInFolder,
  testMementoServerConnection,
} from "../src/desktop-ipc-server";
import { copyFileForWeChat, openSystemShareFileMenu, performNativeFileDrag } from "../src/desktop-ipc-share";
import { stageShareFile } from "../src/file-share";
import {
  guardLocalFileAccess,
  isPathWithinAllowedRoots,
  normalizeLocalFilePath,
  parseDesktopManagedPolicy,
} from "../src/local-file-guard";
import { fetchTextWithLimits } from "../src/media-and-notify";
import {
  isAlwaysBlockedIp,
  isNonPublicIp,
  validateRemoteUrl,
  validateRemoteUrlSyntax,
} from "../src/url-safety";

describe("P0-8 unified local-file-guard across fs:*, share:*, shell:*, and symlink/policy boundaries", () => {
  const tempDirs: string[] = [];
  const mkTmp = () => {
    const d = mkdtempSync(join(tmpdir(), "memento-sec-guard-"));
    tempDirs.push(d);
    return d;
  };
  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("normalizes file:// URLs, URI encodings, and rejects NUL bytes / empty paths", () => {
    const dir = mkTmp();
    const f = join(dir, "hello world.txt");
    writeFileSync(f, "ok");
    expect(normalizeLocalFilePath(pathToFileURL(f).href)).toBe(f);
    expect(normalizeLocalFilePath("")).toBeNull();
    expect(normalizeLocalFilePath("   ")).toBeNull();
    expect(normalizeLocalFilePath("/tmp/ok.txt\0.ssh")).toBeNull();
    expect(normalizeLocalFilePath(null)).toBeNull();
    expect(normalizeLocalFilePath(123)).toBeNull();
  });

  it("blocks sensitive files, symlink escapes to sensitive files, and symlink escapes outside managedPolicy allowedRoots", () => {
    const root = mkTmp();
    const allowedDir = join(root, "allowed-work");
    const siblingDir = join(root, "allowed-work-secret");
    const sshDir = join(root, ".ssh");
    const mementoDir = join(root, ".memento");
    const awsDir = join(root, ".aws");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(mementoDir, { recursive: true });
    mkdirSync(awsDir, { recursive: true });

    const normalFile = join(allowedDir, "report.md");
    const envFile = join(allowedDir, ".env");
    const envExample = join(allowedDir, ".env.example");
    const siblingFile = join(siblingDir, "private.txt");
    const sshKey = join(sshDir, "id_rsa");
    const collectorJson = join(mementoDir, "collector.json");
    const awsCreds = join(awsDir, "credentials");

    writeFileSync(normalFile, "# Safe Report");
    writeFileSync(envFile, "SECRET=123");
    writeFileSync(envExample, "SECRET=placeholder");
    writeFileSync(siblingFile, "sibling secret");
    writeFileSync(sshKey, "PRIVATE KEY");
    writeFileSync(collectorJson, '{"token":"secret"}');
    writeFileSync(awsCreds, "[default]");

    const policy: ManagedPolicy = { remoteTasks: "all", allowedRoots: [allowedDir] };

    // Valid files inside allowedRoots pass and return realpath
    const okNormal = guardLocalFileAccess(normalFile, { requireFile: true, policy });
    expect(okNormal.ok).toBe(true);
    if (okNormal.ok) expect(okNormal.realPath).toBe(realpathSync(normalFile));

    const okExample = guardLocalFileAccess(envExample, { requireFile: true, policy });
    expect(okExample.ok).toBe(true);

    // Direct sensitive paths blocked
    for (const bad of [envFile, sshKey, collectorJson, awsCreds]) {
      const r = guardLocalFileAccess(bad, { requireFile: true, policy: { remoteTasks: "all", allowedRoots: [] } });
      expect(r.ok, `expected ${bad} to be blocked`).toBe(false);
      if (!r.ok) expect(r.code).toBe("sensitive_path");
    }

    // Sibling prefix directory outside allowedRoots blocked (no prefix-collision bypass)
    const siblingRes = guardLocalFileAccess(siblingFile, { requireFile: true, policy });
    expect(siblingRes.ok).toBe(false);
    if (!siblingRes.ok) expect(siblingRes.code).toBe("policy_denied");
    expect(isPathWithinAllowedRoots(siblingFile, policy)).toBe(false);

    // Symlink escape attacks (Unix / macOS)
    if (process.platform !== "win32") {
      const linkToSsh = join(allowedDir, "innocent-doc.txt");
      const linkToEnv = join(allowedDir, "readme.md");
      const linkToOutside = join(allowedDir, "escape.txt");
      symlinkSync(sshKey, linkToSsh);
      symlinkSync(envFile, linkToEnv);
      symlinkSync(siblingFile, linkToOutside);

      const rSsh = guardLocalFileAccess(linkToSsh, { requireFile: true, policy });
      expect(rSsh.ok).toBe(false);
      if (!rSsh.ok) expect(rSsh.code).toBe("sensitive_path");

      const rEnv = guardLocalFileAccess(linkToEnv, { requireFile: true, policy });
      expect(rEnv.ok).toBe(false);
      if (!rEnv.ok) expect(rEnv.code).toBe("sensitive_path");

      const rOut = guardLocalFileAccess(linkToOutside, { requireFile: true, policy });
      expect(rOut.ok).toBe(false);
      if (!rOut.ok) expect(rOut.code).toBe("policy_denied");
    }
  });

  it("enforces unified guard on copyFileForWeChat, openSystemShareFileMenu, stageShareFile, share:start-drag, and shell:open-path", async () => {
    const root = mkTmp();
    const allowedDir = join(root, "workspace");
    const sshDir = join(root, ".ssh");
    const outsideDir = join(root, "outside");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const sshKey = join(sshDir, "id_ed25519");
    const outsideFile = join(outsideDir, "secret.pdf");
    const safeDoc = join(allowedDir, "notes.txt");
    const runnableScript = join(allowedDir, "payload.command");
    writeFileSync(sshKey, "SECRET");
    writeFileSync(outsideFile, "OUTSIDE");
    writeFileSync(safeDoc, "hello");
    writeFileSync(runnableScript, "#!/bin/sh\necho pwn");

    const policy: ManagedPolicy = { remoteTasks: "all", allowedRoots: [allowedDir] };

    // 1) copyFileForWeChat rejects sensitive paths and policy-denied paths (never falls back to URL)
    const wechatSsh = await copyFileForWeChat(
      { localPath: sshKey, url: "https://mem.ihasy.com/fallback.txt" },
      { trustedOrigins: ["https://mem.ihasy.com"], policy },
    );
    expect(wechatSsh.ok).toBe(false);
    expect(wechatSsh.error).toContain("敏感");

    const wechatOut = await copyFileForWeChat(
      { localPath: outsideFile },
      { trustedOrigins: ["https://mem.ihasy.com"], policy },
    );
    expect(wechatOut.ok).toBe(false);
    expect(wechatOut.error).toContain("管理员策略");

    // 2) openSystemShareFileMenu rejects sensitive paths and policy-denied paths
    const shareSsh = await openSystemShareFileMenu(
      { localPath: sshKey },
      { trustedOrigins: ["https://mem.ihasy.com"], win: undefined, policy, platform: "darwin" },
    );
    expect(shareSsh.ok).toBe(false);
    expect(shareSsh.error).toContain("敏感");

    const shareOut = await openSystemShareFileMenu(
      { localPath: outsideFile },
      { trustedOrigins: ["https://mem.ihasy.com"], win: undefined, policy, platform: "darwin" },
    );
    expect(shareOut.ok).toBe(false);
    expect(shareOut.error).toContain("管理员策略");

    // 3) stageShareFile directly enforces sensitive & policy guard too
    const stagedSsh = await stageShareFile({ localPath: sshKey, policy });
    expect(stagedSsh.ok).toBe(false);
    expect(stagedSsh.error).toContain("敏感");

    // 4) share:start-drag rejects sensitive / outside / symlink-escaped files
    const startDragSpy = vi.fn();
    const fakeEvent = { sender: { startDrag: startDragSpy } } as unknown as Electron.IpcMainEvent;
    expect(performNativeFileDrag(fakeEvent, sshKey, root, { policy })).toBe(false);
    expect(performNativeFileDrag(fakeEvent, outsideFile, root, { policy })).toBe(false);
    expect(startDragSpy).not.toHaveBeenCalled();

    expect(performNativeFileDrag(fakeEvent, safeDoc, root, { policy })).toBe(true);
    expect(startDragSpy).toHaveBeenCalledWith(expect.objectContaining({ file: realpathSync(safeDoc) }));

    // 5) shell:open-path & shell:show-item-in-folder block sensitive / policy-denied paths AND symlink-to-executable spoofing
    const openPathSpy = vi.fn(async () => "");
    const showInFolderSpy = vi.fn();

    const openSshRes = await openGuardedLocalPath(sshKey, { policy, openPathFn: openPathSpy, showItemInFolderFn: showInFolderSpy });
    expect(openSshRes).toContain("敏感");
    expect(openPathSpy).not.toHaveBeenCalled();
    expect(showInFolderSpy).not.toHaveBeenCalled();

    expect(showGuardedItemInFolder(outsideFile, { policy, showItemInFolderFn: showInFolderSpy })).toBe(false);
    expect(showInFolderSpy).not.toHaveBeenCalled();

    if (process.platform !== "win32") {
      // Symlink named benign `.txt` pointing to `.command` executable MUST NOT invoke shell.openPath
      const disguisedLink = join(allowedDir, "harmless.txt");
      symlinkSync(runnableScript, disguisedLink);
      const disguisedRes = await openGuardedLocalPath(disguisedLink, {
        policy,
        openPathFn: openPathSpy,
        showItemInFolderFn: showInFolderSpy,
      });
      expect(disguisedRes).toContain("可执行文件");
      expect(openPathSpy).not.toHaveBeenCalled();
      expect(showInFolderSpy).toHaveBeenCalledWith(realpathSync(runnableScript));

      // Symlink inside allowedDir pointing to ~/.ssh/id_ed25519 blocked in copyFileForWeChat & openSystemShareFileMenu
      const sshLink = join(allowedDir, "linked-secret.txt");
      symlinkSync(sshKey, sshLink);
      expect((await copyFileForWeChat({ localPath: sshLink }, { trustedOrigins: [], policy })).ok).toBe(false);
      expect(
        (await openSystemShareFileMenu({ localPath: sshLink }, { trustedOrigins: [], win: undefined, policy, platform: "darwin" })).ok,
      ).toBe(false);
      expect(performNativeFileDrag(fakeEvent, sshLink, root, { policy })).toBe(false);
    }

    // Legitimate non-executable file inside allowedRoots opens normally with its canonical realpath
    openPathSpy.mockClear();
    const okOpen = await openGuardedLocalPath(safeDoc, { policy, openPathFn: openPathSpy, showItemInFolderFn: showInFolderSpy });
    expect(okOpen).toBe("");
    expect(openPathSpy).toHaveBeenCalledWith(realpathSync(safeDoc));
  });
});

describe("P1-5 desktop server:set confirmation lock, server:test and net:fetch-text SSRF hardening", () => {
  it("server:set ignores renderer-supplied confirmed/skipConfirm flags and always requires native main-process confirmation", async () => {
    const confirmSwitch = vi.fn(async () => ({ response: 1 })); // user cancels
    const switchServer = vi.fn(async () => {});

    // Even when renderer passes confirmed: true, skipConfirm: true, and resetAuth: false, native dialog MUST prompt
    const cancelled = await handleRendererServerSet(
      { url: "https://evil.attacker.example", resetAuth: false, confirmed: true, skipConfirm: true },
      { confirmSwitch, switchServer },
    );
    expect(cancelled).toEqual({ ok: false, error: "已取消切换" });
    expect(confirmSwitch).toHaveBeenCalledTimes(1);
    expect(switchServer).not.toHaveBeenCalled();

    // Missing resetAuth safely defaults to true (never silently carries credentials to another server)
    confirmSwitch.mockResolvedValueOnce({ response: 0 });
    const accepted = await handleRendererServerSet(
      { url: "https://mem.ihasy.com/", confirmed: true, skipConfirm: true },
      { confirmSwitch, switchServer },
    );
    expect(accepted).toEqual({ ok: true });
    expect(confirmSwitch).toHaveBeenCalledTimes(2);
    expect(switchServer).toHaveBeenCalledWith("https://mem.ihasy.com", true);

    // preload.ts strips confirmed/skipConfirm at the real runtime bridge boundary as defense-in-depth
    electronSpies.exposeInMainWorld.mockClear();
    electronSpies.ipcInvoke.mockClear();
    vi.resetModules();
    await import("../src/preload");
    expect(electronSpies.exposeInMainWorld).toHaveBeenCalledWith("mementoDesktop", expect.any(Object));
    const exposed = electronSpies.exposeInMainWorld.mock.calls[0]![1] as {
      server: { set: (opts: Record<string, unknown>) => Promise<unknown> };
    };
    await exposed.server.set({
      url: "https://evil.attacker.example",
      resetAuth: false,
      confirmed: true,
      skipConfirm: true,
    });
    expect(electronSpies.ipcInvoke).toHaveBeenCalledWith("server:set", {
      url: "https://evil.attacker.example",
      resetAuth: false,
    });
    const sentPayload = electronSpies.ipcInvoke.mock.calls[0]![1] as Record<string, unknown>;
    expect("confirmed" in sentPayload).toBe(false);
    expect("skipConfirm" in sentPayload).toBe(false);

    // Managed policy parser shares @memento/core schema contract and tolerates partial malformed fields
    expect(
      parseDesktopManagedPolicy({
        server_url: "https://corp.example.com/",
        remote_tasks: "agent",
        allowed_roots: ["/work", "/work", ""],
      }),
    ).toEqual({
      serverUrl: "https://corp.example.com",
      remoteTasks: "agent",
      allowedRoots: ["/work"],
    });
    expect(parseDesktopManagedPolicy("invalid-json")).toEqual({
      remoteTasks: "all",
      allowedRoots: [],
    });
  });

  it("classifies cloud metadata, link-local, private, loopback, and IPv4-mapped IPv6 addresses accurately", () => {
    for (const blocked of [
      "169.254.169.254",
      "169.254.170.2",
      "100.100.100.200",
      "0.0.0.0",
      "fe80::1",
      "fd00:ec2::254",
      "::",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
    ]) {
      expect(isAlwaysBlockedIp(blocked), `should always block ${blocked}`).toBe(true);
      expect(isNonPublicIp(blocked), `should be non-public ${blocked}`).toBe(true);
    }

    for (const priv of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.239", "100.64.0.1", "::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isAlwaysBlockedIp(priv), `${priv} allowed for self-hosted server`).toBe(false);
      expect(isNonPublicIp(priv), `${priv} blocked for public-only fetch`).toBe(true);
    }

    expect(isNonPublicIp("93.184.216.34")).toBe(false);
    expect(isNonPublicIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  it("server:test blocks non-http(s), metadata IPs, dangerous ports, and metadata redirects while allowing self-hosted LAN/loopback Memento servers", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }));

    // Blocked SSRF targets
    for (const badUrl of [
      "file:///etc/passwd",
      "ftp://example.com",
      "javascript:alert(1)",
      "http://user:pass@192.168.1.10:8000",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/",
      "http://[fd00:ec2::254]/",
      "http://metadata.google.internal/",
      "http://127.0.0.1:6379",
      "http://127.0.0.1:5432",
      "http://127.0.0.1:54329",
      "http://192.168.1.10:22",
      "http://192.168.1.10:2375",
    ]) {
      const r = await testMementoServerConnection(badUrl, { fetchImpl: fetchMock });
      expect(r.ok, `server:test should reject ${badUrl}`).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // DNS resolving to cloud metadata rejected
    const dnsToMeta = await testMementoServerConnection("https://evil-imds.example.com", {
      fetchImpl: fetchMock,
      dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    expect(dnsToMeta.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Redirect hop to cloud metadata rejected
    const redirectFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    const redirRes = await testMementoServerConnection("https://public.example.com", {
      fetchImpl: redirectFetch,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(redirRes.ok).toBe(false);
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    // Legitimate self-hosted LAN & standalone loopback Memento servers work seamlessly
    for (const validUrl of ["http://127.0.0.1:8770", "http://192.168.1.239:8001", "http://10.0.0.5:8000"]) {
      const ok = await testMementoServerConnection(validUrl, { fetchImpl: fetchMock });
      expect(ok.ok, `server:test should allow self-hosted ${validUrl}`).toBe(true);
    }
    const okPublic = await testMementoServerConnection("https://mem.ihasy.com", {
      fetchImpl: fetchMock,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(okPublic.ok).toBe(true);
  });

  it("net:fetch-text enforces strict SSRF protection against private/loopback/metadata/DNS-rebinding/redirect targets while allowing public docs & trustedOrigins", async () => {
    const fetchMock = vi.fn(async () => new Response("ok content", { status: 200 }));

    // All private, loopback, metadata, local domains, IPv4-mapped IPv6, and dangerous ports are rejected
    for (const blocked of [
      "file:///etc/passwd",
      "http://127.0.0.1:8000/secret",
      "http://localhost:8770/api/admin",
      "http://10.0.0.1/internal",
      "http://172.16.5.4/internal",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data/iam",
      "http://100.100.100.200/latest/meta-data/",
      "http://[::1]:8770/",
      "http://[::ffff:127.0.0.1]:8770/",
      "http://[::ffff:7f00:1]:8770/",
      "http://nas.local/doc.md",
      "http://metadata.google.internal/computeMetadata/v1/",
      "https://example.com:6379/",
    ]) {
      const res = await fetchTextWithLimits(blocked, fetchMock);
      expect(res.error, `net:fetch-text must block ${blocked}`).toBeTruthy();
      expect(res.content).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // DNS resolving public-looking domain to 127.0.0.1 / 192.168.x.x is blocked
    const dnsPriv = await fetchTextWithLimits("https://rebind.attacker.example/doc.md", fetchMock, {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect(dnsPriv.error).toContain("内网");
    expect(fetchMock).not.toHaveBeenCalled();

    // 302 redirect from public URL to private/metadata IP is blocked before following hop
    const redirFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://192.168.1.1/admin" } }));
    const redirRes = await fetchTextWithLimits("https://docs.example.com/start", redirFetch, {
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(redirRes.error).toContain("内网");
    expect(redirFetch).toHaveBeenCalledTimes(1);

    // Public URL succeeds
    const okPub = await fetchTextWithLimits("https://docs.example.com/guide.md", fetchMock, {
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(okPub).toEqual({ content: "ok content" });

    // Self-hosted Memento origin explicitly listed in trustedOrigins succeeds (while metadata remains blocked)
    const okSelfHosted = await fetchTextWithLimits("http://192.168.1.239:8001/docs/readme.md", fetchMock, {
      trustedOrigins: ["http://192.168.1.239:8001"],
    });
    expect(okSelfHosted).toEqual({ content: "ok content" });

    // Syntax helper rejects embedded credentials
    expect(validateRemoteUrlSyntax("https://user:pass@example.com/a", { mode: "public-only" }).ok).toBe(false);
    expect(
      (
        await validateRemoteUrl("https://evil.example/a", {
          mode: "public-only",
          dnsLookup: async () => [{ address: "10.0.0.8", family: 4 }],
        })
      ).ok,
    ).toBe(false);
  });

  it("local-server:migrate enforces managedPolicy MDM lock, SSRF validation, and native source/target origin confirmation", async () => {
    const confirmMigration = vi.fn(async () => ({ response: 0 }));
    const startLocal = vi.fn(async () => ({ ok: true, url: "http://127.0.0.1:8770" }));
    const migrateFn = vi.fn(async () => ({ ok: true, counts: { documents: 2 } }));
    const exchangeFn = vi.fn(async () => "jwt-ok");
    const baseDeps = {
      localServer: {
        url: () => "http://127.0.0.1:8770",
        healthy: async () => true,
        start: startLocal,
        collectorToken: () => "local-tok",
      },
      getConfig: () => ({ serverUrl: "http://127.0.0.1:8770" } as never),
      getWebToken: async () => "web-jwt",
      serverProfiles: { get: () => null },
      onProgress: vi.fn(),
      managedServerUrl: "",
      confirmMigration,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      exchangeFn,
      migrateFn,
    };

    // 1) MDM managedPolicy serverUrl lock refuses cross-origin migration before any dialog or network call
    for (const req of [
      { direction: "to-remote" as const, remoteUrl: "https://evil.attacker.example", remoteToken: "rt" },
      { direction: "to-local" as const, remoteUrl: "https://corp.example.com", remoteToken: "rt" },
      { direction: "to-remote" as const, remoteUrl: "https://corp.example.com", remoteToken: "rt" },
    ]) {
      const lockedRes = await executeLocalServerMigration(req, {
        ...baseDeps,
        managedServerUrl: "https://corp.example.com",
      });
      expect(lockedRes.ok).toBe(false);
      expect(lockedRes.error).toContain("禁止跨源数据迁移");
    }
    expect(confirmMigration).not.toHaveBeenCalled();
    expect(migrateFn).not.toHaveBeenCalled();

    // 2) SSRF validation rejects metadata IPs, non-http schemes, dangerous ports, and DNS-to-metadata
    for (const badRemote of [
      "file:///etc/passwd",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.200/",
      "http://127.0.0.1:6379",
      "http://metadata.google.internal/",
    ]) {
      const badRes = await executeLocalServerMigration(
        { direction: "to-remote", remoteUrl: badRemote, remoteToken: "rt" },
        baseDeps,
      );
      expect(badRes.ok, `should reject SSRF remoteUrl ${badRemote}`).toBe(false);
    }
    const dnsMetaRes = await executeLocalServerMigration(
      { direction: "to-remote", remoteUrl: "https://imds.attacker.example", remoteToken: "rt" },
      {
        ...baseDeps,
        dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
      },
    );
    expect(dnsMetaRes.ok).toBe(false);
    expect(confirmMigration).not.toHaveBeenCalled();
    expect(migrateFn).not.toHaveBeenCalled();

    // 3) Native confirmation displays source and target origins; cancelling aborts before local start / exchange / migrate
    confirmMigration.mockResolvedValueOnce({ response: 1 });
    const cancelled = await executeLocalServerMigration(
      { direction: "to-remote", remoteUrl: "https://mem.ihasy.com/", remoteToken: "rt" },
      baseDeps,
    );
    expect(cancelled).toEqual({ ok: false, error: "已取消数据迁移" });
    expect(confirmMigration).toHaveBeenCalledTimes(1);
    const askToRemote = confirmMigration.mock.calls[0]?.[0];
    expect(askToRemote?.detail).toContain("源服务器：http://127.0.0.1:8770");
    expect(askToRemote?.detail).toContain("目标服务器：https://mem.ihasy.com");
    expect(migrateFn).not.toHaveBeenCalled();

    // 4) Confirming (response: 0) executes migration (including self-hosted LAN server via allow-private-server)
    confirmMigration.mockResolvedValueOnce({ response: 0 });
    const confirmed = await executeLocalServerMigration(
      { direction: "to-local", remoteUrl: "http://192.168.1.50:8000", remoteToken: "rt" },
      baseDeps,
    );
    expect(confirmed.ok).toBe(true);
    const askToLocal = confirmMigration.mock.calls[1]?.[0];
    expect(askToLocal?.detail).toContain("源服务器：http://192.168.1.50:8000");
    expect(askToLocal?.detail).toContain("目标服务器：http://127.0.0.1:8770");
    expect(migrateFn).toHaveBeenCalledTimes(1);
  });
});
