import type { Json, RemoteClient } from "../remote.js";

export const LOCAL_USER_BLUEPRINT_FRESH_MS = 15 * 60_000;
export const LIST_CACHE_TTL_MS = 15_000;
export const SKILL_CACHE_TTL_MS = 30_000;
export const RECALL_TOOL_CONCURRENCY = 4;

export const DOC_OPENING_CHARS = 400;
export const DEFAULT_OPEN_MAX_CHARS = 24_000;
export const DEFAULT_CONVERSATION_MAX_CHARS = 32_000;
export const DEFAULT_CONTEXT_MAX_CHARS = 24_000;
export const DEFAULT_BLUEPRINT_MAX_CHARS = 24_000;
export const DEFAULT_SEARCH_MAX_TOKENS = 4_000;
export const MAX_SEARCH_SNIPPET_CHARS = 3_000;
export const MAX_WAIT_ALL_REPORT_CHARS = 32_000;
export const DEFAULT_IDENTITY_MAX_CHARS = 32_000;

export const s = (v: unknown): string => (v == null ? "" : String(v));
export const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Json[]) : []);
export const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
export const day = (v: unknown) => s(v).slice(0, 10);

/** Subagent sidecars and transient files that only clutter lists. */
export const isNoise = (path: unknown) => s(path).endsWith(".meta.json") || s(path).includes(".resolved");

export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** The whole lines of `md` that fit in `max` characters (at least the first line, cut). */
export function opening(md: string, max: number): string {
  if (md.length <= max) return md;
  let end = md.lastIndexOf("\n", max);
  if (end <= 0) end = max;
  return md.slice(0, end).trimEnd();
}

export function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export type ToolTextResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export interface McpToolContext {
  remote: RemoteClient;
  text: (t: string) => ToolTextResult;
  failed: (what: string, e: unknown) => ToolTextResult;
}

const projectsCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const devicesCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const skillsCache = new WeakMap<RemoteClient, { baseUrl: string; at: number; items: Json[] }>();
const projectsInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
const devicesInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
const skillsInFlight = new WeakMap<RemoteClient, { baseUrl: string; promise: Promise<Json[]> }>();
export const tasksBatchSupport = new WeakMap<RemoteClient, { baseUrl: string; supported: boolean }>();

export async function cachedProjects(remote: RemoteClient): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = projectsCache.get(remote);
  if (hit && hit.baseUrl === baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const inflight = projectsInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json[]>("/api/projects")
    .then((items) => {
      projectsCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (projectsInFlight.get(remote)?.promise === promise) projectsInFlight.delete(remote);
    });
  projectsInFlight.set(remote, { baseUrl, promise });
  return promise;
}

export async function cachedDevices(remote: RemoteClient, force = false): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = devicesCache.get(remote);
  if (!force && hit && hit.baseUrl === baseUrl && now - hit.at < LIST_CACHE_TTL_MS) return hit.items;
  const inflight = devicesInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json[]>("/api/devices")
    .then((items) => {
      devicesCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (devicesInFlight.get(remote)?.promise === promise) devicesInFlight.delete(remote);
    });
  devicesInFlight.set(remote, { baseUrl, promise });
  return promise;
}

export async function cachedSkills(remote: RemoteClient): Promise<Json[]> {
  const now = Date.now();
  const baseUrl = remote.baseUrl;
  const hit = skillsCache.get(remote);
  if (hit && hit.baseUrl === baseUrl && now - hit.at < SKILL_CACHE_TTL_MS) return hit.items;
  const inflight = skillsInFlight.get(remote);
  if (inflight && inflight.baseUrl === baseUrl) return inflight.promise;
  const promise = remote
    .get<Json>("/api/skills")
    .then((res) => {
      const items = arr(res.published);
      skillsCache.set(remote, { baseUrl: remote.baseUrl, at: Date.now(), items });
      return items;
    })
    .finally(() => {
      if (skillsInFlight.get(remote)?.promise === promise) skillsInFlight.delete(remote);
    });
  skillsInFlight.set(remote, { baseUrl, promise });
  return promise;
}

export async function findProject(remote: RemoteClient, name: string): Promise<Json | undefined> {
  const projects = await cachedProjects(remote);
  const q = name.toLowerCase();
  return projects.find((p) => s(p.title).toLowerCase().includes(q));
}

export async function resolveDevice(remote: RemoteClient, name: string): Promise<Json> {
  const list = await cachedDevices(remote);
  const q = name.trim().toLowerCase();
  const hits = list.filter(
    (d) => !d.is_archived && [s(d.name), s(d.device_id), s(d.id)].some((v) => v.toLowerCase() === q || v.toLowerCase().startsWith(q)),
  );
  if (hits.length === 0) throw new Error(`No device matches '${name}'. Use device_list.`);
  if (hits.length > 1 && !hits.some((d) => s(d.name).toLowerCase() === q)) {
    throw new Error(`'${name}' matches ${hits.map((d) => s(d.name)).join(", ")}: be more specific.`);
  }
  return hits.find((d) => s(d.name).toLowerCase() === q) ?? hits[0]!;
}
