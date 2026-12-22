import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function ProjectsLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 py-2 pb-12"
    >
      {/* TopBar & filter strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 py-1">
        <div className="hidden md:flex flex-col gap-2 flex-1 min-w-0 basis-[200px]">
          <Skeleton width={160} height={24} radius={8} />
          <Skeleton width="46%" height={13} radius={6} />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Skeleton width={156} height={36} radius={10} />
          <Skeleton width={120} height={36} radius={10} />
        </div>
      </div>

      {/* Project cards grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 min-w-0">
        {[0, 1, 2, 3, 4, 5].map((card) => (
          <Glass key={card} padding={18} radius={18} className="min-w-0 flex flex-col gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Skeleton width={34} height={34} radius={10} style={{ flexShrink: 0 }} />
              <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                <Skeleton width="62%" height={15} radius={6} />
                <Skeleton width="84%" height={11} radius={6} />
              </div>
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Skeleton width={64} height={20} radius={999} />
              <Skeleton width={72} height={20} radius={999} />
            </div>
          </Glass>
        ))}
      </div>
    </div>
  );
}
