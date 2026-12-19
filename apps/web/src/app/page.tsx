import type { Metadata } from "next";
import { Landing } from "@/components/landing/Landing";
import { HomeClientRedirect } from "@/components/landing/HomeClientRedirect";

export const metadata: Metadata = {
  title: "Memento — 给你的 AI 工具建个共享大脑与全能工作台",
  description:
    "跨设备自动采集 Claude Code、Codex、Antigravity、Cursor、WorkBuddy、Gemini CLI 等 14+ AI 工具的对话与记忆；桌面端默认免 Docker 单机开箱即用，随时切换云端或私有化服务版，支持多机智能体协作与 iOS / Android 原生协同。",
  openGraph: {
    title: "Memento — 给你的 AI 工具建个共享大脑与全能工作台",
    description:
      "跨设备自动采集 14+ AI 工具的对话与记忆，支持混合检索、长期画像自进化与多机智能体协作。",
    type: "website",
    siteName: "Memento",
  },
};

export default function HomePage() {
  return (
    <>
      <HomeClientRedirect />
      <Landing />
    </>
  );
}
