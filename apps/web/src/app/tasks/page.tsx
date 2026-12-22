import type { Metadata } from "next";
import { Suspense } from "react";
import { Glass, Skeleton } from "@/components/aurora/primitives";
import TasksClient from "./TasksClient";

export const metadata: Metadata = {
  title: "设备任务 - Memento",
  description: "查看和派发跨设备智能体执行任务与实时日志流",
};

function TasksSkeleton() {
  return (
    <div aria-busy="true" className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden space-y-3.5 py-2">
      <Skeleton width={168} height={24} radius={8} />
      {[0, 1, 2, 3].map((i) => (
        <Glass key={i} padding={18} radius={18} className="space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <Skeleton width="42%" height={15} radius={6} />
            <Skeleton width={68} height={22} radius={999} />
          </div>
          <Skeleton width="76%" height={12} radius={6} />
        </Glass>
      ))}
    </div>
  );
}

export default function TasksPage() {
  return (
    <Suspense fallback={<TasksSkeleton />}>
      <TasksClient />
    </Suspense>
  );
}
