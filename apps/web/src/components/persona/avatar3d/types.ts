import type * as THREE from "three";
import type { AvatarSettings } from "@/lib/api-client";

export type PersonaDimension =
  | "brain"
  | "communication"
  | "tech"
  | "execution"
  | "project"
  | "evolution"
  | "all";

export interface SynapsePulse {
  text: string;
  dimension?: PersonaDimension;
  complianceStatus?: "pass" | "intercepted" | "adapted";
  timestamp: number;
}

export interface PersonaRuleStats {
  ironLaws: number;
  communication: number;
  tech: number;
  execution: number;
  project: number;
}

export interface DigitalTwinAvatar3DProps {
  activeDimension: PersonaDimension;
  onSelectDimension: (dim: PersonaDimension) => void;
  activeSynapse?: SynapsePulse | null;
  evolutionLevel?: number;
  evolutionExp?: number;
  evolutionStage?: string;
  onSparkEvolution?: () => void;
  ruleStats?: PersonaRuleStats;
  isPanelCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onToggleFullscreen?: () => void;
  isPaused?: boolean;
  avatarSettings?: AvatarSettings | null;
  onOpenAvatarCustomizer?: () => void;
  onToggle3D?: () => void;
  className?: string;
}

export interface BonePose {
  head: { x: number; y: number; z: number };
  spine: { x: number; y: number; z: number };
  spine2: { x: number; y: number; z: number };
  leftArm: { x: number; y: number; z: number };
  leftForeArm: { x: number; y: number; z: number };
  rightArm: { x: number; y: number; z: number };
  rightForeArm: { x: number; y: number; z: number };
}

export interface CachedAvatarModel {
  scene: THREE.Group;
  animations: THREE.AnimationClip[];
}

export interface StageMutableState {
  isPaused: boolean;
  isPanelCollapsed: boolean;
  isRotating: boolean;
  activeDimension: PersonaDimension;
  isIntercept: boolean;
  pulseIntensity: number;
  nodProgress: number;
  avatarSettings: AvatarSettings | null | undefined;
}
