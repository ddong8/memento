// Project listing, detail, markdown context export & knowledge-graph blueprint aggregation
// extracted from routes/projects.ts.
import { and, count, desc, eq, ilike, inArray, not, notInArray, notLike, or, sql, type SQL } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import { cacheGet, cacheSet, getLocalKeyEpochToken } from "../cache";
import { projectBlueprintPrefix, projectDetailPrefix, projectsListKey } from "./cache-keys";
import type { Deps } from "../context";
import {
  documents,
  knowledgeEntities,
  knowledgeRelations,
  projects,
} from "../db/pulled/schema";
import { HttpError } from "../http";
import { pgToIso } from "../pytime";
import { codeBlueprintPath, isCodeBlueprintPath } from "./blueprint-pick";
import * as biz from "./business-blueprint";
import { cluster } from "./cluster";
import type { MachineRow } from "./device-merge";
import { cleanSourcePath, ensureProject, IGNORE_PROJECT_NAMES, isJunkProject } from "./ingest-service";
import { keysOf, matchAnyExclusion as matchAny } from "./project-exclusion";
import { consolidateProjectsIfNeeded } from "./project-maintenance";
import {
  deviceIndex,
  discoveredFor,
  discoveredProjects,
  pickProjectPath,
  projectDevices,
  projectPlacements,
  type DeviceRef,
} from "./project-placement";
import { findMachineByIdOrHash } from "./user-filter";
import { machineFilter, userMachineIds } from "./visibility";

export function isExportNoise(path: string): boolean {
  return path.includes(".resolved") || path.includes(".meta.json") || path.includes(".metadata.json");
}

export function deviceDocScope(targetMachine: MachineRow | null, mids: string[] | null): SQL | undefined {
  if (!targetMachine) {
    if (mids === null) return undefined;
    return mids.length ? inArray(documents.machineId, mids) : sql`false`;
  }
  if (mids !== null && !mids.includes(targetMachine.id)) {
    return sql`false`;
  }
  return eq(documents.machineId, targetMachine.id);
}

export async function resolveCodebaseBlueprint(
  deps: Deps,
  project: typeof projects.$inferSelect,
  mids: string[] | null,
): Promise<string | null> {
  const copy = await biz.codebaseBlueprintCopy(deps.db, project, mids);
  return copy ? copy[0] : null;
}

export async function businessBlueprintFields(
  deps: Deps,
  project: typeof projects.$inferSelect,
  mids: string[] | null,
  user: UserRow | null,
  preloadedCode?: [string, string | null, Record<string, unknown>] | null,
) {
  const code = preloadedCode !== undefined ? preloadedCode : await biz.codebaseBlueprintCopy(deps.db, project, mids);
  let found: [string, string | null] | null = null;
  try {
    found = await biz.resolveBusinessBlueprint(deps.db, project, mids, code ? code[1] : null);
  } catch {
    found = null;
  }
  const text = found ? found[0] : null;
  const out: Record<string, unknown> = {
    business_blueprint: text,
    business_check: text ? biz.checkSummary(text) : null,
  };
  if (user) {
    let rules: string[] = [];
    try {
      rules = await biz.projectRules(deps.db, deps.redis(), user, project);
    } catch {
      rules = [];
    }
    out.business_rules_total = biz.rulesTotal(rules);
    out.business_uncovered_rules = biz.uncoveredRules(text || "", rules);
  }
  return out;
}

export const PROJECTS_LIST_L1_TTL_SEC = 15;
export const PROJECTS_LIST_REDIS_TTL_SEC = 60;

const projectsListInflight = new Map<string, Promise<unknown>>();

export function clearProjectsListInflightForTests(): void {
  projectsListInflight.clear();
}

export async function listUserProjectsData(
  deps: Deps,
  user: UserRow,
  opts: { toolId: string | null; deviceId: string | null; sync: boolean },
) {
  const { db, settings } = deps;
  const redis = deps.redis();
  const { toolId, deviceId, sync } = opts;

  const cacheKey = projectsListKey(user.id, toolId, deviceId);
  if (!sync) {
    const cached = await cacheGet(redis, cacheKey, PROJECTS_LIST_L1_TTL_SEC);
    if (cached != null) return cached;
  }

  const epochBefore = getLocalKeyEpochToken(cacheKey);
  const inflightKey = !sync ? `${cacheKey}@${epochBefore}` : null;
  if (inflightKey) {
    const existing = projectsListInflight.get(inflightKey);
    if (existing) return existing;
  }

  const compute = async () => {
    const needsMachineLookup = Boolean(deviceId && !["auto", "ask_only", "all"].includes(deviceId));
    const [mids, targetMachine] = await Promise.all([
      userMachineIds(db, user, settings),
      needsMachineLookup ? findMachineByIdOrHash(db, settings, deviceId!, user) : Promise.resolve(null),
    ]);
    if (needsMachineLookup && !targetMachine) return [];

    if (sync) {
      await consolidateProjectsIfNeeded(db, true);
    } else {
      cluster.spawn(() => consolidateProjectsIfNeeded(db, false));
    }

    const scope = deviceDocScope(targetMachine, mids);
    const joinCond = scope ? and(eq(documents.projectId, projects.id), scope) : eq(documents.projectId, projects.id);
    const whereConds: SQL[] = [
      notInArray(projects.title, [...IGNORE_PROJECT_NAMES]),
      notLike(projects.slug, "%/file:"),
      notLike(projects.slug, "%/file"),
    ];
    if (toolId) whereConds.push(eq(projects.toolId, toolId));

    const docCountExpr = count(documents.id);
    const [{ rows, placements }, index, discovered] = await Promise.all([
      (async () => {
        const projRows = await db
          .select({ project: projects, docCount: docCountExpr })
          .from(projects)
          .leftJoin(documents, joinCond)
          .where(and(...whereConds))
          .groupBy(projects.id)
          .having(sql`count(${documents.id}) > 0`)
          .orderBy(desc(projects.updatedAt));
        const pl = await projectPlacements(
          db,
          projRows.map((r) => r.project.id),
          scope,
        );
        return { rows: projRows, placements: pl };
      })(),
      deviceIndex(db, settings, user),
      discoveredProjects(db, targetMachine, mids, toolId),
    ]);
    const targetRef: DeviceRef | null = targetMachine
      ? { deviceId: targetMachine.collectorTokenHash || targetMachine.id, name: targetMachine.name }
      : null;

  const entry = (p: typeof projects.$inferSelect, path: string, cnt: number, devicesList: unknown[]) => ({
    id: p.id,
    slug: p.slug,
    title: p.title,
    tool_id: p.toolId,
    source_path: path,
    visibility: p.visibility,
    document_count: cnt,
    created_at: pgToIso(p.createdAt),
    updated_at: pgToIso(p.updatedAt),
    devices: devicesList,
  });

  const items: ReturnType<typeof entry>[] = [];
  for (const r of rows) {
    const p = r.project;
    const cnt = Number(r.docCount ?? 0);
    const found = discoveredFor(p.slug, discovered);
    let path = "";
    let devicesList: Record<string, unknown>[];
    if (targetRef) {
      const pls = placements.get(p.id) ?? [];
      path =
        pickProjectPath(pls, p.slug, p.title) ||
        found
          .map((d) => cleanSourcePath(d.path))
          .find((cPath) => Boolean(cPath && !isJunkProject(null, cPath))) ||
        "";
      let bestMs = 0;
      let bestRaw: string | null = null;
      for (const pl of pls) {
        if (pl.lastActive > bestMs) {
          bestMs = pl.lastActive;
          bestRaw = pl.lastActiveRaw;
        }
      }
      devicesList = [
        {
          device_id: targetRef.deviceId,
          name: targetRef.name,
          source_path: path,
          document_count: cnt,
          last_active: bestMs > 0 ? bestRaw : null,
        },
      ];
    } else {
      devicesList = projectDevices(p.slug, p.title, placements.get(p.id) ?? [], found, index);
      path =
        (devicesList.find((d) => d.source_path)?.source_path as string | undefined) ||
        cleanSourcePath(p.sourcePath) ||
        "";
    }
    if (isJunkProject(p.title, path || p.sourcePath)) continue;
    items.push(entry(p, path, cnt, devicesList));
  }

  const existingSlugs = new Set(items.map((it) => it.slug));
  for (const d of discovered) {
    const cSlug = `${d.toolId}/${d.name}`;
    if (existingSlugs.has(cSlug)) continue;
    const cPath = cleanSourcePath(d.path) || "";
    if (isJunkProject(d.name, cPath)) continue;
    existingSlugs.add(cSlug);
    const found = discoveredFor(cSlug, discovered);
    let projObj: typeof projects.$inferSelect;
    try {
      projObj = await ensureProject(db, d.toolId, d.name, d.path);
    } catch {
      continue;
    }
    if (targetRef) {
      items.push(
        entry(projObj, cPath, 0, [
          { device_id: targetRef.deviceId, name: targetRef.name, source_path: cPath, document_count: 0, last_active: null },
        ]),
      );
    } else {
      const devicesList = projectDevices(cSlug, projObj.title, [], found, index);
      const p = devicesList.find((x) => x.source_path)?.source_path || cPath;
      items.push(entry(projObj, p, 0, devicesList));
    }
  }

  const skip = keysOf(user);
  const filtered = skip.length ? items.filter((it) => !matchAny(skip, it.title)) : items;
  if (!sync && getLocalKeyEpochToken(cacheKey) === epochBefore) {
    await cacheSet(redis, cacheKey, filtered, PROJECTS_LIST_REDIS_TTL_SEC);
  }
  return filtered;
  };

  if (!inflightKey) return compute();
  const promise = compute();
  projectsListInflight.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (projectsListInflight.get(inflightKey) === promise) {
      projectsListInflight.delete(inflightKey);
    }
  }
}

const INLINE_CATS = new Set(["identity", "memory", "plan", "learning", "note"]);
export const PROJECT_DETAIL_L1_TTL_SEC = 15;
export const PROJECT_DETAIL_REDIS_TTL_SEC = 60;

export async function getProjectDetailData(deps: Deps, user: UserRow, projectId: string, includeContent: boolean) {
  const { db, settings } = deps;
  const redis = deps.redis();
  const cacheKey = `${projectDetailPrefix(user.id, projectId)}${includeContent ? 1 : 0}`;
  const cached = await cacheGet(redis, cacheKey, PROJECT_DETAIL_L1_TTL_SEC);
  if (cached != null) return cached;

  const [mids, projRows] = await Promise.all([
    userMachineIds(db, user, settings),
    db.select().from(projects).where(eq(projects.id, projectId)).limit(1),
  ]);
  const project = projRows[0];
  if (!project) throw new HttpError(404, "Not Found");

  const docConds: SQL[] = [eq(documents.projectId, projectId)];
  const mf = machineFilter(mids, documents.machineId);
  if (mf) docConds.push(mf);

  const [docs, codeCopy] = await Promise.all([
    db
      .select({
        id: documents.id,
        relativePath: documents.relativePath,
        category: documents.category,
        title: documents.title,
        fileSizeBytes: documents.fileSizeBytes,
        syncedAt: documents.syncedAt,
        ...(includeContent
          ? {
              content: sql<string | null>`CASE WHEN ${documents.category} IN ('identity', 'memory', 'plan', 'learning', 'note') THEN ${documents.content} ELSE NULL END`,
              aiSummary: sql<string | null>`CASE WHEN ${documents.category} IN ('identity', 'memory', 'plan', 'learning', 'note') THEN ${documents.aiSummary} ELSE NULL END`,
            }
          : {}),
      })
      .from(documents)
      .where(and(...docConds))
      .orderBy(desc(documents.syncedAt))
      .limit(50),
    biz.codebaseBlueprintCopy(deps.db, project, mids),
  ]);

  const docRows = docs.map((d) => {
    const row: Record<string, unknown> = {
      id: d.id,
      relative_path: d.relativePath,
      category: d.category,
      title: d.title,
      file_size_bytes: d.fileSizeBytes,
      synced_at: pgToIso(d.syncedAt),
    };
    if (includeContent && INLINE_CATS.has(d.category)) {
      row.content = (d as { content?: string | null }).content ?? null;
      const sum = (d as { aiSummary?: string | null }).aiSummary;
      if (sum) row.ai_summary = sum;
    }
    return row;
  });

  const cleanPath = cleanSourcePath(project.sourcePath);
  const codebaseBlueprint = codeCopy ? codeCopy[0] : null;
  const bizFields = await businessBlueprintFields(deps, project, mids, user, codeCopy);

  const payload = {
    id: project.id,
    slug: project.slug,
    title: project.title,
    tool_id: project.toolId,
    source_path: cleanPath,
    visibility: project.visibility,
    codebase_blueprint: codebaseBlueprint,
    ...bizFields,
    documents: docRows,
  };
  await cacheSet(redis, cacheKey, payload, PROJECT_DETAIL_REDIS_TTL_SEC);
  return payload;
}

const CATEGORY_ORDER = ["memory", "plan", "identity", "config", "skill", "learning", "note", "conversation"];
const CATEGORY_HEADERS_ZH: Record<string, string> = {
  memory: "记忆",
  plan: "计划",
  identity: "身份卡",
  config: "配置",
  skill: "技能",
  learning: "学习笔记",
  note: "笔记",
  conversation: "对话",
};

async function loadProjectKnowledgeContext(
  deps: Deps,
  project: typeof projects.$inferSelect,
  user: UserRow,
  mids: string[] | null,
) {
  const { db } = deps;
  const keys = [...new Set([project.title, project.slug].map((v) => (v || "").trim()).filter(Boolean))];
  const trgmConds = keys.map((k) => sql`(${knowledgeEntities.name} || ' ' || coalesce(${knowledgeEntities.summary}, '')) ILIKE ${`%${k}%`}`);
  const nameConds = keys.map((k) => ilike(knowledgeEntities.name, `%${k}%`));
  const entConds: SQL[] = [];
  if (trgmConds.length) {
    entConds.push(trgmConds.length === 1 ? trgmConds[0]! : or(...trgmConds)!);
    entConds.push(nameConds.length === 1 ? nameConds[0]! : or(...nameConds)!);
  }
  if (mids !== null) entConds.push(eq(knowledgeEntities.userId, user.id));
  const entities = keys.length
    ? await db.select().from(knowledgeEntities).where(and(...entConds)).limit(20)
    : [];
  const entIds = entities.map((e) => e.id);

  const observationsByEntity = new Map<string, { entityId: string; content: string; observedAt: string | null }[]>();
  const relationsByEntity = new Map<
    string,
    { relationType: string; targetName: string; targetType: string }[]
  >();

  if (entIds.length) {
    const entIdsLit = `{${entIds.join(",")}}`;
    const [obsRows, relRows] = await Promise.all([
      db.execute(sql`
        SELECT o.entity_id, o.content, o.observed_at
        FROM unnest(${entIdsLit}::uuid[]) AS e(id)
        CROSS JOIN LATERAL (
          SELECT entity_id, content, observed_at
          FROM knowledge_observations
          WHERE entity_id = e.id
          ORDER BY observed_at DESC
          LIMIT 2
        ) o
      `) as unknown as Promise<{ entity_id: string; content: string; observed_at: string | null }[]>,
      db
        .select({
          sourceId: knowledgeRelations.sourceId,
          relationType: knowledgeRelations.relationType,
          targetName: knowledgeEntities.name,
          targetType: knowledgeEntities.entityType,
        })
        .from(knowledgeRelations)
        .innerJoin(knowledgeEntities, eq(knowledgeRelations.targetId, knowledgeEntities.id))
        .where(inArray(knowledgeRelations.sourceId, entIds)),
    ]);

    for (const o of obsRows) {
      const eid = String(o.entity_id);
      const arr = observationsByEntity.get(eid) ?? [];
      arr.push({ entityId: eid, content: String(o.content ?? ""), observedAt: o.observed_at ? String(o.observed_at) : null });
      observationsByEntity.set(eid, arr);
    }
    for (const r of relRows) {
      const arr = relationsByEntity.get(r.sourceId) ?? [];
      arr.push({ relationType: r.relationType, targetName: r.targetName, targetType: r.targetType });
      relationsByEntity.set(r.sourceId, arr);
    }
  }

  return { entities, observationsByEntity, relationsByEntity };
}

export async function buildProjectExportMarkdown(
  deps: Deps,
  user: UserRow,
  projectId: string,
  includeConversations: boolean,
): Promise<{ markdown: string; filename: string }> {
  const { db, settings } = deps;
  const mids = await userMachineIds(db, user, settings);
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw new HttpError(404, "Not Found");

  const docConds: SQL[] = [eq(documents.projectId, projectId)];
  if (!includeConversations) docConds.push(sql`${documents.category} <> 'conversation'`);
  const mf = machineFilter(mids, documents.machineId);
  if (mf) docConds.push(mf);

  const MAX_EXPORT_DOCS = 300;
  const MAX_DOC_CONTENT_CHARS = 200_000;
  const MAX_EXPORT_TOTAL_CHARS = 1_500_000;

  const docs = (
    await db
      .select({
        id: documents.id,
        category: documents.category,
        title: documents.title,
        relativePath: documents.relativePath,
        syncedAt: documents.syncedAt,
        content: sql<string | null>`CASE WHEN ${documents.category} = 'conversation' AND ${documents.aiSummary} IS NOT NULL THEN NULL ELSE left(${documents.content}, ${MAX_DOC_CONTENT_CHARS + 1}) END`,
        aiSummary: documents.aiSummary,
      })
      .from(documents)
      .where(and(...docConds))
      .orderBy(desc(documents.syncedAt))
      .limit(MAX_EXPORT_DOCS)
  ).filter((d) => !isExportNoise(d.relativePath));

  const { entities, observationsByEntity, relationsByEntity } = await loadProjectKnowledgeContext(deps, project, user, mids);

  const lines: string[] = [];
  const title = project.title || project.slug || "Untitled project";
  const exportedStamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  lines.push(`# Memento context — ${title}`, "");
  lines.push(`**Tool**: \`${project.toolId || "unknown"}\`  ·  **Documents**: ${docs.length}  ·  **Exported**: ${exportedStamp}`);
  if (project.sourcePath) lines.push(`**Source path**: \`${project.sourcePath}\``);
  lines.push(
    "",
    "> This file was exported from Memento as a one-shot bootstrap of\n" +
      "> a project's prior context. Drop it into a fresh project as\n" +
      "> `MEMENTO-CONTEXT.md` and add to your `CLAUDE.md` / `AGENTS.md`:\n" +
      "> `Read MEMENTO-CONTEXT.md for prior conversations and decisions on this project.`",
    "",
    "---",
    "",
  );

  const exportBp = await resolveCodebaseBlueprint(deps, project, mids);
  if (exportBp) {
    lines.push("## Living Codebase Architecture Blueprint / 活体代码蓝图", "", exportBp, "", "---", "");
  }

  const byCat = new Map<string, typeof docs>();
  for (const d of docs) {
    if (exportBp && isCodeBlueprintPath(d.relativePath)) continue;
    const cat = d.category || "other";
    const arr = byCat.get(cat) ?? [];
    arr.push(d);
    byCat.set(cat, arr);
  }
  const orderedCats = [...CATEGORY_ORDER.filter((x) => byCat.has(x)), ...[...byCat.keys()].filter((x) => !CATEGORY_ORDER.includes(x)).sort()];

  let totalChars = lines.reduce((acc, l) => acc + l.length + 1, 0);
  let budgetExhausted = false;
  for (const cat of orderedCats) {
    if (budgetExhausted) break;
    if (cat === "conversation" && !includeConversations) continue;
    const bucket = byCat.get(cat) ?? [];
    if (!bucket.length) continue;
    const zh = CATEGORY_HEADERS_ZH[cat] ?? cat;
    const catHeader = `## ${cat.charAt(0).toUpperCase() + cat.slice(1)} / ${zh}  (${bucket.length})`;
    lines.push(catHeader, "");
    totalChars += catHeader.length + 2;
    for (const d of bucket) {
      if (totalChars >= MAX_EXPORT_TOTAL_CHARS) {
        lines.push("*(export character budget reached; call memory_open() for remaining documents)*", "", "---", "");
        budgetExhausted = true;
        break;
      }
      const docTitle = d.title || d.relativePath.split("/").pop() || d.category;
      const stamp = d.syncedAt ? String(d.syncedAt).slice(0, 10) : "";
      const headLine = `### ${docTitle}`;
      const metaLine = `*${d.relativePath}*  ·  *${stamp}*`;
      lines.push(headLine, metaLine, "");
      totalChars += headLine.length + metaLine.length + 3;
      const remaining = Math.max(1024, MAX_EXPORT_TOTAL_CHARS - totalChars);
      if (cat === "conversation" && d.aiSummary) {
        const body = d.aiSummary.length <= remaining ? d.aiSummary : `${d.aiSummary.slice(0, remaining)}\n\n…(truncated)`;
        lines.push(body);
        totalChars += body.length + 1;
      } else if (d.content) {
        const limit = Math.min(MAX_DOC_CONTENT_CHARS, remaining);
        const blob =
          d.content.length <= limit
            ? d.content
            : `${d.content.slice(0, limit)}\n\n…(truncated; call memory_open() for full text)`;
        lines.push(blob);
        totalChars += blob.length + 1;
      } else {
        lines.push("*(empty)*");
        totalChars += 10;
      }
      lines.push("", "---", "");
      totalChars += 6;
    }
  }

  if (entities.length) {
    lines.push("## Knowledge graph", "");
    for (const e of entities) {
      lines.push(`### ${e.name}  *(${e.entityType})*`);
      if (e.summary) lines.push("", e.summary);
      const entRels = relationsByEntity.get(e.id) ?? [];
      if (entRels.length) {
        lines.push("", "**Relations**:");
        for (const r of entRels.slice(0, 10)) lines.push(`- ${r.relationType} → **${r.targetName}**`);
      }
      const entObs = observationsByEntity.get(e.id) ?? [];
      if (entObs.length) {
        lines.push("", "**Recent observations**:");
        for (const o of entObs.slice(0, 10)) {
          const ds = o.observedAt ? `[${String(o.observedAt).slice(0, 10)}] ` : "";
          lines.push(`- ${ds}${o.content}`);
        }
      }
      lines.push("", "---", "");
    }
  }

  const safe = (project.slug || "project").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return {
    markdown: lines.join("\n"),
    filename: `memento-context-${safe}.md`,
  };
}

export async function getProjectBlueprintData(deps: Deps, user: UserRow, projectId: string, recentConvs: number) {
  const { db, settings } = deps;
  const redis = deps.redis();

  const cacheKey = `${projectBlueprintPrefix(user.id, projectId)}${recentConvs}`;
  const cached = await cacheGet(redis, cacheKey);
  if (cached != null) return cached;

  const [mids, projRows] = await Promise.all([
    userMachineIds(db, user, settings),
    db.select().from(projects).where(eq(projects.id, projectId)).limit(1),
  ]);
  const project = projRows[0];
  if (!project) throw new HttpError(404, "Not Found");

  const mf = machineFilter(mids, documents.machineId);
  const curatedConds: SQL[] = [
    eq(documents.projectId, projectId),
    inArray(documents.category, ["identity", "memory", "plan", "learning"]),
    not(codeBlueprintPath(documents.relativePath)),
    notLike(documents.relativePath, "%/BUSINESS_BLUEPRINT.md"),
  ];
  if (mf) curatedConds.push(mf);
  const convConds: SQL[] = [eq(documents.projectId, projectId), eq(documents.category, "conversation")];
  if (mf) convConds.push(mf);

  const [curatedRaw, convsRaw, { entities, observationsByEntity, relationsByEntity }, codeCopy] = await Promise.all([
    db
      .select({
        id: documents.id,
        category: documents.category,
        title: documents.title,
        relativePath: documents.relativePath,
        syncedAt: documents.syncedAt,
        sourceModifiedAt: documents.sourceModifiedAt,
        content: documents.content,
        aiSummary: documents.aiSummary,
      })
      .from(documents)
      .where(and(...curatedConds))
      .orderBy(desc(sql`coalesce(${documents.sourceModifiedAt}, ${documents.syncedAt})`))
      .limit(100),
    recentConvs > 0
      ? db
          .select({
            id: documents.id,
            title: documents.title,
            relativePath: documents.relativePath,
            toolId: documents.toolId,
            syncedAt: documents.syncedAt,
            sourceModifiedAt: documents.sourceModifiedAt,
            aiSummary: documents.aiSummary,
          })
          .from(documents)
          .where(and(...convConds))
          .orderBy(desc(sql`coalesce(${documents.sourceModifiedAt}, ${documents.syncedAt})`))
          .limit(recentConvs)
      : Promise.resolve(
          [] as {
            id: string;
            title: string | null;
            relativePath: string;
            toolId: string;
            syncedAt: string;
            sourceModifiedAt: string | null;
            aiSummary: string | null;
          }[],
        ),
    loadProjectKnowledgeContext(deps, project, user, mids),
    biz.codebaseBlueprintCopy(deps.db, project, mids),
  ]);
  const curatedDocs = curatedRaw.filter((d) => !isExportNoise(d.relativePath));
  const convs = convsRaw.filter((d) => !isExportNoise(d.relativePath));
  const codebaseBlueprint = codeCopy ? codeCopy[0] : null;
  const bizFields = await businessBlueprintFields(deps, project, mids, user, codeCopy);

  const payload = {
    project: {
      id: project.id,
      title: project.title,
      slug: project.slug,
      tool_id: project.toolId,
      source_path: cleanSourcePath(project.sourcePath),
    },
    codebase_blueprint: codebaseBlueprint,
    ...bizFields,
    curated_docs: curatedDocs.map((d) => ({
      id: d.id,
      category: d.category,
      title: d.title,
      relative_path: d.relativePath,
      synced_at: pgToIso(d.syncedAt),
      happened_at: pgToIso(d.sourceModifiedAt || d.syncedAt),
      content: d.content,
      ai_summary: d.aiSummary,
    })),
    recent_conversations: convs.map((d) => ({
      id: d.id,
      title: d.title || d.relativePath.split("/").pop(),
      tool_id: d.toolId,
      synced_at: pgToIso(d.syncedAt),
      happened_at: pgToIso(d.sourceModifiedAt || d.syncedAt),
      ai_summary: d.aiSummary,
    })),
    knowledge_graph: {
      entities: entities.map((e) => ({
        id: e.id,
        name: e.name,
        entity_type: e.entityType,
        summary: e.summary,
        observations: (observationsByEntity.get(e.id) ?? []).slice(0, 15).map((o) => ({
          content: o.content,
          observed_at: pgToIso(o.observedAt),
        })),
        relations: (relationsByEntity.get(e.id) ?? []).slice(0, 15).map((r) => ({
          relation: r.relationType,
          target_name: r.targetName,
          target_type: r.targetType,
        })),
      })),
    },
    counts: {
      curated_docs: curatedDocs.length,
      recent_conversations: convs.length,
      entities: entities.length,
      total_observations: [...observationsByEntity.values()].reduce((s, v) => s + v.length, 0),
      total_relations: [...relationsByEntity.values()].reduce((s, v) => s + v.length, 0),
    },
  };
  await cacheSet(redis, cacheKey, payload, 30);
  return payload;
}
