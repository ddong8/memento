import { Glass, Skeleton } from "@/components/aurora/primitives";

export default function AdminLoading() {
  return (
    <div
      aria-busy="true"
      className="w-full max-w-6xl mx-auto min-w-0 overflow-x-hidden flex flex-col gap-4 pb-12"
    >
      {/* TopBar */}
      <div className="py-2">
        <Skeleton width={164} height={24} radius={8} />
      </div>

      {/* Tab strip */}
      <div
        className="flex items-center gap-2 flex-wrap pb-3 border-b"
        style={{ borderColor: "var(--aurora-border)" }}
      >
        {[0, 1, 2, 3, 4, 5, 6, 7].map((tab) => (
          <Skeleton key={tab} width={72} height={28} radius={8} />
        ))}
      </div>

      {/* Main list panel */}
      <Glass padding={12} radius={20} className="min-w-0 flex flex-col">
        {[0, 1, 2, 3, 4].map((row) => (
          <div
            key={row}
            className="flex items-center justify-between gap-3 px-3 py-3.5 min-w-0"
            style={{ borderTop: row === 0 ? "none" : "1px solid var(--aurora-border)" }}
          >
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <Skeleton width={32} height={32} radius={999} style={{ flexShrink: 0 }} />
              <div className="flex flex-col gap-1.5 flex-1 min-w-0">
                <Skeleton width="38%" height={14} radius={6} />
                <Skeleton width="56%" height={11} radius={6} />
              </div>
            </div>
            <Skeleton width={80} height={26} radius={8} style={{ flexShrink: 0 }} />
          </div>
        ))}
      </Glass>
    </div>
  );
}
