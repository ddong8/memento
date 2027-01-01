"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, ReactNode } from "react";
import { api, getApiBase } from "./api-client";
import { subscribeDeviceWakeups } from "./ask/device-polling";
import { useAuth } from "./auth-context";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const DEVICES_CACHE_KEY = "memento_devices_cache_v1";
export const DEVICES_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEVICES_MOBILE_IDLE_TIMEOUT_MS = 1500;
export const DEVICES_MOBILE_FALLBACK_DELAY_MS = 900;

export interface Device {
  id: string;
  name: string;
  device_id: string;
  last_heartbeat: string | null;
  online?: boolean;
}

interface StoredDevicesCache {
  api_base: string;
  saved_at: number;
  devices: Device[];
}

interface DeviceState {
  devices: Device[];
  selectedDeviceId: string | null; // null = all devices
  setSelectedDeviceId: (id: string | null) => void;
  deviceParam: string; // URL param string: "" or "&device_id=xxx"
}

const EMPTY_DEVICES: Device[] = [];

function getSafeLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function" ? localStorage : null;
  } catch {
    return null;
  }
}

export function isMobileDeviceViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.getAttribute("data-client") === "mobile") {
    return true;
  }
  return window.innerWidth < 768;
}

export function sanitizeDevices(list: unknown, nowMs = Date.now()): Device[] {
  if (!Array.isArray(list)) return [];
  const result: Device[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const d = raw as Record<string, unknown>;
    const id = typeof d.id === "string" ? d.id : "";
    const deviceId = typeof d.device_id === "string" ? d.device_id : "";
    const name = typeof d.name === "string" ? d.name : "";
    if (!id && !deviceId) continue;
    const lastHeartbeat = typeof d.last_heartbeat === "string" ? d.last_heartbeat : null;
    const online =
      typeof d.online === "boolean"
        ? d.online
        : Boolean(lastHeartbeat) && nowMs - new Date(lastHeartbeat as string).getTime() < 180_000;
    result.push({
      id: id || deviceId,
      name: name || deviceId || id,
      device_id: deviceId || id,
      last_heartbeat: lastHeartbeat,
      online,
    });
  }
  return result;
}

export function readCachedDevices(nowMs = Date.now(), apiBase = getApiBase()): Device[] | null {
  const storage = getSafeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(DEVICES_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDevicesCache> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.api_base !== "string" || parsed.api_base !== apiBase) return null;
    if (typeof parsed.saved_at !== "number" || !Number.isFinite(parsed.saved_at)) return null;
    if (nowMs - parsed.saved_at > DEVICES_CACHE_TTL_MS || nowMs + 60_000 < parsed.saved_at) return null;
    if (!Array.isArray(parsed.devices)) return null;
    return sanitizeDevices(parsed.devices, nowMs);
  } catch (err) {
    logWebDiagIfUnexpected("device-context:readCachedDevices", err, undefined, { ignoreSyntaxError: true });
    return null;
  }
}

export function saveCachedDevices(devices: Device[], nowMs = Date.now(), apiBase = getApiBase()): void {
  const storage = getSafeLocalStorage();
  if (!storage || typeof storage.setItem !== "function") return;
  try {
    const payload: StoredDevicesCache = {
      api_base: apiBase,
      saved_at: nowMs,
      devices: sanitizeDevices(devices, nowMs),
    };
    storage.setItem(DEVICES_CACHE_KEY, JSON.stringify(payload));
  } catch (err) {
    logWebDiagIfUnexpected("device-context:saveCachedDevices", err);
  }
}

export function clearCachedDevices(): void {
  const storage = getSafeLocalStorage();
  if (!storage || typeof storage.removeItem !== "function") return;
  try {
    storage.removeItem(DEVICES_CACHE_KEY);
  } catch (err) {
    logWebDiagIfUnexpected("device-context:clearCachedDevices", err);
  }
}

let clientDevicesSnapshot: Device[] | null = null;
const deviceListeners = new Set<() => void>();

function notifyDeviceListeners(): void {
  for (const cb of deviceListeners) cb();
}

function subscribeDevices(cb: () => void) {
  deviceListeners.add(cb);
  return () => {
    deviceListeners.delete(cb);
    if (deviceListeners.size === 0) {
      clientDevicesSnapshot = null;
    }
  };
}

function getClientDevicesSnapshot(): Device[] {
  if (!clientDevicesSnapshot) {
    clientDevicesSnapshot = readCachedDevices() ?? EMPTY_DEVICES;
  }
  return clientDevicesSnapshot;
}

function getServerDevicesSnapshot(): Device[] {
  return EMPTY_DEVICES;
}

function publishDevicesSnapshot(next: Device[]): void {
  clientDevicesSnapshot = next;
  notifyDeviceListeners();
}

const DeviceContext = createContext<DeviceState>({
  devices: EMPTY_DEVICES,
  selectedDeviceId: null,
  setSelectedDeviceId: () => {},
  deviceParam: "",
});

export function DeviceProvider({ children }: { children: ReactNode }) {
  const { token, loading: authLoading } = useAuth();
  const devices = useSyncExternalStore(
    subscribeDevices,
    getClientDevicesSnapshot,
    getServerDevicesSnapshot,
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);

  useEffect(() => {
    const storage = getSafeLocalStorage();
    const activeToken = token || (storage ? storage.getItem("dr_token") : null);
    if (!activeToken) {
      if (authLoading) return;
      clearCachedDevices();
      if (getClientDevicesSnapshot().length > 0) {
        publishDevicesSnapshot(EMPTY_DEVICES);
      }
      return;
    }
    let alive = true;
    let idleId: number | null = null;
    let delayTimer: ReturnType<typeof setTimeout> | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const cancelDeferredLoad = () => {
      if (idleId !== null && typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(idleId);
        idleId = null;
      }
      if (delayTimer !== null) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
    };

    const load = (bypassCache: boolean) => {
      cancelDeferredLoad();
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const req = bypassCache ? api.getDevicesFresh() : api.getDevices();
      req
        .then((list) => {
          if (!alive) return;
          const now = Date.now();
          const normalized = sanitizeDevices(list, now);
          saveCachedDevices(normalized, now);
          publishDevicesSnapshot(normalized);
        })
        .catch((err) => { logWebDiagIfUnexpected("device-context:load", err); });
    };

    const cached = readCachedDevices();
    const hasCachedDevices = Boolean(cached && cached.length > 0);
    if (hasCachedDevices && cached && getClientDevicesSnapshot().length === 0) {
      publishDevicesSnapshot(cached);
    }

    if (hasCachedDevices && isMobileDeviceViewport()) {
      if (typeof w.requestIdleCallback === "function") {
        idleId = w.requestIdleCallback(() => {
          idleId = null;
          if (alive) load(false);
        }, { timeout: DEVICES_MOBILE_IDLE_TIMEOUT_MS });
      } else {
        delayTimer = setTimeout(() => {
          delayTimer = null;
          if (alive) load(false);
        }, DEVICES_MOBILE_FALLBACK_DELAY_MS);
      }
    } else {
      load(false);
    }

    const off = subscribeDeviceWakeups(() => load(true));
    const onVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        load(true);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("memento_app_active", onVisible);
    return () => {
      alive = false;
      cancelDeferredLoad();
      off();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("memento_app_active", onVisible);
    };
  }, [token, authLoading]);

  const handleSelect = useCallback((id: string | null) => {
    setSelectedDeviceId(id);
    const storage = getSafeLocalStorage();
    if (storage && typeof storage.setItem === "function") {
      try {
        storage.setItem("dr_device_id", id || "all");
      } catch (err) {
        logWebDiagIfUnexpected("device-context:handleSelect", err);
      }
    }
  }, []);

  const deviceParam = selectedDeviceId ? `&device_id=${selectedDeviceId}` : "";

  const contextValue = useMemo(
    () => ({ devices, selectedDeviceId, setSelectedDeviceId: handleSelect, deviceParam }),
    [devices, selectedDeviceId, handleSelect, deviceParam],
  );

  return (
    <DeviceContext.Provider value={contextValue}>
      {children}
    </DeviceContext.Provider>
  );
}

export function useDevice() {
  return useContext(DeviceContext);
}
