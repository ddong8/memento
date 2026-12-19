import type { StudioPreset } from "@/lib/studio-api";
import type { Translations } from "@/lib/i18n/zh-CN";

export type StudioTab = "storyboard" | "cast_audio" | "screening" | "publish" | "compute";

export const VALID_TABS: StudioTab[] = [
  "storyboard",
  "cast_audio",
  "screening",
  "publish",
  "compute",
];

export type StudioStrings = Translations["studio"];

export const MOTION_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "zoom_in", key: "motion_zoom_in" },
  { id: "zoom_in_handheld", key: "motion_zoom_in_handheld" },
  { id: "shock_zoom", key: "motion_shock_zoom" },
  { id: "zoom_out", key: "motion_zoom_out" },
  { id: "pan_left", key: "motion_pan_left" },
  { id: "pan_right", key: "motion_pan_right" },
  { id: "static", key: "motion_static" },
];

export const VOICE_SPACE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "indoor_room", key: "voiceSpace_indoor_room" },
  { id: "close_whisper", key: "voiceSpace_close_whisper" },
  { id: "behind_door_ghost", key: "voiceSpace_behind_door_ghost" },
  { id: "cemetery_outdoor", key: "voiceSpace_cemetery_outdoor" },
  { id: "dry", key: "voiceSpace_dry" },
];

export const FX_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "fx_none" },
  { id: "rain_mist", key: "fx_rain_mist" },
  { id: "flicker", key: "fx_flicker" },
  { id: "chromatic_shock", key: "fx_chromatic_shock" },
  { id: "riser_shake", key: "fx_riser_shake" },
  { id: "shake", key: "fx_shake" },
];

export const SFX_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "sfx_none" },
  { id: "page_turn", key: "sfx_page_turn" },
  { id: "flashlight_click", key: "sfx_flashlight_click" },
  { id: "midnight_bell", key: "sfx_midnight_bell" },
  { id: "bulb_buzz", key: "sfx_bulb_buzz" },
  { id: "knock_3", key: "sfx_knock_3" },
  { id: "heartbeat", key: "sfx_heartbeat" },
  { id: "horror_boom", key: "sfx_horror_boom" },
  { id: "lock_slide,riser_cut", key: "sfx_lock_slide" },
];

export const TRANSITION_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "transition_default" },
  { id: "cut", key: "transition_cut" },
  { id: "flash", key: "transition_flash" },
  { id: "fade", key: "transition_fade" },
];

export const SHOT_SCALE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "shotScale_auto" },
  { id: "wide", key: "shotScale_wide" },
  { id: "medium", key: "shotScale_medium" },
  { id: "ots", key: "shotScale_ots" },
  { id: "closeup", key: "shotScale_closeup" },
  { id: "extreme_closeup", key: "shotScale_extreme_closeup" },
];

export const CAMERA_ANGLE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "cameraAngle_default" },
  { id: "eye_level", key: "cameraAngle_eye_level" },
  { id: "low_angle", key: "cameraAngle_low_angle" },
  { id: "high_angle", key: "cameraAngle_high_angle" },
  { id: "dutch", key: "cameraAngle_dutch" },
];

export const FALLBACK_PRESET_STYLES: Record<
  string,
  { labelKey: keyof StudioStrings; style: string; subtitle_preset: string }
> = {
  chinese_viral_skit: {
    labelKey: "preset_chinese_viral_skit",
    style:
      "grounded contemporary mainland Chinese slice-of-life comedy and twist short video shot on Sony FX6 and ARRI Alexa Mini with 35mm and 50mm documentary-cinema primes, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores and realistic age details, everyday mainland Chinese hairstyles and grounded domestic clothing, authentic lived-in mainland Chinese everyday environments with real local Chinese details and signage, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, zero Westernized marble mansion or sterile European interior, realistic human skin micro-texture, subtle pores, zero airbrushing or beauty-filter smoothing, story-driven natural lighting with organic shadow falloff, candid lively relatable micro-expressions and comedic timing, subtle organic 35mm film grain, true live-action handheld photography",
    subtitle_preset: "cinema_sub",
  },
  live_action_drama: {
    labelKey: "preset_live_action_drama",
    style:
      "high-budget contemporary mainland Chinese S+ streaming television drama shot on ARRI Alexa Mini and Sony FX6 with 35mm, 50mm, and 85mm cinema prime lenses, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores and realistic age details, everyday mainland Chinese hairstyles and grounded domestic clothing, authentic lived-in mainland Chinese everyday environments with real local Chinese details and signage, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, zero Westernized marble mansion or sterile European interior, realistic human skin micro-texture, subtle pores, fine natural expression lines, zero airbrushing or beauty-filter smoothing, story-driven natural lighting with organic shadow falloff, restrained candid micro-expressions, subtle organic 35mm film grain, true live-action cinematography",
    subtitle_preset: "cinema_sub",
  },
  urban_romance: {
    labelKey: "preset_urban_romance",
    style:
      "contemporary mainland Chinese urban life television cinematography (Tencent/iQIYI S+ live-action look), shot on Sony FX6 cinema camera with 35mm and 50mm cinema primes, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores, authentic lived-in mainland Chinese apartments, tea shops, and offices, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, story-driven natural daylight or warm practical interior lighting, restrained candid human micro-expressions, subtle 35mm film grain, true live-action footage",
    subtitle_preset: "manga_gold",
  },
  costume_drama: {
    labelKey: "preset_costume_drama",
    style:
      "high-budget Chinese historical costume television drama shot on ARRI Alexa LF cinema camera with anamorphic prime lenses, authentic live-action native Han Chinese actors with natural East Asian bone structure, soft brow ridge, realistic human skin micro-texture and subtle pores, zero mixed-race features or airbrushed CGI look, tactile real silk, linen, and hand-stitched embroidery textures, authentic weathered Chinese grey-brick courtyard and wooden architectural details, story-driven natural daylight, mist, or warm candlelight with organic shadow falloff, restrained human micro-expressions, subtle 35mm film grain, true live-action cinematography",
    subtitle_preset: "manga_gold",
  },
  suspense_anime: {
    labelKey: "preset_suspense_anime",
    style:
      "dark Chinese supernatural anime comic style, moody volumetric lighting, crisp ink linework, cinematic suspense framing, rich shadows, masterpiece",
    subtitle_preset: "manga_gold",
  },
};

export function buildFallbackPresets(st: StudioStrings): Record<string, StudioPreset> {
  const out: Record<string, StudioPreset> = {};
  for (const [id, spec] of Object.entries(FALLBACK_PRESET_STYLES)) {
    out[id] = { label: st[spec.labelKey], style: spec.style, subtitle_preset: spec.subtitle_preset };
  }
  return out;
}

export const STUDIO_FIELD_STYLE = {
  width: "100%",
  maxWidth: "100%",
  minWidth: 0,
  background: "var(--aurora-chip)",
  border: "1px solid var(--aurora-border)",
  borderRadius: 10,
  padding: "8px 10px",
  color: "var(--aurora-fg1)",
  fontSize: 13,
  outline: "none",
} as const;
