import type { BrowserWindow } from "electron";
import type { CollectorConfig } from "@memento/daemon";
import type { DaemonHost } from "./daemon-host";
import type { ServerProfileStore } from "./server-profiles";
import { runWithTimeout } from "./updater";

/**
 * Signs the window in with the device's collector token when it has one and
 * the web session is missing (token-exchange -> /auth/handoff).
 */
export async function exchangeCollectorTokenForHandoff(opts: {
  serverUrl: string;
  serverOrigin: string;
  collectorToken: string | undefined;
  next: string;
  timeoutMs: number;
}): Promise<string | undefined> {
  if (!opts.collectorToken) return undefined;
  try {
    const res = await fetch(`${opts.serverUrl}/api/auth/token-exchange`, {
      method: "POST",
      headers: { "X-Collector-Token": opts.collectorToken },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) return undefined;
    const { access_token } = (await res.json()) as { access_token?: string };
    return access_token
      ? `${opts.serverOrigin}/auth/handoff#token=${encodeURIComponent(access_token)}&next=${encodeURIComponent(opts.next)}`
      : undefined;
  } catch {
    return undefined;
  }
}

export async function exchangeCollectorTokenForJwt(
  base: string,
  collectorToken?: string | null,
  timeoutMs = 10_000,
  tokenExchangePath = "/api/auth/token-exchange",
): Promise<string | null> {
  const tok = collectorToken?.trim();
  if (!tok) return null;
  try {
    const r = await fetch(`${base}${tokenExchangePath}`, {
      method: "POST",
      headers: { "X-Collector-Token": tok },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const body = (await r.json().catch(() => null)) as { access_token?: string } | null;
    return body?.access_token ?? null;
  } catch {
    return null;
  }
}

export async function loginWithPasswordForJwt(
  base: string,
  email?: string,
  password?: string,
): Promise<string | null> {
  if (!email || !password) return null;
  try {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return null;
    const body = (await r.json().catch(() => null)) as { access_token?: string } | null;
    return body?.access_token ?? null;
  } catch {
    return null;
  }
}

export interface WebLoginAdopterDeps {
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  getWebToken: () => Promise<string | null>;
  serverProfiles: ServerProfileStore;
  daemon: DaemonHost;
  refreshTray: () => void;
}

/**
 * Deduplicated sign-in adoption: reads the user's collector token after web login,
 * persists it, and starts/restarts the daemon against the active server.
 */
export function createWebLoginAdopter(deps: WebLoginAdopterDeps): (directCollectorToken?: string) => Promise<void> {
  let inflight: Promise<void> | null = null;

  return async function adoptWebLoginImpl(directCollectorToken?: string): Promise<void> {
    const config = deps.getConfig();
    const provided = directCollectorToken?.trim() || "";
    if (!provided && config.token) {
      if (deps.daemon.mode !== "running" && deps.daemon.mode !== "starting" && deps.daemon.mode !== "external") {
        deps.daemon.log(`Resuming daemon on ${config.serverUrl} with saved token`);
        await deps.daemon.start(config.serverUrl);
        deps.refreshTray();
      }
      return;
    }
    if (provided && config.token === provided && (deps.daemon.mode === "running" || deps.daemon.mode === "starting" || deps.daemon.mode === "external")) {
      return;
    }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const current = deps.getConfig();
        let nextToken = provided;
        if (!nextToken) {
          const jwt = await deps.getWebToken();
          if (!jwt) return;
          const res = await fetch(`${current.serverUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${jwt}` },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) return;
          const me = (await res.json()) as { collector_token?: string };
          nextToken = me.collector_token?.trim() || "";
        }
        if (!nextToken) return;
        const latest = deps.getConfig();
        const tokenChanged = Boolean(latest.token && latest.token !== nextToken);
        const updated = { ...latest, token: nextToken };
        deps.setConfig(updated);
        await deps.saveConfig(updated);
        deps.serverProfiles.save(updated.serverUrl, { token: nextToken, lastRoute: updated.lastRoute });
        deps.daemon.log(`Signed in on ${updated.serverUrl}: ${tokenChanged ? "restarting" : "starting"} the daemon`);
        if (tokenChanged) {
          await deps.daemon.restart(updated.serverUrl);
        } else {
          await deps.daemon.start(updated.serverUrl);
        }
        deps.refreshTray();
      } catch (err) {
        deps.daemon.log(`adoptWebLogin deferred (${err instanceof Error ? err.message : String(err)}); will retry on next navigation`);
      }
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

export async function syncLastRouteFromWindow(opts: {
  getWindow: () => BrowserWindow | undefined;
  isSwitchingServer: () => boolean;
  isCurrentServerUrl: (url: string) => boolean;
  adoptWebLogin: () => Promise<void>;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: ServerProfileStore;
}): Promise<void> {
  const w = opts.getWindow();
  if (opts.isSwitchingServer() || !w || w.isDestroyed()) return;
  if (!opts.isCurrentServerUrl(w.webContents.getURL())) return;
  await opts.adoptWebLogin();
  const after = opts.getWindow();
  if (opts.isSwitchingServer() || !after || after.isDestroyed() || !opts.isCurrentServerUrl(after.webContents.getURL())) return;
  try {
    const route = (await after.webContents.executeJavaScript('localStorage.getItem("memento_last_route")', true)) as string | null;
    const current = opts.getConfig();
    if (route && route !== current.lastRoute && route.startsWith("/") && !route.startsWith("/auth/")) {
      const updated = { ...current, lastRoute: route };
      opts.setConfig(updated);
      void opts.saveConfig(updated);
      opts.serverProfiles.updateRoute(updated.serverUrl, route);
    }
  } catch {}
}

/** Stops any running daemon on server switch, then optionally restarts it against the new server or marks no-token. */
export async function reconcileDaemonAfterSwitch(
  daemon: DaemonHost,
  opts: { token: string | undefined; serverUrl: string; startIfToken: boolean; warnLabel: string },
): Promise<void> {
  try {
    if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
      await runWithTimeout(() => daemon.stopAll(), 10_000);
    }
    if (opts.token) {
      if (opts.startIfToken) await daemon.start(opts.serverUrl);
    } else {
      daemon.setNoToken();
    }
  } catch (err) {
    console.warn(`${opts.warnLabel}:`, err);
  }
}
