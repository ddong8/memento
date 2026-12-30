"use client";

import { Suspense } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { RemoteDesktopViewer } from "@/components/devices/RemoteDesktopViewer";

function RemoteDesktopPageInner() {
  const params = useParams();
  const searchParams = useSearchParams();

  const rawDeviceId = typeof params?.deviceId === "string" ? params.deviceId : Array.isArray(params?.deviceId) ? params.deviceId[0] ?? "" : "";
  let deviceId = rawDeviceId;
  try {
    deviceId = decodeURIComponent(rawDeviceId);
  } catch {
    deviceId = rawDeviceId;
  }

  const name = searchParams?.get("name") || undefined;
  const viewOnlyParam = searchParams?.get("viewOnly");
  const initialViewOnly = viewOnlyParam === "1" || viewOnlyParam === "true";

  return (
    <RemoteDesktopViewer
      deviceId={deviceId}
      initialDeviceName={name}
      initialViewOnly={initialViewOnly}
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
