import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function StudioLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden px-3 sm:px-5 py-4 flex flex-col gap-4"
    >
      {/* Top bar & project selector */}
      <div className="flex flex-wrap items-center justify-between gap-3 min-w-0">
        <div className="flex flex-col gap-2 min-w-0 flex-1 basis-[220px]">
          <Skeleton width={176} height={24} radius={8} />
          <Skeleton width="58%" height={13} radius={6} />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Skeleton width={132} height={34} radius={10} />
          <Skeleton width={96} height={34} radius={10} />
        </div>
      </div>

      {/* Studio mode tabs */}
      <div
        className="flex items-center gap-2 flex-wrap pb-3 border-b"
        style={{ borderColor: "var(--aurora-border)" }}
      >
        {[0, 1, 2, 3, 4].map((tab) => (
          <Skeleton key={tab} width={86} height={30} radius={10} />
        ))}
      </div>

      {/* Main screening / storyboard workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
        <Glass padding={16} radius={18} className="lg:col-span-8 min-w-0 flex flex-col gap-3.5">
          <Skeleton height={280} radius={14} />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {[0, 1, 2, 3].map((shot) => (
              <Skeleton key={shot} height={84} radius={12} />
            ))}
          </div>
        </Glass>

        <Glass padding={16} radius={18} className="lg:col-span-4 min-w-0 flex flex-col gap-3">
          <Skeleton width="52%" height={16} radius={7} />
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="p-3 rounded-xl border flex flex-col gap-2"
              style={{
                borderColor: "var(--aurora-border)",
                background: "var(--aurora-surface-mute)",
              }}
            >
              <Skeleton width="60%" height={14} radius={6} />
              <Skeleton width="90%" height={11} radius={6} />
            </div>
          ))}
        </Glass>
      </div>
    </div>
  );
}
