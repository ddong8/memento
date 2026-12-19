// Project CODE_BLUEPRINT.md & USER_BLUEPRINT.md compact summary extraction for Mind Resonance.
import { and, desc, eq, ilike, inArray, or } from "drizzle-orm";

import type { Db } from "../../db/client";
import { documents, machines, projects } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { CODE_BLUEPRINT_TITLES, codeBlueprintPath, pickFreshest } from "../blueprint-pick";

const ABOUT_PREFIXES = ["简介", "About", "项目", "定位", "概述"];

export function blueprintQuickSummary(md: string): string[] {
  const out: string[] = [];
  let inSec = false;
  for (const line of (md || "").split("\n")) {
    const s = line.trim();
    if (s.startsWith("## ")) {
      if (inSec) break;
      inSec = s.startsWith("## 0.");
      continue;
    }
    if (inSec && s.startsWith("- ")) {
      const item = s.slice(2).replaceAll("**", "").trim();
      if (!ABOUT_PREFIXES.some((p) => item.startsWith(p))) out.push(item);
    }
  }
  return out;
}

function quickSummary(raw: string, maxChars: number): string {
  const lines = blueprintQuickSummary(raw).map((x) => `- ${x}`);
  const out: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > maxChars) break;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n");
}

export function summarizeBlueprintMarkdown(raw: string, maxChars = 1200): string {
  if (!raw || !CODE_BLUEPRINT_TITLES.some((t) => raw.includes(t))) return "";
  const quick = quickSummary(raw, maxChars);
  if (quick) {
    const title =
      raw
        .split("\n")
        .map((l) => l.trim())
        .find((l) => CODE_BLUEPRINT_TITLES.some((t) => l.startsWith(t))) ?? "";
    return title ? `${title}\n${quick}` : quick;
  }
  const keep: string[] = [];
  let inMermaid = false;
  let total = 0;
  const prefixes = [
    ...CODE_BLUEPRINT_TITLES,
    "- **Project Type**:",
    "- **Core Languages**:",
    "- **Key Frameworks**:",
    "- **Infrastructure & Middleware**:",
    "| [`",
    "#### `/",
    "### Core Database Models",
  ];
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (s.startsWith("```mermaid")) {
      inMermaid = true;
      continue;
    }
    if (inMermaid) {
      if (s.startsWith("```")) inMermaid = false;
      continue;
    }
    if ([">", "| :---", "## 2.", "## 6.", "## 7.", "## 9."].some((p) => s.startsWith(p))) continue;
    if (prefixes.some((p) => s.startsWith(p))) {
      const item = s.replaceAll("**", "");
      keep.push(item);
      total += item.length + 1;
    } else if (keep.length && keep[keep.length - 1]!.startsWith("### Core Database Models") && s.startsWith("`")) {
      const item = s.slice(0, 240);
      keep.push(item);
      total += item.length + 1;
    }
    if (total >= maxChars) break;
  }
  return keep.join("\n").slice(0, maxChars);
}

export async function fetchProjectBlueprintSummary(
  db: Db,
  user: { id: string },
  projectName: string | null,
  rawProjectArg?: string | null,
): Promise<string> {
  const names: string[] = [];
  for (const cand of [projectName, rawProjectArg]) {
    if (!cand?.trim()) continue;
    const leaf = cand.trim().replace(/[/\\]+$/, "").split(/[/\\]/).pop()?.trim() || "";
    if (leaf && !names.includes(leaf) && !leaf.includes("%") && leaf !== "_") names.push(leaf);
  }
  if (!names.length) return "";
  try {
    const userMachines = await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, user.id));
    if (!userMachines.length) return "";
    const mids = userMachines.map((m) => m.id);
    const conds = names.flatMap((name) => [
      ilike(projects.title, name),
      ilike(projects.slug, name),
      ilike(projects.slug, `%/${name}`),
      codeBlueprintPath(documents.relativePath, name),
    ]);
    const rows = await db
      .select({ content: documents.content, syncedAt: documents.syncedAt })
      .from(documents)
      .leftJoin(projects, eq(documents.projectId, projects.id))
      .where(and(or(...conds), codeBlueprintPath(documents.relativePath), inArray(documents.machineId, mids)))
      .orderBy(desc(documents.syncedAt))
      .limit(20);
    const best = pickFreshest(rows, (r) => r.content, (r) => r.syncedAt);
    return best?.content ? summarizeBlueprintMarkdown(best.content) : "";
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.fetchProjectBlueprintSummary", err);
    return "";
  }
}

export function summarizeUserBlueprintMarkdown(raw: string, maxChars = 650): string {
  if (!raw || !raw.includes("# User Cognitive & Domain Blueprint")) return "";
  const quick = quickSummary(raw, maxChars);
  if (quick) return quick;
  const keep: string[] = [];
  let inMermaid = false;
  let currentSec = "";
  let total = 0;
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (s.startsWith("```mermaid")) {
      inMermaid = true;
      continue;
    }
    if (inMermaid) {
      if (s.startsWith("```")) inMermaid = false;
      continue;
    }
    if (s.startsWith("## 2.")) currentSec = "disc";
    else if (s.startsWith("## 3.")) currentSec = "dom";
    else if (s.startsWith("## 4.")) currentSec = "proj";
    else if (s.startsWith("## ")) currentSec = "";
    else if ((currentSec === "disc" || currentSec === "dom" || currentSec === "proj") && s.startsWith("| **")) {
      const parts = s.replace(/^\||\|$/g, "").split("|").map((p) => p.trim());
      if (parts.length >= 3) {
        const col0 = parts[0]!.replace(/<br\/>\*[^*]+\*/g, "").replaceAll("**", "").trim();
        const col1 = parts[1]!.replaceAll("**", "").trim();
        const col2 = parts[2]!.replaceAll("**", "").trim();
        const item = `- [${currentSec.toUpperCase()}] ${col0}: ${col1} (${col2})`;
        keep.push(item);
        total += item.length + 1;
      }
    }
    if (total >= maxChars) break;
  }
  return keep.join("\n").slice(0, maxChars);
}
