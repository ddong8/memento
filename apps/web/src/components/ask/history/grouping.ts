import type { AskConversationSummary, DeviceSummary } from "@/lib/api-client";
import { safeParseConversationTime } from "@/lib/ask/conversation-agent";
import type { ConversationGroup, VirtualHistoryLayout, VirtualHistoryRow } from "./types";

export const INITIAL_RENDER_LIMIT = 64;
export const BATCH_RENDER_SIZE = 64;
export const VIRTUALIZE_THRESHOLD = 120;
export const VIRTUAL_OVERSCAN = 10;
export const HEADER_ROW_HEIGHT = 32;
export const ITEM_ROW_HEIGHT = 78;

const UUID_RE = /^[0-9a-fA-F-]{36}$/;

function cleanDeviceDisplayName(name: string): string {
  return name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim();
}

export function resolveConversationDeviceMeta(
  c: AskConversationSummary,
  devices: DeviceSummary[] | undefined,
  isZh: boolean,
): { type: "device" | "global"; name: string } {
  const isRawUuid = (str?: string) => Boolean(str && UUID_RE.test(str));
  const rawDev = c.device_id?.trim();
  const rawName = c.device_name?.trim();
  const effectiveCwd = (c.cwd || c.config?.cwd || "").trim();

  const inferFromCwd = (): { type: "device"; name: string } | null => {
    if (!effectiveCwd) return null;
    const isWinPath = /^[a-zA-Z]:/i.test(effectiveCwd) || effectiveCwd.includes("\\");
    const matched = devices?.find((d) => (isWinPath ? /desktop|windows/i.test(d.name) : /mac|darwin|linux/i.test(d.name)));
    if (!matched?.name) return null;
    return { type: "device", name: cleanDeviceDisplayName(matched.name) };
  };

  if (!rawDev || rawDev === "auto" || rawDev === "ask_only" || rawDev === "all") {
    return inferFromCwd() ?? { type: "global", name: isZh ? "全局执事" : "Global Agent" };
  }

  if (rawName && !isRawUuid(rawName) && rawName !== "auto" && rawName !== "ask_only" && !rawName.startsWith("memento-")) {
    return { type: "device", name: cleanDeviceDisplayName(rawName) };
  }

  const found = devices?.find((d) => d.device_id === rawDev || d.id === rawDev || d.name === rawDev);
  if (found?.name) {
    return { type: "device", name: cleanDeviceDisplayName(found.name) };
  }

  const byCwd = inferFromCwd();
  if (byCwd) return byCwd;

  if (rawDev && !isRawUuid(rawDev) && !rawDev.startsWith("memento-")) {
    return { type: "device", name: cleanDeviceDisplayName(rawDev) };
  }

  return { type: "global", name: isZh ? "全局执事" : "Global Agent" };
}

export function resolveCurrentDeviceLabel(
  selectedDevice: string,
  devices: DeviceSummary[],
  isZh: boolean,
): string {
  const currentDev = devices.find(
    (d) => d.device_id === selectedDevice || d.id === selectedDevice || d.name === selectedDevice,
  );
  const rawDev = currentDev?.name || selectedDevice;
  const cleanedDev = cleanDeviceDisplayName(rawDev);
  if (selectedDevice.startsWith("memento-") && !currentDev) {
    return isZh ? "当前设备" : "Current Device";
  }
  return cleanedDev;
}

export function filterAndSortConversations({
  conversations,
  searchQuery,
  filterDevice,
  selectedDevice,
  devices,
  liveRunningIds,
}: {
  conversations: AskConversationSummary[];
  searchQuery: string;
  filterDevice: boolean;
  selectedDevice: string;
  devices: DeviceSummary[];
  liveRunningIds: Set<string>;
}): AskConversationSummary[] {
  const q = searchQuery.trim().toLowerCase();
  let list = conversations;

  if (filterDevice && selectedDevice && selectedDevice !== "auto" && selectedDevice !== "ask_only") {
    const targetDev = devices?.find(
      (d) => d.device_id === selectedDevice || d.id === selectedDevice || d.name === selectedDevice,
    );
    const targetName = (targetDev?.name || selectedDevice).toLowerCase();
    const targetCleanName = cleanDeviceDisplayName(targetName);
    const isWinTarget = targetName.includes("desktop") || targetName.includes("windows");

    list = list.filter((c) => {
      const rawDev = c.device_id || "";
      const rawName = (c.device_name || "").toLowerCase();
      const rawCleanName = cleanDeviceDisplayName(rawName);
      const effCwd = (c.cwd || c.config?.cwd || "").toLowerCase();

      if (rawDev === selectedDevice || rawName === targetName) return true;
      if (targetCleanName && rawCleanName && rawCleanName === targetCleanName) return true;
      if (targetDev && (rawDev === targetDev.device_id || rawDev === targetDev.id || rawDev === targetDev.name)) {
        return true;
      }

      if (!rawDev && effCwd) {
        const isWinPath = /^[a-zA-Z]:/.test(effCwd) || effCwd.includes("\\");
        if (isWinTarget && isWinPath) return true;
        if (!isWinTarget && !isWinPath) return true;
      }
      return false;
    });
  }

  if (q) {
    list = list.filter((c) => {
      const matchTitle = (c.title || "").toLowerCase().includes(q);
      const matchDev = (c.device_id || "").toLowerCase().includes(q);
      const matchId = c.id.toLowerCase().includes(q);
      return matchTitle || matchDev || matchId;
    });
  }

  return [...list].sort((a, b) => {
    const aPinned = a.config?.pinned ? 1 : 0;
    const bPinned = b.config?.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    const aRunning = liveRunningIds.has(a.id) ? 1 : 0;
    const bRunning = liveRunningIds.has(b.id) ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    const aTime = safeParseConversationTime(a.updated_at) || safeParseConversationTime(a.created_at);
    const bTime = safeParseConversationTime(b.updated_at) || safeParseConversationTime(b.created_at);
    return bTime - aTime;
  });
}

export function groupConversationsChronologically({
  filteredConversations,
  searchQuery,
  liveRunningIds,
  isZh,
}: {
  filteredConversations: AskConversationSummary[];
  searchQuery: string;
  liveRunningIds: Set<string>;
  isZh: boolean;
}): ConversationGroup[] {
  if (!filteredConversations.length) return [];
  if (searchQuery.trim()) {
    return [
      {
        id: "search",
        title: isZh ? "搜索结果" : "Search Results",
        items: filteredConversations,
      },
    ];
  }

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86400000;
  const sevenDaysStart = todayStart - 6 * 86400000;
  const thirtyDaysStart = todayStart - 29 * 86400000;

  const runningItems: AskConversationSummary[] = [];
  const pinnedItems: AskConversationSummary[] = [];
  const todayItems: AskConversationSummary[] = [];
  const yesterdayItems: AskConversationSummary[] = [];
  const past7DaysItems: AskConversationSummary[] = [];
  const past30DaysItems: AskConversationSummary[] = [];
  const olderItems: AskConversationSummary[] = [];

  for (const c of filteredConversations) {
    if (liveRunningIds.has(c.id)) {
      runningItems.push(c);
      continue;
    }
    if (c.config?.pinned) {
      pinnedItems.push(c);
      continue;
    }
    const ts = safeParseConversationTime(c.updated_at) || safeParseConversationTime(c.created_at);
    if (ts >= todayStart) {
      todayItems.push(c);
    } else if (ts >= yesterdayStart) {
      yesterdayItems.push(c);
    } else if (ts >= sevenDaysStart) {
      past7DaysItems.push(c);
    } else if (ts >= thirtyDaysStart) {
      past30DaysItems.push(c);
    } else {
      olderItems.push(c);
    }
  }

  const groups: ConversationGroup[] = [];
  if (runningItems.length) groups.push({ id: "running", title: isZh ? "正在执行" : "Running", items: runningItems });
  if (pinnedItems.length) groups.push({ id: "pinned", title: isZh ? "置顶会话" : "Pinned", items: pinnedItems });
  if (todayItems.length) groups.push({ id: "today", title: isZh ? "今天" : "Today", items: todayItems });
  if (yesterdayItems.length) groups.push({ id: "yesterday", title: isZh ? "昨天" : "Yesterday", items: yesterdayItems });
  if (past7DaysItems.length) groups.push({ id: "past7", title: isZh ? "前 7 天" : "Past 7 Days", items: past7DaysItems });
  if (past30DaysItems.length) groups.push({ id: "past30", title: isZh ? "近 30 天" : "Past 30 Days", items: past30DaysItems });
  if (olderItems.length) groups.push({ id: "older", title: isZh ? "更早之前" : "Earlier", items: olderItems });

  return groups;
}

export function buildVirtualHistoryLayout(groups: ConversationGroup[]): VirtualHistoryLayout {
  const rows: VirtualHistoryRow[] = [];
  let offset = 0;
  for (const group of groups) {
    rows.push({
      kind: "header",
      key: `hdr:${group.id}`,
      groupId: group.id,
      title: group.title,
      count: group.items.length,
      top: offset,
      height: HEADER_ROW_HEIGHT,
    });
    offset += HEADER_ROW_HEIGHT;
    for (const c of group.items) {
      rows.push({
        kind: "item",
        key: c.id,
        conversation: c,
        top: offset,
        height: ITEM_ROW_HEIGHT,
      });
      offset += ITEM_ROW_HEIGHT;
    }
  }
  return { rows, totalHeight: offset };
}
