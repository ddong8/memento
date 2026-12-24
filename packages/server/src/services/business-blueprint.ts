// BUSINESS_BLUEPRINT.md parser, rule coverage, resolution & generation dispatch (server/server/services/business_blueprint.py).
import { createHash, randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, or, type SQL } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { withoutNul, type Db } from "../db/client";
import { deviceTasks, documents, machines, projects } from "../db/pulled/schema";
import { assertRemoteExec } from "../http";
import * as aiHealth from "./ai-health";
import { businessBlueprintPath, codeBlueprintPath, pickFreshest } from "./blueprint-pick";
import { cluster, PREFIX as CLUSTER_PREFIX } from "./cluster";
import { deliverTask } from "./device-dispatch";
import { getPublishedProfileContent } from "./profile-read";
import { normScopeName, splitProfileScopes } from "./profile-scopes";
import { excludedKeys, matchAnyExclusion as matchAny } from "./project-exclusion";
import { machineFilter } from "./visibility";
import { wsManager } from "./ws-manager";
import { logServerDiag } from "../diag-log";

export const BUSINESS_FILE = "BUSINESS_BLUEPRINT.md";
const ENTRY_RE = /^###\s+([TFRS]-[A-Z0-9][A-Z0-9-]*)\s+(.+?)\s*$/;
const FIELD_RE = /^\s*[-*]\s*(来源|说明|定义)\s*[:：]\s*(.*)$/;
const SUMMARY_RE = /规则\s*(\d+)（✅\s*(\d+)\s*·\s*⚠️\s*(\d+)\s*·\s*❌\s*(\d+)）\s*·\s*流程\s*(\d+)\s*·\s*术语\s*(\d+)\s*·\s*状态\s*(\d+)/;
const CHECK_START = "<!-- memento:business-check:start";
const NOISE_RE = /[\s，。、；：:;,.!?！？「」『』“”"'`（）()【】[\]<>《》\-—_/\\|*#]+/g;

// Short bounded L1 cache keyed WeakMap<Db> -> Map<cacheKey, entry> so repeated blueprint lookups
// across project overview / detail / auto-gen avoid decompressing TOAST `documents.content` ~180k times.
// Fresh mock Dbs in unit tests are automatically isolated; ingest-service broadcasts instant cross-replica bust.
const BLUEPRINT_L1_TTL_MS = 30_000;
const BLUEPRINT_L1_MAX = 256;
const BLUEPRINT_BUST_CHANNEL = `${CLUSTER_PREFIX}blueprint-copy-bust`;

type BlueprintCacheMap = Map<string, { value: unknown; expiresAt: number }>;
let blueprintL1ByDb = new WeakMap<object, BlueprintCacheMap>();

export function invalidateBlueprintCopyCache(opts?: { broadcast?: boolean }): void {
  blueprintL1ByDb = new WeakMap();
  if (opts?.broadcast !== false) {
    cluster.publish(BLUEPRINT_BUST_CHANNEL, { origin: cluster.podId });
  }
}

cluster.on(BLUEPRINT_BUST_CHANNEL, (_ch, msg) => {
  if (typeof msg.origin === "string" && msg.origin === cluster.podId) return;
  blueprintL1ByDb = new WeakMap();
});

function blueprintL1Key(
  kind: "biz" | "code",
  project: Pick<typeof projects.$inferSelect, "id" | "title" | "slug">,
  mids: string[] | null,
  preferMachine?: string | null,
): string {
  const midsSig =
    mids === null
      ? "*"
      : mids.length <= 6
        ? [...mids].sort().join(",")
        : createHash("sha1").update([...mids].sort().join(",")).digest("hex").slice(0, 12);
  return `${kind}:${project.id}:${project.title || ""}:${project.slug || ""}:${midsSig}:${preferMachine || ""}`;
}

function readBlueprintL1<T>(db: Db, key: string): { hit: true; value: T } | { hit: false } {
  if (!db || typeof db !== "object") return { hit: false };
  const map = blueprintL1ByDb.get(db as unknown as object);
  if (!map) return { hit: false };
  const entry = map.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return { hit: false };
  }
  map.delete(key);
  map.set(key, entry);
  return { hit: true, value: entry.value as T };
}

function writeBlueprintL1(db: Db, key: string, value: unknown): void {
  if (!db || typeof db !== "object") return;
  const dbKey = db as unknown as object;
  let map = blueprintL1ByDb.get(dbKey);
  if (!map) {
    map = new Map();
    blueprintL1ByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(key);
  if (map.size >= BLUEPRINT_L1_MAX) {
    for (const [k, e] of map) {
      if (e.expiresAt <= now) map.delete(k);
    }
    while (map.size >= BLUEPRINT_L1_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, { value, expiresAt: now + BLUEPRINT_L1_TTL_MS });
}

export interface BusinessEntry {
  id: string;
  kind: "term" | "flow" | "rule" | "state";
  title: string;
  texts: string[];
}

export function parseEntries(text: string): BusinessEntry[] {
  const entries: BusinessEntry[] = [];
  let cur: BusinessEntry | null = null;
  const kindMap: Record<string, BusinessEntry["kind"]> = { T: "term", F: "flow", R: "rule", S: "state" };
  for (const line of (text || "").split("\n")) {
    if (line.startsWith(CHECK_START)) break;
    const m = ENTRY_RE.exec(line);
    if (m) {
      cur = { id: m[1]!, kind: kindMap[m[1]![0]!] ?? "rule", title: m[2]!, texts: [] };
      entries.push(cur);
      continue;
    }
    if (/^#{1,3}\s/.test(line)) {
      cur = null;
      continue;
    }
    if (cur) {
      const f = FIELD_RE.exec(line);
      if (f) cur.texts.push(f[2]!.trim());
    }
  }
  return entries;
}

export function checkSummary(text: string) {
  const m = SUMMARY_RE.exec(text || "");
  if (!m) return null;
  const [, rules, ok, warn, fail, flows, terms, states] = m.map(Number) as [number, number, number, number, number, number, number, number];
  const problems: string[] = [];
  const start = (text || "").indexOf(CHECK_START);
  if (start >= 0) {
    for (const line of text.slice(start).split("\n")) {
      if (line.startsWith("- ❌") || line.startsWith("- ⚠️")) problems.push(line.slice(2).trim());
    }
  }
  return { rules, ok, warn, fail, flows, terms, states, problems: problems.slice(0, 30) };
}

function norm(s: string): string {
  return (s || "").replace(/\*\*|__/g, "").replace(NOISE_RE, "").toLowerCase();
}

function bigrams(s: string): Set<string> {
  if (s.length <= 1) return new Set([s]);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

export function ruleCovered(rule: string, entries: BusinessEntry[]): boolean {
  const r = norm(rule.replace(/^\s*[-*]\s*/, ""));
  if (r.length < 4) return true;
  const rb = bigrams(r);
  for (const e of entries) {
    for (const t of [e.title, ...e.texts]) {
      const n = norm(t);
      if (!n) continue;
      if (n.includes(r) || (n.length >= 8 && r.includes(n))) return true;
      const nb = bigrams(n);
      let shared = 0;
      for (const b of rb) if (nb.has(b)) shared++;
      if (shared / rb.size >= 0.6) return true;
    }
  }
  return false;
}

export function ruleClauses(rule: string): string[] {
  const body = (rule || "").replace(/^\s*[-*]\s*/, "").trim().replace(/[。.]+$/, "");
  return body
    .split(/[；;]/)
    .map((c) => c.trim().replace(/[。.]+$/, ""))
    .filter((c) => norm(c).length >= 4);
}

export function uncoveredRules(text: string, rules: string[]): string[] {
  const entries = parseEntries(text).filter((e) => e.kind === "rule");
  const out: string[] = [];
  for (const r of rules) {
    for (const clause of ruleClauses(r)) {
      if (!ruleCovered(clause, entries) && !out.includes(clause)) out.push(clause);
    }
  }
  return out;
}

export function rulesTotal(rules: string[]): number {
  return rules.reduce((acc, r) => acc + ruleClauses(r).length, 0);
}

export async function resolveBusinessBlueprint(
  db: Db,
  project: Pick<typeof projects.$inferSelect, "id" | "title" | "slug">,
  mids: string[] | null,
  preferMachine?: string | null,
): Promise<[string, string | null] | null> {
  const cacheKey = blueprintL1Key("biz", project, mids, preferMachine);
  const cached = readBlueprintL1<[string, string | null] | null>(db, cacheKey);
  if (cached.hit) return cached.value;

  const conds: SQL[] = [eq(documents.projectId, project.id)];
  for (const key of [project.title, project.slug]) {
    if (key) {
      const leaf = key.split("/").pop()!;
      conds.push(eq(documents.relativePath, `${leaf}/${BUSINESS_FILE}`));
    }
  }
  const whereParts: SQL[] = [
    businessBlueprintPath(documents.relativePath),
    or(...conds)!,
  ];
  const mf = machineFilter(mids, documents.machineId);
  if (mf) whereParts.push(mf);
  const rows = (
    await db
      .select({ content: documents.content, syncedAt: documents.syncedAt, projectId: documents.projectId, machineId: documents.machineId })
      .from(documents)
      .where(and(...whereParts))
      .orderBy(desc(documents.syncedAt))
      .limit(20)
  ).filter((r) => Boolean(r.content));
  let result: [string, string | null] | null = null;
  if (rows.length) {
    if (preferMachine) {
      const same = rows.find((r) => r.machineId === preferMachine);
      if (same) result = [same.content!, same.machineId];
    }
    if (!result) {
      const own = rows.find((r) => r.projectId === project.id) ?? rows[0]!;
      result = [own.content!, own.machineId];
    }
  }
  if (result) writeBlueprintL1(db, cacheKey, result);
  return result;
}

export async function projectRules(
  db: Db,
  redis: Redis | null,
  user: Pick<UserRow, "id">,
  project: Pick<typeof projects.$inferSelect, "title" | "slug">,
): Promise<string[]> {
  const content = await getPublishedProfileContent(db, redis, user);
  if (!content) return [];
  const scopes = splitProfileScopes(content);
  const keys = new Set([project.title, project.slug].filter((k): k is string => Boolean(k)).map((k) => normScopeName(k.split("/").pop()!)));
  const out: string[] = [];
  for (const [name, lines] of Object.entries(scopes.projects)) {
    if (keys.has(normScopeName(name))) {
      for (const line of lines) if (/^\s*[-*]/.test(line)) out.push(line);
    }
  }
  return out;
}

export function generationPrompt(projectName: string, rules: string[], hasFile: boolean): string {
  const ruleLines = rules.map((r) => `- ${r.replace(/^\s*[-*]\s*/, "")}`).join("\n") || "（画像里还没有这个项目的专属规则）";
  const action = hasFile
    ? "更新仓库根目录已有的 BUSINESS_BLUEPRINT.md：保留已有条目，修好失效的代码位置，补上缺的规则"
    : "在仓库根目录新建 BUSINESS_BLUEPRINT.md";
  return (
    `请为项目 ${projectName} ${action}。这是业务蓝图：项目应该做成什么样，每一条落在哪段代码、由哪个测试或检查保证，用来发现"用户定的规则和代码实现对不上"这类问题。\n\n` +
    `先读根目录代码蓝图 CODE_BLUEPRINT.md（旧版客户端生成的叫 PROJECT_BLUEPRINT.md）开头的「0. 速览与章节索引」了解代码结构。\n\n` +
    `这个项目的用户规则：\n${ruleLines}\n\n` +
    `写完后运行核对，直到没有 ❌：node ~/.memento/scripts/project_blueprint.mjs --business --root .`
  );
}

export class GenerateUnavailable extends Error {}

export async function codebaseBlueprintCopy(
  db: Db,
  project: Pick<typeof projects.$inferSelect, "id" | "title" | "slug">,
  mids: string[] | null,
): Promise<[string, string | null, Record<string, unknown>] | null> {
  const cacheKey = blueprintL1Key("code", project, mids);
  const cached = readBlueprintL1<[string, string | null, Record<string, unknown>] | null>(db, cacheKey);
  if (cached.hit) return cached.value;

  try {
    const conds: SQL[] = [eq(documents.projectId, project.id)];
    for (const key of [project.title, project.slug]) {
      if (key) {
        const leaf = key.split("/").pop()!;
        conds.push(codeBlueprintPath(documents.relativePath, leaf));
      }
    }
    const parts: SQL[] = [codeBlueprintPath(documents.relativePath), or(...conds)!];
    const mf = machineFilter(mids, documents.machineId);
    if (mf) parts.push(mf);
    const rows = await db
      .select({
        content: documents.content,
        syncedAt: documents.syncedAt,
        projectId: documents.projectId,
        machineId: documents.machineId,
        metadata: documents.metadata,
      })
      .from(documents)
      .where(and(...parts))
      .orderBy(desc(documents.syncedAt))
      .limit(20);
    const own = rows.filter((r) => r.projectId === project.id);
    const best =
      pickFreshest(own, (r) => r.content, (r) => r.syncedAt) ??
      pickFreshest(rows, (r) => r.content, (r) => r.syncedAt);
    let result: [string, string | null, Record<string, unknown>] | null = null;
    if (best?.content) {
      const md = best.metadata && typeof best.metadata === "object" && !Array.isArray(best.metadata)
        ? { ...(best.metadata as Record<string, unknown>) }
        : {};
      result = [best.content, best.machineId, md];
    }
    if (result) writeBlueprintL1(db, cacheKey, result);
    return result;
  } catch (diagErr) {
    logServerDiag("business-blueprint.codebaseBlueprintCopy.L232", diagErr);
  }
  return null;
}

export async function dispatchGeneration(
  deps: Deps,
  user: UserRow,
  project: typeof projects.$inferSelect,
  mids: string[] | null,
  opts: { binary?: string; model?: string } = {},
) {
  assertRemoteExec(deps.settings);
  const { db } = deps;
  const redis = deps.redis();
  const code = await codebaseBlueprintCopy(db, project, mids);
  if (!code || !code[1]) {
    throw new GenerateUnavailable("还没有设备上传过这个项目的代码蓝图，不知道仓库在哪台设备的哪个目录");
  }
  const path = String(code[2].project_path ?? "").trim();
  if (!path) {
    throw new GenerateUnavailable("代码蓝图没有记下仓库目录（设备客户端需 1.0.97 及以上）");
  }
  const [machine] = await db.select().from(machines).where(eq(machines.id, code[1])).limit(1);
  if (!machine) {
    throw new GenerateUnavailable("上传代码蓝图的设备已不在");
  }
  const existing = await resolveBusinessBlueprint(db, project, mids, code[1]);
  const rules = await projectRules(db, redis, user, project);
  const name = (project.title || project.slug || "").split("/").pop() || project.id;
  const prompt = generationPrompt(name, rules, existing !== null);
  const payload: Record<string, unknown> = {
    binary: opts.binary || "claude",
    prompt,
    cwd: path,
    user_question: `生成业务蓝图：${name}`,
  };
  if (opts.model) payload.model = opts.model;

  const nowIso = new Date().toISOString();
  const [inserted] = await db
    .insert(deviceTasks)
    .values(
      withoutNul({
        id: randomUUID(),
        deviceId: machine.collectorTokenHash || machine.name,
        machineId: machine.id,
        userId: user.id,
        action: "agent",
        payload,
        timeoutSeconds: 7200,
        status: "queued",
        createdAt: nowIso,
      }),
    )
    .returning();
  const { task } = await deliverTask(db, inserted!, machine);
  return {
    task: {
      id: task.id,
      device_id: task.deviceId,
      action: task.action,
      status: task.status,
      created_at: task.createdAt,
    },
    device: machine.name,
    cwd: path,
    rules: rules.length,
  };
}

export const AUTO_EVERY_SECONDS = 7 * 86400;
export const AUTO_PER_PASS = 1;

export function needsGeneration(existingText: string | null, rules: string[]): boolean {
  if (!rules.length) return false;
  return existingText === null || uncoveredRules(existingText, rules).length > 0;
}

export async function autoGenerateBusinessBlueprints(deps: Deps, user: UserRow, limit = AUTO_PER_PASS): Promise<string[]> {
  if (!deps.settings.remoteExec) return [];
  const proactive = user.proactiveSettings && typeof user.proactiveSettings === "object" ? (user.proactiveSettings as Record<string, unknown>) : {};
  if (proactive.blueprint_auto === false) return [];
  const ownMachines = await deps.db.select().from(machines).where(eq(machines.userId, user.id));
  const own = ownMachines.map((m) => m.id);
  if (!own.length) return [];
  const machineById = new Map(ownMachines.map((m) => [m.id, m]));
  const rows = await deps.db
    .select({ pid: documents.projectId })
    .from(documents)
    .where(and(inArray(documents.machineId, own), isNotNull(documents.projectId), codeBlueprintPath(documents.relativePath)))
    .groupBy(documents.projectId);
  const pids = rows.map((r) => r.pid).filter((id): id is string => Boolean(id));
  if (!pids.length) return [];
  const [excluded, projectRows] = await Promise.all([
    excludedKeys(deps.db, user.id),
    deps.db.select().from(projects).where(inArray(projects.id, pids)),
  ]);
  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  const sent: string[] = [];
  for (const pid of pids) {
    if (sent.length >= limit) break;
    const project = projectById.get(pid);
    if (!project || matchAny(excluded, project.title)) continue;
    const rules = await projectRules(deps.db, deps.redis(), user, project);
    if (!rules.length) continue;
    const existing = await resolveBusinessBlueprint(deps.db, project, own);
    if (!needsGeneration(existing ? existing[0] : null, rules)) continue;
    const code = await codebaseBlueprintCopy(deps.db, project, own);
    if (!code?.[1]) continue;
    const machine = machineById.get(code[1]);
    if (!machine || !wsManager.isOnline(machine.collectorTokenHash || "")) continue;
    if (!(await aiHealth.claimAlert(deps.redis(), `business-blueprint-auto:${project.id}`, AUTO_EVERY_SECONDS))) continue;
    try {
      await dispatchGeneration(deps, user, project, own);
      sent.push(project.title);
    } catch (diagErr) {
      logServerDiag("business-blueprint.autoGenerateBusinessBlueprints.L338", diagErr);
    }
  }
  return sent;
}
