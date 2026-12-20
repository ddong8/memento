/**
 * A conversation that has turns keeps the agent, device, code device, project, session and folder it
 * started with: its turns are that agent's session on that device, in that folder. Switching any of them
 * would send the next question to another tool or session while the history on screen (and sent along
 * as context) is this one's. A new chat is the way to use other ones. Model and effort can still change:
 * every tool goes on with the same session on another model.
 */
export function conversationConfigLocked(turns: readonly unknown[]): boolean {
  return turns.length > 0;
}

const LOCKED_TOPOLOGY_FIELDS = new Set([
  "execution_mode",
  "executionMode",
  "device_id",
  "cwd",
  "project_id",
  "session_id",
  "source_device_id",
]);

/**
 * Strips locked topology fields from a config PATCH when the conversation already has turns
 * (R-CONFIG-LOCK), preventing async cascades or post-stream deferred patches from overwriting
 * a started conversation's device, project, folder, agent, or session.
 * Explicit in-thread provider switches (`provider_switch: true`) pass through intact.
 */
export function filterLockedConfigPatch(
  patch: Record<string, unknown>,
  locked: boolean,
): Record<string, unknown> {
  const allowFillSession = patch._allowFillSession === true;
  const isProviderSwitch = patch.provider_switch === true;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "_allowFillSession") continue;
    if (locked && !isProviderSwitch && LOCKED_TOPOLOGY_FIELDS.has(k)) {
      if (allowFillSession && k === "session_id" && typeof v === "string" && v.trim()) {
        out[k] = v.trim();
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

