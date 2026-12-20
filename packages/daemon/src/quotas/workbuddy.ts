import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { discoverWorkbuddyGateway, isWorkbuddyInstalled, workbuddyAuthDir, workbuddyGatewayLoginSaved } from "../workbuddy.js";
import { workbuddyProductModels } from "../workbuddy-models.js";
import type { QuotaModelItem, ToolQuotaInfo } from "./types.js";

const workbuddyQuotaInFlight = new Map<string, Promise<ToolQuotaInfo>>();

/** Probe Tencent WorkBuddy for active account & local gateway info. */
export async function probeWorkbuddyQuota(home = homeDir()): Promise<ToolQuotaInfo> {
  const existing = workbuddyQuotaInFlight.get(home);
  if (existing) return existing;
  const task = probeWorkbuddyQuotaOnce(home).finally(() => {
    if (workbuddyQuotaInFlight.get(home) === task) workbuddyQuotaInFlight.delete(home);
  });
  workbuddyQuotaInFlight.set(home, task);
  return task;
}

async function probeWorkbuddyQuotaOnce(home: string): Promise<ToolQuotaInfo> {
  try {
    if (!isWorkbuddyInstalled(home)) {
      return {
        tool: "workbuddy",
        name: "WorkBuddy",
        available: false,
        error: "未安装 WorkBuddy",
      };
    }

    let nickname = "";
    let uid = "";
    let editionType = "free";
    let isPro = false;

    const snapCandidates = [
      join(home, ".workbuddy", "storage", "skeleton", "account-snapshot.json"),
      join(home, ".codebuddy", "storage", "skeleton", "account-snapshot.json"),
    ];
    const snapPath = snapCandidates.find((p) => existsSync(p));
    if (snapPath) {
      try {
        const snap = JSON.parse(await readFile(snapPath, "utf8"));
        const primary = snap?.primary || {};
        nickname = String(primary.nickname || "").trim();
        uid = String(primary.uid || "").trim();
        editionType = String(primary.editionType || "free").trim();
        isPro = Boolean(primary.isPro);
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.workbuddy.parseUserInfo", err);
      }
    }

    const gateway = await discoverWorkbuddyGateway(home);
    const hasAuthInfo =
      (await workbuddyGatewayLoginSaved(home)) ||
      existsSync(join(workbuddyAuthDir(home), "workbuddy-desktop.info"));
    const models: QuotaModelItem[] = [];
    const modelsConfigPath = [join(home, ".workbuddy", "models.json"), join(home, ".codebuddy", "models.json")].find((p) =>
      existsSync(p),
    );
    if (modelsConfigPath) {
      try {
        const parsed = JSON.parse(await readFile(modelsConfigPath, "utf8"));
        const list = Array.isArray(parsed) ? parsed : (parsed?.models || []);
        for (const m of list) {
          if (m?.id) {
            models.push({
              label: `${m.name || m.id}${m.vendor ? ` (${m.vendor})` : ""}`,
              model_id: m.id.startsWith("custom-local:") ? m.id : `custom-local:${m.id}`,
              remaining_fraction: null,
              remaining_percent: null,
              status_text: "自定义端点直连",
            });
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.workbuddy.readModels", err);
      }
    }

    const defaultModelStatus = gateway
      ? "网关直连可用"
      : isPro
        ? "Pro 权益可用"
        : "免费额度可用";

    // The models WorkBuddy's CLI offers, from its cached product config; the three tiers if it can't be read
    const offered = (await workbuddyProductModels(home)) ?? [
      { id: "fast-model", name: "快速" },
      { id: "balanced-model", name: "均衡" },
      { id: "deep-model", name: "极致" },
    ];
    for (const m of offered) {
      models.push({ label: m.name, model_id: m.id, remaining_fraction: null, remaining_percent: null, status_text: defaultModelStatus });
    }

    if (!gateway && !uid && !nickname && !hasAuthInfo) {
      return {
        tool: "workbuddy",
        name: "WorkBuddy",
        available: false,
        error: "WorkBuddy 本地服务未运行",
      };
    }

    return {
      tool: "workbuddy",
      name: "WorkBuddy",
      available: true,
      logged_in: Boolean(uid || nickname || gateway || hasAuthInfo),
      account_name: nickname || "WorkBuddy 用户",
      account_email: uid ? `UID: ${uid.slice(0, 8)}...` : "",
      plan_name: isPro ? "WorkBuddy Pro" : "WorkBuddy 个人版",
      tier: (isPro ? "PRO" : editionType || "FREE").toUpperCase(),
      quota_type: gateway ? "gateway" : "unlimited",
      quota_desc: gateway
        ? "WorkBuddy 本地网关直连 (无远程配额限制)"
        : (isPro ? "WorkBuddy Pro 尊享配额通道" : "WorkBuddy 个人版 (免费动态调用)"),
      probe_source: gateway
        ? "本地网关 ACP 守护进程"
        : snapPath
          ? "~/.workbuddy/account-snapshot.json"
          : "WorkBuddy 本地登录凭据",
      remaining_percent: null,
      reset_time: null,
      models,
      details: {
        gateway_online: Boolean(gateway),
        gateway_endpoint: gateway?.endpoint,
        gateway_version: gateway?.version,
        is_free_tier: !isPro,
      },
    };
  } catch (err: unknown) {
    return {
      tool: "workbuddy",
      name: "WorkBuddy",
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
