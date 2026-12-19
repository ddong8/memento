import type React from "react";
import type { AskConversationSummary, DeviceSummary, ProjectSummary } from "@/lib/api-client";
import type { Translations } from "@/lib/i18n/zh-CN";

export interface HistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  conversations: AskConversationSummary[];
  activeConversationId: string | null;
  selectedDevice: string;
  devices: DeviceSummary[];
  projects?: ProjectSummary[];
  onSelectConversation: (id: string) => void;
  onStartNewChat: () => void;
  onDeleteConversation: (e: React.MouseEvent, id: string) => void;
  onRenameConversation: (id: string, newTitle: string) => void;
  onTogglePinConversation: (e: React.MouseEvent, id: string, pinned?: boolean) => void;
  onOpenSingleShare: (id: string, title?: string) => void;
  onOpenBatchShare: (selectedIds: string[]) => void;
  onPrefetchTurns?: (id: string) => void;
  onFilterDeviceChange?: (filterCurrent: boolean) => void;
  onRefreshConversations?: () => void;
  isZh: boolean;
  t: Translations;
  runningConversationIds?: Set<string>;
}

export interface ConversationGroup {
  id: string;
  title: string;
  items: AskConversationSummary[];
}

export type VirtualHistoryRow =
  | { kind: "header"; key: string; groupId: string; title: string; count: number; top: number; height: number }
  | { kind: "item"; key: string; conversation: AskConversationSummary; top: number; height: number };

export interface VirtualHistoryLayout {
  rows: VirtualHistoryRow[];
  totalHeight: number;
}
