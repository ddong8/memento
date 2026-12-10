import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

// Third batch: every sync function of the Python server the TS server has under the same name, recorded while
// running the remaining 105 Python test files (scripts/python-parity/record_all.py, 2026-12-04). 151 functions answer
// the same; the rest are listed in python-parity-3-skips.json with the reason (random/time/secret-dependent, state of
// the test process, reshaped on purpose). Found and fixed on the way: the context-token estimate, the page's context
// bar fields, and the conversation-config inference.
type Call = { args: unknown[]; kwargs: Record<string, unknown>; result: unknown };
const PY = JSON.parse(readFileSync(new URL("./fixtures/python-parity-3.json", import.meta.url), "utf8")) as Record<string, { ts: string; file: string; calls: Call[] }>;

const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
// Python passed ORM rows / namespaces with snake_case fields; the TS functions take drizzle rows (camelCase): both
const both = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(both);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "__obj__") continue;
      o[k] = both(x);
      const c = camel(k);
      if (!(c in o)) o[c] = o[k];
    }
    return o;
  }
  return v;
};
const strip = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "__obj__").map(([k, x]) => [k, strip(x)])) : v;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const norm = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v ?? null, (_k, x) => (x instanceof Set ? [...x] : x instanceof Map ? Object.fromEntries(x) : typeof x === "string" && ISO.test(x) ? `@${Date.parse(x)}` : typeof x === "number" && !Number.isInteger(x) ? Number(x.toPrecision(9)) : x)));
// A camelCase TS object read by the Python result's (snake_case) keys
const snakeView = (got: unknown, want: unknown): unknown => {
  if (Array.isArray(want) && Array.isArray(got)) return got.map((g, i) => snakeView(g, want[i]));
  if (want && typeof want === "object" && got && typeof got === "object" && !Array.isArray(want)) {
    const g = got as Record<string, unknown>;
    return Object.fromEntries(Object.keys(want).filter((k) => k !== "__obj__").map((k) => [k, snakeView(k in g ? g[k] : g[camel(k)], (want as Record<string, unknown>)[k])]));
  }
  return got;
};

type Adapt = (args: unknown[], kw: Record<string, unknown>) => unknown[];
const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) : v);
const dt = (v: unknown) => (typeof v === "string" ? new Date(v) : v);
const ADAPT: Record<string, Adapt> = {
  "health_service.assess": (a) => [a[0], a[1], a[2], a[3], a[4], ms(a[5]), a[6], a[7]],
  "pulse_service.is_in_quiet_hours": (a) => [dt(a[0]), a[1], a[2]],
  "scheduled_tasks.next_run": (a) => [a[0], a[1], dt(a[2])],
  "eval_service.first_rank": (a) => [new Set(a[0] as string[]), a[1]],
  "retrospective_service.pitfalls_hit_again": (a) => [a[0], new Map(Object.entries(a[1] as Record<string, [string, string]>))],
  "retrospective_service.condense": (a) => [(a[0] as unknown[][]).map(([role, content, messageType, toolName, toolInput]) => ({ role, content, messageType, toolName, toolInput }))],
  "plan_service.model_roster": (a, kw) => [a[0], a[1], a[2], { defaultModel: kw.default, asOfMs: kw.as_of ? ms(kw.as_of) : undefined }],
  "plan_service.can_run": (a, kw) => [a[0], a[1], a[2], { sourceDeviceId: kw.source_device_id ?? null, code: kw.code }],
  "plan_service.choose_assignment": (a, kw) => [a[0], { preferAgent: kw.prefer_agent, preferDevice: kw.prefer_device, exclude: kw.exclude, sourceDeviceId: kw.source_device_id, code: kw.code, load: kw.load, penalty: kw.penalty }],
  "graph_service.extracted_recently": (a) => [{ metadata: (a[0] as Record<string, unknown>).metadata_ ?? (a[0] as Record<string, unknown>).metadata }],
  "blueprint_pick.pick_freshest": (a) => [a[0], (i: unknown) => (i as unknown[])[0] as string, (i: unknown) => (i as unknown[])[1] as string],
  "ask_store.infer_conversation_config": (a) => [a[0], a[1] ?? null],
};

const modules = new Map<string, Promise<Record<string, unknown>>>();
const load = (file: string) => {
  if (!modules.has(file)) modules.set(file, import(new URL(`../${file}`, import.meta.url).href) as Promise<Record<string, unknown>>);
  return modules.get(file)!;
};

// Functions whose answer reads the clock: run at the time Python was recorded, not today ("额度用完，约 26326 天后恢复"
// for a limit until 2099 turned into 26325 once the half day rounded the other way: CI failed at 12:06 UTC on 12-04)
const RECORDED_AT: Record<string, string> = {
  "plan_service.model_roster": "2026-12-04T00:00:00Z",
  "storage_service.media_url_epoch": "2026-12-04T00:00:00Z",
};

describe("the rest of the Python server's functions answer the same in TS", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  for (const [key, p] of Object.entries(PY)) {
    it(`${key} → ${p.ts} (${p.calls.length} calls)`, async () => {
      const recordedAt = Object.entries(RECORDED_AT).find(([k]) => key.endsWith(k))?.[1];
      if (recordedAt) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(recordedAt));
      }
      const fn = (await load(p.file))[p.ts] as (...a: unknown[]) => unknown;
      expect(typeof fn).toBe("function");
      const adapt = Object.entries(ADAPT).find(([k]) => key.endsWith(k))?.[1];
      for (const c of p.calls) {
        const kw = Object.fromEntries(Object.entries(c.kwargs).map(([k, v]) => [k, both(v)]));
        const args = adapt ? adapt(c.args.map(both), kw) : [...c.args, ...Object.values(c.kwargs)].map(both);
        const got = await fn(...args);
        const want = JSON.stringify(norm(strip(c.result)));
        const same = JSON.stringify(norm(got)) === want || JSON.stringify(norm(snakeView(got, c.result))) === want;
        expect(same, `${key}(${JSON.stringify(c.args).slice(0, 200)})\n want ${want.slice(0, 300)}\n got  ${JSON.stringify(norm(got)).slice(0, 300)}`).toBe(true);
      }
    });
  }

  it("every function that doesn't compare has a reason on record", () => {
    const skips = JSON.parse(readFileSync(new URL("./fixtures/python-parity-3-skips.json", import.meta.url), "utf8")) as Record<string, { why: string }>;
    for (const [k, v] of Object.entries(skips)) expect(v.why, k).toBeTruthy();
    for (const k of Object.keys(skips)) expect(PY[k], `${k} is both compared and skipped`).toBeUndefined();
  });
});
