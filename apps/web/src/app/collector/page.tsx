import type { Metadata } from "next";
import { CollectorView } from "@/components/collector/CollectorView";

export const metadata: Metadata = {
  title: "本机采集 - Memento",
  description: "查看与管理本机 Memento 守护进程、采集日志、MCP 配置与排除项目",
};

export default function CollectorPage() {
  return (
    <section className="w-full max-w-4xl mx-auto pb-16 min-w-0">
      <CollectorView />
    </section>
  );
}
