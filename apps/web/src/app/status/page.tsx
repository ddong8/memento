"use client";

import { Suspense } from "react";
import { StatusView } from "@/components/status/StatusView";
import { Glass, Skeleton } from "@/components/aurora/primitives";

function StatusSkeleton() {
  return (
    <div className="space-y-3.5 py-2">
      <Skeleton width={180} height={24} />
      <Glass padding={18} radius={18} className="space-y-2.5">
        <Skeleton width="38%" height={18} />
        <Skeleton width="62%" height={13} />
      </Glass>
      <Glass padding={18} radius={18} className="space-y-3">
        <Skeleton width="32%" height={16} />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} width="100%" height={52} radius={10} />
          ))}
        </div>
      </Glass>
    </div>
  );
}

export default function StatusPage() {
  return (
    <div className="w-full max-w-4xl mx-auto pb-16 min-w-0">
      <Suspense fallback={<StatusSkeleton />}>
        <StatusView />
      </Suspense>
    </div>
  );
}
