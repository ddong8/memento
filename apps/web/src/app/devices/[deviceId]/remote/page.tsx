"use client";

import { Suspense, useEffect } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { RemoteDesktopViewer } from "@/components/devices/RemoteDesktopViewer";
import { resolveSafeRemoteBackHref } from "@/lib/remote-desktop/navigation";
import { useRemoteDesktopPortalOptional } from "@/lib/remote-desktop/portal-context";

function RemoteDesktopPageInner() {
  const params = useParams();
  const searchParams = useSearchParams();
  const portal = useRemoteDesktopPortalOptional();

  const rawDeviceId =
    typeof params?.deviceId === "string"
      ? params.deviceId
      : Array.isArray(params?.deviceId)
        ? params.deviceId[0] ?? ""
        : "";
  let deviceId = rawDeviceId;
  try {
    deviceId = decodeURIComponent(rawDeviceId);
  } catch {
    deviceId = rawDeviceId;
  }

  const name = searchParams?.get("name") || undefined;
  const viewOnlyParam = searchParams?.get("viewOnly");
  const initialViewOnly = viewOnlyParam === "1" || viewOnlyParam === "true";
  const backHref = resolveSafeRemoteBackHref(searchParams?.get("from"));
  const activateSession = portal?.activateSession;

  useEffect(() => {
    if (!activateSession || !deviceId) return;
    activateSession({
      deviceId,
      deviceName: name,
      viewOnly: initialViewOnly,
      backHref,
    });
  }, [activateSession, backHref, deviceId, initialViewOnly, name]);

  if (portal) {
    // Persistent RemoteDesktopViewer is rendered by RemoteDesktopPortalProvider above the route slot
    return <div className="w-full h-[100dvh]" style={{ backgroundColor: "#0B0D10" }} />;
  }

  return (
    <RemoteDesktopViewer
      deviceId={deviceId}
      initialDeviceName={name}
      initialViewOnly={initialViewOnly}
      backHref={backHref}
    />
  );
}

export default function DeviceRemoteDesktopPage() {
  return (
    <Suspense
      fallback={
        <div
          className="w-full h-[100dvh]"
          style={{ backgroundColor: "#0B0D10" }}
        />
      }
    >
      <RemoteDesktopPageInner />
    </Suspense>
  );
}
