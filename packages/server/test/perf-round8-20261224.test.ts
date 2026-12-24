// Round 8 Performance Optimization regressions (2026-12-24):
// 1) Blueprint L1 cache + cross-replica invalidation
// 2) content-staging mergeDue 0-SQL Redis empty-set fast-path + idx_pending_deltas_doc_created
// 3) mind-resonance splitGraphSearchTerms 8-term cap & fetchGraphEntities L1 cache
// 4) Zero remaining sync readFileSync / gzipSync in hot server routes & maintenance jobs
// 5) K8s ndots: 2 & enterprise Postgres jit=off / wal_buffers=64MB / work_mem=32MB defaults
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";

import type { Db } from "../src/db/client";
import { IDEMPOTENT_INDEXES } from "../src/db/migrate";
import {
  codebaseBlueprintCopy,
  invalidateBlueprintCopyCache,
  resolveBusinessBlueprint,
} from "../src/services/business-blueprint";
import { mergeDue, resetStagingHintForTests, STAGED_DOCS_REDIS_KEY } from "../src/services/content-staging";
import {
  clearGraphEntityCacheForTests,
  fetchGraphEntities,
  splitGraphSearchTerms,
} from "../src/services/mind-resonance/retrieval";

const REPO_ROOT = resolve(__dirname, "../../..");

describe("Round 8 performance optimizations (2026-12-24)", () => {
  it("caches resolveBusinessBlueprint & codebaseBlueprintCopy per Db and invalidates cleanly on blueprint ingest", async () => {
    invalidateBlueprintCopyCache({ broadcast: false });
    const bizRow = {
      content: "# Business Blueprint: demo\n",
      syncedAt: "2026-12-24T10:00:00Z",
      projectId: "00000000-0000-0000-0000-000000000001",
      machineId: "00000000-0000-0000-0000-000000000002",
    };
    const codeRow = {
      content: "# Code Blueprint: demo\nCommit: `abcdef1` · Updated: `2026-12-24`\n",
      syncedAt: "2026-12-24T10:00:00Z",
      projectId: "00000000-0000-0000-0000-000000000001",
      machineId: "00000000-0000-0000-0000-000000000002",
      metadata: { sha: "abcdef1" },
    };

    let selectCount = 0;
    const queue = [[], [bizRow], [codeRow], [bizRow]];
    const fakeDb = {
      select: () => {
        selectCount++;
        const rows = queue.shift() ?? [];
        const chain: Record<string, unknown> = {};
        const ret = () => chain;
        for (const k of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin", "groupBy"]) chain[k] = ret;
        chain.then = (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res);
        return chain;
      },
    } as unknown as Db;

    const proj = { id: "00000000-0000-0000-0000-000000000001", title: "demo", slug: "demo" };
    // Negative lookups (null) are never cached so newly uploaded blueprints appear immediately
    expect(await resolveBusinessBlueprint(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"])).toBeNull();
    expect(selectCount).toBe(1);

    const r1 = await resolveBusinessBlueprint(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"]);
    const r2 = await resolveBusinessBlueprint(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"]);
    expect(r1?.[0]).toContain("# Business Blueprint: demo");
    expect(r2).toEqual(r1);
    expect(selectCount).toBe(2);

    const c1 = await codebaseBlueprintCopy(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"]);
    const c2 = await codebaseBlueprintCopy(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"]);
    expect(c1?.[0]).toContain("# Code Blueprint: demo");
    expect(c2).toEqual(c1);
    expect(selectCount).toBe(3);

    invalidateBlueprintCopyCache({ broadcast: false });
    const r3 = await resolveBusinessBlueprint(fakeDb, proj, ["00000000-0000-0000-0000-000000000002"]);
    expect(r3?.[0]).toContain("# Business Blueprint: demo");
    expect(selectCount).toBe(4);
  });

  it("skips redundant SQL in mergeDue when Redis staging set is bootstrapped & empty within safety sweep window", async () => {
    resetStagingHintForTests();
    let executeCalls = 0;
    const fakeDb = {
      execute: async () => {
        executeCalls++;
        return [];
      },
    } as unknown as Db;
    const kv = new Map<string, string>();
    const fakeRedis = {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      },
      scard: async (k: string) => (k === STAGED_DOCS_REDIS_KEY ? 0 : 0),
    } as unknown as Redis;
    kv.set("memento:staging:ready", "1");

    // 1st run executes the initial DB sweep
    const first = await mergeDue(fakeDb, 10, fakeRedis);
    expect(first).toEqual({ documents: 0, deltas: 0 });
    expect(executeCalls).toBe(1);

    // 2nd run immediately after hits Redis scard === 0 fast-path -> 0 SQL queries!
    const second = await mergeDue(fakeDb, 10, fakeRedis);
    expect(second).toEqual({ documents: 0, deltas: 0, skipped: true });
    expect(executeCalls).toBe(1);

    expect(IDEMPOTENT_INDEXES.some((s) => s.includes("idx_pending_deltas_doc_created"))).toBe(true);
  });

  it("caps trgm search branches to 8 longest terms and caches fetchGraphEntities per Db", async () => {
    clearGraphEntityCacheForTests();
    const { trgmTerms } = splitGraphSearchTerms([
      "aaa",
      "bbbb",
      "ccccc",
      "dddddd",
      "eeeeeee",
      "ffffffff",
      "ggggggggg",
      "hhhhhhhhhh",
      "iiiiiiiiiii",
      "jjjjjjjjjjjj",
    ]);
    expect(trgmTerms).toHaveLength(8);
    expect(trgmTerms[0]).toBe("jjjjjjjjjjjj");
    expect(trgmTerms).not.toContain("aaa");

    let queries = 0;
    const fakeDb = {
      select: () => {
        queries++;
        const chain: Record<string, unknown> = {};
        const ret = () => chain;
        for (const k of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin"]) chain[k] = ret;
        chain.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
        return chain;
      },
    } as unknown as Db;

    const u = { id: "00000000-0000-0000-0000-000000000099" };
    await fetchGraphEntities(fakeDb, u, ["memento", "postgres"], 5, "memento");
    expect(queries).toBe(1);
    await fetchGraphEntities(fakeDb, u, ["memento", "postgres"], 5, "memento");
    expect(queries).toBe(1);
  });

  it("eliminates sync readFileSync in profile.ts & gzipSync in maintenance-jobs.ts and sets k8s ndots:2 & Postgres tuning", () => {
    const profileSrc = readFileSync(resolve(REPO_ROOT, "packages/server/src/routes/profile.ts"), "utf8");
    expect(profileSrc).not.toContain("readFileSync");
    expect(profileSrc).toContain('from "node:fs/promises"');

    const maintSrc = readFileSync(resolve(REPO_ROOT, "packages/server/src/services/scheduler/maintenance-jobs.ts"), "utf8");
    expect(maintSrc).not.toContain("gzipSync");
    expect(maintSrc).toContain("gzipAsync");

    const apiTsYaml = readFileSync(resolve(REPO_ROOT, "deploy/k8s/api-ts.yaml"), "utf8");
    const apiWorkerYaml = readFileSync(resolve(REPO_ROOT, "deploy/k8s/api-worker.yaml"), "utf8");
    expect(apiTsYaml).toContain("name: ndots");
    expect(apiTsYaml).toContain('value: "2"');
    expect(apiWorkerYaml).toContain("name: ndots");
    expect(apiWorkerYaml).toContain('value: "2"');

    const composeYaml = readFileSync(resolve(REPO_ROOT, "deploy/enterprise/docker-compose.yml"), "utf8");
    expect(composeYaml).toContain("POSTGRES_WORK_MEM:-32MB");
    expect(composeYaml).toContain("POSTGRES_WAL_BUFFERS:-64MB");
    expect(composeYaml).toContain("POSTGRES_JIT:-off");
  });
});
