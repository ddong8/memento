// Unified Redis + bounded local LRU+TTL fallback key-value store for single-replica & Redis-degraded paths.
import type { Redis } from "ioredis";

import { formatErr, logWarnThrottled } from "./throttled-log";

export interface ResilientKvOptions {
  /** Namespace name used for structured fallback warning logs. */
  name: string;
  /** Maximum entries retained in the process-local LRU fallback map. */
  maxEntries?: number;
  /** Default TTL in seconds when not specified per write. */
  defaultTtlSeconds?: number;
  /** Getter returning the active Redis client (or null when unavailable/standalone). */
  getRedis: () => Redis | null;
}

interface LocalEntry {
  value: string;
  expiresAt: number;
}

export class ResilientKv {
  private readonly local = new Map<string, LocalEntry>();
  private readonly maxEntries: number;
  private readonly defaultTtlSeconds: number;

  constructor(private readonly opts: ResilientKvOptions) {
    this.maxEntries = Math.max(16, opts.maxEntries ?? 2000);
    this.defaultTtlSeconds = Math.max(1, opts.defaultTtlSeconds ?? 3600);
  }

  private pruneLocal(nowMs = Date.now()): void {
    for (const [k, v] of this.local) {
      if (v.expiresAt <= nowMs) this.local.delete(k);
    }
    while (this.local.size >= this.maxEntries) {
      const oldest = this.local.keys().next().value;
      if (oldest === undefined) break;
      this.local.delete(oldest);
    }
  }

  private setLocal(key: string, value: string, ttlSeconds: number): void {
    const now = Date.now();
    if (!this.local.has(key) && this.local.size >= this.maxEntries) {
      this.pruneLocal(now);
    }
    this.local.delete(key);
    this.local.set(key, { value, expiresAt: now + Math.max(1, ttlSeconds) * 1000 });
  }

  private getLocal(key: string): string | null {
    const hit = this.local.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.local.delete(key);
      return null;
    }
    // Refresh LRU order
    this.local.delete(key);
    this.local.set(key, hit);
    return hit.value;
  }

  async set(key: string, value: string, ttlSeconds = this.defaultTtlSeconds): Promise<void> {
    const r = this.opts.getRedis();
    if (r) {
      try {
        await r.set(key, value, "EX", Math.max(1, Math.trunc(ttlSeconds)));
        return;
      } catch (err) {
        logWarnThrottled(`resilient_kv:${this.opts.name}:set`, "redis_kv_fallback", {
          store: this.opts.name,
          op: "set",
          error: formatErr(err),
        });
      }
    }
    this.setLocal(key, value, ttlSeconds);
  }

  async get(key: string): Promise<string | null> {
    const r = this.opts.getRedis();
    if (r) {
      try {
        return await r.get(key);
      } catch (err) {
        logWarnThrottled(`resilient_kv:${this.opts.name}:get`, "redis_kv_fallback", {
          store: this.opts.name,
          op: "get",
          error: formatErr(err),
        });
      }
    }
    return this.getLocal(key);
  }

  async del(key: string): Promise<void> {
    this.local.delete(key);
    const r = this.opts.getRedis();
    if (r) {
      try {
        await r.del(key);
      } catch (err) {
        logWarnThrottled(`resilient_kv:${this.opts.name}:del`, "redis_kv_fallback", {
          store: this.opts.name,
          op: "del",
          error: formatErr(err),
        });
      }
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds = this.defaultTtlSeconds): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async getJson<T = unknown>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  get localSize(): number {
    return this.local.size;
  }

  clearLocal(): void {
    this.local.clear();
  }
}
