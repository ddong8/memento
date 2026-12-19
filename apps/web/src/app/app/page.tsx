import type { Metadata } from "next";
import { Suspense } from "react";
import { Glass, Skeleton } from "@/components/aurora/primitives";
import AppDashboardClient from "./AppDashboardClient";

export const metadata: Metadata = {
  title: "全景总览 - Memento",
  description: "实时掌握多设备采集动态、活跃项目、近期会话与全局知识资产",
};

function AppDashboardSkeleton() {
  return (
    <div aria-busy="true" className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden space-y-4 py-2">
      <Skeleton width={180} height={26} radius={8} />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[0, 1, 2, 3].map((i) => (
          <Glass key={i} padding={16} radius={16} className="space-y-2">
            <Skeleton width="48%" height={12} radius={6} />
            <Skeleton width="62%" height={26} radius={8} />
          </Glass>
        ))}
      </div>
      <Glass padding={20} radius={20} className="space-y-3">
        <Skeleton width="35%" height={16} radius={6} />
        <Skeleton width="100%" height={84} radius={12} />
      </Glass>
    </div>
  );
}

export default function AppDashboardPage() {
  return (
    <Suspense fallback={<AppDashboardSkeleton />}>
      <AppDashboardClient />
    </Suspense>
  );
}
