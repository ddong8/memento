"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from "react";
import { api } from "./api-client";
import { subscribeDeviceWakeups } from "./ask/device-polling";
import { useAuth } from "./auth-context";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface Device {
  id: string;
  name: string;
  device_id: string;
  last_heartbeat: string | null;
  online?: boolean;
}

interface DeviceState {
  devices: Device[];
  selectedDeviceId: string | null; // null = all devices
  setSelectedDeviceId: (id: string | null) => void;
  deviceParam: string; // URL param string: "" or "&device_id=xxx"
}

const DeviceContext = createContext<DeviceState>({
  devices: [],
  selectedDeviceId: null,
  setSelectedDeviceId: () => {},
  deviceParam: "",
});

export function DeviceProvider({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  const [devices, setDevices] = useState<Device[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);

  useEffect(() => {
    const activeToken = token || (typeof window !== "undefined" ? localStorage.getItem("dr_token") : null);
    if (!activeToken) return;
    let alive = true;
    const load = (bypassCache: boolean) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const req = bypassCache ? api.getDevicesFresh() : api.getDevices();
      req
        .then((list) => {
          if (!alive) return;
          const now = Date.now();
          const normalized = Array.isArray(list)
            ? list.map((d) => ({
                ...d,
                online:
                  d.online ??
                  (Boolean(d.last_heartbeat) && now - new Date(d.last_heartbeat as string).getTime() < 180_000),
              }))
            : [];
          setDevices(normalized);
        })
        .catch((err) => { logWebDiagIfUnexpected("device-context:load", err); });
    };
    load(false);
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
      off();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("memento_app_active", onVisible);
    };
  }, [token]);

  const handleSelect = useCallback((id: string | null) => {
    setSelectedDeviceId(id);
    localStorage.setItem("dr_device_id", id || "all");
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
