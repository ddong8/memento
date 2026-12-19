import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Cluster, ClusterUnavailable, PREFIX } from "../src/services/cluster";

// Ported from server/tests/test_cluster.py: coordination between api replicas — two Cluster instances on one real
// Redis: calls run on the target replica, messages arrive in order, ownership and claims, locks, mutexes renewed
// while held, leases handed over, ordered writes; and without Redis everything stays local (2026-12-04).
const REDIS = process.env.MEMENTO_TEST_REDIS_URL;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !check()) await wait(20);
};

describe.skipIf(!REDIS)("two replicas on one Redis", () => {
  let a: Cluster;
  let b: Cluster;
  const seen: [string, Record<string, unknown>][] = [];
  const tag = crypto.randomUUID().slice(0, 6);
  beforeEach(async () => {
    seen.length = 0;
    a = new Cluster(`pod-a-${tag}`);
    b = new Cluster(`pod-b-${tag}`);
    b.on(`${PREFIX}test-${tag}`, (ch, m) => void seen.push([ch, m]));
    b.onPattern(`${PREFIX}task-${tag}:*`, (ch, m) => void seen.push([ch, m]));
    b.op("double", async (p) => Number(p.n) * 2);
    b.op("boom", async () => {
      throw new Error("nope");
    });
    await a.start(REDIS!);
    await b.start(REDIS!);
  });
  afterEach(async () => {
    await a.stop();
    await b.stop();
  });

  it("a call runs on the target replica; one nobody listens for fails at once", async () => {
    expect(await a.call(b.podId, "double", { n: 21 }, 2000)).toBe(42);
    await expect(a.call(b.podId, "boom", {}, 2000)).rejects.toThrow(/nope/);
    const t0 = Date.now();
    await expect(a.call(`pod-gone-${tag}`, "double", { n: 1 }, 5000)).rejects.toBeInstanceOf(ClusterUnavailable);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await a.alive(b.podId)).toBe(true);
    expect(await a.alive(`pod-gone-${tag}`)).toBe(false);
  });

  it("messages arrive in order on exact and pattern channels", async () => {
    for (let i = 0; i < 30; i++) a.publish(`${PREFIX}task-${tag}:t1`, { i });
    a.publish(`${PREFIX}test-${tag}`, { hello: 1 });
    await until(() => seen.length >= 31);
    expect(seen.filter(([ch]) => ch === `${PREFIX}task-${tag}:t1`).map(([, m]) => m.i)).toEqual([...Array(30).keys()]);
    expect(seen).toContainEqual([`${PREFIX}test-${tag}`, { hello: 1, origin: a.podId }]);
  });

  it("only one contender can replace the probed owner, even after a delayed heartbeat", async () => {
    const key = "askrun:" + crypto.randomUUID();
    await a.own(key, 60, "old/run");
    const results = await Promise.all([a.transfer(key, "old/run", "a/run"), b.transfer(key, "old/run", "b/run")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await a["heartbeat"]();
    expect(await b.redis!.get(PREFIX + key)).toBe(results[0] ? "a/run" : "b/run");
  });

  it("ownership: only the owner disowns; claims tell holders on one replica apart", async () => {
    const key = `device-${tag}:mini`;
    await a.own(key);
    expect(await b.owner(key)).toBe(a.podId);
    expect(await b.claim(key)).toBe(false);
    expect(await b.owners(`device-${tag}:`)).toEqual({ [key]: a.podId });
    await b.disown(key);
    expect(await b.owner(key)).toBe(a.podId);
    await a.disown(key);
    expect(await b.owner(key)).toBeNull();
    expect(await b.claim(key)).toBe(true);

    const run = `askrun-${tag}:c`;
    expect(await a.claim(run, 60, `${a.podId}/run1`)).toBe(true);
    expect(await a.claim(run, 60, `${a.podId}/run2`)).toBe(false);
    expect(await b.claim(run, 60, `${b.podId}/run3`)).toBe(false);
    await a.disown(run, `${a.podId}/run2`);
    expect(await b.owner(run)).toBe(`${a.podId}/run1`);
    await a.disown(run, `${a.podId}/run1`);
    expect(await b.claim(run, 60, `${b.podId}/run3`)).toBe(true);
  });

  it("locks, mutexes renewed while held, and leases handed over", async () => {
    const token = await a.tryLock(`merge-${tag}`, 5);
    expect(token).toBeTruthy();
    expect(await b.tryLock(`merge-${tag}`, 5)).toBeNull();
    await a.unlock(`merge-${tag}`, token!);
    expect(await b.tryLock(`merge-${tag}`, 5)).toBeTruthy();

    const m = await a.mutex(`export-${tag}`, 1.5);
    expect(m).not.toBeNull();
    await wait(2200); // past the ttl: renewed in the background, still held
    expect(await b.mutex(`export-${tag}`, 1.5)).toBeNull();
    await m!.release();
    const m2 = await b.mutex(`export-${tag}`, 1.5);
    expect(m2).not.toBeNull();
    await m2!.release();

    expect(await a.holdLease(`pulse-${tag}`, 0.3)).toBe(true);
    expect(await b.holdLease(`pulse-${tag}`, 0.3)).toBe(false);
    expect(await a.holdLease(`pulse-${tag}`, 0.3)).toBe(true); // renewal by the holder
    await wait(400); // the holder stopped renewing (it died)
    expect(await b.holdLease(`pulse-${tag}`, 0.3)).toBe(true);

    expect(await a.holdLease(`plans-${tag}`, 60)).toBe(true);
    await b.releaseLease(`plans-${tag}`); // not the holder: nothing happens
    expect(await b.holdLease(`plans-${tag}`, 60)).toBe(false);
    await a.releaseLease(`plans-${tag}`); // handed over now
    expect(await b.holdLease(`plans-${tag}`, 60)).toBe(true);
  }, 10_000);

  it("writes and messages keep their order", async () => {
    const key = `memento:cl:order-${tag}`;
    for (let i = 0; i < 50; i++) a.write((r) => r.rpush(key, String(i)));
    await a.flush();
    expect(await a.redis!.lrange(key, 0, -1)).toEqual([...Array(50).keys()].map(String));
    await a.redis!.del(key);
  });
});

describe("one replica without Redis", () => {
  it("keeps everything local when no Redis URL is configured", async () => {
    const c = new Cluster("solo");
    c.op("echo", async (p) => p);
    await c.start(""); // explicit single-process / MEMENTO_REDIS_URL=none mode
    expect(c.redis).toBeNull();
    expect(await c.call("solo", "echo", { x: 1 })).toEqual({ x: 1 });
    await expect(c.call("other", "echo", {})).rejects.toBeInstanceOf(ClusterUnavailable);
    const token = await c.tryLock("anything", 1);
    expect(token).toBeTruthy();
    expect(await c.tryLock("anything", 1)).toBeNull(); // still exclusive within the process
    expect(await c.locked("anything")).toBe(true);
    await c.unlock("anything", token!);
    expect(await c.locked("anything")).toBe(false);
    const m = await c.mutex("export:u1", 1.5);
    await wait(2200);
    expect(await c.mutex("export:u1", 1.5)).toBeNull(); // renewed while held
    await m!.release();
    expect(await c.holdLease("pulse", 1)).toBe(true);
    expect(await c.claim("askrun:x", 60, "solo/run1")).toBe(true);
    expect(await c.claim("askrun:x", 60, "solo/run2")).toBe(false);
    c.publish("x", { a: 1 }); // nothing to do
    await c.stop();
  }, 15_000);

  it("fails closed on tryLock/mutex/holdLease when Redis is configured but unreachable (no split-brain fallback)", async () => {
    const c = new Cluster("multi-replica-degraded");
    await c.start("redis://127.0.0.1:1"); // configured multi-replica mode, Redis unreachable
    expect(c.configured).toBe(true);
    expect(c.available).toBe(false);
    expect(await c.tryLock("scheduled-job", 60)).toBeNull();
    expect(await c.mutex("scheduled-job", 60)).toBeNull();
    expect(await c.holdLease("pulse", 60)).toBe(false);
    expect(await c.claim("askrun:x", 60, "pod/run1")).toBe(false);
    await c.stop();
  }, 15_000);
});
