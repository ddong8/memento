import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { CollectorConfig } from "../src/config.js";
import { IngestClient } from "../src/ingest.js";
import { ensureWorkbuddyCliInstalled } from "../src/workbuddy.js";
import { ensureWorkbuddyCliInstalled as ensureFromSubmodule } from "../src/workbuddy/discovery.js";
import { workbuddyProjectDirName as dirNameFromSubmodule } from "../src/workbuddy/paths.js";

function makeConfig(overrides: Partial<CollectorConfig> = {}): CollectorConfig {
  return {
    serverUrl: "https://mem.example.com",
    token: "tok-test-1",
    deviceId: "dev-1",
    deviceName: "mac-mini",
    platform: "Darwin",
    extraWatchDirs: [],
    ...overrides,
  };
}

describe("IngestClient ETag / If-None-Match 304 caching", () => {
  it("caches ETag for fetchProfileInjection, fetchUserBlueprint, and fetchSkillInjection and returns cloned values on 304", async () => {
    const seenIfNoneMatch: Array<{ url: string; inm: string | null }> = [];
    let profileCalls = 0;
    let blueprintCalls = 0;
    let skillsCalls = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const inm = headers.get("If-None-Match");
      seenIfNoneMatch.push({ url, inm });

      if (url.endsWith("/api/profile/injection")) {
        profileCalls += 1;
        if (inm === '"prof-v1"') {
          return new Response(null, { status: 304, headers: { ETag: '"prof-v1"' } });
        }
        return new Response(
          JSON.stringify({
            version: 7,
            block: "<!-- memento -->",
            targets: ["claude_code", "codex"],
            guards: { completion_evidence: ["claude_code"] },
          }),
          { status: 200, headers: { "Content-Type": "application/json", ETag: '"prof-v1"' } },
        );
      }

      if (url.endsWith("/api/profile/blueprint")) {
        blueprintCalls += 1;
        if (inm === 'W/"ubp-hash-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify({ hash: "h1", markdown: "# User Blueprint" }), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: 'W/"ubp-hash-1"' },
        });
      }

      if (url.endsWith("/api/skills/injection")) {
        skillsCalls += 1;
        if (inm === '"skills-1"' && skillsCalls === 2) {
          return new Response(null, { status: 304 });
        }
        const ver = skillsCalls >= 3 ? 2 : 1;
        return new Response(
          JSON.stringify({
            skills: [{ slug: `skill-${ver}` }],
            targets: ["claude_code"],
          }),
          { status: 200, headers: { "Content-Type": "application/json", ETag: `"skills-${ver}"` } },
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new IngestClient(makeConfig(), () => {}, fakeFetch);

    // 1. Initial 200 responses populate ETag cache; mutating returned objects must not corrupt cached copies
    const prof1 = await client.fetchProfileInjection();
    expect(prof1?.version).toBe(7);
    expect(prof1?.targets).toEqual(["claude_code", "codex"]);
    prof1!.targets!.push("mutated-by-caller");
    prof1!.guards!.completion_evidence!.push("mutated-guard");

    const prof2 = await client.fetchProfileInjection();
    expect(profileCalls).toBe(2);
    expect(prof2?.targets).toEqual(["claude_code", "codex"]);
    expect(prof2?.guards?.completion_evidence).toEqual(["claude_code"]);
    // Mutating 304 response also must not corrupt subsequent 304 responses
    prof2!.targets!.push("mutated-on-304");
    const prof3 = await client.fetchProfileInjection();
    expect(prof3?.targets).toEqual(["claude_code", "codex"]);

    // 2. fetchUserBlueprint uses Weak ETag seamlessly
    const ubp1 = await client.fetchUserBlueprint();
    const ubp2 = await client.fetchUserBlueprint();
    expect(blueprintCalls).toBe(2);
    expect(ubp1).toEqual({ hash: "h1", markdown: "# User Blueprint" });
    expect(ubp2).toEqual({ hash: "h1", markdown: "# User Blueprint" });
    expect(ubp2).not.toBe(ubp1);

    // 3. fetchSkillInjection handles 200 -> 304 -> 200 (updated ETag) -> next poll sends new ETag
    const sk1 = await client.fetchSkillInjection();
    expect(sk1?.skills).toEqual([{ slug: "skill-1" }]);
    const sk2 = await client.fetchSkillInjection();
    expect(sk2?.skills).toEqual([{ slug: "skill-1" }]);
    const sk3 = await client.fetchSkillInjection();
    expect(sk3?.skills).toEqual([{ slug: "skill-2" }]);
    await client.fetchSkillInjection();

    const skillInms = seenIfNoneMatch.filter((x) => x.url.endsWith("/api/skills/injection")).map((x) => x.inm);
    expect(skillInms).toEqual([null, '"skills-1"', '"skills-1"', '"skills-2"']);
  });

  it("clears cached ETag when 200 omits ETag header and preserves cache intact across 5xx / network errors", async () => {
    const sentInms: Array<string | null> = [];
    let step = 0;

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      step += 1;
      sentInms.push(new Headers(init?.headers).get("If-None-Match"));
      if (step === 1) {
        return new Response(JSON.stringify({ hash: "v1", markdown: "bp1" }), {
          status: 200,
          headers: { ETag: '"etag-1"' },
        });
      }
      if (step === 2) {
        return new Response("gateway error", { status: 502 });
      }
      if (step === 3) {
        throw new Error("socket hang up");
      }
      if (step === 4) {
        // Cache survived steps 2 & 3!
        return new Response(null, { status: 304 });
      }
      if (step === 5) {
        // Server responds 200 WITHOUT an ETag header -> cache entry must be cleared
        return new Response(JSON.stringify({ hash: "v2", markdown: "bp2" }), { status: 200 });
      }
      // Step 6: no If-None-Match should be sent because step 5 cleared the ETag
      return new Response(JSON.stringify({ hash: "v3", markdown: "bp3" }), { status: 200 });
    }) as typeof fetch;

    const client = new IngestClient(makeConfig(), () => {}, fakeFetch);

    expect(await client.fetchUserBlueprint()).toEqual({ hash: "v1", markdown: "bp1" });
    expect(await client.fetchUserBlueprint()).toBeNull();
    expect(await client.fetchUserBlueprint()).toBeNull();
    expect(await client.fetchUserBlueprint()).toEqual({ hash: "v1", markdown: "bp1" });
    expect(await client.fetchUserBlueprint()).toEqual({ hash: "v2", markdown: "bp2" });
    expect(await client.fetchUserBlueprint()).toEqual({ hash: "v3", markdown: "bp3" });

    expect(sentInms).toEqual([null, '"etag-1"', '"etag-1"', '"etag-1"', '"etag-1"', null]);
  });

  it("bounds ETag cache to 16 entries (LRU) and clears cache on serverUrl or token change", async () => {
    const seen = new Map<string, Array<string | null>>();
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const inm = new Headers(init?.headers).get("If-None-Match");
      seen.set(path, [...(seen.get(path) ?? []), inm]);
      if (inm) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ path }), {
        status: 200,
        headers: { ETag: `"tag-${path}"` },
      });
    }) as typeof fetch;

    const client = new IngestClient(makeConfig(), () => {}, fakeFetch);
    const getJson = (p: string) => (client as unknown as { getJson: <T>(path: string) => Promise<T | null> }).getJson<{ path: string }>(p);

    // Insert 16 entries (/p0 .. /p15)
    for (let i = 0; i < 16; i++) {
      expect(await getJson(`/p${i}`)).toEqual({ path: `/p${i}` });
    }
    // Touch /p0 via 304 so /p1 becomes the oldest entry
    expect(await getJson("/p0")).toEqual({ path: "/p0" });
    // Insert 17th entry (/p16) -> evicts /p1
    expect(await getJson("/p16")).toEqual({ path: "/p16" });

    // /p0 is still cached (sends If-None-Match), while /p1 was evicted (sends null)
    await getJson("/p0");
    await getJson("/p1");
    expect(seen.get("/p0")).toEqual([null, '"\x74ag-/p0"', '"\x74ag-/p0"']);
    expect(seen.get("/p1")).toEqual([null, null]);

    // Changing token clears ETag cache
    client.updateConfig(makeConfig({ token: "tok-test-2" }));
    await getJson("/p0");
    expect(seen.get("/p0")).toEqual([null, '"tag-/p0"', '"tag-/p0"', null]);
  });
});

describe("decomposed workbuddy submodules", () => {
  it("resolves assets/workbuddy_cli.mjs cleanly from workbuddy/discovery.ts and re-exports match", async () => {
    expect(ensureWorkbuddyCliInstalled).toBe(ensureFromSubmodule);
    expect(dirNameFromSubmodule("/tmp/demo-project")).toContain("demo-project");

    const home = await mkdtemp(join(tmpdir(), "wb-cli-install-"));
    try {
      await ensureWorkbuddyCliInstalled(home);
      const installed = await readFile(join(home, ".workbuddy", "bin", "workbuddy_cli.mjs"), "utf8");
      expect(installed).toContain("discoverGateway");
      expect(installed).toContain("/api/v1/acp/connect");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
