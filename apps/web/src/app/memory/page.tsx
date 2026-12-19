import type { Metadata } from "next";
import { Suspense } from "react";
import MemoryClient from "./MemoryClient";
import MemoryLoading from "./loading";

export const metadata: Metadata = {
  title: "长期记忆 - Memento",
  description: "探索跨工具沉淀的知识实体图谱、规则约束与经验避坑记忆",
};

export default function MemoryPage() {
  return (
    <Suspense fallback={<MemoryLoading />}>
      <MemoryClient />
    </Suspense>
  );
}
