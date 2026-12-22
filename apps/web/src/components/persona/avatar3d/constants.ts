import type { AvatarSettings } from "@/lib/api-client";
import type { BonePose, PersonaDimension, PersonaRuleStats } from "./types";

/**
 * What the 3D figure is built from. People get a cartoon figure from their onboarding preset and
 * colours (CartoonAvatar3D); the silicon agent presets keep the robot model.
 */
export function avatarLookKey(s?: AvatarSettings | null): string {
  const gender = s?.gender || "male";
  if (gender === "agent") return "agent";
  return [gender, s?.preset_id || "", s?.outfit_color || "", s?.theme_color || ""].join("|");
}

export const DIM_COLORS: Record<PersonaDimension, number> = {
  brain: 0xd70015,
  communication: 0x0071a4,
  tech: 0xc85103,
  execution: 0x007d4f,
  project: 0x0071e3,
  evolution: 0xffb340,
  all: 0x0071e3,
};

export const TRAIT_POSES: Record<string, BonePose> = {
  all: {
    head: { x: 0, y: 0, z: 0 },
    spine: { x: 0, y: 0, z: 0 },
    spine2: { x: 0, y: 0, z: 0 },
    leftArm: { x: 0.1, y: 0, z: -1.18 },
    leftForeArm: { x: 0, y: 0.22, z: 0 },
    rightArm: { x: 0.1, y: 0, z: 1.18 },
    rightForeArm: { x: 0, y: -0.22, z: 0 },
  },
  brain: {
    head: { x: -0.06, y: -0.08, z: 0.03 },
    spine: { x: -0.04, y: 0, z: 0 },
    spine2: { x: -0.03, y: 0, z: 0 },
    leftArm: { x: -0.2, y: 0.15, z: -1.12 },
    leftForeArm: { x: 0, y: 0.35, z: 0 },
    rightArm: { x: 0.88, y: -0.42, z: 0.72 },
    rightForeArm: { x: 1.28, y: -0.52, z: 0.32 },
  },
  intercept: {
    head: { x: -0.04, y: 0, z: 0 },
    spine: { x: -0.05, y: 0, z: 0 },
    spine2: { x: -0.04, y: 0, z: 0 },
    leftArm: { x: 0.2, y: 0.35, z: -0.65 },
    leftForeArm: { x: 0.95, y: 0.45, z: 0.2 },
    rightArm: { x: 0.82, y: -0.15, z: 0.45 },
    rightForeArm: { x: 0.95, y: -0.85, z: -0.3 },
  },
  communication: {
    head: { x: 0.05, y: 0.14, z: -0.05 },
    spine: { x: 0.04, y: 0.04, z: 0 },
    spine2: { x: 0.03, y: 0.02, z: 0 },
    leftArm: { x: 0.1, y: 0.15, z: -0.95 },
    leftForeArm: { x: 0.2, y: 0.35, z: 0 },
    rightArm: { x: 0.68, y: -0.28, z: 0.52 },
    rightForeArm: { x: 0.48, y: -0.62, z: -0.12 },
  },
  tech: {
    head: { x: -0.03, y: 0, z: 0 },
    spine: { x: -0.02, y: 0, z: 0 },
    spine2: { x: -0.02, y: 0, z: 0 },
    leftArm: { x: 0.58, y: 0.2, z: -0.62 },
    leftForeArm: { x: 0.78, y: 0.32, z: 0.2 },
    rightArm: { x: 0.58, y: -0.2, z: 0.62 },
    rightForeArm: { x: 0.78, y: -0.32, z: -0.2 },
  },
  execution: {
    head: { x: 0.03, y: 0, z: 0 },
    spine: { x: -0.02, y: 0, z: 0 },
    spine2: { x: -0.02, y: 0, z: 0 },
    leftArm: { x: 0.38, y: 0.45, z: -0.42 },
    leftForeArm: { x: 1.05, y: 0.65, z: 0.4 },
    rightArm: { x: 0.48, y: -0.45, z: 0.38 },
    rightForeArm: { x: 1.15, y: -0.65, z: -0.4 },
  },
  project: {
    head: { x: 0.03, y: -0.04, z: 0 },
    spine: { x: 0.01, y: 0, z: 0 },
    spine2: { x: 0.01, y: 0, z: 0 },
    leftArm: { x: 0.32, y: 0.25, z: -0.82 },
    leftForeArm: { x: 0.88, y: 0.45, z: 0.15 },
    rightArm: { x: 0.32, y: -0.25, z: 0.82 },
    rightForeArm: { x: 0.88, y: -0.45, z: -0.15 },
  },
  evolution: {
    head: { x: -0.22, y: 0, z: 0 },
    spine: { x: -0.08, y: 0, z: 0 },
    spine2: { x: -0.06, y: 0, z: 0 },
    leftArm: { x: -0.18, y: 0.32, z: -0.92 },
    leftForeArm: { x: 0.32, y: 0.42, z: 0.1 },
    rightArm: { x: -0.18, y: -0.32, z: 0.92 },
    rightForeArm: { x: 0.32, y: -0.42, z: -0.1 },
  },
};

export function getCameraConfig(w: number, h: number, mode: "full" | "close" = "full") {
  const aspect = Math.max(w / Math.max(h, 1), 0.35);
  if (mode === "close") {
    const closeZoom = aspect < 1.0 ? Math.max(1.0, 0.82 / aspect) : 1.0;
    const closeDist = Math.min(3.1, 1.95 * closeZoom);
    return {
      fov: 34,
      pos: [0, 1.42, closeDist] as [number, number, number],
      targetY: 1.36,
    };
  }
  if (aspect < 1.0) {
    const zoomFactor = Math.max(1.0, 0.74 / aspect);
    const dist = Math.min(5.8, 4.2 * zoomFactor);
    return {
      fov: 36,
      pos: [0, 1.08, dist] as [number, number, number],
      targetY: 0.98,
    };
  }
  const flatBoost = aspect > 1.8 ? Math.min(1.22, 1 + (aspect - 1.8) * 0.14) : 1.0;
  return {
    fov: 36,
    pos: [0, 1.08, 4.2 * flatBoost] as [number, number, number],
    targetY: 0.98,
  };
}

export function buildDimensionsConfig(ruleStats: PersonaRuleStats) {
  return [
    {
      id: "brain" as const,
      label: "脑核 · 绝对红线",
      shortLabel: "铁律",
      gestureHint: "抚眉凝神",
      color: "#D70015",
      count: ruleStats.ironLaws,
    },
    {
      id: "communication" as const,
      label: "喉核 · 交互沟通",
      shortLabel: "沟通",
      gestureHint: "述职手势",
      color: "#0071A4",
      count: ruleStats.communication,
    },
    {
      id: "tech" as const,
      label: "心核 · 架构偏好",
      shortLabel: "架构",
      gestureHint: "全息操控",
      color: "#AD5200",
      count: ruleStats.tech,
    },
    {
      id: "execution" as const,
      label: "肢端 · 工作习惯",
      shortLabel: "习惯",
      gestureHint: "沉稳抱胸",
      color: "#007D4F",
      count: ruleStats.execution,
    },
    {
      id: "project" as const,
      label: "靶向 · 项目规范",
      shortLabel: "项目",
      gestureHint: "托举晶核",
      color: "#0071E3",
      count: ruleStats.project,
    },
  ];
}
