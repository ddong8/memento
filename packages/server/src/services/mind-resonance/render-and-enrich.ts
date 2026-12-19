// Rendering, budgeting, deduplication, shell iron-rule guardrails, and mindset enrichment helpers.
import { createHash } from "node:crypto";

import { truncateAtSentenceBoundary } from "../guidance-service";
import { isNonEmptyGraphEntity } from "./retrieval";
import { resolveScenarioMeta, type DomainScenario } from "./scenarios";

export interface ResonancePayload {
  scenario: DomainScenario;
  mindset: string;
  scoped_rules: string[];
  general_rules: string[];
  entities: { name: string; type: string; summary: string; observations: string[]; relations: string[] }[];
  pitfalls: { id?: string; key: string; category: string; content: string }[];
  skills?: { slug: string; title: string; description: string }[];
  memory_ids?: string[];
  durable_corrections: string[];
  stubborn_rules?: { statement: string; times: number }[];
  blueprint_summary: string;
  user_blueprint_summary: string;
  live_rules?: string[];
}

export const DEFAULT_RESONANCE_BUDGET_CHARS = 2800;
export const DELTA_RESONANCE_BUDGET_CHARS = 1100;

export function resolveResonanceBudget(user?: { proactiveSettings?: unknown } | null): number {
  const s =
    user?.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  const raw = Number(s.resonance_budget_chars);
  if (Number.isFinite(raw) && raw >= 600) return Math.min(8000, Math.trunc(raw));
  return DEFAULT_RESONANCE_BUDGET_CHARS;
}

/** Stable fingerprint of a Mind Resonance payload so resumed sessions skip identical re-injections. */
export function resonanceSignature(res: ResonancePayload, liveRules?: string[] | null): string {
  const activeLive = liveRules?.length ? liveRules : (res.live_rules ?? []);
  const sigInput = JSON.stringify({
    sc: res.scenario?.id ?? "",
    live: activeLive.slice(0, 5),
    stub: (res.stubborn_rules ?? []).slice(0, 4).map((s) => `${s.times}:${s.statement.slice(0, 40)}`),
    dur: (res.durable_corrections ?? []).slice(-5),
    ent: (res.entities ?? []).map((e) => e.name),
    pit: (res.pitfalls ?? []).map((p) => p.key),
    sk: (res.skills ?? []).map((s) => s.slug),
    bp: (res.blueprint_summary || "").slice(0, 160),
  });
  return createHash("sha1").update(sigInput, "utf8").digest("hex").slice(0, 16);
}

/** Deduplicate accidental stacked Mind Resonance blocks in a combined system prompt (keeping the latest one). */
export function dedupeMindResonanceBlocks(text: string): string {
  const marker = "【心领神会·默契前置激活层 (Mind Resonance)】";
  if (!text || text.indexOf(marker) === text.lastIndexOf(marker)) return text;
  const segments = text.split(marker);
  const prefix = segments[0]!.trimEnd();
  const latest = segments[segments.length - 1]!;
  const combined = prefix ? `${prefix}\n\n${marker}${latest}` : `${marker}${latest}`;
  return combined.trim();
}

export interface RenderResonanceOptions {
  maxChars?: number;
  compactDelta?: boolean;
  skipBlueprint?: boolean;
  skipStubborn?: boolean;
}

export function renderMindResonanceMarkdown(
  res: ResonancePayload,
  liveRules?: string[] | null,
  opts?: RenderResonanceOptions,
): string {
  const scen = res.scenario;
  const maxChars = typeof opts?.maxChars === "number" && opts.maxChars >= 400 ? opts.maxChars : Infinity;
  const footer = "\n\n心领神会行动要求：严格基于上述心智模型与图谱关联展开工作，不反问用户，直达终局。";
  const headerBlock = [
    "【心领神会·默契前置激活层 (Mind Resonance)】",
    `识别场景：${scen?.name || "通用工程"} ｜ 核心心智模型：${res.mindset || ""}`,
  ].join("\n");

  const blocks: { priority: number; text: string; required?: boolean }[] = [];
  const activeLive = liveRules?.length ? liveRules : (res.live_rules ?? []);
  if (activeLive.length) {
    const items = activeLive.slice(0, 5).map((lr) => `- ${lr.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({
      priority: 1,
      required: true,
      text: `【当前会话实时纠偏与行为守则（用户在本会话中特别强调，必须绝对遵守）】：\n${items.join("\n")}`,
    });
  }
  if (!opts?.skipStubborn && res.stubborn_rules?.length) {
    const items = res.stubborn_rules
      .slice(0, 4)
      .map((sr) => `- （近期重申 ${sr.times} 次）${truncateAtSentenceBoundary(sr.statement.replace(/^[-* ]+|[-* ]+$/g, ""), 260)}`);
    blocks.push({
      priority: 2,
      required: true,
      text: `【高频顽固红线 · 输出前强制自检（近期被用户多次重申，交付前务必逐条核对）】：\n${items.join("\n")}`,
    });
  }
  if (res.durable_corrections?.length) {
    const items = res.durable_corrections.slice(-5).map((dr) => `- ${dr.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({
      priority: 3,
      required: true,
      text: `【用户历史多轮强化纠偏铁律（已通过自进化沉淀，必须严格遵守）】：\n${items.join("\n")}`,
    });
  }
  if (res.scoped_rules?.length) {
    const cap = opts?.compactDelta ? 3 : 5;
    const items = res.scoped_rules.slice(0, cap).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({ priority: 4, text: `当前场景专项铁律与深层偏好：\n${items.join("\n")}` });
  } else if (res.general_rules?.length) {
    const items = res.general_rules.slice(0, 3).map((g) => `- ${g.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    blocks.push({ priority: 4, text: `高优先级通用协作准则：\n${items.join("\n")}` });
  }
  if (res.pitfalls?.length) {
    const cap = opts?.compactDelta ? 2 : res.pitfalls.length;
    const items = res.pitfalls.slice(0, cap).map((p) => `- 避坑提醒 [${p.key}]：${truncateAtSentenceBoundary(p.content, 240)}`);
    blocks.push({ priority: 5, text: `历史避坑与防御性预警（历史上类似场景踩过的深坑，绝不能重复出现）：\n${items.join("\n")}` });
  }
  if (res.skills?.length) {
    const items = res.skills
      .slice(0, 2)
      .map((s) => `- 技能 \`${s.slug}\`（${s.title}）：${truncateAtSentenceBoundary(s.description, 220)}`);
    blocks.push({ priority: 6, text: `本场景高胜率已沉淀技能（按需直接复用）：\n${items.join("\n")}` });
  }
  const meaningfulEntities = (res.entities ?? []).filter((e) => isNonEmptyGraphEntity(e));
  if (meaningfulEntities.length) {
    const cap = opts?.compactDelta ? 2 : meaningfulEntities.length;
    const entLines = ["知识图谱前置热激活实体网络（背景事实与已定决策）："];
    for (const e of meaningfulEntities.slice(0, cap)) {
      const summaryCap = Number.isFinite(maxChars) ? 260 : 1200;
      const sum = e.summary ? truncateAtSentenceBoundary(e.summary, summaryCap) : "";
      entLines.push(`- 实体「${e.name}」(${e.type})${sum ? `：${sum}` : ""}`);
      if (!opts?.compactDelta) {
        for (const obs of (e.observations || []).slice(0, 2)) entLines.push(`  · 沉淀经验: ${truncateAtSentenceBoundary(obs, 220)}`);
        for (const rel of (e.relations || []).slice(0, 2)) entLines.push(`  · 关联关系: ${rel}`);
      }
    }
    blocks.push({ priority: 7, text: entLines.join("\n") });
  }
  if (!opts?.skipBlueprint) {
    if (res.blueprint_summary?.trim()) {
      blocks.push({
        priority: 8,
        text: `【目标项目代码蓝图快照 (CODE_BLUEPRINT.md)】：\n${res.blueprint_summary.trim()}`,
      });
    } else if (res.user_blueprint_summary?.trim()) {
      blocks.push({
        priority: 8,
        text: `【用户个人全域认知与项目矩阵蓝图 (USER_BLUEPRINT.md)】：\n${res.user_blueprint_summary.trim()}`,
      });
    }
  }

  const out: string[] = [headerBlock];
  let used = headerBlock.length + footer.length;
  for (const b of blocks) {
    if (b.required || !Number.isFinite(maxChars) || used + b.text.length + 2 <= maxChars) {
      out.push(b.text);
      used += b.text.length + 2;
      continue;
    }
    const remaining = maxChars - used - 2;
    if (remaining >= 140) {
      const keptLines: string[] = [];
      let len = 0;
      for (const ln of b.text.split("\n")) {
        if (len + ln.length + 1 > remaining) break;
        keptLines.push(ln);
        len += ln.length + 1;
      }
      if (keptLines.length >= 2) {
        out.push(keptLines.join("\n"));
        used += len + 2;
      }
    }
  }
  return `${out.join("\n\n")}${footer}`;
}

export function cleanGuardrailOutput(text: string): string {
  if (!text) return "";
  const parts = text.split("```");
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]!.replace(/\*\*([^\n*]+?)\*\*/g, "$1").replace(/\*\*/g, "");
  }
  return parts.join("```");
}

export function validateShellCommandAgainstIronRules(
  command: string,
  machineName = "",
  platformHint = "",
): [boolean, string | null] {
  const cmdLower = command.trim().toLowerCase();
  const dangerousDb = [/\bdrop\s+database\b/, /\bdrop\s+table\b/, /\btruncate\s+table\b/, /\btruncate\b\s+[a-zA-Z0-9_]+/];
  for (const pat of dangerousDb) {
    if (pat.test(cmdLower)) {
      return [false, "【用户铁律守门拦截】：严禁执行未经备份的物理硬删除！修改或清空数据前必须先备份原表数据；数据操作倾向打标记归档而非物理删除，便于审计。"];
    }
  }
  const dangerousRm = [
    /\brm\s+-(?:r|rf|fr)\s+\/(?:\s|$)/,
    /\brm\s+-(?:r|rf|fr)\s+\/data2?(?:\s|\/|$)/,
    /\brm\s+-(?:r|rf|fr)\s+~\/?(?:\s|$)/,
    /\brm\s+-(?:r|rf|fr)\s+\*$/,
  ];
  for (const pat of dangerousRm) {
    if (pat.test(cmdLower)) {
      return [false, "【系统安全防线】：检测到针对根目录、用户主目录或核心数据目录的破坏性递归删除命令，已被拦截。请改用精细化、可审计的归档清理策略。"];
    }
  }
  if (["run_all", "batch_run", "harvest_all", "reindex_all"].some((k) => cmdLower.includes(k))) {
    if (!cmdLower.includes("--version") && !cmdLower.includes("-v ")) {
      return [true, "【用户铁律提醒】：已标注的数据不要重跑，重跑需带版本号；重跑前先确认已停掉旧服务/旧任务，且只针对指定范围。"];
    }
  }
  const plat = (platformHint || machineName).toLowerCase();
  const isMac = ["mac", "darwin", "mbp", "apple", "imac", "mini"].some((k) => plat.includes(k));
  const isLinux = ["linux", "ubuntu", "debian", "centos", "server"].some((k) => plat.includes(k));
  if (isMac && ["systemctl ", "apt-get ", "apt ", "yum ", "journalctl "].some((t) => cmdLower.includes(t))) {
    return [false, `【平台指令不匹配】：目标设备「${machineName}」为 macOS 环境，不支持 systemctl/apt/yum 等 Linux 命令。请选用 Linux 运算设备或改用 macOS 对应命令（如 brew / launchctl）。`];
  }
  if (isLinux && ["osascript ", "pbcopy", "pbpaste", "open -a "].some((t) => cmdLower.includes(t))) {
    return [false, `【平台指令不匹配】：目标设备「${machineName}」为 Linux 环境，不支持 AppleScript 或 macOS 专属命令。请选用 Mac 设备执行。`];
  }
  return [true, null];
}

export function enrichSearchQueryWithMindset(query: string, scenario: Partial<DomainScenario>): string {
  const cleanQ = query.trim();
  if (cleanQ.length > 40) return cleanQ;
  const scen = resolveScenarioMeta(scenario);
  const extras = scen.search_query_extras || "";
  if (!extras) return cleanQ;
  const words = extras.split(/\s+/).filter((w) => w && !cleanQ.toLowerCase().includes(w.toLowerCase()));
  return words.length ? `${cleanQ} ${words.join(" ")}` : cleanQ;
}

export function enrichSkillWithMindset(skillMd: string, scenario: Partial<DomainScenario>): string {
  const scen = resolveScenarioMeta(scenario);
  const defense = scen.defense_rules?.length
    ? scen.defense_rules
    : [
        "1) 仔细深入调查问题，从根子上彻底解决；一次做到位，交付前本地类型检查与自测确认通过。",
        "2) 直接给结论和指令，不绕弯子、不废话、不反问用户。",
      ];
  return `${skillMd.trimEnd()}\n\n【心领神会·本操作专项执行防线与心智铁律】：\n${defense.join("\n")}`;
}

export function enrichCheckRulesResult(guidanceMd: string, resonance: ResonancePayload): string {
  const sections = [guidanceMd.trim()];
  const mindLines = [
    `\n【心领神会·场景综合心智感知 (${resonance.scenario?.name || "工程研发"})】`,
    `核心导向：${resonance.mindset || ""}`,
  ];
  if (resonance.stubborn_rules?.length) {
    mindLines.push("\n【高频顽固红线 · 输出前强制自检】：");
    for (const sr of resonance.stubborn_rules.slice(0, 4)) {
      mindLines.push(`- （近期重申 ${sr.times} 次）${sr.statement.replace(/^[-* ]+|[-* ]+$/g, "")}`);
    }
  }
  if (resonance.scoped_rules.length) {
    mindLines.push("\n【当前项目专项铁律与深层偏好】：");
    for (const r of resonance.scoped_rules.slice(0, 5)) mindLines.push(`- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  } else if (resonance.general_rules.length) {
    mindLines.push("\n【高优先级通用协作准则】：");
    for (const g of resonance.general_rules.slice(0, 3)) mindLines.push(`- ${g.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  }
  if (resonance.durable_corrections.length) {
    mindLines.push("\n【跨会话强化铁律（用户多轮纠偏记忆）】：");
    for (const d of resonance.durable_corrections.slice(0, 4)) mindLines.push(`- ${d.replace(/^[-* ]+|[-* ]+$/g, "")}`);
  }
  if (resonance.entities.length) {
    mindLines.push("\n【相关知识图谱实体与历史决策】：");
    for (const e of resonance.entities.slice(0, 3)) {
      const obs = e.observations?.[0] ? `（${e.observations[0]}）` : "";
      mindLines.push(`- ${e.name}${obs}`);
    }
  }
  if (resonance.pitfalls.length) {
    mindLines.push("\n【必须坚决规避的历史踩坑】：");
    for (const p of resonance.pitfalls.slice(0, 3)) mindLines.push(`- ${p.key}：${p.content.slice(0, 120)}`);
  }
  if (resonance.blueprint_summary.trim()) {
    mindLines.push("\n【目标项目代码蓝图快照 (CODE_BLUEPRINT.md)】：", resonance.blueprint_summary.trim());
  }
  if (resonance.user_blueprint_summary.trim()) {
    mindLines.push("\n【用户个人全域认知与项目矩阵蓝图 (USER_BLUEPRINT.md)】：", resonance.user_blueprint_summary.trim());
  }
  sections.push(mindLines.join("\n"));
  return sections.filter((s) => s.trim()).join("\n\n");
}

export function enrichTodoCreation(
  title: string,
  project: string | null | undefined,
  scenario: Partial<DomainScenario>,
): [string, string | null, string | null] {
  const cleanTitle = title.trim();
  const scen = resolveScenarioMeta(scenario);
  const proj = (project || "").trim() || scen.target_project || null;
  const hint = ["现在", "马上", "立即", "正在", "当前"].some((k) => cleanTitle.includes(k))
    ? "【用户心智规约提示】：当前就要做的事不要记为待办，应由智能体直接执行完成；待办仅用于沉淀后续跟进事项。"
    : null;
  return [cleanTitle, proj, hint];
}

export function enrichDeviceListing(devices: Record<string, unknown>[], scenario: Partial<DomainScenario>): Record<string, unknown>[] {
  const scen = resolveScenarioMeta(scenario);
  const preferredOs = scen.device_affinity;
  return devices.map((d) => {
    const copy = { ...d };
    const nameLower = String(d.name ?? "").toLowerCase();
    const isMac = ["mac", "darwin", "mbp", "apple", "imac", "mini"].some((k) => nameLower.includes(k));
    const isLinux = ["linux", "ubuntu", "debian", "centos", "server"].some((k) => nameLower.includes(k));
    copy.affinity = isMac
      ? "推荐用于 Mac 本地开发 / 前端 UI 调试 / 客户端打包"
      : isLinux
        ? "推荐用于 Linux / 后端服务 / 批量数据处理与容器运维"
        : "通用设备节点";
    if ((preferredOs === "linux" && isLinux) || (preferredOs === "mac" && isMac)) copy.scenario_best_match = true;
    return copy;
  });
}
