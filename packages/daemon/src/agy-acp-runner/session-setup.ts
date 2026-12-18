// ACP session open/resume handshake and model/effort negotiation for Antigravity ACP runner.
import {
  isObj,
  normalizeAcpEffort,
  resolveAcpModel,
  str,
  type AcpModelOption,
  type Json,
} from "./helpers.js";

export type AcpRequestFn = (method: string, params?: Json, timeoutMs?: number) => Promise<Json>;

const SESSION_MISSING_RE =
  /\b(?:session|conversation|trajectory)\b.*\b(?:not found|does not exist|missing|unknown)\b|\bno (?:such )?(?:session|conversation)\b/i;

export async function openAcpSession(opts: {
  request: AcpRequestFn;
  conversation: string;
  baseParams: Json;
  startupTimeoutMs: number;
  setReplayingHistory: (value: boolean) => void;
}): Promise<{ sessionRes?: Json; error?: string }> {
  const { request, conversation, baseParams, startupTimeoutMs, setReplayingHistory } = opts;
  if (!conversation) {
    const sessionRes = await request("session/new", baseParams, startupTimeoutMs);
    return { sessionRes };
  }
  try {
    const sessionRes = await request("session/resume", { sessionId: conversation, ...baseParams }, startupTimeoutMs);
    return { sessionRes };
  } catch (resumeErr) {
    const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
    const sessionMissing = SESSION_MISSING_RE.test(msg);
    if (/session\/load/i.test(msg) && !sessionMissing) {
      try {
        setReplayingHistory(true);
        const sessionRes = await request("session/load", { sessionId: conversation, ...baseParams }, startupTimeoutMs);
        return { sessionRes };
      } catch (loadErr) {
        setReplayingHistory(false);
        const lm = loadErr instanceof Error ? loadErr.message : String(loadErr);
        const loadMissing = SESSION_MISSING_RE.test(lm);
        return {
          error: loadMissing
            ? `Error: failed to resume conversation ${conversation}: session not found (${lm})`
            : `Error: Antigravity ACP startup error on session/load (${conversation}): ${lm}`,
        };
      } finally {
        setReplayingHistory(false);
      }
    }
    return {
      error: sessionMissing
        ? `Error: failed to resume conversation ${conversation}: session not found (${msg})`
        : `Error: Antigravity ACP startup error on session/resume (${conversation}): ${msg}`,
    };
  }
}

export async function configureAcpModel(opts: {
  request: AcpRequestFn;
  sessionId: string;
  sessionRes: Json;
  requestedModel: string;
  requestedEffort: string;
  startupTimeoutMs: number;
}): Promise<{ activeModel?: string; error?: string }> {
  const { request, sessionId, sessionRes, requestedModel, requestedEffort, startupTimeoutMs } = opts;
  const modelsObj = isObj(sessionRes.models) ? sessionRes.models : {};
  const availableModels: AcpModelOption[] = (Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [])
    .filter(isObj)
    .map((m) => ({ modelId: str(m.modelId), name: str(m.name) || undefined }))
    .filter((m) => Boolean(m.modelId));

  const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions.filter(isObj) : [];
  const cfgModel = str(configOptions.find((c) => c.id === "model")?.currentValue);
  const cfgLevel = str(configOptions.find((c) => c.id === "thought_level")?.currentValue);
  let activeModel = str(modelsObj.currentModelId) || (cfgModel && cfgLevel ? `${cfgModel}-${cfgLevel}` : cfgModel);

  const resolved = resolveAcpModel(requestedModel, requestedEffort, availableModels);
  if (resolved.invalidError) {
    return { error: resolved.invalidError };
  }
  if (resolved.modelId) {
    try {
      await request("session/set_model", { sessionId, modelId: resolved.modelId }, startupTimeoutMs);
      activeModel = resolved.modelId;
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/unknown model|not recognized|invalid model/i.test(m)) {
        return { error: `invalid model selection (--model "${requestedModel}"): ${m}` };
      }
      return { error: `Error setting model ${resolved.modelId}: ${m}` };
    }
  }
  if (resolved.applyEffortSeparately) {
    const eff = normalizeAcpEffort(requestedEffort);
    if (eff) {
      await request(
        "session/set_config_option",
        { sessionId, configId: "thought_level", value: eff },
        Math.min(startupTimeoutMs, 15_000),
      ).catch(() => {});
    }
  }
  return { activeModel };
}
