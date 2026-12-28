import type { Metadata } from "next";
import { Landing } from "@/components/landing/Landing";
import { HomeClientRedirect } from "@/components/landing/HomeClientRedirect";

export const metadata: Metadata = {
  title: "Memento — 给你的 AI 工具建个共享大脑与全能工作台",
  description:
    "跨设备自动采集 Claude Code、Claude Desktop、ChatGPT、Google Gemini、Codex、Antigravity、Cursor、WorkBuddy、Gemini CLI 等 17+ AI 工具的对话与记忆；支持 OAuth 2.1 远程 MCP 连接与官方聊天导出包预览导入，桌面端默认免 Docker 单机开箱即用，随时切换云端或私有化服务版。",
  openGraph: {
    title: "Memento — 给你的 AI 工具建个共享大脑与全能工作台",
    description:
      "跨设备自动采集并远程连接 17+ AI 工具的对话与记忆，支持 OAuth 2.1 远程 MCP、官方记录预览导入、混合检索与多机智能体协作。",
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
