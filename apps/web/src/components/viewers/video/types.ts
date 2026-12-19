import type { IconName } from "@/components/aurora/Icon";
import type { useI18n } from "@/lib/i18n";

export interface VideoPlayerProps {
  src: string;
  title?: string;
  poster?: string;
  downloadUrl?: string;
  autoPlay?: boolean;
  className?: string;
  subtitles?: string | string[] | Array<{ src: string; label?: string; lang?: string }>;
}

export type VideoQuality = "1080p" | "720p";
export type VideoFitMode = "contain" | "cover" | "fill";
export type VideoFilterMode = "normal" | "vivid" | "warm";
export type DirectStreamState = "trying" | "on" | "off";

export interface AbLoopRange {
  a: number | null;
  b: number | null;
}

export interface FlashActionState {
  label: string;
  icon: IconName;
  id: number;
}

export interface GestureOverlayState {
  type: "brightness" | "volume";
  value: number;
}

export interface HoverInfoState {
  time: number;
  x: number;
  percent: number;
}

export interface SeekFeedbackState {
  text: string;
  direction: "left" | "right";
}

export type VideoPlayerStrings = ReturnType<typeof useI18n>["t"]["videoPlayer"];
