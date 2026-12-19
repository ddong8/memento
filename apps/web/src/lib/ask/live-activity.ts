export type LiveActivityAction = "start" | "update" | "end";

export interface LiveActivityTaskEventUpdate {
  status: string;
  currentStep: string;
  toolName?: string | null;
}

const TERMINAL_STATUSES = new Set(["done", "error", "cancelled"]);

/**
 * Sanitize step text pushed to iOS Live Activity / Dynamic Island.
 * Existing installed iOS clients (<= v1.0.153) mistakenly treat any `currentStep`
 * containing "完成" / "已结束" / "已停止" as finished (`isFinished == true`) even when
 * `status` is still running/executing/background. Rewriting these tokens for
 * non-terminal updates immediately protects installed iOS clients without requiring
 * an app reinstall.
 */
export function sanitizeLiveActivityStep(
  step: string,
  status = "running",
  action: LiveActivityAction = "update",
): string {
  const cleaned = String(step || "").replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return action === "end" || TERMINAL_STATUSES.has(status) ? "任务完成" : "正在执行...";
  }
  if (action === "end" || TERMINAL_STATUSES.has(status)) {
    return cleaned.slice(0, 85);
  }
  const safe = cleaned
    .replaceAll("已完成", "已就绪")
    .replaceAll("完成", "就绪")
    .replaceAll("已结束", "收尾中")
    .replaceAll("已停止", "暂停中");
  return (safe || "正在执行...").slice(0, 85);
}

import { formatToolArgsSummary, getToolMeta, isNonDeviceTool } from "./tool-meta";

export function resolveLiveActivityEngine(
  executionMode?: string | null,
  model?: string | null,
): string {
  const raw = String(executionMode || "").toLowerCase().trim();
  if (raw === "gemini" || raw.includes("gemini-cli")) return "Gemini";
  if (raw.includes("antigravity") || raw.includes("agy")) return "AGY";
  if (raw.includes("claude")) return "Claude";
  if (raw.includes("codex") || raw.includes("openai") || raw.includes("gpt")) return "Codex";
  if (raw.includes("workbuddy") || raw.includes("codebuddy") || raw === "wb") return "WB";
  if (raw === "cursor" || raw.includes("cursor-agent")) return "Cursor";
  if (raw === "opencode" || raw.includes("opencode")) return "OpenCode";
  if (raw === "kiro" || raw.includes("kiro")) return "Kiro";
  if (raw === "copilot" || raw.includes("copilot")) return "Copilot";
  if (raw === "shell" || raw === "bash" || raw === "sh") return "Shell";

  const mod = String(model || "").toLowerCase().trim();
  if (mod.includes("claude")) return "Claude";
  if (mod.includes("gemini") || mod.includes("antigravity")) return "AGY";
  if (mod.includes("codex") || mod.includes("gpt") || mod.includes("o1") || mod.includes("o3") || mod.includes("o4")) {
    return "Codex";
  }
  return "AI";
}

export interface NativeLiveActivityBridgePayload {
  action: LiveActivityAction;
  conversationId: string;
  title?: string | null;
  engine?: string | null;
  executionMode?: string | null;
  model?: string | null;
  deviceName?: string | null;
  status: string;
  currentStep: string;
  stepCount?: number;
  toolName?: string | null;
  startedAtEpoch?: number;
}

export function postNativeLiveActivityBridge(payload: NativeLiveActivityBridgePayload): boolean {
  try {
    const w = typeof window !== "undefined" ? window : null;
    if (!w?.ReactNativeWebView?.postMessage) return false;
    const cid = String(payload.conversationId || "").trim();
    if (!cid) return false;

    const eng = payload.engine
      ? resolveLiveActivityEngine(payload.engine, payload.model)
      : resolveLiveActivityEngine(payload.executionMode, payload.model);
    const title = String(payload.title || "后台任务").replace(/\s+/g, " ").trim().slice(0, 45) || "后台任务";
    const startedAtEpoch =
      typeof payload.startedAtEpoch === "number" && Number.isFinite(payload.startedAtEpoch) && payload.startedAtEpoch > 0
        ? Math.floor(payload.startedAtEpoch)
        : Math.floor(Date.now() / 1000);

    w.ReactNativeWebView.postMessage(
      JSON.stringify({
        type: "live_activity",
        action: payload.action,
        conversationId: cid,
        title,
        engine: eng,
        deviceName: String(payload.deviceName || "云端").trim() || "云端",
        status: payload.status,
        currentStep: sanitizeLiveActivityStep(payload.currentStep, payload.status, payload.action),
        stepCount: Math.max(1, Math.trunc(payload.stepCount ?? 1)),
        toolName: payload.toolName || null,
        startedAtEpoch,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function formatLiveActivityToolStep(
  name: string,
  args?: Record<string, unknown> | null,
): string {
  const toolName = String(name || "tool").trim() || "tool";
  const obj = args && typeof args === "object" ? args : {};
  if (toolName === "run_on_device") {
    const shellCmd = String(obj.command || "").replace(/\s+/g, " ").trim();
    if (shellCmd) {
      return sanitizeLiveActivityStep(`设备命令: ${shellCmd.slice(0, 36)}`, "tool", "update");
    }
    // Never echo user's raw prompt into currentStep: it is already in the title and may contain "完成".
    return "正在设备上执行智能体任务...";
  }
  if (isNonDeviceTool(toolName)) {
    const meta = getToolMeta(toolName, true);
    const argPreview = formatToolArgsSummary(toolName, obj).slice(0, 32);
    const raw = argPreview ? `${meta.label}: ${argPreview}` : `正在${meta.label}...`;
    return sanitizeLiveActivityStep(raw, "tool", "update");
  }
  const cmdRaw = String(obj.command || obj.prompt || obj.code || "").replace(/\s+/g, " ").trim();
  const raw = cmdRaw ? `调用工具: ${toolName} (${cmdRaw.slice(0, 36)})` : `调用工具: ${toolName}`;
  return sanitizeLiveActivityStep(raw, "tool", "update");
}

export function formatLiveActivityProgressStep(status?: string | null): string {
  const raw = String(status || "").replace(/\s+/g, " ").trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === "running") return "设备任务执行中...";
  if (lower === "queued") return "任务排队中...";
  return sanitizeLiveActivityStep(`执行进度: ${raw}`, "executing", "update");
}

export function formatLiveActivityTaskEvent(
  event: Record<string, unknown> | null | undefined,
): LiveActivityTaskEventUpdate | null {
  if (!event || typeof event !== "object") return null;
  const kind = event.kind;
  if (kind === "background" && Array.isArray(event.tasks)) {
    const tasks = event.tasks.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
    if (tasks.length > 0) {
      const firstDesc = String(tasks[0].description || tasks[0].id || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 30);
      const raw = firstDesc
        ? `后台运行中（${tasks.length}个）: ${firstDesc}`
        : `后台任务运行中（${tasks.length}个）`;
      return {
        status: "background",
        currentStep: sanitizeLiveActivityStep(raw, "background", "update"),
        toolName: "background",
      };
    }
    return {
      status: "thinking",
      currentStep: "后台结果已返回，继续推理中...",
      toolName: null,
    };
  }
  if (kind === "subagent" && event.status === "running") {
    const name = String(event.name || "子智能体").replace(/\s+/g, " ").trim().slice(0, 30);
    return {
      status: "executing",
      currentStep: sanitizeLiveActivityStep(`子智能体运行中: ${name}`, "executing", "update"),
      toolName: "subagent",
    };
  }
  if (kind === "tool" && (event.status === "running" || event.status === "background")) {
    const isBg = event.status === "background" || Boolean(event.subagent_id);
    const tname = String(event.name || "tool").replace(/\s+/g, " ").trim() || "tool";
    const detail = String(event.detail || "").replace(/\s+/g, " ").trim().slice(0, 30);
    const prefix = event.subagent_id ? String(event.subagent_name || "子任务").slice(0, 24) : isBg ? "后台运行" : "执行工具";
    const raw = detail ? `${prefix}: ${tname} (${detail})` : `${prefix}: ${tname}`;
    const status = isBg ? "background" : "tool";
    return {
      status,
      currentStep: sanitizeLiveActivityStep(raw, status, "update"),
      toolName: tname,
    };
  }
  if (kind === "thinking" && event.text) {
    return {
      status: "thinking",
      currentStep: "正在深度思考与推演...",
    };
  }
  return null;
}
