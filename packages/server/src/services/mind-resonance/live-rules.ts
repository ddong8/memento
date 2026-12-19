// Live per-session correction rules and durable cross-session rule promotion (Redis atomic Lua + local fallback).
import { createHash } from "node:crypto";

import type { Redis } from "ioredis";

import { logServerDiagIfUnexpected } from "../../diag-log";

const RULES_FALLBACK_MAX = 500;
const rulesFallback = new Map<string, { rules: string[]; expires: number }>();

function localRules(key: string): string[] {
  const hit = rulesFallback.get(key);
  if (hit && hit.expires > Date.now()) return [...hit.rules];
  rulesFallback.delete(key);
  return [];
}

function rememberFallback(key: string, rules: string[], ttl: number): void {
  rulesFallback.delete(key);
  rulesFallback.set(key, { rules: [...rules], expires: Date.now() + ttl * 1000 });
  while (rulesFallback.size > RULES_FALLBACK_MAX) {
    const first = rulesFallback.keys().next().value;
    if (first !== undefined) rulesFallback.delete(first);
  }
}

async function loadRules(redis: Redis | null, key: string): Promise<string[]> {
  if (redis) {
    try {
      const raw = await redis.get(key);
      rulesFallback.delete(key);
      if (raw === null) return [];
      const val = JSON.parse(raw);
      return Array.isArray(val) ? val.map(String) : [];
    } catch (err) {
      logServerDiagIfUnexpected("mindResonance.liveRules.load", err);
    }
  }
  return localRules(key);
}

// One atomic merge per scope. Concurrent turns may arrive on different API replicas.
const MERGE_RULES = `
local incoming = cjson.decode(ARGV[1])
local old = cjson.decode(redis.call("GET", KEYS[1]) or "[]")
local fresh, result = {}, {}
for _, rule in ipairs(incoming) do fresh[rule] = true end
for _, rule in ipairs(old) do if not fresh[rule] then table.insert(result, rule) end end
for _, rule in ipairs(incoming) do table.insert(result, rule) end
while #result > tonumber(ARGV[2]) do table.remove(result, 1) end
local encoded = cjson.encode(result)
redis.call("SET", KEYS[1], encoded, "EX", ARGV[3])
return encoded`;

async function mergeRules(redis: Redis | null, key: string, incoming: string[], cap: number, ttl: number): Promise<string[]> {
  if (!incoming.length) return loadRules(redis, key);
  if (redis) {
    try {
      const raw = await redis.eval(MERGE_RULES, 1, key, JSON.stringify(incoming), String(cap), String(ttl));
      rulesFallback.delete(key);
      return JSON.parse(String(raw)) as string[];
    } catch (err) {
      logServerDiagIfUnexpected("mindResonance.liveRules.merge", err);
    }
  }
  const merged = [...localRules(key).filter((rule) => !incoming.includes(rule)), ...incoming].slice(-cap);
  rememberFallback(key, merged, ttl);
  return merged;
}

const QUESTION_PARTICLES = ["?", "？", "为什么", "怎么", "如何", "是不是", "能不能", "要不要", "有没有", "行不行", "好不好", "能否", "可否", "请问", "吗", "呢", "吧", "为何"];
const DIRECTIVE_PREFIXES = ["以后", "今后", "后续", "下次", "切记", "记住", "务必", "千万", "所有对话", "每次"];
const ACTION_DIRECTIVE_PREFIXES = ["回答时", "回复时", "写代码时", "交付前", "交付时", "输出时", "排查时", "回答", "回复", "回复中", "回答中", "发版", "发布", "部署", "提交", "改动", "重跑", "测试"];
const DIRECTIVE_WORDS_RE = /不要|严禁|杜绝|必须|统一|只能|只用|(?<![特区识级个差告类性派分辨鉴])别(?![人的])/;

export function extractLiveCorrectionRules(text: string): string[] {
  if (!text) return [];
  const rules: string[] = [];
  for (const rawClause of text.split(/[\n。；;！!，,]/)) {
    const clause = rawClause.replace(/^[ ，,、\t\r]+|[ ，,、\t\r]+$/g, "");
    if (clause.length < 4 || clause.length > 60) continue;
    if (QUESTION_PARTICLES.some((q) => clause.includes(q))) continue;
    if (["报错", "异常", "失败原因", "为什么", "提示", "堆栈"].some((e) => clause.includes(e))) continue;
    let matched: string | null = null;
    if (DIRECTIVE_PREFIXES.some((p) => clause.startsWith(p)) && DIRECTIVE_WORDS_RE.test(clause)) matched = clause;
    else if (ACTION_DIRECTIVE_PREFIXES.some((p) => clause.startsWith(p)) && DIRECTIVE_WORDS_RE.test(clause)) matched = clause;
    else if (/(?:不要|(?<![特区识级个差告类性派分辨鉴])别|严禁|杜绝)\s*(?:在|用|加|使用|包含|反问|回滚|删除|臆测|编造|截断|乱动)/.test(clause)) matched = clause;
    else if (/(?:必须|统一)\s*(?:用|在|按照|保持|使用|确认|检查|自测|先|打|记录)/.test(clause)) matched = clause;
    if (matched) {
      const clean = matched.replace(/^[ ，,、*#\- ]+|[ ，,、*#\- ]+$/g, "");
      if (clean.length >= 4 && !rules.includes(clean)) rules.push(clean);
    }
  }
  return rules.slice(0, 4);
}

const RULE_WEEK = 7 * 86400;

async function repeatedAcrossSessions(redis: Redis | null, userId: string, conversationId: string, rule: string): Promise<boolean> {
  const hash = createHash("sha256").update(rule).digest("hex");
  const sessions = await mergeRules(redis, `rule_sessions:${userId}:${hash}`, [conversationId], 2, RULE_WEEK);
  return sessions.length === 2;
}

export async function getUserDurableCorrections(redis: Redis | null, userId: string): Promise<string[]> {
  return loadRules(redis, `user_durable_corrections:${userId}`);
}

export async function saveUserDurableCorrection(redis: Redis | null, userId: string, rule: string): Promise<string[]> {
  const cleanR = rule.replace(/^[-*# \t\n]+|[-*# \t\n]+$/g, "");
  if (cleanR.length < 3) return [];
  const key = `user_durable_corrections:${userId}`;
  return mergeRules(redis, key, [cleanR], 20, RULE_WEEK);
}

export async function getSessionLiveRules(redis: Redis | null, userId: string, conversationId: string): Promise<string[]> {
  if (!conversationId) return [];
  return loadRules(redis, `session_live_rules:${userId}:${conversationId}`);
}

export async function saveSessionLiveRules(
  redis: Redis | null,
  userId: string,
  conversationId: string,
  newRules: string[],
): Promise<string[]> {
  if (!conversationId || !newRules.length) return [];
  const key = `session_live_rules:${userId}:${conversationId}`;
  const rules = [...new Set(newRules.map((rule) => rule.trim()).filter(Boolean))].slice(-10);
  const [live] = await Promise.all([
    mergeRules(redis, key, rules, 10, 7200),
    Promise.all(
      rules.map(async (rule) => {
        const explicit = ["以后", "今后", "记住", "切记", "所有对话", "永久"].some((k) => rule.includes(k));
        return explicit || (await repeatedAcrossSessions(redis, userId, conversationId, rule)) ? rule : null;
      }),
    ).then((approved) => {
      const durable = approved.filter((rule): rule is string => rule !== null && rule.length >= 3);
      if (durable.length) return mergeRules(redis, `user_durable_corrections:${userId}`, durable, 20, RULE_WEEK);
      return [];
    }),
  ]);
  return live;
}
