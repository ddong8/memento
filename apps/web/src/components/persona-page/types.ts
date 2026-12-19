import type { AvatarSettings, DailyDate, ProfileState, UserBlueprintData } from "@/lib/api-client";
import type { PersonaDimension } from "@/components/persona/DigitalTwinAvatar3D";

export type ChapterTab =
  | "all"
  | "blueprint"
  | "sandbox"
  | "brain"
  | "communication"
  | "tech"
  | "execution"
  | "project"
  | "privileges"
  | "evolution"
  | "matrix"
  | "learned"
  | "source";

export interface CachedPersonaData {
  state: ProfileState | null;
  pending: Record<string, unknown>[];
  dailyHistory: DailyDate[];
  avatarSettings: AvatarSettings | null;
  userBlueprint?: UserBlueprintData | null;
}

export interface PersonaSandboxResult {
  reply: string;
  triggered_dimension: string;
  triggered_rule?: string;
  compliance_status: "pass" | "intercepted" | "adapted";
  latency_ms: number;
  prompt: string;
}

export interface PersonaRuleStats {
  ironLaws: number;
  communication: number;
  tech: number;
  execution: number;
  project: number;
}

export interface PersonaEvolutionData {
  level: number;
  stage: string;
  exp: number;
  activeDays: number;
  todayDocs: number;
  totalDocs: number;
}

export interface PersonaPriorityCounts {
  p0: number;
  p1: number;
  p2: number;
  total: number;
}

export type PersonaBusyKind = "regenerate" | "publish" | "save" | "discard" | "rollback" | null;

export type TriggerSynapseFn = (
  text: string,
  dim?: PersonaDimension | string,
  complianceStatus?: "pass" | "intercepted" | "adapted",
) => void;
