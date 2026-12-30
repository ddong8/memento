/**
 * Cross-platform keyboard code translation tables for Memento Remote Desktop.
 *
 * Maps standard browser `KeyboardEvent.code` values to:
 * - macOS Carbon / HIToolbox virtual keycodes (`Events.h`, `kVK_*`)
 * - Windows Win32 Virtual-Key codes (`WinUser.h`, `VK_*`) + extended key flags
 * - Linux X11 keysyms (`xdotool`) and Linux input-event-codes (`ydotool`)
 */

export const MAC_KEYCODE_MAP: Readonly<Record<string, number>> = {
  // Letters (ANSI US layout, HIToolbox/Events.h)
  KeyA: 0x00,
  KeyS: 0x01,
  KeyD: 0x02,
  KeyF: 0x03,
  KeyH: 0x04,
  KeyG: 0x05,
  KeyZ: 0x06,
  KeyX: 0x07,
  KeyC: 0x08,
  KeyV: 0x09,
  KeyB: 0x0b,
  KeyQ: 0x0c,
  KeyW: 0x0d,
  KeyE: 0x0e,
  KeyR: 0x0f,
  KeyY: 0x10,
  KeyT: 0x11,
  KeyO: 0x1f,
  KeyU: 0x20,
  KeyI: 0x22,
  KeyP: 0x23,
  KeyL: 0x25,
  KeyJ: 0x26,
  KeyK: 0x28,
  KeyN: 0x2d,
  KeyM: 0x2e,

  // Top-row digits
  Digit1: 0x12,
  Digit2: 0x13,
  Digit3: 0x14,
  Digit4: 0x15,
  Digit6: 0x16,
  Digit5: 0x17,
  Digit9: 0x19,
  Digit7: 0x1a,
  Digit8: 0x1c,
  Digit0: 0x1d,

  // Punctuation & editing
  Equal: 0x18,
  Minus: 0x1b,
  BracketRight: 0x1e,
  BracketLeft: 0x21,
  Enter: 0x24,
  Quote: 0x27,
  Semicolon: 0x29,
  Backslash: 0x2a,
  Comma: 0x2b,
  Slash: 0x2c,
  Period: 0x2f,
  Tab: 0x30,
  Space: 0x31,
  Backquote: 0x32,
  Backspace: 0x33,
  Escape: 0x35,
  CapsLock: 0x39,
  IntlBackslash: 0x0a,

  // Modifiers
  MetaRight: 0x36,
  MetaLeft: 0x37,
  ShiftLeft: 0x38,
  AltLeft: 0x3a,
  ControlLeft: 0x3b,
  ShiftRight: 0x3c,
  AltRight: 0x3d,
  ControlRight: 0x3e,
  ContextMenu: 0x6e,

  // Function keys
  F1: 0x7a,
  F2: 0x78,
  F3: 0x63,
  F4: 0x76,
  F5: 0x60,
  F6: 0x61,
  F7: 0x62,
  F8: 0x64,
  F9: 0x65,
  F10: 0x6d,
  F11: 0x67,
  F12: 0x6f,
  F13: 0x69,
  F14: 0x6b,
  F15: 0x71,
  F16: 0x6a,
  F17: 0x40,
  F18: 0x4f,
  F19: 0x50,
  F20: 0x5a,

  // Navigation & editing cluster
  Insert: 0x72, // kVK_Help (Insert equivalent on macOS)
  Home: 0x73,
  PageUp: 0x74,
  Delete: 0x75, // kVK_ForwardDelete
  End: 0x77,
  PageDown: 0x79,
  ArrowLeft: 0x7b,
  ArrowRight: 0x7c,
  ArrowDown: 0x7d,
  ArrowUp: 0x7e,

  // Numpad
  NumpadDecimal: 0x41,
  NumpadMultiply: 0x43,
  NumpadAdd: 0x45,
  NumLock: 0x47, // kVK_ANSI_KeypadClear
  NumpadDivide: 0x4b,
  NumpadEnter: 0x4c,
  NumpadSubtract: 0x4e,
  NumpadEqual: 0x51,
  Numpad0: 0x52,
  Numpad1: 0x53,
  Numpad2: 0x54,
  Numpad3: 0x55,
  Numpad4: 0x56,
  Numpad5: 0x57,
  Numpad6: 0x58,
  Numpad7: 0x59,
  Numpad8: 0x5b,
  Numpad9: 0x5c,

  // Audio controls
  AudioVolumeUp: 0x48,
  AudioVolumeDown: 0x49,
  AudioVolumeMute: 0x4a,
};

export const WIN_VK_MAP: Readonly<Record<string, number>> = {
  // Letters (VK_A - VK_Z)
  KeyA: 0x41,
  KeyB: 0x42,
  KeyC: 0x43,
  KeyD: 0x44,
  KeyE: 0x45,
  KeyF: 0x46,
  KeyG: 0x47,
  KeyH: 0x48,
  KeyI: 0x49,
  KeyJ: 0x4a,
  KeyK: 0x4b,
  KeyL: 0x4c,
  KeyM: 0x4d,
  KeyN: 0x4e,
  KeyO: 0x4f,
  KeyP: 0x50,
  KeyQ: 0x51,
  KeyR: 0x52,
  KeyS: 0x53,
  KeyT: 0x54,
  KeyU: 0x55,
  KeyV: 0x56,
  KeyW: 0x57,
  KeyX: 0x58,
  KeyY: 0x59,
  KeyZ: 0x5a,

  // Top-row digits (VK_0 - VK_9)
  Digit0: 0x30,
  Digit1: 0x31,
  Digit2: 0x32,
  Digit3: 0x33,
  Digit4: 0x34,
  Digit5: 0x35,
  Digit6: 0x36,
  Digit7: 0x37,
  Digit8: 0x38,
  Digit9: 0x39,

  // Control & whitespace
  Backspace: 0x08,
  Tab: 0x09,
  Enter: 0x0d,
  Pause: 0x13,
  CapsLock: 0x14,
  Escape: 0x1b,
  Space: 0x20,

  // Navigation & editing cluster
  PageUp: 0x21,
  PageDown: 0x22,
  End: 0x23,
  Home: 0x24,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  PrintScreen: 0x2c,
  Insert: 0x2d,
  Delete: 0x2e,

  // Modifiers (distinct Left / Right VK codes)
  MetaLeft: 0x5b,
  MetaRight: 0x5c,
  ContextMenu: 0x5d,
  ShiftLeft: 0xa0,
  ShiftRight: 0xa1,
  ControlLeft: 0xa2,
  ControlRight: 0xa3,
  AltLeft: 0xa4,
  AltRight: 0xa5,

  // Numpad
  Numpad0: 0x60,
  Numpad1: 0x61,
  Numpad2: 0x62,
  Numpad3: 0x63,
  Numpad4: 0x64,
  Numpad5: 0x65,
  Numpad6: 0x66,
  Numpad7: 0x67,
  Numpad8: 0x68,
  Numpad9: 0x69,
  NumpadMultiply: 0x6a,
  NumpadAdd: 0x6b,
  NumpadSubtract: 0x6d,
  NumpadDecimal: 0x6e,
  NumpadDivide: 0x6f,
  NumpadEnter: 0x0d, // VK_RETURN + KEYEVENTF_EXTENDEDKEY
  NumpadEqual: 0xbb,
  NumLock: 0x90,
  ScrollLock: 0x91,

  // Function keys
  F1: 0x70,
  F2: 0x71,
  F3: 0x72,
  F4: 0x73,
  F5: 0x74,
  F6: 0x75,
  F7: 0x76,
  F8: 0x77,
  F9: 0x78,
  F10: 0x79,
  F11: 0x7a,
  F12: 0x7b,
  F13: 0x7c,
  F14: 0x7d,
  F15: 0x7e,
  F16: 0x7f,
  F17: 0x80,
  F18: 0x81,
  F19: 0x82,
  F20: 0x83,

  // OEM Punctuation (US standard)
  Semicolon: 0xba,
  Equal: 0xbb,
  Comma: 0xbc,
  Minus: 0xbd,
  Period: 0xbe,
  Slash: 0xbf,
  Backquote: 0xc0,
  BracketLeft: 0xdb,
  Backslash: 0xdc,
  BracketRight: 0xdd,
  Quote: 0xde,
  IntlBackslash: 0xe2,

  // Audio controls
  AudioVolumeMute: 0xad,
  AudioVolumeDown: 0xae,
  AudioVolumeUp: 0xaf,
};

/**
 * Win32 `SendInput` requires `KEYEVENTF_EXTENDEDKEY` (0x0001) on these keys so terminals,
 * IDEs, and remote sessions distinguish arrows/editing/right-modifiers from numpad keys.
 */
export const WIN_EXTENDED_KEY_CODES: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Insert",
  "Delete",
  "ControlRight",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "ContextMenu",
  "NumpadEnter",
  "NumpadDivide",
  "NumLock",
  "PrintScreen",
]);

export const LINUX_KEYSYM_MAP: Readonly<Record<string, string>> = {
  // Letters
  KeyA: "a",
  KeyB: "b",
  KeyC: "c",
  KeyD: "d",
  KeyE: "e",
  KeyF: "f",
  KeyG: "g",
  KeyH: "h",
  KeyI: "i",
  KeyJ: "j",
  KeyK: "k",
  KeyL: "l",
  KeyM: "m",
  KeyN: "n",
  KeyO: "o",
  KeyP: "p",
  KeyQ: "q",
  KeyR: "r",
  KeyS: "s",
  KeyT: "t",
  KeyU: "u",
  KeyV: "v",
  KeyW: "w",
  KeyX: "x",
  KeyY: "y",
  KeyZ: "z",

  // Digits
  Digit0: "0",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",

  // Control & whitespace
  Enter: "Return",
  Escape: "Escape",
  Backspace: "BackSpace",
  Tab: "Tab",
  Space: "space",
  CapsLock: "Caps_Lock",
  Pause: "Pause",
  PrintScreen: "Print",
  ScrollLock: "Scroll_Lock",

  // Punctuation
  Minus: "minus",
  Equal: "equal",
  BracketLeft: "bracketleft",
  BracketRight: "bracketright",
  Backslash: "backslash",
  Semicolon: "semicolon",
  Quote: "apostrophe",
  Backquote: "grave",
  Comma: "comma",
  Period: "period",
  Slash: "slash",
  IntlBackslash: "less",

  // Function keys
  F1: "F1",
  F2: "F2",
  F3: "F3",
  F4: "F4",
  F5: "F5",
  F6: "F6",
  F7: "F7",
  F8: "F8",
  F9: "F9",
  F10: "F10",
  F11: "F11",
  F12: "F12",
  F13: "F13",
  F14: "F14",
  F15: "F15",
  F16: "F16",
  F17: "F17",
  F18: "F18",
  F19: "F19",
  F20: "F20",

  // Navigation & editing
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "Prior",
  PageDown: "Next",
  Insert: "Insert",
  Delete: "Delete",

  // Modifiers
  ShiftLeft: "Shift_L",
  ShiftRight: "Shift_R",
  ControlLeft: "Control_L",
  ControlRight: "Control_R",
  AltLeft: "Alt_L",
  AltRight: "Alt_R",
  MetaLeft: "Super_L",
  MetaRight: "Super_R",
  ContextMenu: "Menu",

  // Numpad
  Numpad0: "KP_0",
  Numpad1: "KP_1",
  Numpad2: "KP_2",
  Numpad3: "KP_3",
  Numpad4: "KP_4",
  Numpad5: "KP_5",
  Numpad6: "KP_6",
  Numpad7: "KP_7",
  Numpad8: "KP_8",
  Numpad9: "KP_9",
  NumpadEnter: "KP_Enter",
  NumpadAdd: "KP_Add",
  NumpadSubtract: "KP_Subtract",
  NumpadMultiply: "KP_Multiply",
  NumpadDivide: "KP_Divide",
  NumpadDecimal: "KP_Decimal",
  NumpadEqual: "KP_Equal",
  NumLock: "Num_Lock",

  // Audio controls
  AudioVolumeMute: "XF86AudioMute",
  AudioVolumeDown: "XF86AudioLowerVolume",
  AudioVolumeUp: "XF86AudioRaiseVolume",
};

/**
 * Linux kernel `input-event-codes.h` keycodes used when falling back to `ydotool` on Wayland.
 */
export const LINUX_EVDEV_KEYCODE_MAP: Readonly<Record<string, number>> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  AudioVolumeMute: 113,
  AudioVolumeDown: 114,
  AudioVolumeUp: 115,
  NumpadEqual: 117,
  Pause: 119,
  MetaLeft: 125,
  MetaRight: 126,
  ContextMenu: 127,
};

export const MODIFIER_KEY_CODES: ReadonlySet<string> = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
]);

export function isModifierCode(code: string): boolean {
  return MODIFIER_KEY_CODES.has(code);
}

const KNOWN_STANDARD_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(MAC_KEYCODE_MAP),
  ...Object.keys(WIN_VK_MAP),
  ...Object.keys(LINUX_KEYSYM_MAP),
]);

const KEY_ALIAS_MAP: Readonly<Record<string, string>> = {
  meta: "MetaLeft",
  cmd: "MetaLeft",
  command: "MetaLeft",
  super: "MetaLeft",
  win: "MetaLeft",
  windows: "MetaLeft",
  os: "MetaLeft",
  osleft: "MetaLeft",
  osright: "MetaRight",
  metaleft: "MetaLeft",
  metaright: "MetaRight",
  control: "ControlLeft",
  ctrl: "ControlLeft",
  controlleft: "ControlLeft",
  controlright: "ControlRight",
  alt: "AltLeft",
  option: "AltLeft",
  opt: "AltLeft",
  altleft: "AltLeft",
  altright: "AltRight",
  shift: "ShiftLeft",
  shiftleft: "ShiftLeft",
  shiftright: "ShiftRight",
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  backspace: "Backspace",
  bksp: "Backspace",
  bs: "Backspace",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  capslock: "CapsLock",
  caps: "CapsLock",
  numlock: "NumLock",
  scrolllock: "ScrollLock",
  printscreen: "PrintScreen",
  prtsc: "PrintScreen",
  pause: "Pause",
  menu: "ContextMenu",
  contextmenu: "ContextMenu",
  minus: "Minus",
  "-": "Minus",
  equal: "Equal",
  equals: "Equal",
  "=": "Equal",
  bracketleft: "BracketLeft",
  "[": "BracketLeft",
  bracketright: "BracketRight",
  "]": "BracketRight",
  backslash: "Backslash",
  "\\": "Backslash",
  semicolon: "Semicolon",
  ";": "Semicolon",
  quote: "Quote",
  "'": "Quote",
  backquote: "Backquote",
  grave: "Backquote",
  "`": "Backquote",
  comma: "Comma",
  ",": "Comma",
  period: "Period",
  dot: "Period",
  ".": "Period",
  slash: "Slash",
  "/": "Slash",
  numpadenter: "NumpadEnter",
};

/**
 * Normalizes a friendly key name or `KeyboardEvent.code` into a canonical `KeyboardEvent.code`,
 * adapting cross-platform virtual tokens like `"Primary"` (`MetaLeft` on macOS, `ControlLeft` elsewhere).
 */
export function normalizeKeyCode(rawKey: string, platform: NodeJS.Platform = process.platform): string | null {
  if (typeof rawKey !== "string") return null;
  if (rawKey === " ") return "Space";
  const trimmed = rawKey.trim();
  if (!trimmed) return null;

  if (KNOWN_STANDARD_CODES.has(trimmed)) {
    return trimmed;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "primary" || lower === "mod" || lower === "cmdorctrl" || lower === "commandorcontrol") {
    return platform === "darwin" ? "MetaLeft" : "ControlLeft";
  }

  const aliased = KEY_ALIAS_MAP[lower];
  if (aliased) {
    return aliased;
  }

  if (/^[a-z]$/i.test(trimmed)) {
    return `Key${trimmed.toUpperCase()}`;
  }

  if (/^[0-9]$/.test(trimmed)) {
    return `Digit${trimmed}`;
  }

  const fnMatch = /^f([1-9]|1[0-9]|20)$/i.exec(trimmed);
  if (fnMatch?.[1]) {
    return `F${fnMatch[1]}`;
  }

  const numpadDigitMatch = /^numpad([0-9])$/i.exec(trimmed);
  if (numpadDigitMatch?.[1]) {
    return `Numpad${numpadDigitMatch[1]}`;
  }

  return null;
}

/**
 * Normalizes a list of shortcut keys (e.g. `["Primary", "C"]`, `["Ctrl", "Shift", "Esc"]`,
 * `["Meta", "Space"]`) into a deduplicated, modifier-first sequence of standard `KeyboardEvent.code`s
 * adapted for the target operating system.
 */
export function resolveShortcutKeys(keys: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const tokens: string[] = [];
  for (const raw of keys) {
    if (typeof raw !== "string") continue;
    if (raw.includes("+") && raw.length > 1) {
      for (const part of raw.split("+")) {
        if (part.trim()) tokens.push(part);
      }
    } else {
      tokens.push(raw);
    }
  }

  const modifiers: string[] = [];
  const primaries: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const code = normalizeKeyCode(token, platform);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    if (isModifierCode(code)) {
      modifiers.push(code);
    } else {
      primaries.push(code);
    }
  }

  return [...modifiers, ...primaries];
}
