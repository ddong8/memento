// Centralized versioned cache keys and prefix builders so cache writers and invalidators stay in lockstep.

export const CACHE_VERSIONS = {
  dailyDetail: "v2",
  dailyDates: "v2",
  search: "v2",
  semantic: "v6",
  hybridRank: "v3",
  projectsList: "v2",
  projectConv: "v3",
  userBlueprint: "v4",
  stubbornRules: "v2",
} as const;

export const CACHE_KEY_PREFIXES = {
  dailyDetail: `daily:detail:${CACHE_VERSIONS.dailyDetail}:`,
  dailyDates: `daily:dates:${CACHE_VERSIONS.dailyDates}:`,
  search: `search:${CACHE_VERSIONS.search}:`,
  semantic: `semantic:${CACHE_VERSIONS.semantic}:`,
  hybridRank: `hybrid_rank:${CACHE_VERSIONS.hybridRank}:`,
  skillsList: "skills:list:",
  skillsInjection: "skills_injection:",
  dashboard: "dashboard:",
  memoryStats: "memory:stats:",
  memoryResonance: "memory:resonance:",
  learningCheck: "learning:check:",
  devicesList: "devices:list:",
  devicesStats: "devices:stats:",
  hierarchyDevices: "hierarchy:devices:",
  toolsList: "tools:list:",
  projectsList: `projects:list:${CACHE_VERSIONS.projectsList}:`,
  projectConv: `project:conv:${CACHE_VERSIONS.projectConv}:`,
  projectTimeline: "project:timeline:",
  projectBlueprint: "project:blueprint:",
  projectDetail: "project:detail:",
  profileContent: "profile_content:",
  profileInjection: "profile_injection:",
  userBlueprint: `user:blueprint:${CACHE_VERSIONS.userBlueprint}:`,
} as const;

// ---- Daily ----
export function dailyDetailPrefix(userId: string, dateStr?: string | null): string {
  return dateStr
    ? `${CACHE_KEY_PREFIXES.dailyDetail}${userId}:${dateStr}:`
    : `${CACHE_KEY_PREFIXES.dailyDetail}${userId}:`;
}

export function dailyDetailKey(userId: string, dateStr: string, tzOffset: number, asOfKey: string): string {
  return `${dailyDetailPrefix(userId, dateStr)}${tzOffset}:${asOfKey}`;
}

export function dailyDatesPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.dailyDates}${userId}:`;
}

export function dailyDatesKey(userId: string, days: number, tzOffset: number): string {
  return `${dailyDatesPrefix(userId)}${days}:${tzOffset}`;
}

// ---- Search & Semantic ----
export function searchPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.search}${userId}:`;
}

export function searchKey(
  userId: string,
  cleanQueryLower: string,
  tool: string | null,
  category: string | null,
  deviceId: string | null,
  days: number | null,
  offset: number,
  limit: number,
  semantic: boolean,
): string {
  return `${searchPrefix(userId)}${cleanQueryLower}:${tool ?? ""}:${category ?? ""}:${deviceId ?? ""}:${days ?? ""}:${offset}:${limit}:${semantic ? 1 : 0}`;
}

export function semanticPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.semantic}${userId}:`;
}

export function semanticKey(
  userId: string,
  cleanQueryLower: string,
  limit: number,
  toolFilter: string | null,
  days: number | null,
  maxTokens: number,
  embTag: string,
  rerankTag: string,
  tuningTag: string,
): string {
  return `${semanticPrefix(userId)}${cleanQueryLower}:${limit}:${toolFilter || ""}:${days || ""}:${maxTokens}:${embTag}:${rerankTag}:${tuningTag}`;
}

export function hybridRankPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.hybridRank}${userId}:`;
}

// ---- Skills ----
export function skillsListKey(userId: string): string {
  return `${CACHE_KEY_PREFIXES.skillsList}${userId}`;
}

export function skillsInjectionPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.skillsInjection}${userId}:`;
}

export function skillsInjectionKey(userId: string, deviceId: string): string {
  return `${skillsInjectionPrefix(userId)}${deviceId}`;
}

export function skillsInvalidationPrefixes(userId: string): string[] {
  return [skillsListKey(userId), skillsInjectionPrefix(userId)];
}

// ---- Dashboard & Devices ----
export function dashboardPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.dashboard}${userId}:`;
}

export function dashboardKey(userId: string, deviceId: string | null, tzOffset: number): string {
  return `${dashboardPrefix(userId)}${deviceId || "all"}:${tzOffset}`;
}

export function devicesListPrefix(userId?: string | null): string {
  return userId ? `${CACHE_KEY_PREFIXES.devicesList}${userId}:` : CACHE_KEY_PREFIXES.devicesList;
}

export function devicesStatsPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.devicesStats}${userId}:`;
}

export function devicesStatsKey(userId: string, includeArchived: boolean): string {
  return `${devicesStatsPrefix(userId)}${includeArchived ? "True" : "False"}`;
}

export function hierarchyDevicesKey(userId: string): string {
  return `${CACHE_KEY_PREFIXES.hierarchyDevices}${userId}`;
}

export function toolsListPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.toolsList}${userId}:`;
}

export function memoryStatsPrefix(userId: string): string {
  return `${CACHE_KEY_PREFIXES.memoryStats}${userId}:`;
}

export function userBlueprintKey(userId: string): string {
  return `${CACHE_KEY_PREFIXES.userBlueprint}${userId}`;
}

// ---- Projects ----
export function projectsListPrefix(userId?: string | null): string {
  return userId ? `${CACHE_KEY_PREFIXES.projectsList}${userId}:` : CACHE_KEY_PREFIXES.projectsList;
}

export function projectsListKey(userId: string, toolId: string | null, deviceId: string | null): string {
  return `${projectsListPrefix(userId)}${toolId || "all"}:${deviceId || "all"}`;
}

export function projectConvPrefix(userId?: string | null, projectId?: string | null): string {
  if (!userId) return CACHE_KEY_PREFIXES.projectConv;
  return projectId
    ? `${CACHE_KEY_PREFIXES.projectConv}${userId}:${projectId}:`
    : `${CACHE_KEY_PREFIXES.projectConv}${userId}:`;
}

export function projectTimelinePrefix(userId?: string | null, projectId?: string | null): string {
  if (!userId) return CACHE_KEY_PREFIXES.projectTimeline;
  return projectId
    ? `${CACHE_KEY_PREFIXES.projectTimeline}${userId}:${projectId}:`
    : `${CACHE_KEY_PREFIXES.projectTimeline}${userId}:`;
}

export function projectTimelineKey(
  userId: string,
  projectId: string,
  category: string | null,
  offset: number,
  limit: number,
  order: "asc" | "desc",
): string {
  return `${projectTimelinePrefix(userId, projectId)}${category || "all"}:${offset}:${limit}:${order}`;
}

export function projectBlueprintPrefix(userId?: string | null, projectId?: string | null): string {
  if (!userId) return CACHE_KEY_PREFIXES.projectBlueprint;
  return projectId
    ? `${CACHE_KEY_PREFIXES.projectBlueprint}${userId}:${projectId}:`
    : `${CACHE_KEY_PREFIXES.projectBlueprint}${userId}:`;
}

export function projectDetailPrefix(userId: string, projectId?: string | null): string {
  return projectId
    ? `${CACHE_KEY_PREFIXES.projectDetail}${userId}:${projectId}:`
    : `${CACHE_KEY_PREFIXES.projectDetail}${userId}:`;
}

// ---- Composite invalidation sets ----
export function projectInvalidationPrefixes(
  userId?: string | null,
  projectId?: string | null,
  opts?: { includeBlueprint?: boolean },
): string[] {
  const prefixes = [projectsListPrefix(userId)];
  if (projectId) {
    prefixes.push(projectConvPrefix(userId, projectId), projectTimelinePrefix(userId, projectId));
    if (userId) prefixes.push(projectDetailPrefix(userId, projectId));
  }
  if (opts?.includeBlueprint && projectId) {
    prefixes.push(projectBlueprintPrefix(userId, projectId));
  }
  return prefixes;
}

export function deviceInvalidationPrefixes(userId: string): string[] {
  return [
    devicesListPrefix(userId),
    devicesStatsPrefix(userId),
    hierarchyDevicesKey(userId),
    dashboardPrefix(userId),
    toolsListPrefix(userId),
    projectsListPrefix(userId),
    projectConvPrefix(userId),
    projectTimelinePrefix(userId),
  ];
}

export function exclusionInvalidationPrefixes(userId: string): string[] {
  return [
    projectsListPrefix(userId),
    projectConvPrefix(userId),
    projectTimelinePrefix(userId),
    `${CACHE_KEY_PREFIXES.profileContent}${userId}`,
    `${CACHE_KEY_PREFIXES.profileInjection}${userId}`,
    skillsInjectionPrefix(userId),
    `${CACHE_KEY_PREFIXES.memoryResonance}${userId}`,
    `${CACHE_KEY_PREFIXES.learningCheck}${userId}`,
  ];
}
