import { logWebDiagIfUnexpected } from "@/lib/diag-log";
/**
 * Bounded LRU Map compatible with the native `Map` interface.
 * Refreshes recency on `get` / `set` and evicts the least-recently-used entry
 * whenever size exceeds `maxSize`, optionally invoking `onEvict` for resource cleanup.
 */
export class LruMap<K, V> extends Map<K, V> {
  private readonly maxSize: number;
  private readonly onEvict?: (value: V, key: K) => void;

  constructor(maxSize: number, onEvict?: (value: V, key: K) => void) {
    super();
    this.maxSize = Math.max(1, maxSize);
    this.onEvict = onEvict;
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: K, value: V): this {
    if (super.has(key)) {
      const prev = super.get(key) as V;
      super.delete(key);
      if (prev !== value && this.onEvict) {
        try {
          this.onEvict(prev, key);
        } catch (err) { logWebDiagIfUnexpected("lru-map:set", err); }
      }
    }
    super.set(key, value);
    while (this.size > this.maxSize) {
      const oldestKey = this.keys().next().value as K;
      const oldestVal = super.get(oldestKey) as V;
      super.delete(oldestKey);
      if (this.onEvict) {
        try {
          this.onEvict(oldestVal, oldestKey);
        } catch (err) { logWebDiagIfUnexpected("lru-map:set:L42", err); }
      }
    }
    return this;
  }

  /** Delete all entries and invoke `onEvict` on each entry. */
  clearAndEvict(): void {
    if (this.onEvict) {
      for (const [k, v] of this.entries()) {
        try {
          this.onEvict(v, k);
        } catch (err) { logWebDiagIfUnexpected("lru-map:clearAndEvict", err); }
      }
    }
    super.clear();
  }
}
