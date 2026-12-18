"use client";

import { useEffect, useState } from "react";
import { api, ToolSummary } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import ToolCard from "@/components/dashboard/ToolCard";
import { Glass, Skeleton, TopBar } from "@/components/aurora/primitives";

export default function ToolsPage() {
  const [tools, setTools] = useState<ToolSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const { t } = useI18n();

  useEffect(() => {
    api
      .getTools()
      .then(setTools)
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="max-w-6xl mx-auto">
      <TopBar title={t.tools.title} subtitle={loading ? undefined : `${tools.length} ${t.nav.tools}`} />
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        {loading && tools.length === 0
          ? Array.from({ length: 6 }).map((_, i) => (
              <Glass key={i} padding={18} radius={16} className="space-y-3">
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <Skeleton width={36} height={36} radius={10} />
                  <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                    <Skeleton width="55%" height={15} />
                    <Skeleton width="35%" height={11} />
                  </div>
                </div>
                <Skeleton width="100%" height={12} />
                <Skeleton width="76%" height={12} />
              </Glass>
            ))
          : tools.map((tl) => <ToolCard key={tl.id} tool={tl} />)}
      </div>
    </div>
  );
}
