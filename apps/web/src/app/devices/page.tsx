import type { Metadata } from "next";
import { Suspense } from "react";
import { DevicesView } from "@/components/devices/DevicesView";
import { Glass, Skeleton } from "@/components/aurora/primitives";

export const metadata: Metadata = {
  title: "我的设备 - Memento",
  description: "查看已绑定的多平台设备在线状态、智能体登录与实时模型额度",
};

function DevicesSkeleton() {
  return (
    <div className="space-y-3.5 py-2">
      <Skeleton width={180} height={24} />
      {[0, 1, 2].map((i) => (
        <Glass key={i} padding={20} radius={20}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <Skeleton width={44} height={44} radius={12} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
              <Skeleton width="42%" height={16} />
              <Skeleton width="64%" height={12} />
            </div>
          </div>
        </Glass>
      ))}
    </div>
  );
}

export default function DevicesPage() {
  return (
    <section className="max-w-5xl mx-auto">
      <Suspense fallback={<DevicesSkeleton />}>
        <DevicesView />
      </Suspense>
    </section>
  );
}
