// Skills business logic (server/server/services/skill_service.py).
import { createHash } from "node:crypto";

import { and, count, eq, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";

import { invalidateUserCache, type UserRow } from "../auth/current-user";
import { withoutNul, type Db } from "../db/client";
import { machines, skills, users } from "../db/pulled/schema";
import { pgToIso } from "../pytime";
import { profileTargets } from "./profile-targets";

export type SkillRow = typeof skills.$inferSelect;
export type MachineRow = typeof machines.$inferSelect;

export const SLUG_MAX = 64;
export const DESCRIPTION_MAX = 1024;
export const TITLE_MAX = 120;
export const BODY_MAX = 20000;
export const EVIDENCE_KEEP = 10;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SKILL_DIR_FOR_TARGET: Record<string, string> = {
  claude_code: "claude",
  codex: "agents",
  antigravity: "agents",
  workbuddy: "workbuddy",
  alma: "alma",
};

/** Python str[:n] slices by Unicode code points, not UTF-16 code units. */
function pySlice(s: string, n: number): string {
  const cp = [...s];
  return cp.length <= n ? s : cp.slice(0, n).join("");
}

export function isValidSlug(slug: string): boolean {
  return Boolean(slug) && slug.length <= SLUG_MAX && SLUG_RE.test(slug);
}

export function slugify(text: string | null | undefined, fallbackSeed = ""): string {
  let s = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  s = s.replace(/-{2,}/g, "-").slice(0, SLUG_MAX).replace(/^-+|-+$/g, "");
  if (!s) {
    s = "skill-" + createHash("sha1").update(fallbackSeed || text || "").digest("hex").slice(0, 8);
  }
  return s;
}

export async function uniqueSlug(db: Db, user: Pick<UserRow, "id">, base: string, excludeId?: string): Promise<string> {
  const cleanBase = slugify(base);
  const rows = await db
    .select({ slug: skills.slug })
    .from(skills)
    .where(excludeId ? and(eq(skills.userId, user.id), ne(skills.id, excludeId)) : eq(skills.userId, user.id));
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(cleanBase)) return cleanBase;
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = cleanBase.slice(0, SLUG_MAX - suffix.length).replace(/^-+|-+$/g, "") + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  return slugify("", `${cleanBase}${new Date().toISOString()}`);
}

export function oneLine(text: string | null | undefined, limit: number): string {
  return pySlice((text ?? "").replace(/\s+/g, " ").trim(), limit);
}

export function cleanBody(text: string | null | undefined): string {
  return pySlice((text ?? "").replace(/\r\n/g, "\n").trim(), BODY_MAX);
}

export function renderSkillMd(skill: Pick<SkillRow, "slug" | "description" | "id" | "version" | "title" | "body">): string {
  const description = oneLine(skill.description, DESCRIPTION_MAX);
  return (
    "---\n" +
    `name: ${skill.slug}\n` +
    `description: ${JSON.stringify(description)}\n` +
    "metadata:\n" +
    "  source: memento\n" +
    `  memento-id: "${skill.id}"\n` +
    `  memento-version: ${skill.version}\n` +
    "---\n\n" +
    `# ${oneLine(skill.title, TITLE_MAX)}\n\n` +
    `${cleanBody(skill.body)}\n`
  );
}

export function skillOut(skill: SkillRow, full = true): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: skill.id,
    slug: skill.slug,
    title: skill.title,
    description: skill.description,
    project: skill.project,
    status: skill.status,
    version: skill.version,
    times_seen: skill.timesSeen,
    edited_by_user: skill.editedByUser,
    has_update: Boolean(skill.pendingUpdate),
    evidence: Array.isArray(skill.evidence) ? skill.evidence : [],
    first_seen_at: pgToIso(skill.firstSeenAt),
    last_seen_at: pgToIso(skill.lastSeenAt),
    published_at: pgToIso(skill.publishedAt),
    updated_at: pgToIso(skill.updatedAt),
  };
  if (full) {
    out.body = skill.body;
    out.pending_update = skill.pendingUpdate ?? null;
    out.skill_md = renderSkillMd(skill);
  }
  return out;
}

export interface SkillEdits {
  title?: string;
  description?: string;
  body?: string;
  slug?: string;
  project?: string;
}

export async function buildSkillEditPatch(
  db: Db,
  user: Pick<UserRow, "id">,
  skill: SkillRow,
  edits: SkillEdits,
): Promise<Partial<typeof skills.$inferInsert>> {
  const patch: Partial<typeof skills.$inferInsert> = {};
  if (edits.title !== undefined) {
    patch.title = oneLine(edits.title, TITLE_MAX) || skill.title;
  }
  if (edits.description !== undefined) {
    const desc = oneLine(edits.description, DESCRIPTION_MAX);
    if (!desc) throw new Error("说明不能为空：AI 靠它判断什么时候用这个技能");
    patch.description = desc;
  }
  if (edits.body !== undefined) {
    const body = cleanBody(edits.body);
    if (!body) throw new Error("步骤不能为空");
    patch.body = body;
  }
  if (edits.project !== undefined) {
    patch.project = oneLine(edits.project, 120) || null;
  }
  if (edits.slug !== undefined && edits.slug !== skill.slug) {
    const slug = String(edits.slug).trim().toLowerCase();
    if (!isValidSlug(slug)) throw new Error("名称只能用小写字母、数字和单个连字符，最长 64 个字符");
    if ((await uniqueSlug(db, user, slug, skill.id)) !== slug) throw new Error(`已经有叫 ${slug} 的技能了`);
    patch.slug = slug;
  }
  patch.editedByUser = true;
  return patch;
}

export async function injectionFor(db: Db, user: Pick<UserRow, "id">, machine: MachineRow) {
  const dirs = [...new Set(profileTargets(machine).map((t) => SKILL_DIR_FOR_TARGET[t]).filter((x): x is string => Boolean(x)))].sort();
  const rows = await db
    .select()
    .from(skills)
    .where(and(eq(skills.userId, user.id), eq(skills.status, "published")))
    .orderBy(skills.slug);
  return {
    targets: dirs,
    skills: rows.map((s) => ({
      slug: s.slug,
      version: s.version,
      id: s.id,
      content: renderSkillMd(s),
    })),
  };
}

export async function skillCounts(db: Db, user: Pick<UserRow, "id">) {
  const rows = await db
    .select({ status: skills.status, n: count() })
    .from(skills)
    .where(eq(skills.userId, user.id))
    .groupBy(skills.status);
  const counts = new Map(rows.map((r) => [r.status, Number(r.n)]));
  const [pending] = await db
    .select({ n: count() })
    .from(skills)
    .where(and(eq(skills.userId, user.id), eq(skills.status, "published"), isNotNull(skills.pendingUpdate)));
  return {
    draft: counts.get("draft") ?? 0,
    published: counts.get("published") ?? 0,
    dismissed: counts.get("dismissed") ?? 0,
    retired: counts.get("retired") ?? 0,
    updates: Number(pending?.n ?? 0),
  };
}

export function appendEvidence(current: unknown, ev: Record<string, unknown>): Record<string, unknown>[] {
  const prev = Array.isArray(current) ? (current as Record<string, unknown>[]) : [];
  const filtered = prev.filter((e) => e?.doc_id !== ev.doc_id);
  filtered.push(ev);
  return filtered.slice(-EVIDENCE_KEEP);
}

export async function upsertMinedSkill(
  db: Db,
  user: Pick<UserRow, "id">,
  candidate: Record<string, unknown>,
  existing: SkillRow | null,
  evidence: Record<string, unknown>,
  slug: string,
  nowIso: string,
): Promise<{ skill: SkillRow; event: "new" | "refined" | "update_pending" | "seen" }> {
  const title = oneLine(String(candidate.title ?? ""), TITLE_MAX);
  const description = oneLine(String(candidate.description ?? ""), DESCRIPTION_MAX);
  const body = cleanBody(String(candidate.body ?? ""));
  const project = oneLine(String(candidate.project ?? ""), 120) || null;
  const changes = oneLine(String(candidate.changes ?? ""), 300);

  if (!existing) {
    const [created] = await db
      .insert(skills)
      .values({
        id: crypto.randomUUID(),
        userId: user.id,
        slug,
        title: title || slug,
        description,
        body,
        project,
        status: "draft",
        version: 0,
        evidence: [evidence],
        timesSeen: 1,
        editedByUser: false,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .returning();
    return { skill: created!, event: "new" };
  }

  const nextEvidence = appendEvidence(existing.evidence, evidence);
  const basePatch: Partial<typeof skills.$inferInsert> = {
    timesSeen: (existing.timesSeen || 0) + 1,
    lastSeenAt: nowIso,
    evidence: nextEvidence,
    updatedAt: nowIso,
  };
  let event: "refined" | "update_pending" | "seen" = "seen";

  if (existing.status !== "dismissed" && existing.status !== "retired" && description && body) {
    if (existing.status === "draft" && !existing.editedByUser) {
      basePatch.title = title || existing.title;
      basePatch.description = description;
      basePatch.body = body;
      basePatch.project = project || existing.project;
      event = "refined";
    } else if (changes) {
      // The title and project go with the new text: merging only the body left v2 under v1's title and project (#30)
      basePatch.pendingUpdate = { title: title || null, project, description, body, reason: changes, at: nowIso };
      event = "update_pending";
    }
  }

  const [updated] = await db.update(skills).set(basePatch).where(eq(skills.id, existing.id)).returning();
  return { skill: updated ?? existing, event };
}

/** What merging a published skill's pending update writes: its text, and its title and project when it carries them. */
export function pendingUpdateFields(sk: Pick<SkillRow, "title" | "description" | "body" | "project" | "pendingUpdate">): {
  title: string;
  description: string;
  body: string;
  project: string | null;
} | null {
  const pending = sk.pendingUpdate as Record<string, unknown> | null;
  if (!pending || typeof pending !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return {
    title: str(pending.title) ? oneLine(String(pending.title), TITLE_MAX) : sk.title,
    description: str(pending.description) ? oneLine(String(pending.description), DESCRIPTION_MAX) : sk.description,
    body: str(pending.body) ? cleanBody(String(pending.body)).slice(0, BODY_MAX) : sk.body,
    project: str(pending.project) ? oneLine(String(pending.project), 120) : sk.project,
  };
}

export const AUTO_PUBLISH_MIN_SEEN = 3;
export const AUTO_PUBLISH_MIN_DISTINCT_DOCS = 2;
export const AUTO_PUBLISH_MIN_BODY = 80;
export const STALE_DRAFT_DAYS = 30;
const SKILL_OUTCOMES_MAX = 100;

export interface SkillOutcomeStat {
  pos: number;
  neg: number;
  last_at?: string;
}

export function readSkillOutcomes(proactiveSettings: unknown): Record<string, SkillOutcomeStat> {
  if (!proactiveSettings || typeof proactiveSettings !== "object" || Array.isArray(proactiveSettings)) return {};
  const raw = (proactiveSettings as Record<string, unknown>).skill_outcomes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SkillOutcomeStat> = {};
  for (const [slug, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    out[slug] = {
      pos: Math.max(0, Number(rec.pos ?? 0) || 0),
      neg: Math.max(0, Number(rec.neg ?? 0) || 0),
      ...(typeof rec.last_at === "string" ? { last_at: rec.last_at } : {}),
    };
  }
  return out;
}

/** Bounded effectiveness multiplier for skills based on session review outcomes (mirrors feedbackMultiplier). */
export function skillEffectivenessMultiplier(stat?: SkillOutcomeStat | null): number {
  if (!stat) return 1;
  const p = Math.max(0, Number(stat.pos ?? 0));
  const n = Math.max(0, Number(stat.neg ?? 0));
  return Math.max(0.55, Math.min(1.45, Math.round((1 + 0.09 * p - 0.15 * n) * 1000) / 1000));
}

export async function recordSkillOutcome(
  db: Db,
  userId: string,
  slugs: Iterable<string>,
  kind: "pos" | "neg",
): Promise<number> {
  const cleanSlugs = [...new Set([...slugs].map((s) => String(s || "").trim()).filter(Boolean))];
  if (!userId || !cleanSlugs.length) return 0;
  try {
    const [u] = await db.select({ proactiveSettings: users.proactiveSettings }).from(users).where(eq(users.id, userId)).limit(1);
    const curSettings =
      u?.proactiveSettings && typeof u.proactiveSettings === "object" && !Array.isArray(u.proactiveSettings)
        ? { ...(u.proactiveSettings as Record<string, unknown>) }
        : {};
    const map = readSkillOutcomes(curSettings);
    const nowIso = new Date().toISOString();
    for (const slug of cleanSlugs) {
      const prev = map[slug] ?? { pos: 0, neg: 0 };
      map[slug] = {
        pos: prev.pos + (kind === "pos" ? 1 : 0),
        neg: prev.neg + (kind === "neg" ? 1 : 0),
        last_at: nowIso,
      };
    }
    const entries = Object.entries(map)
      .sort((a, b) => (b[1].last_at ?? "").localeCompare(a[1].last_at ?? ""))
      .slice(0, SKILL_OUTCOMES_MAX);
    curSettings.skill_outcomes = Object.fromEntries(entries);
    await db
      .update(users)
      .set({ proactiveSettings: withoutNul(curSettings), updatedAt: nowIso })
      .where(eq(users.id, userId));
    invalidateUserCache(userId);
    return cleanSlugs.length;
  } catch {
    return 0;
  }
}

export function distinctEvidenceCount(evidence: unknown): number {
  if (!Array.isArray(evidence)) return 0;
  const ids = new Set<string>();
  for (const item of evidence) {
    if (item && typeof item === "object") {
      const docId = String((item as Record<string, unknown>).doc_id ?? "").trim();
      if (docId) ids.add(docId);
    }
  }
  return ids.size;
}

export function autoPublishEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  const s =
    user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  return s.auto_publish_skills !== false;
}

export function resolveSkillAutoPromoteThresholds(user: Pick<UserRow, "proactiveSettings">): { minSeen: number; staleDays: number } {
  const s =
    user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  const rawMin = Number(s.auto_publish_skills_min_seen);
  const rawStale = Number(s.stale_skill_draft_days);
  return {
    minSeen: Number.isFinite(rawMin) ? Math.max(2, Math.min(10, Math.trunc(rawMin))) : AUTO_PUBLISH_MIN_SEEN,
    staleDays: Number.isFinite(rawStale) ? Math.max(7, Math.min(180, Math.trunc(rawStale))) : STALE_DRAFT_DAYS,
  };
}

/**
 * Close the draft backlog gap automatically during nightly reviews:
 *   1) Auto-publish high-frequency unedited drafts (times_seen >= 3 across >= 2 distinct docs, valid description & body).
 *   2) Auto-apply pending improvements on published skills that were never hand-edited.
 *   3) Soft-retire untouched single-sighting draft skills older than 30 days (reversible).
 */
export async function autoPromoteSkills(
  db: Db,
  user: Pick<UserRow, "id" | "proactiveSettings">,
  opts: { minSeen?: number; staleDays?: number; nowMs?: number } = {},
): Promise<{ auto_published: string[]; auto_merged: string[]; retired_stale: number }> {
  const defaults = resolveSkillAutoPromoteThresholds(user);
  const minSeen = opts.minSeen ?? defaults.minSeen;
  const staleDays = opts.staleDays ?? defaults.staleDays;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const autoPublished: string[] = [];
  const autoMerged: string[] = [];

  if (autoPublishEnabled(user)) {
    const draftCandidates = await db
      .select()
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "draft"), eq(skills.editedByUser, false), gte(skills.timesSeen, minSeen)));
    for (const sk of draftCandidates) {
      if ((sk.description || "").trim().length < 10 || (sk.body || "").trim().length < AUTO_PUBLISH_MIN_BODY) continue;
      // Require repeated evidence across >= 2 distinct sessions unless legacy sighting count is high (>= 5)
      const distDocs = distinctEvidenceCount(sk.evidence);
      if (distDocs < AUTO_PUBLISH_MIN_DISTINCT_DOCS && (sk.timesSeen || 0) < 5) continue;
      await db
        .update(skills)
        .set({
          status: "published",
          version: (sk.version || 0) + 1,
          publishedAt: nowIso,
          updatedAt: nowIso,
        })
        .where(eq(skills.id, sk.id));
      autoPublished.push(sk.slug);
    }

    const updateCandidates = await db
      .select()
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "published"), eq(skills.editedByUser, false), isNotNull(skills.pendingUpdate)));
    for (const sk of updateCandidates) {
      const next = pendingUpdateFields(sk);
      if (!next) continue;
      if (next.body.length < AUTO_PUBLISH_MIN_BODY) continue;
      await db
        .update(skills)
        .set({
          ...next,
          pendingUpdate: null,
          version: (sk.version || 0) + 1,
          publishedAt: nowIso,
          updatedAt: nowIso,
        })
        .where(eq(skills.id, sk.id));
      autoMerged.push(sk.slug);
    }
  }

  const staleCutoffIso = new Date(nowMs - staleDays * 86400_000).toISOString();
  const retired = await db
    .update(skills)
    .set({ status: "retired", updatedAt: nowIso })
    .where(
      and(
        eq(skills.userId, user.id),
        eq(skills.status, "draft"),
        eq(skills.editedByUser, false),
        sql`${skills.timesSeen} <= 1`,
        lt(skills.updatedAt, staleCutoffIso),
      ),
    )
    .returning({ id: skills.id });

  return { auto_published: autoPublished, auto_merged: autoMerged, retired_stale: retired.length };
}

/** One-click batch publish / merge for skills backlog UI. */
export async function batchPublishSkills(
  db: Db,
  user: Pick<UserRow, "id">,
  opts: { ids?: string[]; minSeen?: number; applyUpdates?: boolean } = {},
): Promise<{ published: string[]; merged: string[] }> {
  const nowIso = new Date().toISOString();
  const published: string[] = [];
  const merged: string[] = [];

  let draftRows: SkillRow[];
  if (opts.ids?.length) {
    draftRows = await db
      .select()
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "draft"), inArray(skills.id, opts.ids)));
  } else {
    const minSeen = Math.max(1, opts.minSeen ?? 2);
    draftRows = await db
      .select()
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "draft"), gte(skills.timesSeen, minSeen)));
  }

  for (const sk of draftRows) {
    if (!(sk.description || "").trim() || !(sk.body || "").trim()) continue;
    await db
      .update(skills)
      .set({ status: "published", version: (sk.version || 0) + 1, publishedAt: nowIso, updatedAt: nowIso })
      .where(eq(skills.id, sk.id));
    published.push(sk.slug);
  }

  if (opts.applyUpdates !== false) {
    const updRows = await db
      .select()
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "published"), isNotNull(skills.pendingUpdate)));
    for (const sk of updRows) {
      const next = pendingUpdateFields(sk);
      if (!next) continue;
      await db
        .update(skills)
        .set({ ...next, pendingUpdate: null, version: (sk.version || 0) + 1, publishedAt: nowIso, updatedAt: nowIso })
        .where(eq(skills.id, sk.id));
      merged.push(sk.slug);
    }
  }
  return { published, merged };
}
