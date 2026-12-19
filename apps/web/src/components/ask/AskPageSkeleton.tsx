"use client";

import { Skeleton } from "@/components/aurora/primitives";

export function AskPageSkeleton() {
  return (
    <div className="flex flex-col h-full w-full max-w-3xl mx-auto px-4 sm:px-6 pt-16 gap-4">
      <Skeleton width="36%" height={20} radius={8} />
      <Skeleton width="72%" height={68} radius={14} style={{ alignSelf: "flex-end" }} />
      <Skeleton width="100%" height={132} radius={14} />
      <Skeleton width="64%" height={56} radius={14} style={{ alignSelf: "flex-end" }} />
    </div>
  );
}
