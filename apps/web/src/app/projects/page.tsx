import type { Metadata } from "next";
import { Suspense } from "react";
import { Glass, Skeleton } from "@/components/aurora/primitives";
import ProjectsClient from "./ProjectsClient";

export const metadata: Metadata = {
  title: "项目工程 - Memento",
  description: "统一浏览多设备代码项目、代码蓝图、业务蓝图与历史会话时间线",
};

function ProjectsSkeleton() {
  return (
    <div aria-busy="true" className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden space-y-4 py-2">
      <div className="flex items-center justify-between gap-3">
        <Skeleton width={160} height={24} radius={8} />
        <Skeleton width={180} height={34} radius={10} />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Glass key={i} padding={18} radius={18} className="space-y-3">
            <Skeleton width="55%" height={16} radius={6} />
            <Skeleton width="85%" height={12} radius={6} />
            <div className="flex items-center gap-2 pt-1">
              <Skeleton width={64} height={20} radius={999} />
              <Skeleton width={64} height={20} radius={999} />
            </div>
          </Glass>
        ))}
      </div>
    </div>
  );
}

export default function ProjectsPage() {
  return (
    <Suspense fallback={<ProjectsSkeleton />}>
      <ProjectsClient />
    </Suspense>
  );
}
