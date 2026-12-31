"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import {
  buildRemoteDesktopHref,
  resolveSafeRemoteBackHref,
} from "@/lib/remote-desktop/navigation";

const LazyRemoteDesktopViewer = dynamic(
  () => import("@/components/devices/RemoteDesktopViewer").then((m) => m.RemoteDesktopViewer),
  {
    ssr: false,
    loading: () => (
      <div
        className="fixed inset-0 z-50"
        style={{ backgroundColor: "#0B0D10" }}
      />
    ),
  },
);

const REMOTE_PATH_RE = /^\/devices\/[^/]+\/remote(?:\/|$)/;

export interface RemoteDesktopPortalSession {
  deviceId: string;
  deviceName?: string;
  viewOnly?: boolean;
  backHref: string;
  remoteHref: string;
}

export interface RemoteDesktopPortalContextValue {
  session: RemoteDesktopPortalSession | null;
  backgrounded: boolean;
  activateSession: (next: Omit<RemoteDesktopPortalSession, "remoteHref"> & { remoteHref?: string }) => void;
  minimizeToBackground: (targetHref?: string) => void;
  restoreFullscreen: () => void;
  switchDevice: (nextDeviceId: string, nextDeviceName?: string) => void;
  closeSession: (opts?: { navigateBack?: boolean }) => void;
}

const RemoteDesktopPortalContext = createContext<RemoteDesktopPortalContextValue | null>(null);

export function useRemoteDesktopPortalOptional(): RemoteDesktopPortalContextValue | null {
  return useContext(RemoteDesktopPortalContext);
}

export function useRemoteDesktopPortal(): RemoteDesktopPortalContextValue {
  const ctx = useContext(RemoteDesktopPortalContext);
  if (!ctx) {
    throw new Error("useRemoteDesktopPortal must be used within RemoteDesktopPortalProvider");
  }
  return ctx;
}

export function RemoteDesktopPortalProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<RemoteDesktopPortalSession | null>(null);
  const sessionRef = useRef<RemoteDesktopPortalSession | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  const isOnRemoteRoute = Boolean(pathname && REMOTE_PATH_RE.test(pathname));
  const backgrounded = Boolean(session && !isOnRemoteRoute);

  const activateSession = useCallback(
    (next: Omit<RemoteDesktopPortalSession, "remoteHref"> & { remoteHref?: string }) => {
      const safeBack = resolveSafeRemoteBackHref(next.backHref);
      const remoteHref =
        next.remoteHref ||
        buildRemoteDesktopHref(next.deviceId, {
          name: next.deviceName,
          from: safeBack,
          viewOnly: next.viewOnly,
        });
      setSession((prev) => {
        if (prev && prev.deviceId === next.deviceId) {
          const mergedBack =
            next.backHref && next.backHref !== "/devices" ? safeBack : prev.backHref || safeBack;
          const mergedName = next.deviceName || prev.deviceName;
          const mergedRemoteHref = buildRemoteDesktopHref(next.deviceId, {
            name: mergedName,
            from: mergedBack,
            viewOnly: next.viewOnly ?? prev.viewOnly,
          });
          if (
            prev.deviceName === mergedName &&
            prev.backHref === mergedBack &&
            prev.remoteHref === mergedRemoteHref &&
            prev.viewOnly === (next.viewOnly ?? prev.viewOnly)
          ) {
            return prev;
          }
          return {
            deviceId: next.deviceId,
            deviceName: mergedName,
            viewOnly: next.viewOnly ?? prev.viewOnly,
            backHref: mergedBack,
            remoteHref: mergedRemoteHref,
          };
        }
        return {
          deviceId: next.deviceId,
          deviceName: next.deviceName,
          viewOnly: next.viewOnly,
          backHref: safeBack,
          remoteHref,
        };
      });
    },
    [],
  );

  const minimizeToBackground = useCallback(
    (targetHref?: string) => {
      const current = sessionRef.current;
      if (!current) return;
      const dest = targetHref
        ? resolveSafeRemoteBackHref(targetHref)
        : resolveSafeRemoteBackHref(current.backHref);
      router.push(dest);
    },
    [router],
  );

  const restoreFullscreen = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    router.push(current.remoteHref);
  }, [router]);

  const switchDevice = useCallback(
    (nextDeviceId: string, nextDeviceName?: string) => {
      const current = sessionRef.current;
      const preservedBack = resolveSafeRemoteBackHref(current?.backHref);
      const nextHref = buildRemoteDesktopHref(nextDeviceId, {
        name: nextDeviceName,
        from: preservedBack,
        viewOnly: current?.viewOnly,
      });
      setSession({
        deviceId: nextDeviceId,
        deviceName: nextDeviceName,
        viewOnly: current?.viewOnly,
        backHref: preservedBack,
        remoteHref: nextHref,
      });
      router.push(nextHref);
    },
    [router],
  );

  const closeSession = useCallback(
    (opts?: { navigateBack?: boolean }) => {
      const current = sessionRef.current;
      const targetBack = resolveSafeRemoteBackHref(current?.backHref);
      setSession(null);
      if (opts?.navigateBack) {
        router.push(targetBack);
      }
    },
    [router],
  );

  const value = useMemo<RemoteDesktopPortalContextValue>(
    () => ({
      session,
      backgrounded,
      activateSession,
      minimizeToBackground,
      restoreFullscreen,
      switchDevice,
      closeSession,
    }),
    [activateSession, backgrounded, closeSession, minimizeToBackground, restoreFullscreen, session, switchDevice],
  );

  return (
    <RemoteDesktopPortalContext.Provider value={value}>
      {children}
      {session && (
        <ErrorBoundary label="RemoteDesktopPortal" fallback={null}>
          <LazyRemoteDesktopViewer
            key={session.deviceId}
            deviceId={session.deviceId}
            initialDeviceName={session.deviceName}
            initialViewOnly={session.viewOnly}
            backHref={session.backHref}
            backgroundMode={backgrounded}
            portalManaged
            onMinimizeToBackground={minimizeToBackground}
            onRestoreFromBackground={restoreFullscreen}
            onSwitchDevice={switchDevice}
            onExitSession={() => closeSession({ navigateBack: !backgrounded })}
          />
        </ErrorBoundary>
      )}
    </RemoteDesktopPortalContext.Provider>
  );
}
