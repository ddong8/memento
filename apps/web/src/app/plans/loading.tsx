import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function PlansLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto pb-16 min-w-0 overflow-x-hidden flex flex-col gap-4"
    >
      {/* TopBar placeholder */}
      <div className="flex flex-col gap-2 py-2">
        <Skeleton width={160} height={24} radius={8} />
        <Skeleton width="68%" height={13} radius={6} />
      </div>

      {/* Create plan composer card */}
      <Glass padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
        <Skeleton height={96} radius={12} />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <Skeleton height={36} radius={10} />
          <Skeleton height={36} radius={10} />
          <Skeleton height={36} radius={10} />
        </div>
      </Glass>

      {/* Plan list items */}
      <div className="flex flex-col gap-3 min-w-0">
        {[0, 1, 2].map((item) => (
          <Glass key={item} padding={18} radius={16} className="min-w-0 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <Skeleton width="52%" height={17} radius={7} />
              <Skeleton width={76} height={22} radius={999} />
            </div>
            <Skeleton width="84%" height={12} radius={6} />
            <Skeleton height={8} radius={999} />
          </Glass>
        ))}
      </div>
    </div>
  );
}
