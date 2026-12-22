import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function DevicesLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden space-y-3.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 pb-2">
        <div className="flex flex-col gap-2 min-w-0 flex-1 basis-[200px]">
          <Skeleton width={180} height={24} radius={8} />
          <Skeleton width="48%" height={13} radius={6} />
        </div>
        <Skeleton width={104} height={34} radius={10} />
      </div>
      {[0, 1, 2].map((item) => (
        <Glass key={item} padding={20} radius={20} className="min-w-0">
          <div className="flex items-center gap-3.5 min-w-0">
            <Skeleton width={44} height={44} radius={12} style={{ flexShrink: 0 }} />
            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <Skeleton width="42%" height={16} radius={6} />
              <Skeleton width="64%" height={12} radius={6} />
            </div>
            <Skeleton width={68} height={22} radius={999} style={{ flexShrink: 0 }} />
          </div>
        </Glass>
      ))}
    </div>
  );
}
