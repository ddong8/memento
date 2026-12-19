import type { Metadata } from "next";
import { Suspense } from "react";
import SkillsClient from "./SkillsClient";
import SkillsLoading from "./loading";

export const metadata: Metadata = {
  title: "技能进化 - Memento",
  description: "管理自动沉淀的工程技能、同步至各 AI 工具并追踪执行胜率",
};

export default function SkillsPage() {
  return (
    <Suspense fallback={<SkillsLoading />}>
      <SkillsClient />
    </Suspense>
  );
}
