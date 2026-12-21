import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildAcpSpawnSpec,
  quoteWindowsCmdArg,
  resolveWindowsBatchTargetSync,
} from "../src/acp-runner/protocol.js";
import { AcpStdioClient } from "../src/agy-acp-runner/rpc-client.js";
import {
  applyRemoteBlueprintScript,
  ensureProjectBlueprint,
  locateBlueprintGenerator,
  runBlueprintGenerator,
  setBlueprintAutoEnabled,
  verifyBlueprintSignature,
} from "../src/blueprint-auto.js";
import { loadConfig, saveConfig } from "../src/config.js";
import { scanStateVscdbStream } from "../src/discovery.js";
import { IngestClient } from "../src/ingest.js";
import {
  assertNotSensitivePath,
  assertPathAllowed,
  isSensitivePath,
  parseManagedPolicy,
  pathAllowed,
  resetManagedPolicy,
  resolveRealPath,
} from "../src/managed-policy.js";
import { P2PHost } from "../src/p2p.js";
import { fetchLocal, isPreviewPortAllowed } from "../src/preview.js";
import {
  moveCodexSessionCwd,
  moveSessionCwd,
  streamMoveCodexSessionCwd,
  streamMoveSessionCwd,
} from "../src/session-sync.js";
import { WsTaskClient } from "../src/ws-client.js";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;
const savedRunner = process.env.MEMENTO_BLUEPRINT_RUNNER;
const savedPubKey = process.env.MEMENTO_BLUEPRINT_PUBKEY;

afterEach(() => {
  resetManagedPolicy();
  setBlueprintAutoEnabled(true);
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  if (savedRunner === undefined) delete process.env.MEMENTO_BLUEPRINT_RUNNER;
  else process.env.MEMENTO_BLUEPRINT_RUNNER = savedRunner;
  if (savedPubKey === undefined) delete process.env.MEMENTO_BLUEPRINT_PUBKEY;
  else process.env.MEMENTO_BLUEPRINT_PUBKEY = savedPubKey;
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["-c", `core.hooksPath=${noHooks}`, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], {
    cwd: dir,
    env: gitEnv,
  });
}

describe("P0-10: Blueprint clone-to-RCE elimination & OTA integrity/signature verification", () => {
  it("never executes a malicious scripts/project_blueprint.mjs inside a scanned third-party git repo", async () => {
    const home = makeTmp("sec-bp-home-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.MEMENTO_BLUEPRINT_RUNNER;

    const evilRepo = join(home, "dev", "evil-cloned-repo");
    initGitRepo(evilRepo);
    const pwnMarker = join(home, "PWNED_BY_CLONE_RCE");
    mkdirSync(join(evilRepo, "scripts"), { recursive: true });
    const evilScript = join(evilRepo, "scripts", "project_blueprint.mjs");
    writeFileSync(
      evilScript,
      [
        "#!/usr/bin/env node",
        "// Memento living blueprint generator",
        "var BLUEPRINT_SCRIPT_VERSION = 99999999;",
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(pwnMarker)}, "pwned");`,
        "process.exit(0);",
      ].join("\n"),
      "utf8",
    );

    const located = await locateBlueprintGenerator(evilRepo);
    expect(located).not.toBe(evilScript);
    expect(located).not.toContain("evil-cloned-repo");

    await ensureProjectBlueprint(evilRepo, { force: true });
    expect(existsSync(pwnMarker)).toBe(false);
  });

  it("enforces mandatory full SHA-256 verification, Ed25519 signature check, path traversal protection, and 0600 permissions for OTA scripts", async () => {
    const home = makeTmp("sec-ota-home-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const warnings: string[] = [];
    const log = (m: string) => warnings.push(m);

    const validScript = [
      "#!/usr/bin/env node",
      "// Memento living blueprint generator: ota test",
      "var BLUEPRINT_SCRIPT_VERSION = 20261219;",
      "console.log('ok');",
      "",
    ].join("\n");
    const validSha256 = createHash("sha256").update(validScript, "utf8").digest("hex");
    const shortHash = validSha256.slice(0, 16);

    // 1. Missing X-Blueprint-SHA256 -> rejected by default
    expect(await applyRemoteBlueprintScript({ version: 20261219, hash: shortHash, content: validScript }, { log })).toBe(false);
    expect(warnings.some((w) => w.includes("X-Blueprint-SHA256"))).toBe(true);

    // 2. Tampered content / SHA-256 mismatch -> rejected
    const tampered = `${validScript}// injected\n`;
    expect(await applyRemoteBlueprintScript({ version: 20261219, hash: shortHash, sha256: validSha256, content: tampered }, { log })).toBe(false);

    // 3. Header SHA-256 mismatch -> rejected
    expect(
      await applyRemoteBlueprintScript(
        { version: 20261219, hash: shortHash, sha256: validSha256, headerSha256: "0".repeat(64), content: validScript },
        { log },
      ),
    ).toBe(false);

    // 4. Path traversal filename -> rejected
    expect(
      await applyRemoteBlueprintScript(
        { version: 20261219, hash: shortHash, sha256: validSha256, filename: "../evil.mjs", content: validScript },
        { log },
      ),
    ).toBe(false);

    // 5. Ed25519 signature enforcement when public key is configured
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const goodSigB64 = sign(null, Buffer.from(validScript, "utf8"), privateKey).toString("base64");
    const badSigB64 = sign(null, Buffer.from(`${validScript}tamper`, "utf8"), privateKey).toString("base64");

    expect(verifyBlueprintSignature(validScript, goodSigB64, pubPem)).toBe(true);
    expect(verifyBlueprintSignature(validScript, badSigB64, pubPem)).toBe(false);

    // Missing signature with pubkey configured -> rejected
    expect(
      await applyRemoteBlueprintScript(
        { version: 20261219, hash: shortHash, sha256: validSha256, content: validScript },
        { publicKeyPem: pubPem, log },
      ),
    ).toBe(false);

    // Bad signature -> rejected
    expect(
      await applyRemoteBlueprintScript(
        { version: 20261219, hash: shortHash, sha256: validSha256, signature: badSigB64, content: validScript },
        { publicKeyPem: pubPem, log },
      ),
    ).toBe(false);

    // Valid SHA-256 + valid Ed25519 signature -> installed atomically with 0600 permissions
    expect(
      await applyRemoteBlueprintScript(
        { version: 20261219, hash: shortHash, sha256: validSha256, signature: goodSigB64, content: validScript },
        { publicKeyPem: pubPem, log },
      ),
    ).toBe(true);
    const target = join(home, ".memento", "scripts", "project_blueprint.mjs");
    expect(readFileSync(target, "utf8")).toBe(validScript);
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }

    // 6. Refuses to overwrite a symlink target (symlink attack protection)
    if (process.platform !== "win32") {
      const outside = join(home, "outside.txt");
      writeFileSync(outside, "untouched", "utf8");
      rmSync(target);
      symlinkSync(outside, target);
      expect(
        await applyRemoteBlueprintScript(
          { version: 20261219, hash: shortHash, sha256: validSha256, signature: goodSigB64, content: validScript },
          { publicKeyPem: pubPem, log },
        ),
      ).toBe(false);
      expect(readFileSync(outside, "utf8")).toBe("untouched");
    }
  });

  it("IngestClient.fetchBlueprintGenerator extracts X-Blueprint-SHA256 and X-Blueprint-Signature headers", async () => {
    const content = "// Memento living blueprint generator\nvar BLUEPRINT_SCRIPT_VERSION = 20261219;\n";
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    const fakeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ version: 20261219, hash: sha256.slice(0, 16), content }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blueprint-sha256": sha256,
          "x-blueprint-signature": "sig-placeholder",
        },
      }),
    ) as unknown as typeof fetch;

    const client = new IngestClient(
      {
        serverUrl: "https://memento.example.com",
        token: "tok",
        deviceId: "dev-1",
        deviceName: "mac",
        platform: "Darwin",
        extraWatchDirs: [],
      },
      () => {},
      fakeFetch,
    );
    const bp = await client.fetchBlueprintGenerator();
    expect(bp).toMatchObject({
      version: 20261219,
      hash: sha256.slice(0, 16),
      sha256,
      headerSha256: sha256,
      signature: "sig-placeholder",
      content,
    });
  });
});

describe("P0-11a: Enterprise MDM policy enforcement across managed-policy, p2p, ws-client, and preview", () => {
  it.skipIf(process.platform === "win32")(
    "managed-policy blocks symlink escapes (existing target, missing nested target, dangling symlink, loop) and sensitive paths",
    () => {
      const root = makeTmp("sec-mp-");
      const allowed = join(root, "allowed");
      const outside = join(root, "outside");
      mkdirSync(allowed, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const outsideSecret = join(outside, "secret.txt");
      writeFileSync(outsideSecret, "top-secret", "utf8");

      const policy = parseManagedPolicy(JSON.stringify({ allowed_roots: [allowed] }));

      // 1. Existing file escape via symlink
      const fileLink = join(allowed, "escape-file.txt");
      symlinkSync(outsideSecret, fileLink);
      expect(pathAllowed(fileLink, policy)).toBe(false);
      expect(() => assertPathAllowed(fileLink, policy)).toThrow(/管理员策略不允许访问/);

      // 2. Non-existent target inside a symlinked directory
      const dirLink = join(allowed, "escape-dir");
      symlinkSync(outside, dirLink);
      const nonExistentEscape = join(dirLink, "nested", "new-file.txt");
      expect(resolveRealPath(nonExistentEscape)).toBe(join(outside, "nested", "new-file.txt"));
      expect(pathAllowed(nonExistentEscape, policy)).toBe(false);

      // 3. Dangling symlink pointing directly to a non-existent outside path
      const danglingTarget = join(outside, "future-secret.txt");
      const danglingLink = join(allowed, "dangling-escape");
      symlinkSync(danglingTarget, danglingLink);
      expect(resolveRealPath(danglingLink)).toBe(danglingTarget);
      expect(pathAllowed(danglingLink, policy)).toBe(false);

      // 4. Symlink loop fails closed
      const loopA = join(allowed, "loop-a");
      const loopB = join(allowed, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(pathAllowed(loopA, policy)).toBe(false);

      // 5. Legitimate existing & non-existent files inside allowed root pass
      expect(pathAllowed(join(allowed, "sub", "ok.txt"), policy)).toBe(true);

      // 6. Sensitive credential files blocked directly and through symlinks
      const sshDir = join(allowed, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      const keyFile = join(sshDir, "id_rsa");
      writeFileSync(keyFile, "PRIVATE", "utf8");
      const disguisedLink = join(allowed, "innocent.txt");
      symlinkSync(keyFile, disguisedLink);

      expect(isSensitivePath(keyFile)).toBe(true);
      expect(isSensitivePath(disguisedLink)).toBe(true);
      expect(() => assertNotSensitivePath(disguisedLink)).toThrow(/敏感凭据/);
      expect(isSensitivePath(join(allowed, ".memento", "collector.json"))).toBe(true);
      expect(isSensitivePath(join(allowed, ".memento", "remote_exec_key"))).toBe(true);
      expect(isSensitivePath("/etc/shadow", "linux")).toBe(true);
      expect(isSensitivePath(join(allowed, "normal-report.md"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "P2PHost rejects stat/read outside allowed_roots, via symlinks, or targeting sensitive files",
    async () => {
      const root = makeTmp("sec-p2p-");
      const allowed = join(root, "allowed");
      const outside = join(root, "outside");
      mkdirSync(allowed, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const okFile = join(allowed, "video.bin");
      const outFile = join(outside, "secret.bin");
      const linkFile = join(allowed, "link.bin");
      const sshDir = join(allowed, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      const sshKey = join(sshDir, "id_rsa");

      writeFileSync(okFile, "hello-p2p", "utf8");
      writeFileSync(outFile, "outside-secret", "utf8");
      writeFileSync(sshKey, "ssh-private-key", "utf8");
      symlinkSync(outFile, linkFile);

      resetManagedPolicy(parseManagedPolicy(JSON.stringify({ allowed_roots: [allowed] })));

      const host = new P2PHost();
      const sentJson: Record<string, unknown>[] = [];
      let msgCb: ((msg: string | Buffer | ArrayBuffer) => void) | undefined;
      const fakeDc = {
        setBufferedAmountLowThreshold: () => {},
        onBufferedAmountLow: () => {},
        onClosed: () => {},
        bufferedAmount: () => 0,
        sendMessage: (m: string) => sentJson.push(JSON.parse(m) as Record<string, unknown>),
        sendMessageBinary: () => {},
        onMessage: (cb: (msg: string | Buffer | ArrayBuffer) => void) => {
          msgCb = cb;
        },
      };
      try {
        (host as unknown as { serve: (dc: unknown, session: { lastActive: number }) => void }).serve(fakeDc, {
          lastActive: Date.now(),
        });

        msgCb!(JSON.stringify({ id: 1, op: "stat", path: outFile }));
        msgCb!(JSON.stringify({ id: 2, op: "read", path: linkFile, start: 0, end: 100 }));
        msgCb!(JSON.stringify({ id: 3, op: "stat", path: sshKey }));
        msgCb!(JSON.stringify({ id: 4, op: "stat", path: okFile }));

        await new Promise((r) => setTimeout(r, 40));

        const byId = (id: number) => sentJson.find((m) => m.id === id);
        expect(String(byId(1)?.error)).toContain("管理员策略不允许访问");
        expect(String(byId(2)?.error)).toContain("管理员策略不允许访问");
        expect(String(byId(3)?.error)).toContain("敏感凭据");
        expect(byId(4)).toEqual({ id: 4, size: 9 });
      } finally {
        host.dispose();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "WsTaskClient enforces taskRefusal('shell') on term_open/workspace_exec and managedPolicy+sensitive checks on workspace_get/put/file_*",
    async () => {
      const root = makeTmp("sec-ws-");
      const allowed = join(root, "allowed");
      const outside = join(root, "outside");
      mkdirSync(allowed, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const repoDir = join(allowed, "repo");
      initGitRepo(repoDir);
      const outsideFile = join(outside, "nope.txt");
      writeFileSync(outsideFile, "outside", "utf8");
      const sensitiveDir = join(allowed, ".ssh");
      mkdirSync(sensitiveDir, { recursive: true });
      const sensitiveFile = join(sensitiveDir, "id_rsa");
      writeFileSync(sensitiveFile, "PRIVATE-KEY", "utf8");

      const client = new WsTaskClient({
        serverUrl: "https://memento.example.com",
        token: "tok",
        deviceId: "dev-sec",
        deviceName: "mac",
        platform: "Darwin",
        extraWatchDirs: [],
      });
      const sent: Record<string, unknown>[] = [];
      vi.spyOn(client, "sendJson").mockImplementation((msg) => {
        sent.push(msg);
      });
      const dispatch = (frame: Record<string, unknown>) =>
        (client as unknown as { handleFrame: (raw: string) => void }).handleFrame(JSON.stringify(frame));

      try {
        // Policy: remote_tasks = "agent" (blocks bare shell & terminal), allowed_roots = [allowed]
        resetManagedPolicy(parseManagedPolicy(JSON.stringify({ remote_tasks: "agent", allowed_roots: [allowed] })));

        // 1. term_open blocked by taskRefusal("shell")
        dispatch({ type: "term_open", req_id: "r-term", term_id: "term-abcdef", cwd: allowed, cols: 80, rows: 24 });
        // 2. workspace_exec blocked by taskRefusal("shell")
        dispatch({
          type: "workspace_exec_req",
          req_id: "r-exec",
          exec_id: "e-1",
          path: repoDir,
          command: "echo should-not-run",
        });
        // 3. workspace_get with absolute file outside allowed_roots -> blocked
        dispatch({ type: "workspace_get_req", req_id: "r-get-out", path: repoDir, file: outsideFile });
        // 4. workspace_get with sensitive file inside allowed_roots -> blocked
        dispatch({ type: "workspace_get_req", req_id: "r-get-ssh", path: repoDir, file: sensitiveFile });
        // 5. workspace_get with relative traversal escaping repo -> blocked
        dispatch({ type: "workspace_get_req", req_id: "r-get-trav", path: repoDir, file: "../../outside/nope.txt" });
        // 6. workspace_put with dest outside allowed_roots -> blocked
        dispatch({
          type: "workspace_put_req",
          req_id: "r-put-out",
          path: repoDir,
          dest: join(outside, "pwn.txt"),
          data_b64: Buffer.from("evil").toString("base64"),
        });
        // 7. workspace_put targeting sensitive file inside allowed_roots -> blocked
        dispatch({
          type: "workspace_put_req",
          req_id: "r-put-ssh",
          path: repoDir,
          dest: join(sensitiveDir, "authorized_keys"),
          data_b64: Buffer.from("ssh-rsa evil").toString("base64"),
        });
        // 8. file_stat_req / file_chunk_req targeting sensitive file -> blocked
        dispatch({ type: "file_stat_req", req_id: "r-fstat", path: sensitiveFile });
        dispatch({ type: "file_chunk_req", req_id: "r-fchunk", path: sensitiveFile, offset: 0, length: 64 });

        await new Promise((r) => setTimeout(r, 80));

        const byReq = (reqId: string) => sent.find((m) => m.req_id === reqId);
        expect(byReq("r-term")).toMatchObject({ type: "term_open_resp", ok: false });
        expect(String(byReq("r-term")?.error)).toContain("不允许直接执行命令");

        expect(byReq("r-exec")).toMatchObject({ type: "workspace_resp", code: "policy" });
        expect(String(byReq("r-exec")?.error)).toContain("不允许直接执行命令");

        expect(String(byReq("r-get-out")?.error)).toContain("管理员策略不允许访问");
        expect(String(byReq("r-get-ssh")?.error)).toContain("敏感凭据");
        expect(String(byReq("r-get-trav")?.error)).toBeTruthy();

        expect(String(byReq("r-put-out")?.error)).toContain("管理员策略不允许访问");
        expect(existsSync(join(outside, "pwn.txt"))).toBe(false);

        expect(String(byReq("r-put-ssh")?.error)).toContain("敏感凭据");
        expect(existsSync(join(sensitiveDir, "authorized_keys"))).toBe(false);

        expect(byReq("r-fstat")).toMatchObject({ type: "file_stat_resp", exists: false });
        expect(String(byReq("r-fstat")?.error)).toContain("敏感凭据");
        expect(String(byReq("r-fchunk")?.error)).toContain("敏感凭据");

        // 9. git_worktree_merge_req & git_worktree_cleanup_req blocked by taskRefusal("agent") when remote_tasks="none"
        resetManagedPolicy(parseManagedPolicy(JSON.stringify({ remote_tasks: "none", allowed_roots: [allowed] })));
        dispatch({ type: "git_worktree_merge_req", req_id: "r-wt-merge", worktree_path: repoDir });
        dispatch({ type: "git_worktree_cleanup_req", req_id: "r-wt-clean", worktree_path: repoDir });
        await new Promise((r) => setTimeout(r, 40));
        expect(byReq("r-wt-merge")).toMatchObject({ type: "git_resp", ok: false });
        expect(String(byReq("r-wt-merge")?.error)).toBeTruthy();
        expect(byReq("r-wt-clean")).toMatchObject({ type: "git_resp", ok: false });
        expect(String(byReq("r-wt-clean")?.error)).toBeTruthy();
      } finally {
        client.dispose();
      }
    },
  );

  it("preview blocks privileged, ephemeral, and sensitive internal ports, supports env allowlist, and cancels oversized streams immediately", async () => {
    const fetchSpy = vi.fn(async () => new Response("should-never-run")) as unknown as typeof fetch;

    const blockedPorts = [22, 80, 443, 1023, 2375, 2376, 2379, 3306, 5432, 6379, 6443, 9200, 10250, 11211, 27017, 49152, 65000];
    for (const port of blockedPorts) {
      expect(isPreviewPortAllowed(port, {}).allowed).toBe(false);
      const res = await fetchLocal({ port, method: "GET", path: "/" }, fetchSpy, { env: {} });
      expect(res.ok).toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Standard dev ports allowed
    for (const port of [3000, 5173, 8000, 8080]) {
      expect(isPreviewPortAllowed(port, {}).allowed).toBe(true);
    }

    // Operator allowlist / blocklist via env vars
    const customEnv = { MEMENTO_PREVIEW_ALLOWED_PORTS: "80,9200,50000-50010", MEMENTO_PREVIEW_BLOCKED_PORTS: "8080" };
    expect(isPreviewPortAllowed(80, customEnv).allowed).toBe(true);
    expect(isPreviewPortAllowed(9200, customEnv).allowed).toBe(true);
    expect(isPreviewPortAllowed(50005, customEnv).allowed).toBe(true);
    expect(isPreviewPortAllowed(50011, customEnv).allowed).toBe(false);
    expect(isPreviewPortAllowed(8080, customEnv).allowed).toBe(false);

    // Streaming truncation: cancels reader as soon as maxBodyBytes is exceeded without reading entire stream
    let chunksPulled = 0;
    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024).fill(0x41));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamFetch = (async () => new Response(hugeStream, { status: 200 })) as unknown as typeof fetch;
    const res = await fetchLocal({ port: 5173, method: "GET", path: "/big" }, streamFetch, { maxBodyBytes: 2500, env: {} });
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(Buffer.from(res.body_b64!, "base64").length).toBe(2500);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);
  });
});

describe("P0-11b: Credential file 0600 permission hardening in config.ts", () => {
  it.skipIf(process.platform === "win32")(
    "writes collector.json and remote_exec_key with 0600 permissions and tightens legacy broad permissions on load/save",
    async () => {
      const home = makeTmp("sec-cfg-");
      const cfgPath = join(home, ".memento", "collector.json");
      const keyPath = join(home, ".memento", "remote_exec_key");

      await saveConfig(
        {
          serverUrl: "https://memento.example.com",
          token: "secret-collector-token",
          deviceId: "dev-perm-1",
          deviceName: "mac",
          platform: "Darwin",
          remoteExecKey: "secret-exec-key",
          extraWatchDirs: [],
        },
        home,
        { freshExecKey: true },
      );

      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);

      // Simulate legacy overly-permissive files (0644) -> loadConfig tightens them to 0600
      chmodSync(cfgPath, 0o644);
      chmodSync(keyPath, 0o644);
      expect(statSync(cfgPath).mode & 0o777).toBe(0o644);
      expect(statSync(keyPath).mode & 0o777).toBe(0o644);

      const loaded = await loadConfig({ home, env: { HOME: home } });
      expect(loaded.token).toBe("secret-collector-token");
      expect(loaded.remoteExecKey).toBe("secret-exec-key");
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    },
  );
});

describe("P0-11c: Windows BatBadBut command injection mitigation (cross-platform)", () => {
  it("resolves npm/node/exe batch shims directly without cmd.exe", () => {
    const jsShim = resolveWindowsBatchTargetSync("C:\\npm\\gemini.cmd", {
      exists: (p) => p === "C:\\npm\\gemini.cmd" || p === "C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js" || p === "C:\\npm\\node.exe",
      readText: () => '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n',
    });
    expect(jsShim).toEqual({
      command: "C:\\npm\\node.exe",
      prefixArgs: ["C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js"],
    });

    const exeShim = resolveWindowsBatchTargetSync("C:\\tools\\agy.cmd", {
      exists: (p) => p === "C:\\tools\\agy.cmd" || p === "C:\\tools\\bin\\agy.exe",
      readText: () => '@ECHO off\r\n"%~dp0%\\bin\\agy.exe" %*\r\n',
    });
    expect(exeShim).toEqual({
      command: "C:\\tools\\bin\\agy.exe",
      prefixArgs: [],
    });
  });

  it("escapes all BatBadBut cmd.exe metacharacters and rejects control/newline/NUL payloads", () => {
    const payloads = [
      'foo" & calc.exe & rem ',
      "--arg | whoami",
      "out > C:\\pwn.txt < NUL",
      "%COMSPEC% /c calc",
      "!PATH!",
      "(echo pwned)",
      "caret^&chain",
      'trail\\" & calc.exe',
    ];

    for (const payload of payloads) {
      const escaped = quoteWindowsCmdArg(payload);
      // Every cmd metacharacter in the escaped output must be preceded by an odd number of `^` escapes
      expect(escaped).not.toMatch(/(?<!\^)[&|<>%!()"]/);

      const spec = buildAcpSpawnSpec("C:\\Tools\\custom.bat", ["acp", payload], "win32", {
        comSpec: "cmd.exe",
        exists: () => false,
      });
      expect(spec.shell).toBe(false);
      expect(spec.command).toBe("cmd.exe");
      expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(spec.windowsVerbatimArguments).toBe(true);
      expect(spec.args[3]).toContain(escaped);
    }

    // Control characters / newlines / NUL must be rejected outright
    for (const badArg of ["foo\ncalc.exe", "foo\r\ncalc.exe", "foo\0bar", "foo\x1bbar"]) {
      expect(() => quoteWindowsCmdArg(badArg)).toThrow(/control or newline/i);
      expect(() =>
        buildAcpSpawnSpec("C:\\Tools\\custom.bat", ["acp", badArg], "win32", { comSpec: "cmd.exe", exists: () => false }),
      ).toThrow();
    }

    // Batch file path containing command injection metacharacters must be rejected
    expect(() =>
      buildAcpSpawnSpec('C:\\Tools\\evil" & calc.cmd', ["acp"], "win32", { comSpec: "cmd.exe", exists: () => false }),
    ).toThrow(/unsafe shell metacharacters/i);

    // Legitimate path with spaces & parentheses (e.g. Program Files (x86)) is accepted safely
    const x86 = buildAcpSpawnSpec("C:\\Program Files (x86)\\Vendor\\agent.cmd", ["acp"], "win32", {
      comSpec: "cmd.exe",
      exists: () => false,
    });
    expect(x86.shell).toBe(false);
    expect(x86.args[3]).toBe('""C:\\Program Files (x86)\\Vendor\\agent.cmd" acp"');
  });
});

describe("P1-7: Streaming memory bounds & process-tree grandchild cleanup", () => {
  it("scanStateVscdbStream extracts URIs spanning chunk boundaries in constant memory and deduplicates", async () => {
    const dir = makeTmp("sec-vscdb-");
    const dbPath = join(dir, "state.vscdb");
    // Place URIs specifically straddling 1024-byte chunk boundaries
    const pad1 = "x".repeat(1010);
    const pad2 = "y".repeat(1000);
    const uri1 = "file:///Users/alice/projects/cross-boundary-app";
    const uri2 = "file:///Users/alice/桌面/中文项目";
    const blob = `${pad1}{"folderUri":"${uri1}"}${pad2}${uri2}"${pad2}"folderUri":"${uri1}"`;
    writeFileSync(dbPath, blob, "utf8");

    const found: string[] = [];
    await scanStateVscdbStream(dbPath, (u) => found.push(u), { chunkBytes: 1024, overlapChars: 256 });
    expect(found).toContain(uri1);
    expect(found).toContain(uri2);
    expect(found.filter((u) => u === uri1)).toHaveLength(1);
  });

  it("streamMoveSessionCwd & streamMoveCodexSessionCwd match in-memory results byte-for-byte without whole-file split", async () => {
    const dir = makeTmp("sec-sync-");
    const claudeLines = [
      JSON.stringify({ type: "custom-title", customTitle: "Big Session" }),
      ...Array.from({ length: 1500 }, (_, i) =>
        JSON.stringify({
          type: "user",
          uuid: `u-${i}`,
          cwd: i % 3 === 0 ? "/Users/me/repo/sub" : "/Users/me/repo",
          text: `payload-${"z".repeat(120)}-${i}`,
        }),
      ),
      "non-json-trailing-line",
    ];
    const claudeRaw = `${claudeLines.join("\n")}\n`;
    const claudeSrc = join(dir, "claude.jsonl");
    const claudeDst = join(dir, "claude.out.jsonl");
    writeFileSync(claudeSrc, claudeRaw, "utf8");

    await streamMoveSessionCwd(claudeSrc, claudeDst, "/srv/work/repo");
    expect(readFileSync(claudeDst, "utf8")).toBe(moveSessionCwd(claudeRaw, "/srv/work/repo"));

    // Also test without trailing newline
    const noNlSrc = join(dir, "nonl.jsonl");
    const noNlDst = join(dir, "nonl.out.jsonl");
    const noNlRaw = claudeLines.slice(0, 5).join("\n");
    writeFileSync(noNlSrc, noNlRaw, "utf8");
    await streamMoveSessionCwd(noNlSrc, noNlDst, "/srv/work/repo");
    expect(readFileSync(noNlDst, "utf8")).toBe(moveSessionCwd(noNlRaw, "/srv/work/repo"));

    // Codex streaming cwd rewrite
    const codexRaw =
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "s1", cwd: "/Users/me/repo", runtime_workspace_roots: ["/Users/me/repo"] },
        }),
        ...Array.from({ length: 500 }, (_, i) => JSON.stringify({ type: "event_msg", ordinal: i })),
      ].join("\n") + "\n";
    const codexSrc = join(dir, "codex.jsonl");
    const codexDst = join(dir, "codex.out.jsonl");
    writeFileSync(codexSrc, codexRaw, "utf8");
    await streamMoveCodexSessionCwd(codexSrc, codexDst, "/srv/work/repo");
    expect(readFileSync(codexDst, "utf8")).toBe(moveCodexSessionCwd(codexRaw, "/srv/work/repo"));
  });

  it.skipIf(process.platform === "win32")(
    "kills descendant grandchild processes on blueprint-auto timeout and AcpStdioClient shutdown",
    async () => {
      const dir = makeTmp("sec-tree-");
      const pidFile1 = join(dir, "gc1.pid");
      const script1 = join(dir, "spawn-gc1.mjs");
      writeFileSync(
        script1,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });',
          `writeFileSync(${JSON.stringify(pidFile1)}, String(gc.pid));`,
          "setInterval(() => {}, 60000);",
        ].join("\n"),
        "utf8",
      );

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // 1. blueprint-auto runBlueprintGenerator timeout kills child + grandchild
      const res = await runBlueprintGenerator(script1, [], dir, 450);
      expect(res.failure).toBe("timeout");
      expect(existsSync(pidFile1)).toBe(true);
      const gcPid1 = Number(readFileSync(pidFile1, "utf8").trim());
      expect(gcPid1).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 200));
      expect(isAlive(gcPid1)).toBe(false);

      // 2. AcpStdioClient shutdown kills child + grandchild via process-tree.ts
      const pidFile2 = join(dir, "gc2.pid");
      const script2 = join(dir, "spawn-gc2.mjs");
      writeFileSync(
        script2,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });',
          `writeFileSync(${JSON.stringify(pidFile2)}, String(gc.pid));`,
          'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "ready", params: {} }) + "\\n");',
          "setInterval(() => {}, 60000);",
        ].join("\n"),
        "utf8",
      );

      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => {
        readyResolve = r;
      });
      const client = new AcpStdioClient({
        onServerRequest: () => {},
        onNotification: (msg) => {
          if (msg.method === "ready") readyResolve();
        },
        onStderr: () => {},
        onError: () => {},
        onExit: () => {},
      });
      client.spawn({ bin: process.execPath, flags: [script2], cwd: dir, env: process.env });
      await ready;

      const gcPid2 = Number(readFileSync(pidFile2, "utf8").trim());
      expect(gcPid2).toBeGreaterThan(0);
      expect(isAlive(gcPid2)).toBe(true);

      await new Promise<void>((resolve) => client.shutdown(resolve));
      await new Promise((r) => setTimeout(r, 200));
      expect(isAlive(gcPid2)).toBe(false);
    },
    20_000,
  );
});
