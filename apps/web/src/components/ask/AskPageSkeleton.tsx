"use client";

import { Skeleton } from "@/components/aurora/primitives";

export function AskPageSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="加载 AI 执事工作台"
      className="flex flex-col h-full w-full bg-[var(--aurora-bg)] overflow-x-hidden"
    >
      {/* Top Bar Skeleton */}
      <div
        data-ask-skeleton-topbar="true"
        className="h-11 sm:h-12 shrink-0 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3 sm:px-5 flex items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Skeleton width={22} height={22} radius={6} />
          <Skeleton width={156} height={16} radius={6} />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:block">
            <Skeleton width={68} height={28} radius={8} />
          </span>
          <Skeleton width={64} height={28} radius={8} />
          <Skeleton width={32} height={28} radius={8} />
        </div>
      </div>

      {/* Center Message Stream Skeleton */}
      <div className="flex-1 min-h-0 overflow-hidden w-full max-w-3xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-6">
        <div className="flex justify-end">
          <Skeleton width="62%" height={54} radius={16} />
        </div>

        <div className="flex flex-col gap-3">
          <Skeleton width="100%" height={40} radius={10} />
          <Skeleton width="92%" height={15} radius={6} />
          <Skeleton width="84%" height={15} radius={6} />
          <Skeleton width="76%" height={15} radius={6} />
          <Skeleton width="100%" height={96} radius={10} />
          <div className="flex items-center justify-between pt-1">
            <Skeleton width={140} height={12} radius={5} />
            <div className="flex items-center gap-1.5">
              <Skeleton width={24} height={24} radius={6} />
              <Skeleton width={24} height={24} radius={6} />
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <Skeleton width="48%" height={44} radius={16} />
        </div>
      </div>

      {/* Bottom Composer Dock Skeleton */}
      <div
        data-ask-skeleton-composer="true"
        className="shrink-0 w-full max-w-3xl mx-auto px-4 sm:px-6 pb-4 pt-2"
      >
        <div className="rounded-[20px] border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-3 flex flex-col gap-3">
          <div className="flex flex-col gap-2 px-1">
            <Skeleton width="58%" height={16} radius={6} />
            <Skeleton width="34%" height={14} radius={6} />
          </div>
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--aurora-border)]/50">
            <div className="flex items-center gap-1.5 min-w-0">
              <Skeleton width={88} height={26} radius={7} />
              <span className="hidden sm:block">
                <Skeleton width={76} height={26} radius={7} />
              </span>
              <span className="hidden sm:block">
                <Skeleton width={84} height={26} radius={7} />
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Skeleton width={36} height={36} radius={9999} />
              <Skeleton width={36} height={36} radius={9999} />
              <Skeleton width={36} height={36} radius={9999} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
