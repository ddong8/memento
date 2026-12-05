import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { P2PHost } from "../src/p2p.js";

import {
  claudeProjectDirName,
  exportClaudeSession,
  exportCodexSession,
  fetchClaudeSession,
  fetchCodexSession,
  findClaudeSession,
  findCodexSession,
  moveCodexSessionCwd,
  moveSessionCwd,
  type SessionRelay,
} from "../src/session-sync.js";

const SID = "4ffa3fac-1111-2222-3333-444455556666";

const line = (o: Record<string, unknown>) => JSON.stringify(o);
const transcript = (cwd: string, uuids: string[]) =>
  [line({ type: "custom-title", customTitle: "Memento: t", sessionId: SID }), ...uuids.map((u) => line({ type: "user", uuid: u, cwd, sessionId: SID }))].join("\n") + "\n";

function home(): string {
  return mkdtempSync(join(tmpdir(), "memento-sess-"));
}

function put(h: string, cwd: string, text: string): string {
  const dir = join(h, ".claude", "projects", claudeProjectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${SID}.jsonl`);
  writeFileSync(path, text);
  return path;
}

/** The source device's side of a direct (WebRTC) transfer, over loopback. */
const p2pHost = new P2PHost();
afterAll(() => p2pHost.dispose());

/** The server and the source device behind it, as the executor's relay sees them. */
function relayTo(sourceHome: string, direct?: "works" | "declined"): SessionRelay & { ops: string[] } {
  const ops: string[] = [];
  let file = "";
  const fn = (async (op: string, body: Record<string, unknown>) => {
    ops.push(op);
    if (op === "session") {
      const r = await exportClaudeSession(String(body.session_id), sourceHome);
      file = r.path;
      return { size: r.size, last_uuid: r.last_uuid, token: "t1", ...(direct ? { ice_servers: [] } : {}) };
    }
    if (op === "p2p") {
      if (direct === "declined") throw new Error("源设备没有应答直连");
      return { sdp: (await p2pHost.answer(String(body.sdp), [])).sdp, path: file };
    }
    if (op === "chunk") {
      const buf = readFileSync(file).subarray(Number(body.offset), Number(body.offset) + Number(body.length));
      return { data_b64: buf.toString("base64"), bytes_read: buf.length };
    }
    throw new Error(`unexpected ${op}`);
  }) as unknown as SessionRelay & { ops: string[] };
  fn.ops = ops;
  return fn;
}

describe("a Claude Code session continued on another device", () => {
  it("Claude Code's folder for a directory dashes everything but letters and digits", () => {
    expect(claudeProjectDirName("/home/opc/.memento/workspaces/e91345181eb9/memento")).toBe("-home-opc--memento-workspaces-e91345181eb9-memento");
    expect(claudeProjectDirName("C:\\Users\\me\\repo")).toBe("C--Users-me-repo");
  });

  it("moves the transcript's working directory, subfolders included, and leaves other lines alone", () => {
    const text = [line({ type: "user", uuid: "a", cwd: "/Users/me/repo" }), line({ type: "user", uuid: "b", cwd: "/Users/me/repo/sub" }), "not json", line({ type: "x", cwd: "/elsewhere" })].join("\n");
    const out = moveSessionCwd(text, "/home/opc/ws/repo").split("\n");
    expect(JSON.parse(out[0]!).cwd).toBe("/home/opc/ws/repo");
    expect(JSON.parse(out[1]!).cwd).toBe("/home/opc/ws/repo/sub");
    expect(out[2]).toBe("not json");
    expect(JSON.parse(out[3]!).cwd).toBe("/elsewhere");
    // A Windows source onto a posix executor
    const win = moveSessionCwd(line({ uuid: "a", cwd: "C:\\Users\\me\\repo" }) + "\n" + line({ uuid: "b", cwd: "C:\\Users\\me\\repo\\src" }), "/w/repo");
    expect(win.split("\n").map((l) => JSON.parse(l).cwd)).toEqual(["/w/repo", "/w/repo/src"]);
  });

  it("fetches the session into this directory's folder so claude -r resumes it", async () => {
    const mac = home();
    const vps = home();
    put(mac, "/Users/me/repo", transcript("/Users/me/repo", ["u1", "u2"]));
    const relay = relayTo(mac);
    const got = await fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay, home: vps });
    expect(got.status).toBe("fetched");
    expect(got.path).toBe(join(vps, ".claude", "projects", "-home-opc-ws-repo", `${SID}.jsonl`));
    const lines = readFileSync(got.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].customTitle).toBe("Memento: t");
    expect(lines.slice(1).map((l) => [l.uuid, l.cwd])).toEqual([["u1", "/home/opc/ws/repo"], ["u2", "/home/opc/ws/repo"]]);
    expect(await findClaudeSession(SID, vps)).toBe(got.path);
  });

  it("fetches a big session straight from the source over WebRTC when the server offers it", async () => {
    const mac = home();
    const vps = home();
    const uuids = Array.from({ length: 4000 }, (_, i) => `u${i}-${"x".repeat(80)}`);
    put(mac, "/Users/me/repo", transcript("/Users/me/repo", uuids));
    const relay = relayTo(mac, "works");
    const got = await fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay, home: vps });
    expect(got.status).toBe("fetched");
    expect(got.direct).toBe(got.bytes);
    expect(relay.ops).toEqual(["session", "p2p"]);
    const lines = readFileSync(got.path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(uuids.length + 1);
    expect(JSON.parse(lines[lines.length - 1]!).cwd).toBe("/home/opc/ws/repo");
  }, 30_000);

  it("falls back to the server when no direct path comes up", async () => {
    const mac = home();
    const vps = home();
    const uuids = Array.from({ length: 4000 }, (_, i) => `u${i}-${"x".repeat(80)}`);
    put(mac, "/Users/me/repo", transcript("/Users/me/repo", uuids));
    const relay = relayTo(mac, "declined");
    const got = await fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay, home: vps });
    expect(got.direct).toBeUndefined();
    expect(relay.ops[0]).toBe("session");
    expect(relay.ops[1]).toBe("p2p");
    expect(relay.ops.slice(2).every((o) => o === "chunk")).toBe(true);
    expect(readFileSync(got.path, "utf8").trim().split("\n")).toHaveLength(uuids.length + 1);
  }, 30_000);

  it("keeps a copy here that already has the source's last entry (the session went on here)", async () => {
    const mac = home();
    const vps = home();
    put(mac, "/Users/me/repo", transcript("/Users/me/repo", ["u1", "u2"]));
    const here = put(vps, "/home/opc/ws/repo", transcript("/home/opc/ws/repo", ["u1", "u2", "u3"]));
    const relay = relayTo(mac);
    const got = await fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay, home: vps });
    expect(got.status).toBe("current");
    expect(relay.ops).toEqual(["session"]);
    expect(readFileSync(here, "utf8")).toContain('"uuid":"u3"');
  });

  it("replaces a copy here that is behind, setting it aside rather than deleting it", async () => {
    const mac = home();
    const vps = home();
    put(mac, "/Users/me/repo", transcript("/Users/me/repo", ["u1", "u2", "u3"]));
    const stale = put(vps, "/old/place", transcript("/old/place", ["u1"]));
    const got = await fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay: relayTo(mac), home: vps });
    expect(got.status).toBe("fetched");
    expect(readFileSync(got.path, "utf8")).toContain('"uuid":"u3"');
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(join(stale, "..")).some((n) => n.startsWith(`${SID}.jsonl.moved-`))).toBe(true);
    expect(await findClaudeSession(SID, vps)).toBe(got.path);
  });

  it("a session the source doesn't have, or a bad id, is an error", async () => {
    const mac = home();
    await expect(fetchClaudeSession({ sessionId: SID, sourceDeviceId: "mac", workDir: "/w", relay: relayTo(mac), home: home() })).rejects.toThrow(/没有会话/);
    await expect(fetchClaudeSession({ sessionId: "../../etc", sourceDeviceId: "mac", workDir: "/w", relay: relayTo(mac), home: home() })).rejects.toThrow(/会话号不对/);
  });
});

const CODEX_SID = "01a1abb3-cc0e-7072-96bb-9d4ed32b5ce2";

function codexTranscript(cwd: string, turns: string[]): string {
  return (
    [
      line({ type: "session_meta", payload: { id: CODEX_SID, cwd, runtime_workspace_roots: [cwd] } }),
      ...turns.map((t, i) => line({ timestamp: `2026-12-06T00:00:0${i}.000Z`, ordinal: i + 1, type: "event_msg", payload: { type: "user_message", message: t } })),
    ].join("\n") + "\n"
  );
}

function putCodex(h: string, relDir: string, text: string, archived = false): string {
  const base = archived ? join(h, ".codex", "archived_sessions") : join(h, ".codex", "sessions", relDir);
  mkdirSync(base, { recursive: true });
  const path = join(base, `rollout-2026-12-06T00-00-00-${CODEX_SID}.jsonl`);
  writeFileSync(path, text);
  return path;
}

function codexRelayTo(sourceHome: string, direct?: "works" | "declined"): SessionRelay & { ops: string[] } {
  const ops: string[] = [];
  let file = "";
  const fn = (async (op: string, body: Record<string, unknown>) => {
    ops.push(op);
    if (op === "session") {
      expect(body.tool).toBe("codex");
      const r = await exportCodexSession(String(body.session_id), sourceHome);
      file = r.path;
      return { size: r.size, last_uuid: r.last_uuid, relative_path: r.relative_path, token: "tc1", ...(direct ? { ice_servers: [] } : {}) };
    }
    if (op === "p2p") {
      if (direct === "declined") throw new Error("源设备没有应答直连");
      return { sdp: (await p2pHost.answer(String(body.sdp), [])).sdp, path: file };
    }
    if (op === "chunk") {
      const buf = readFileSync(file).subarray(Number(body.offset), Number(body.offset) + Number(body.length));
      return { data_b64: buf.toString("base64"), bytes_read: buf.length };
    }
    throw new Error(`unexpected ${op}`);
  }) as unknown as SessionRelay & { ops: string[] };
  fn.ops = ops;
  return fn;
}

describe("a Codex session continued on another device", () => {
  it("moves session_meta cwd & runtime_workspace_roots without altering other lines", () => {
    const out = moveCodexSessionCwd(codexTranscript("/Users/me/repo", ["hello"]), "/home/opc/ws/repo").trim().split("\n");
    expect(JSON.parse(out[0]!).payload.cwd).toBe("/home/opc/ws/repo");
    expect(JSON.parse(out[0]!).payload.runtime_workspace_roots).toEqual(["/home/opc/ws/repo"]);
    expect(JSON.parse(out[1]!).payload.message).toBe("hello");
  });

  it("fetches a Codex rollout into ~/.codex/sessions, keeps local-ahead copies, and updates state_5.sqlite", async () => {
    const mac = home();
    const vps = home();
    putCodex(mac, "2026/12/06", codexTranscript("/Users/me/repo", ["t1", "t2"]));

    // 1) Initial fetch onto VPS
    const relay = codexRelayTo(mac);
    const got = await fetchCodexSession({ sessionId: CODEX_SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay, home: vps });
    expect(got.status).toBe("fetched");
    expect(got.path).toBe(join(vps, ".codex", "sessions", "2026", "12", "06", `rollout-2026-12-06T00-00-00-${CODEX_SID}.jsonl`));
    expect(await findCodexSession(CODEX_SID, vps)).toBe(got.path);
    const firstMeta = JSON.parse(readFileSync(got.path, "utf8").split("\n")[0]!);
    expect(firstMeta.payload.cwd).toBe("/home/opc/ws/repo");

    // 2) VPS moves ahead -> keeps local copy untouched
    writeFileSync(got.path, codexTranscript("/home/opc/ws/repo", ["t1", "t2", "t3"]));
    const relay2 = codexRelayTo(mac);
    const kept = await fetchCodexSession({ sessionId: CODEX_SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo", relay: relay2, home: vps });
    expect(kept.status).toBe("current");
    expect(relay2.ops).toEqual(["session"]);
    expect(readFileSync(got.path, "utf8")).toContain('"message":"t3"');

    // 3) Mac moves ahead + state_5.sqlite exists on VPS -> replaces file and updates state_5.sqlite rollout_path & cwd
    putCodex(mac, "2026/12/06", codexTranscript("/Users/me/repo", ["t1", "t2", "t3", "t4"]));
    const sqliteMod = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined; run: (...args: unknown[]) => void };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    const stateDb = join(vps, ".codex", "state_5.sqlite");
    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(stateDb);
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL);");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(CODEX_SID, "/stale/path.jsonl", "/stale/cwd");
      db.close();
    }

    const updated = await fetchCodexSession({ sessionId: CODEX_SID, sourceDeviceId: "mac", workDir: "/home/opc/ws/repo2", relay: codexRelayTo(mac), home: vps });
    expect(updated.status).toBe("fetched");
    expect(readFileSync(updated.path, "utf8")).toContain('"message":"t4"');
    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(stateDb);
      const row = db.prepare("SELECT rollout_path, cwd FROM threads WHERE id = ?").get(CODEX_SID);
      expect(row).toEqual({ rollout_path: updated.path, cwd: "/home/opc/ws/repo2" });
      db.close();
    }
  });

  it("finds archived Codex sessions and rejects missing or unsafe session ids", async () => {
    const mac = home();
    const vps = home();
    putCodex(mac, "", codexTranscript("/Users/me/repo", ["archived-turn"]), true);
    const got = await fetchCodexSession({ sessionId: CODEX_SID, sourceDeviceId: "mac", workDir: "/w", relay: codexRelayTo(mac), home: vps });
    expect(got.status).toBe("fetched");
    expect(readFileSync(got.path, "utf8")).toContain("archived-turn");

    await expect(fetchCodexSession({ sessionId: "11111111-2222-3333-4444-555555555555", sourceDeviceId: "mac", workDir: "/w", relay: codexRelayTo(mac), home: vps })).rejects.toThrow(/没有会话/);
    await expect(fetchCodexSession({ sessionId: "../../etc", sourceDeviceId: "mac", workDir: "/w", relay: codexRelayTo(mac), home: vps })).rejects.toThrow(/会话号不对/);
  });
});
