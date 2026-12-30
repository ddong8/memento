"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import Link from "next/link";
import type {
  RemoteDesktopDeviceStatus,
  RemoteDesktopDisplayInfo,
  RemoteDesktopInputMessage,
  RemoteDesktopMouseButton,
  RemoteDesktopPermissions,
  RemoteDesktopQuality,
} from "@memento/core";
import { useI18n } from "@/lib/i18n";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { triggerHaptic } from "@/lib/haptics";
import { Icon, PlatformGlyph, type IconName } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { getRemoteDesktopDeviceStatus } from "@/lib/api/remote-desktop";
import {
  RemoteDesktopClient,
  applyTrackpadAcceleration,
  mapPointerToVideoNormalized,
  type RemoteDesktopClientOptions,
  type RemoteDesktopConnectionState,
  type RemoteDesktopTelemetry,
} from "@/lib/remote-desktop/client";

export interface RemoteDesktopClientLike {
  connect: () => Promise<void>;
  disconnect: (opts?: { notifyServer?: boolean }) => Promise<void>;
  sendInput: (msg: RemoteDesktopInputMessage) => boolean;
  switchDisplay: (displayId: string) => boolean;
  setQuality: (quality: RemoteDesktopQuality) => boolean;
  setAudio: (enabled: boolean) => boolean;
  setViewOnly: (viewOnly: boolean) => void;
  syncClipboardToHost: (text?: string) => Promise<boolean>;
  pullClipboardFromHost: () => boolean;
  wakeDisplay: () => boolean;
  sendShortcut: (keys: string[]) => boolean;
  sendText: (text: string) => boolean;
  releaseAllKeys: () => boolean;
}

export interface RemoteDesktopViewerProps {
  deviceId: string;
  initialDeviceName?: string;
  initialViewOnly?: boolean;
  autoConnect?: boolean;
  initialTouchMode?: boolean;
  clientFactory?: (options: RemoteDesktopClientOptions) => RemoteDesktopClientLike;
}

interface ViewerCopy {
  backToDevices: string;
  remoteDesktop: string;
  checkingDevice: string;
  checkingSubtitle: string;
  retryCheck: string;
  startConnect: string;
  reconnect: string;
  disconnect: string;
  connecting: string;
  reconnecting: string;
  connected: string;
  disconnected: string;
  connectionFailed: string;
  offlineTitle: string;
  offlineDesc: string;
  unsupportedTitle: string;
  unsupportedDesc: string;
  macScreenTitle: string;
  macScreenDesc: string;
  macScreenSteps: string[];
  macAccessTitle: string;
  macAccessDesc: string;
  macAccessSteps: string[];
  continueViewOnly: string;
  tryConnectAnyway: string;
  openRemoteTerminal: string;
  recheckPermissions: string;
  statusLoadError: string;
  p2pDirect: string;
  turnRelay: string;
  routePending: string;
  displayLabel: string;
  primaryBadge: string;
  qualityAuto: string;
  qualitySmooth: string;
  qualityHd: string;
  qualityUltra: string;
  qualityMenuAria: string;
  modeControl: string;
  modeViewOnly: string;
  fitContain: string;
  fitActual: string;
  audioOn: string;
  audioOff: string;
  clipboard: string;
  pushClipboard: string;
  pullClipboard: string;
  clipboardPushed: string;
  clipboardPushFailed: string;
  clipboardPulled: string;
  clipboardPulledEmpty: string;
  copyPulled: string;
  shortcuts: string;
  wakeDisplay: string;
  wakeSent: string;
  fullscreenEnter: string;
  fullscreenExit: string;
  touchBarToggle: string;
  expandToolbar: string;
  collapseTouchBar: string;
  expandTouchBar: string;
  touchKeyboard: string;
  touchTrackpad: string;
  touchDirect: string;
  leftClick: string;
  rightClick: string;
  keyCopy: string;
  keyPaste: string;
  keyEnter: string;
  keyBackspace: string;
  arrowUp: string;
  arrowDown: string;
  arrowLeft: string;
  arrowRight: string;
  imePlaceholder: string;
  imeSend: string;
  imeHint: string;
  resetZoom: string;
  draggingBadge: string;
  viewOnlyBanner: string;
  comboHint: string;
  endedByHost: string;
}

const ZH_COPY: ViewerCopy = {
  backToDevices: "返回设备页",
  remoteDesktop: "远程桌面",
  checkingDevice: "正在检测设备远程桌面状态",
  checkingSubtitle: "正在核对设备在线状态、显示器列表与系统授权...",
  retryCheck: "重新检测",
  startConnect: "开始远程连接",
  reconnect: "重新连接",
  disconnect: "断开",
  connecting: "正在建立加密画面通道...",
  reconnecting: "连接波动，正在尝试恢复...",
  connected: "已连接",
  disconnected: "会话已断开",
  connectionFailed: "远程连接未成功建立",
  offlineTitle: "目标设备当前离线",
  offlineDesc: "请确认目标电脑已开机且 Memento 桌面客户端正在运行，然后重新检测。",
  unsupportedTitle: "需要升级桌面客户端",
  unsupportedDesc: "当前设备未启用或未升级到支持内置 WebRTC 远程桌面的 Memento 桌面端版本。",
  macScreenTitle: "需要开启 macOS「屏幕录制」权限",
  macScreenDesc: "macOS 要求在系统设置中勾选 Memento 后才允许采集远程画面。",
  macScreenSteps: [
    "在目标 Mac 上打开「系统设置」",
    "进入「隐私与安全性」→「屏幕与系统音频录制」",
    "开启 Memento 开关（若提示重启，请重新打开 Memento）",
  ],
  macAccessTitle: "尚未开启 macOS「辅助功能」控制权限",
  macAccessDesc: "画面采集已就绪，但需要勾选辅助功能才能发送鼠标和键盘控制；你也可以先用仅观看模式继续。",
  macAccessSteps: [
    "在目标 Mac 上打开「系统设置」",
    "进入「隐私与安全性」→「辅助功能」",
    "勾选并启用 Memento 后点击下方重新检测",
  ],
  continueViewOnly: "仅观看模式继续",
  tryConnectAnyway: "尝试连接",
  openRemoteTerminal: "打开远程终端",
  recheckPermissions: "重新检测权限",
  statusLoadError: "无法获取设备状态",
  p2pDirect: "P2P 直连",
  turnRelay: "TURN 中继",
  routePending: "协商中",
  displayLabel: "显示器",
  primaryBadge: "主屏",
  qualityAuto: "智能",
  qualitySmooth: "流畅 720p",
  qualityHd: "高清 1080p",
  qualityUltra: "原画 60fps",
  qualityMenuAria: "切换清晰度",
  modeControl: "操控",
  modeViewOnly: "仅观看",
  fitContain: "自适应",
  fitActual: "1:1 原比例",
  audioOn: "开启系统声音",
  audioOff: "静音",
  clipboard: "剪贴板",
  pushClipboard: "推送本机剪贴板到远端",
  pullClipboard: "拉取远端剪贴板",
  clipboardPushed: "已推送剪贴板到远端",
  clipboardPushFailed: "无法读取本机剪贴板（请确认浏览器权限）",
  clipboardPulled: "已同步远端剪贴板内容",
  clipboardPulledEmpty: "远端剪贴板为空",
  copyPulled: "复制到本机",
  shortcuts: "快捷键",
  wakeDisplay: "唤醒屏幕",
  wakeSent: "已发送唤醒屏幕指令",
  fullscreenEnter: "进入全屏",
  fullscreenExit: "退出全屏",
  touchBarToggle: "切换触屏快捷栏",
  expandToolbar: "展开远控工具栏",
  collapseTouchBar: "收起快捷栏",
  expandTouchBar: "展开快捷栏",
  touchKeyboard: "键盘",
  touchTrackpad: "触控板",
  touchDirect: "直点",
  leftClick: "左键",
  rightClick: "右键",
  keyCopy: "复制",
  keyPaste: "粘贴",
  keyEnter: "回车",
  keyBackspace: "退格",
  arrowUp: "方向上",
  arrowDown: "方向下",
  arrowLeft: "方向左",
  arrowRight: "方向右",
  imePlaceholder: "输入中文或英文后点击发送...",
  imeSend: "发送",
  imeHint: "支持系统拼音输入法，直接发送原文到远端光标处",
  resetZoom: "重置缩放",
  draggingBadge: "拖拽框选中",
  viewOnlyBanner: "仅观看模式",
  comboHint: "已锁存修饰键，点选下方字母发送组合键",
  endedByHost: "远端主机已结束本次会话",
};

const EN_COPY: ViewerCopy = {
  backToDevices: "Back to Devices",
  remoteDesktop: "Remote Desktop",
  checkingDevice: "Checking remote desktop status",
  checkingSubtitle: "Verifying device availability, displays, and permissions...",
  retryCheck: "Check Again",
  startConnect: "Start Remote Session",
  reconnect: "Reconnect",
  disconnect: "Disconnect",
  connecting: "Establishing encrypted video stream...",
  reconnecting: "Connection unstable, reconnecting...",
  connected: "Connected",
  disconnected: "Session disconnected",
  connectionFailed: "Unable to establish remote session",
  offlineTitle: "Target device is offline",
  offlineDesc: "Make sure the computer is awake and the Memento Desktop app is running, then check again.",
  unsupportedTitle: "Desktop app update required",
  unsupportedDesc: "This device is not running a Memento Desktop version with built-in WebRTC remote desktop support.",
  macScreenTitle: "macOS Screen Recording permission required",
  macScreenDesc: "macOS requires enabling Memento in System Settings before capturing the remote display.",
  macScreenSteps: [
    "Open System Settings on the target Mac",
    "Go to Privacy & Security -> Screen & System Audio Recording",
    "Enable Memento (relaunch Memento if prompted)",
  ],
  macAccessTitle: "macOS Accessibility permission not granted",
  macAccessDesc: "Video streaming is ready, while mouse and keyboard control requires Accessibility permission. You can also continue in view-only mode.",
  macAccessSteps: [
    "Open System Settings on the target Mac",
    "Go to Privacy & Security -> Accessibility",
    "Enable Memento and click Recheck Permissions below",
  ],
  continueViewOnly: "Continue in View-Only Mode",
  tryConnectAnyway: "Try Connecting",
  openRemoteTerminal: "Open Remote Terminal",
  recheckPermissions: "Recheck Permissions",
  statusLoadError: "Failed to load device status",
  p2pDirect: "P2P Direct",
  turnRelay: "TURN Relay",
  routePending: "Negotiating",
  displayLabel: "Display",
  primaryBadge: "Primary",
  qualityAuto: "Auto",
  qualitySmooth: "Smooth 720p",
  qualityHd: "HD 1080p",
  qualityUltra: "Ultra 60fps",
  qualityMenuAria: "Select stream quality",
  modeControl: "Control",
  modeViewOnly: "View Only",
  fitContain: "Fit",
  fitActual: "1:1 Actual",
  audioOn: "Unmute remote audio",
  audioOff: "Mute remote audio",
  clipboard: "Clipboard",
  pushClipboard: "Push local clipboard to host",
  pullClipboard: "Pull clipboard from host",
  clipboardPushed: "Local clipboard sent to host",
  clipboardPushFailed: "Unable to read local clipboard (check browser permissions)",
  clipboardPulled: "Remote clipboard synced",
  clipboardPulledEmpty: "Remote clipboard is empty",
  copyPulled: "Copy locally",
  shortcuts: "Shortcuts",
  wakeDisplay: "Wake Display",
  wakeSent: "Wake display command sent",
  fullscreenEnter: "Enter fullscreen",
  fullscreenExit: "Exit fullscreen",
  touchBarToggle: "Toggle touch control bar",
  expandToolbar: "Expand remote toolbar",
  collapseTouchBar: "Collapse touch bar",
  expandTouchBar: "Expand touch bar",
  touchKeyboard: "Keyboard",
  touchTrackpad: "Trackpad",
  touchDirect: "Direct",
  leftClick: "L-Click",
  rightClick: "R-Click",
  keyCopy: "Copy",
  keyPaste: "Paste",
  keyEnter: "Enter",
  keyBackspace: "Bksp",
  arrowUp: "Arrow Up",
  arrowDown: "Arrow Down",
  arrowLeft: "Arrow Left",
  arrowRight: "Arrow Right",
  imePlaceholder: "Type text with native keyboard and send...",
  imeSend: "Send",
  imeHint: "Supports native IME input and sends UTF-8 text directly to host",
  resetZoom: "Reset Zoom",
  draggingBadge: "Dragging",
  viewOnlyBanner: "View Only",
  comboHint: "Modifier latched: tap a key below to send shortcut",
  endedByHost: "Session ended by remote host",
};

interface ShortcutPreset {
  id: string;
  label: string;
  keys: string[];
}

const MAC_SHORTCUTS: ShortcutPreset[] = [
  { id: "spotlight", label: "Cmd+Space", keys: ["Meta", "Space"] },
  { id: "copy", label: "Cmd+C", keys: ["Meta", "c"] },
  { id: "paste", label: "Cmd+V", keys: ["Meta", "v"] },
  { id: "switch", label: "Cmd+Tab", keys: ["Meta", "Tab"] },
  { id: "esc", label: "Esc", keys: ["Escape"] },
];

const WIN_SHORTCUTS: ShortcutPreset[] = [
  { id: "win", label: "Win", keys: ["Meta"] },
  { id: "alttab", label: "Alt+Tab", keys: ["Alt", "Tab"] },
  { id: "copy", label: "Ctrl+C", keys: ["Control", "c"] },
  { id: "paste", label: "Ctrl+V", keys: ["Control", "v"] },
  { id: "cad", label: "Ctrl+Alt+Del", keys: ["Control", "Alt", "Delete"] },
  { id: "esc", label: "Esc", keys: ["Escape"] },
];

const QUICK_COMBO_LETTERS = ["C", "V", "A", "X", "Z", "S", "W", "R"] as const;

type ToolbarPopover = "display" | "quality" | "clipboard" | "shortcuts" | null;
type TouchInputMode = "trackpad" | "direct";

interface LatchedModifiers {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
}

const EMPTY_LATCH: LatchedModifiers = { ctrl: false, meta: false, alt: false };

function isMacPlatform(platform?: string, deviceName?: string): boolean {
  const src = `${platform ?? ""} ${deviceName ?? ""}`.toLowerCase();
  return src.includes("darwin") || src.includes("mac");
}

function mouseButtonFromNumber(btn: number): RemoteDesktopMouseButton {
  if (btn === 2) return "right";
  if (btn === 1) return "middle";
  return "left";
}

function detectTouchDevice(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
    return true;
  }
  return typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
}

function shouldInterceptRemoteKey(e: KeyboardEvent): boolean {
  const key = e.key;
  if (key === "Tab" || key === "Backspace" || key === "Escape" || key === " " || key.startsWith("Arrow")) {
    return true;
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return true;
  if (e.metaKey || e.ctrlKey) {
    const lower = key.toLowerCase();
    if (["a", "c", "v", "x", "z", "y", "s", "f", "r", "w", "t", "l", "p", "k"].includes(lower)) {
      return true;
    }
  }
  if (e.altKey && key === "Tab") return true;
  return false;
}

function formatQualityLabel(quality: RemoteDesktopQuality, copy: ViewerCopy): string {
  switch (quality) {
    case "smooth":
      return copy.qualitySmooth;
    case "hd":
      return copy.qualityHd;
    case "ultra":
      return copy.qualityUltra;
    case "auto":
    default:
      return copy.qualityAuto;
  }
}

export function RemoteDesktopViewer({
  deviceId,
  initialDeviceName,
  initialViewOnly = false,
  autoConnect = true,
  initialTouchMode,
  clientFactory,
}: RemoteDesktopViewerProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const copy = isEn ? EN_COPY : ZH_COPY;

  // Hide mobile native TabBar and use dark status bar while viewing remote desktop
  useMobileOverlay(true, { bg: "#0B0D10" });

  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<RemoteDesktopDeviceStatus | null>(null);
  const [statusRefreshTick, setStatusRefreshTick] = useState(0);

  const [connectionState, setConnectionState] = useState<RemoteDesktopConnectionState>("idle");
  const [connectionDetail, setConnectionDetail] = useState<string | null>(null);
  const [displays, setDisplays] = useState<RemoteDesktopDisplayInfo[]>([]);
  const [activeDisplayId, setActiveDisplayId] = useState<string | undefined>(undefined);
  const [permissions, setPermissions] = useState<RemoteDesktopPermissions | undefined>(undefined);
  const [platform, setPlatform] = useState<string | undefined>(undefined);
  const [telemetry, setTelemetry] = useState<RemoteDesktopTelemetry>({
    rttMs: null,
    fps: null,
    bitrateKbps: null,
    codec: null,
    connectionType: "unknown",
    width: null,
    height: null,
    dataChannelOpen: false,
  });

  const [quality, setQuality] = useState<RemoteDesktopQuality>("auto");
  const [viewOnly, setViewOnly] = useState<boolean>(initialViewOnly);
  const [fitMode, setFitMode] = useState<"contain" | "actual">("contain");
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activePopover, setActivePopover] = useState<ToolbarPopover>(null);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [toolbarHovered, setToolbarHovered] = useState(false);

  const [touchBarEnabled, setTouchBarEnabled] = useState<boolean>(() =>
    initialTouchMode !== undefined ? initialTouchMode : detectTouchDevice(),
  );
  const [touchBarCollapsed, setTouchBarCollapsed] = useState(false);
  const [touchInputMode, setTouchInputMode] = useState<TouchInputMode>("trackpad");
  const [virtualCursor, setVirtualCursor] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const [isTrackpadDragging, setIsTrackpadDragging] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [latchedModifiers, setLatchedModifiers] = useState<LatchedModifiers>(EMPTY_LATCH);
  const [imeOpen, setImeOpen] = useState(false);
  const [imeText, setImeText] = useState("");
  const [imeComposing, setImeComposing] = useState(false);

  const [pulledClipboard, setPulledClipboard] = useState<string | null>(null);
  const [toast, setToast] = useState<{ level: "info" | "warn" | "error"; text: string } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const clientRef = useRef<RemoteDesktopClientLike | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const virtualCursorRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const autoConnectStartedRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomScaleRef = useRef(1);
  const panOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const touchGestureRef = useRef<{
    mode: "none" | "single" | "pinch";
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    dragging: boolean;
    longPressTimer: ReturnType<typeof setTimeout> | null;
    lastTapTime: number;
    pinchStartDist: number;
    pinchStartScale: number;
    pinchLastMidX: number;
    pinchLastMidY: number;
    twoFingerMoved: boolean;
    twoFingerStartTime: number;
    twoFingerIsZoom: boolean;
  }>({
    mode: "none",
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startTime: 0,
    moved: false,
    dragging: false,
    longPressTimer: null,
    lastTapTime: 0,
    pinchStartDist: 0,
    pinchStartScale: 1,
    pinchLastMidX: 0,
    pinchLastMidY: 0,
    twoFingerMoved: false,
    twoFingerStartTime: 0,
    twoFingerIsZoom: false,
  });

  const displayName = deviceStatus?.device_name || initialDeviceName || deviceId.slice(0, 12);
  const effectivePlatform = platform || deviceStatus?.platform;
  const hostIsMac = isMacPlatform(effectivePlatform, displayName);
  const effectivePermissions = permissions ?? deviceStatus?.permissions;

  const missingScreenRecording = Boolean(
    hostIsMac && effectivePermissions && effectivePermissions.screenRecording !== "granted",
  );
  const missingAccessibility = Boolean(
    hostIsMac && effectivePermissions && effectivePermissions.screenRecording === "granted" && !effectivePermissions.accessibility,
  );
  const hasAnyLatch = latchedModifiers.ctrl || latchedModifiers.meta || latchedModifiers.alt;

  const showToast = useCallback((level: "info" | "warn" | "error", text: string) => {
    setToast({ level, text });
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const updateZoomPan = useCallback((nextScale: number, nextPan: { x: number; y: number }) => {
    zoomScaleRef.current = nextScale;
    panOffsetRef.current = nextPan;
    setZoomScale(nextScale);
    setPanOffset(nextPan);
  }, []);

  const attachStreamToVideo = useCallback((stream: MediaStream | null) => {
    streamRef.current = stream;
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }
    if (stream && typeof video.play === "function") {
      void video.play().catch(() => {
        // Autoplay may wait for user gesture when audio is enabled
      });
    }
  }, []);

  const disconnectSession = useCallback(async (notifyServer = true) => {
    const active = clientRef.current;
    clientRef.current = null;
    if (active) {
      await active.disconnect({ notifyServer });
    }
    attachStreamToVideo(null);
    setActivePopover(null);
    setToolbarCollapsed(false);
    setLatchedModifiers(EMPTY_LATCH);
    setIsTrackpadDragging(false);
    updateZoomPan(1, { x: 0, y: 0 });
  }, [attachStreamToVideo, updateZoomPan]);

  const startConnection = useCallback(
    async (overrideViewOnly?: boolean, overrideDisplayId?: string) => {
      const targetViewOnly = overrideViewOnly !== undefined ? overrideViewOnly : viewOnly;
      const targetDisplayId = overrideDisplayId !== undefined ? overrideDisplayId : activeDisplayId;
      if (overrideViewOnly !== undefined) {
        setViewOnly(overrideViewOnly);
      }

      if (clientRef.current) {
        await clientRef.current.disconnect({ notifyServer: true });
        clientRef.current = null;
      }

      setConnectionDetail(null);
      setConnectionState("connecting");
      setActivePopover(null);
      setToolbarCollapsed(false);

      const options: RemoteDesktopClientOptions = {
        deviceId,
        displayId: targetDisplayId,
        quality,
        audio: audioEnabled,
        viewOnly: targetViewOnly,
        callbacks: {
          onStateChange: (nextState, detail) => {
            setConnectionState(nextState);
            if (detail) setConnectionDetail(detail);
          },
          onStream: (stream) => {
            attachStreamToVideo(stream);
          },
          onTelemetry: (snap) => {
            setTelemetry(snap);
          },
          onDisplays: (nextDisplays, nextActiveId) => {
            setDisplays(nextDisplays);
            if (nextActiveId) setActiveDisplayId(nextActiveId);
          },
          onPermissions: (nextPerms) => {
            setPermissions(nextPerms);
          },
          onClipboard: (text) => {
            setPulledClipboard(text);
            if (!text) {
              showToast("info", copy.clipboardPulledEmpty);
              return;
            }
            if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
              void navigator.clipboard
                .writeText(text)
                .then(() => showToast("info", copy.clipboardPulled))
                .catch(() => showToast("info", copy.clipboardPulled));
            } else {
              showToast("info", copy.clipboardPulled);
            }
          },
          onNotice: (level, message) => {
            showToast(level, message);
          },
          onEnded: (reason) => {
            setConnectionDetail(reason || copy.endedByHost);
            attachStreamToVideo(null);
          },
        },
      };

      const client = clientFactory ? clientFactory(options) : new RemoteDesktopClient(options);
      clientRef.current = client;

      try {
        await client.connect();
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        let msg = rawMsg;
        const jsonMatch = /^API\s+\d+:\s*(\{[\s\S]*\})$/.exec(rawMsg.trim());
        if (jsonMatch?.[1]) {
          try {
            const parsed = JSON.parse(jsonMatch[1]) as { detail?: unknown; error?: unknown; message?: unknown };
            const extracted = parsed.detail ?? parsed.error ?? parsed.message;
            if (typeof extracted === "string" && extracted.trim()) {
              msg = extracted.trim();
            }
          } catch {
            // Keep rawMsg if not valid JSON
          }
        }
        setConnectionDetail(msg);
        setConnectionState("failed");
      }
    },
    [
      activeDisplayId,
      attachStreamToVideo,
      audioEnabled,
      clientFactory,
      copy.clipboardPulled,
      copy.clipboardPulledEmpty,
      copy.endedByHost,
      deviceId,
      quality,
      showToast,
      viewOnly,
    ],
  );

  const startConnectionRef = useRef(startConnection);
  const statusLoadErrorTextRef = useRef(copy.statusLoadError);
  const hasClientFactoryRef = useRef(Boolean(clientFactory));

  useEffect(() => {
    startConnectionRef.current = startConnection;
    statusLoadErrorTextRef.current = copy.statusLoadError;
    hasClientFactoryRef.current = Boolean(clientFactory);
  }, [clientFactory, copy.statusLoadError, startConnection]);

  // Fetch device remote desktop capability & permission status
  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    autoConnectStartedRef.current = false;

    void getRemoteDesktopDeviceStatus(deviceId, { signal: controller.signal })
      .then((status) => {
        if (!alive) return;
        setDeviceStatus(status);
        setStatusError(null);
        setStatusLoading(false);
        if (status.platform) setPlatform(status.platform);
        let primaryDisplayId: string | undefined;
        if (Array.isArray(status.displays) && status.displays.length > 0) {
          setDisplays(status.displays);
          const primary = status.displays.find((d) => d.primary) ?? status.displays[0];
          if (primary) {
            primaryDisplayId = primary.id;
            setActiveDisplayId(primary.id);
          }
        }
        if (status.permissions) {
          setPermissions(status.permissions);
        }

        const mac = isMacPlatform(status.platform, status.device_name || initialDeviceName);
        const screenBlocked = Boolean(mac && status.permissions && status.permissions.screenRecording !== "granted");
        const accessBlocked = Boolean(
          mac &&
            status.permissions &&
            status.permissions.screenRecording === "granted" &&
            !status.permissions.accessibility &&
            !initialViewOnly,
        );

        if (
          autoConnect &&
          status.online &&
          status.supported &&
          !screenBlocked &&
          !accessBlocked &&
          !autoConnectStartedRef.current &&
          (hasClientFactoryRef.current || typeof RTCPeerConnection !== "undefined")
        ) {
          autoConnectStartedRef.current = true;
          void startConnectionRef.current(initialViewOnly, primaryDisplayId);
        }
      })
      .catch((err) => {
        if (!alive || controller.signal.aborted) return;
        setStatusError(err instanceof Error ? err.message : statusLoadErrorTextRef.current);
        setStatusLoading(false);
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [autoConnect, deviceId, initialDeviceName, initialViewOnly, statusRefreshTick]);

  // Ensure clean session teardown on unmount
  useEffect(() => {
    return () => {
      const active = clientRef.current;
      clientRef.current = null;
      if (active) {
        void active.disconnect({ notifyServer: true });
      }
    };
  }, []);

  // Sync video element muted state
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = !audioEnabled;
    }
  }, [audioEnabled]);

  // Fullscreen listener
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // Auto-collapse top toolbar after 4s of inactivity while connected
  useEffect(() => {
    if (connectionState !== "connected" || toolbarHovered || activePopover !== null) {
      return;
    }
    const timer = setTimeout(() => {
      setToolbarCollapsed(true);
    }, 4000);
    return () => clearTimeout(timer);
  }, [activePopover, connectionState, toolbarCollapsed, toolbarHovered]);

  // Non-passive wheel listener on video stage for reliable remote scrolling (including horizontal scroll)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || connectionState !== "connected") return;

    const handleWheel = (e: WheelEvent) => {
      if (viewOnly) return;
      const video = videoRef.current;
      const client = clientRef.current;
      if (!video || !client) return;

      const rect = video.getBoundingClientRect();
      const vw = video.videoWidth || telemetry.width || rect.width;
      const vh = video.videoHeight || telemetry.height || rect.height;
      const mapped = mapPointerToVideoNormalized(e.clientX, e.clientY, rect, vw, vh, fitMode);
      if (!mapped.inside) return;

      e.preventDefault();
      client.sendInput({
        type: "mouse_wheel",
        x: mapped.x,
        y: mapped.y,
        deltaX: Math.round(e.deltaX),
        deltaY: Math.round(e.deltaY),
        displayId: activeDisplayId,
      });
    };

    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [activeDisplayId, connectionState, fitMode, telemetry.height, telemetry.width, viewOnly]);

  // Keyboard pass-through when stage is focused or in fullscreen
  useEffect(() => {
    if (connectionState !== "connected" || viewOnly) return;

    const isRemoteKeyTarget = () => {
      if (imeOpen) return false;
      const active = document.activeElement;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return false;
      return Boolean(document.fullscreenElement) || active === stageRef.current;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isRemoteKeyTarget()) return;
      const client = clientRef.current;
      if (!client) return;
      if (shouldInterceptRemoteKey(e)) {
        e.preventDefault();
      }
      client.sendInput({
        type: "key_down",
        code: e.code || e.key,
        key: e.key,
        modifiers: {
          shift: e.shiftKey,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          meta: e.metaKey,
        },
      });
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!isRemoteKeyTarget()) return;
      const client = clientRef.current;
      if (!client) return;
      if (shouldInterceptRemoteKey(e)) {
        e.preventDefault();
      }
      client.sendInput({
        type: "key_up",
        code: e.code || e.key,
        key: e.key,
        modifiers: {
          shift: e.shiftKey,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          meta: e.metaKey,
        },
      });
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [connectionState, imeOpen, viewOnly]);

  const mapClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const video = videoRef.current;
      if (!video) return { x: 0.5, y: 0.5, inside: false };
      const rect = video.getBoundingClientRect();
      const vw = video.videoWidth || telemetry.width || rect.width;
      const vh = video.videoHeight || telemetry.height || rect.height;
      return mapPointerToVideoNormalized(clientX, clientY, rect, vw, vh, fitMode);
    },
    [fitMode, telemetry.height, telemetry.width],
  );

  // Desktop mouse / pen pointer handlers
  const handleStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      setActivePopover(null);
      stageRef.current?.focus({ preventScroll: true });
      if (viewOnly || connectionState !== "connected") return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      if (!mapped.inside) return;

      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture
      }
      virtualCursorRef.current = { x: mapped.x, y: mapped.y };
      setVirtualCursor({ x: mapped.x, y: mapped.y });
      clientRef.current?.sendInput({
        type: "mouse_down",
        x: mapped.x,
        y: mapped.y,
        button: mouseButtonFromNumber(e.button),
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStagePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      if (viewOnly || connectionState !== "connected") return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      if (!mapped.inside) return;

      virtualCursorRef.current = { x: mapped.x, y: mapped.y };
      clientRef.current?.sendInput({
        type: "mouse_move",
        x: mapped.x,
        y: mapped.y,
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStagePointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      if (viewOnly || connectionState !== "connected") return;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore pointer capture release errors
      }
      const mapped = mapClientPoint(e.clientX, e.clientY);
      const target = mapped.inside ? mapped : virtualCursorRef.current;
      clientRef.current?.sendInput({
        type: "mouse_up",
        x: target.x,
        y: target.y,
        button: mouseButtonFromNumber(e.button),
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  const handleStageDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (viewOnly || connectionState !== "connected") return;
      const mapped = mapClientPoint(e.clientX, e.clientY);
      if (!mapped.inside) return;
      e.preventDefault();
      clientRef.current?.sendInput({
        type: "mouse_dblclick",
        x: mapped.x,
        y: mapped.y,
        button: "left",
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, connectionState, mapClientPoint, viewOnly],
  );

  // Mobile touch gesture recognizer (virtual trackpad + direct tap + pinch zoom + 2-finger scroll/right-click)
  const clearLongPressTimer = useCallback(() => {
    const g = touchGestureRef.current;
    if (g.longPressTimer !== null) {
      clearTimeout(g.longPressTimer);
      g.longPressTimer = null;
    }
  }, []);

  const handleStageTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      setActivePopover(null);
      if (connectionState !== "connected") return;
      const g = touchGestureRef.current;
      clearLongPressTimer();

      if (e.touches.length === 1) {
        const t0 = e.touches[0]!;
        g.mode = "single";
        g.startX = t0.clientX;
        g.startY = t0.clientY;
        g.lastX = t0.clientX;
        g.lastY = t0.clientY;
        g.startTime = Date.now();
        g.moved = false;
        g.dragging = false;

        if (!viewOnly && touchInputMode === "trackpad") {
          g.longPressTimer = setTimeout(() => {
            g.longPressTimer = null;
            if (g.mode === "single" && !g.moved) {
              g.dragging = true;
              setIsTrackpadDragging(true);
              triggerHaptic("medium");
              const cur = virtualCursorRef.current;
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: cur.x,
                y: cur.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
          }, 380);
        } else if (!viewOnly && touchInputMode === "direct") {
          const mapped = mapClientPoint(t0.clientX, t0.clientY);
          if (mapped.inside) {
            virtualCursorRef.current = { x: mapped.x, y: mapped.y };
            setVirtualCursor({ x: mapped.x, y: mapped.y });
            clientRef.current?.sendInput({
              type: "mouse_move",
              x: mapped.x,
              y: mapped.y,
              displayId: activeDisplayId,
            });
          }
        }
      } else if (e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        if (g.dragging) {
          const cur = virtualCursorRef.current;
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: cur.x,
            y: cur.y,
            button: "left",
            displayId: activeDisplayId,
          });
          g.dragging = false;
          setIsTrackpadDragging(false);
        }
        g.mode = "pinch";
        g.pinchStartDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        g.pinchStartScale = zoomScaleRef.current;
        g.pinchLastMidX = (t0.clientX + t1.clientX) / 2;
        g.pinchLastMidY = (t0.clientY + t1.clientY) / 2;
        g.twoFingerMoved = false;
        g.twoFingerIsZoom = false;
        g.twoFingerStartTime = Date.now();
      }
    },
    [activeDisplayId, clearLongPressTimer, connectionState, mapClientPoint, touchInputMode, viewOnly],
  );

  const handleStageTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (connectionState !== "connected") return;
      const g = touchGestureRef.current;

      if (g.mode === "single" && e.touches.length === 1) {
        const t0 = e.touches[0]!;
        const rawDx = t0.clientX - g.lastX;
        const rawDy = t0.clientY - g.lastY;
        const totalDist = Math.hypot(t0.clientX - g.startX, t0.clientY - g.startY);
        if (totalDist > 8) {
          g.moved = true;
          clearLongPressTimer();
        }
        g.lastX = t0.clientX;
        g.lastY = t0.clientY;

        if (viewOnly) {
          if (zoomScaleRef.current > 1.02) {
            updateZoomPan(zoomScaleRef.current, {
              x: Math.max(-600, Math.min(600, panOffsetRef.current.x + rawDx)),
              y: Math.max(-400, Math.min(400, panOffsetRef.current.y + rawDy)),
            });
          }
          return;
        }

        if (touchInputMode === "trackpad") {
          const rect = videoRef.current?.getBoundingClientRect();
          const refW = Math.max(240, rect?.width || stageRef.current?.clientWidth || 360);
          const refH = Math.max(180, rect?.height || stageRef.current?.clientHeight || 240);
          const accel = applyTrackpadAcceleration(rawDx, rawDy);
          const nextX = Math.max(0, Math.min(1, virtualCursorRef.current.x + accel.dx / refW));
          const nextY = Math.max(0, Math.min(1, virtualCursorRef.current.y + accel.dy / refH));
          virtualCursorRef.current = { x: nextX, y: nextY };
          setVirtualCursor({ x: nextX, y: nextY });
          clientRef.current?.sendInput({
            type: "mouse_move",
            x: nextX,
            y: nextY,
            displayId: activeDisplayId,
          });
        } else {
          const mapped = mapClientPoint(t0.clientX, t0.clientY);
          if (mapped.inside) {
            if (!g.dragging && g.moved) {
              g.dragging = true;
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: mapped.x,
                y: mapped.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
            virtualCursorRef.current = { x: mapped.x, y: mapped.y };
            setVirtualCursor({ x: mapped.x, y: mapped.y });
            clientRef.current?.sendInput({
              type: "mouse_move",
              x: mapped.x,
              y: mapped.y,
              displayId: activeDisplayId,
            });
          }
        }
      } else if (g.mode === "pinch" && e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        const midDx = midX - g.pinchLastMidX;
        const midDy = midY - g.pinchLastMidY;
        g.pinchLastMidX = midX;
        g.pinchLastMidY = midY;

        const distDelta = Math.abs(dist - g.pinchStartDist);
        if (distDelta > 16 || Math.hypot(midDx, midDy) > 6) {
          g.twoFingerMoved = true;
        }
        if (distDelta > 18) {
          g.twoFingerIsZoom = true;
        }

        if (g.twoFingerIsZoom && g.pinchStartDist > 0) {
          const nextScale = Math.max(1, Math.min(3.5, g.pinchStartScale * (dist / g.pinchStartDist)));
          const nextPan =
            nextScale <= 1.02
              ? { x: 0, y: 0 }
              : {
                  x: Math.max(-600, Math.min(600, panOffsetRef.current.x + midDx)),
                  y: Math.max(-400, Math.min(400, panOffsetRef.current.y + midDy)),
                };
          updateZoomPan(nextScale, nextPan);
        } else if (!viewOnly && g.twoFingerMoved) {
          const cur = virtualCursorRef.current;
          clientRef.current?.sendInput({
            type: "mouse_wheel",
            x: cur.x,
            y: cur.y,
            deltaX: Math.round(-midDx * 3),
            deltaY: Math.round(-midDy * 3),
            displayId: activeDisplayId,
          });
        }
      }
    },
    [activeDisplayId, clearLongPressTimer, connectionState, mapClientPoint, touchInputMode, updateZoomPan, viewOnly],
  );

  const handleStageTouchEnd = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      clearLongPressTimer();
      const g = touchGestureRef.current;
      if (connectionState !== "connected") {
        g.mode = "none";
        return;
      }

      if (g.mode === "single" && e.touches.length === 0) {
        const cur = virtualCursorRef.current;
        if (g.dragging) {
          g.dragging = false;
          setIsTrackpadDragging(false);
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: cur.x,
            y: cur.y,
            button: "left",
            displayId: activeDisplayId,
          });
        } else if (!g.moved && !viewOnly && Date.now() - g.startTime < 280) {
          const now = Date.now();
          const point =
            touchInputMode === "direct"
              ? mapClientPoint(g.startX, g.startY)
              : { x: cur.x, y: cur.y, inside: true };

          if (point.inside) {
            virtualCursorRef.current = { x: point.x, y: point.y };
            setVirtualCursor({ x: point.x, y: point.y });
            if (now - g.lastTapTime < 320) {
              g.lastTapTime = 0;
              clientRef.current?.sendInput({
                type: "mouse_dblclick",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
            } else {
              g.lastTapTime = now;
              clientRef.current?.sendInput({
                type: "mouse_down",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
              clientRef.current?.sendInput({
                type: "mouse_up",
                x: point.x,
                y: point.y,
                button: "left",
                displayId: activeDisplayId,
              });
            }
            triggerHaptic("light");
          }
        }
        g.mode = "none";
      } else if (g.mode === "pinch" && e.touches.length === 0) {
        if (!g.twoFingerMoved && !viewOnly && Date.now() - g.twoFingerStartTime < 280) {
          const cur = virtualCursorRef.current;
          clientRef.current?.sendInput({
            type: "mouse_down",
            x: cur.x,
            y: cur.y,
            button: "right",
            displayId: activeDisplayId,
          });
          clientRef.current?.sendInput({
            type: "mouse_up",
            x: cur.x,
            y: cur.y,
            button: "right",
            displayId: activeDisplayId,
          });
          triggerHaptic("medium");
        }
        g.mode = "none";
      }
    },
    [activeDisplayId, clearLongPressTimer, connectionState, mapClientPoint, touchInputMode, viewOnly],
  );

  // Touch bar controls & latched modifier combos
  const toggleModifierLatch = useCallback((mod: keyof LatchedModifiers) => {
    triggerHaptic("light");
    setLatchedModifiers((prev) => ({ ...prev, [mod]: !prev[mod] }));
  }, []);

  const sendVirtualMouseClick = useCallback(
    (button: RemoteDesktopMouseButton) => {
      if (viewOnly || !clientRef.current) return;
      triggerHaptic("light");
      const cur = virtualCursorRef.current;
      clientRef.current.sendInput({
        type: "mouse_down",
        x: cur.x,
        y: cur.y,
        button,
        displayId: activeDisplayId,
      });
      clientRef.current.sendInput({
        type: "mouse_up",
        x: cur.x,
        y: cur.y,
        button,
        displayId: activeDisplayId,
      });
    },
    [activeDisplayId, viewOnly],
  );

  const sendTouchKey = useCallback(
    (keyToken: string, codeOverride?: string) => {
      if (viewOnly || !clientRef.current) return;
      triggerHaptic("light");
      const mods: string[] = [];
      if (latchedModifiers.ctrl) mods.push("Control");
      if (latchedModifiers.meta) mods.push("Meta");
      if (latchedModifiers.alt) mods.push("Alt");

      if (mods.length > 0) {
        const normalizedKey = keyToken.length === 1 ? keyToken.toLowerCase() : keyToken;
        clientRef.current.sendShortcut([...mods, normalizedKey]);
        setLatchedModifiers(EMPTY_LATCH);
        return;
      }

      const code = codeOverride || (keyToken.length === 1 ? `Key${keyToken.toUpperCase()}` : keyToken);
      clientRef.current.sendInput({ type: "key_down", code, key: keyToken });
      clientRef.current.sendInput({ type: "key_up", code, key: keyToken });
    },
    [latchedModifiers, viewOnly],
  );

  const handleImeSubmit = useCallback(() => {
    const trimmed = imeText;
    if (!trimmed || viewOnly || !clientRef.current) return;
    if (hasAnyLatch && trimmed.length === 1) {
      sendTouchKey(trimmed);
    } else {
      clientRef.current.sendText(trimmed);
    }
    setImeText("");
  }, [hasAnyLatch, imeText, sendTouchKey, viewOnly]);

  const handleImeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (imeComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (imeText.length > 0) {
          handleImeSubmit();
        } else {
          sendTouchKey("Enter", "Enter");
        }
      } else if (e.key === "Backspace" && imeText.length === 0) {
        e.preventDefault();
        sendTouchKey("Backspace", "Backspace");
      } else if (e.key === "Escape") {
        e.preventDefault();
        setImeOpen(false);
      }
    },
    [handleImeSubmit, imeComposing, imeText.length, sendTouchKey],
  );

  const handleToggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (rootRef.current && typeof rootRef.current.requestFullscreen === "function") {
        await rootRef.current.requestFullscreen();
      }
    } catch {
      // Fullscreen API unavailable in this WebView
    }
  }, []);

  const handlePushClipboard = useCallback(async () => {
    setActivePopover(null);
    if (!clientRef.current) return;
    try {
      const ok = await clientRef.current.syncClipboardToHost();
      showToast(ok ? "info" : "warn", ok ? copy.clipboardPushed : copy.clipboardPushFailed);
    } catch {
      showToast("warn", copy.clipboardPushFailed);
    }
  }, [copy.clipboardPushFailed, copy.clipboardPushed, showToast]);

  const handlePullClipboard = useCallback(() => {
    if (!clientRef.current) return;
    clientRef.current.pullClipboardFromHost();
  }, []);

  const handleCopyPulledLocally = useCallback(async () => {
    if (!pulledClipboard || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(pulledClipboard);
      showToast("info", copy.clipboardPulled);
    } catch {
      // Clipboard write blocked
    }
  }, [copy.clipboardPulled, pulledClipboard, showToast]);

  const shortcutsList = useMemo(
    () => (hostIsMac ? MAC_SHORTCUTS : WIN_SHORTCUTS),
    [hostIsMac],
  );

  const connectionRouteLabel =
    telemetry.connectionType === "p2p"
      ? copy.p2pDirect
      : telemetry.connectionType === "turn"
        ? copy.turnRelay
        : copy.routePending;

  const statusDotColor =
    connectionState === "connected"
      ? "var(--aurora-success)"
      : connectionState === "reconnecting" || connectionState === "connecting"
        ? "var(--aurora-warn)"
        : "var(--aurora-danger)";

  const activeDisplay = displays.find((d) => d.id === activeDisplayId) ?? displays[0];
  const terminalFallbackHref = `/ask?device=${encodeURIComponent(deviceId)}`;

  const showGuidanceScreen =
    connectionState === "idle" || connectionState === "disconnected" || connectionState === "failed";

  return (
    <div
      ref={rootRef}
      data-testid="remote-desktop-viewer"
      className="relative w-full h-[100dvh] overflow-hidden select-none flex flex-col"
      style={{
        backgroundColor: "#0B0D10",
        color: "#F5F5F7",
      }}
    >
      {/* Top hover trigger strip to reveal collapsed floating toolbar */}
      {connectionState === "connected" && toolbarCollapsed && (
        <div
          className="fixed top-0 left-0 right-0 h-7 z-20"
          onMouseEnter={() => {
            setToolbarCollapsed(false);
            setToolbarHovered(true);
          }}
        />
      )}

      {/* Floating Glass Top Toolbar */}
      {connectionState === "connected" || connectionState === "connecting" || connectionState === "reconnecting" ? (
        <div
          className="fixed left-0 right-0 z-30 flex justify-center pointer-events-none px-2"
          style={{
            top: "calc(8px + env(safe-area-inset-top, 0px))",
            paddingLeft: "max(8px, env(safe-area-inset-left, 0px))",
            paddingRight: "max(8px, env(safe-area-inset-right, 0px))",
          }}
        >
          {toolbarCollapsed && connectionState === "connected" ? (
            <button
              type="button"
              data-testid="rd-toolbar-pill"
              aria-label={copy.expandToolbar}
              onClick={() => setToolbarCollapsed(false)}
              onMouseEnter={() => {
                setToolbarCollapsed(false);
                setToolbarHovered(true);
              }}
              className="pointer-events-auto inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium transition-transform active:scale-95 cursor-pointer"
              style={{
                backgroundColor: "rgba(22, 24, 29, 0.84)",
                backdropFilter: "blur(20px) saturate(160%)",
                WebkitBackdropFilter: "blur(20px) saturate(160%)",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                color: "#F5F5F7",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.38)",
              }}
            >
              <span
                aria-hidden="true"
                className="inline-block w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: statusDotColor }}
              />
              <span className="truncate max-w-[110px]">{displayName}</span>
              <span className="opacity-50">|</span>
              <span>{connectionRouteLabel}</span>
              {telemetry.rttMs !== null && <span>{telemetry.rttMs}ms</span>}
              {telemetry.fps !== null && <span>{telemetry.fps}fps</span>}
              <Icon name="chevron_down" size={13} />
            </button>
          ) : (
            <div
              data-testid="rd-toolbar-expanded"
              onMouseEnter={() => setToolbarHovered(true)}
              onMouseLeave={() => setToolbarHovered(false)}
              className="pointer-events-auto w-full max-w-[1040px] rounded-2xl px-2.5 py-1.5 flex items-center gap-1.5 sm:gap-2 overflow-x-auto"
              style={{
                backgroundColor: "rgba(22, 24, 29, 0.86)",
                backdropFilter: "blur(24px) saturate(170%)",
                WebkitBackdropFilter: "blur(24px) saturate(170%)",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                color: "#F5F5F7",
                boxShadow: "0 12px 36px rgba(0, 0, 0, 0.44)",
              }}
            >
              {/* Back link */}
              <Link
                href="/devices"
                aria-label={copy.backToDevices}
                onClick={() => {
                  void disconnectSession(true);
                }}
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg shrink-0 transition-colors hover:bg-white/10"
                style={{ color: "#E5E5EA" }}
              >
                <Icon name="arrow_left" size={16} />
              </Link>

              {/* Device identity + live telemetry pill */}
              <div className="flex items-center gap-2 min-w-0 shrink-0 pr-1">
                <span className="text-[13px] font-semibold truncate max-w-[110px] sm:max-w-[170px]" style={{ color: "#F5F5F7" }}>
                  {displayName}
                </span>
                <div
                  data-testid="rd-telemetry-badge"
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium shrink-0"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.08)",
                    border: "1px solid rgba(255, 255, 255, 0.10)",
                    color: "#E5E5EA",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: statusDotColor }}
                  />
                  <span>{connectionRouteLabel}</span>
                  <span className="opacity-45">·</span>
                  <span>{telemetry.rttMs !== null ? `${telemetry.rttMs}ms` : "--ms"}</span>
                  <span className="hidden xs:inline opacity-45">·</span>
                  <span className="hidden xs:inline">{telemetry.fps !== null ? `${telemetry.fps}fps` : "--fps"}</span>
                  {telemetry.codec && (
                    <>
                      <span className="hidden sm:inline opacity-45">·</span>
                      <span className="hidden sm:inline">{telemetry.codec}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex-1 min-w-[4px]" />

              {/* Multi-display selector (only shown when > 1 display) */}
              {displays.length > 1 && (
                <ToolbarButton
                  icon="devices"
                  label={activeDisplay?.label || `${copy.displayLabel} 1`}
                  active={activePopover === "display"}
                  ariaLabel={copy.displayLabel}
                  onClick={() => setActivePopover((p) => (p === "display" ? null : "display"))}
                />
              )}

              {/* Quality selector */}
              <ToolbarButton
                icon="sliders"
                label={formatQualityLabel(quality, copy)}
                active={activePopover === "quality"}
                ariaLabel={copy.qualityMenuAria}
                onClick={() => setActivePopover((p) => (p === "quality" ? null : "quality"))}
              />

              {/* Control vs View-Only toggle */}
              <ToolbarButton
                icon={viewOnly ? "eye" : "unlock"}
                label={viewOnly ? copy.modeViewOnly : copy.modeControl}
                active={viewOnly}
                ariaLabel={viewOnly ? copy.modeViewOnly : copy.modeControl}
                onClick={() => {
                  const next = !viewOnly;
                  setViewOnly(next);
                  clientRef.current?.setViewOnly(next);
                }}
              />

              {/* Fit vs 1:1 toggle */}
              <ToolbarButton
                icon={fitMode === "contain" ? "minimize" : "zoom_in"}
                label={fitMode === "contain" ? copy.fitContain : copy.fitActual}
                active={fitMode === "actual"}
                ariaLabel={fitMode === "contain" ? copy.fitContain : copy.fitActual}
                onClick={() => {
                  setFitMode((m) => (m === "contain" ? "actual" : "contain"));
                  updateZoomPan(1, { x: 0, y: 0 });
                }}
              />

              {/* Audio toggle */}
              <ToolbarButton
                icon={audioEnabled ? "volume" : "volume_off"}
                active={audioEnabled}
                ariaLabel={audioEnabled ? copy.audioOff : copy.audioOn}
                onClick={() => {
                  const next = !audioEnabled;
                  setAudioEnabled(next);
                  clientRef.current?.setAudio(next);
                }}
              />

              {/* Clipboard menu */}
              <ToolbarButton
                icon="copy"
                active={activePopover === "clipboard"}
                ariaLabel={copy.clipboard}
                onClick={() => setActivePopover((p) => (p === "clipboard" ? null : "clipboard"))}
              />

              {/* Shortcuts & Wake menu */}
              <ToolbarButton
                icon="command"
                active={activePopover === "shortcuts"}
                ariaLabel={copy.shortcuts}
                onClick={() => setActivePopover((p) => (p === "shortcuts" ? null : "shortcuts"))}
              />

              {/* Touch control bar toggle (auto on mobile, previewable on desktop) */}
              <ToolbarButton
                icon="smartphone"
                active={touchBarEnabled}
                ariaLabel={copy.touchBarToggle}
                onClick={() => {
                  setTouchBarEnabled((v) => !v);
                  setTouchBarCollapsed(false);
                }}
              />

              {/* Fullscreen toggle */}
              <ToolbarButton
                icon={isFullscreen ? "minimize" : "maximize"}
                active={isFullscreen}
                ariaLabel={isFullscreen ? copy.fullscreenExit : copy.fullscreenEnter}
                onClick={() => {
                  void handleToggleFullscreen();
                }}
              />

              {/* Disconnect */}
              <button
                type="button"
                data-testid="rd-disconnect-btn"
                onClick={() => {
                  void disconnectSession(true);
                }}
                className="aurora-btn aurora-btn-sm aurora-btn-danger shrink-0"
              >
                <Icon name="close" size={13} />
                <span>{copy.disconnect}</span>
              </button>
            </div>
          )}
        </div>
      ) : null}

      {/* Toolbar Popover Panels (rendered safely inside viewport bounds for 320px+ mobile & desktop) */}
      {activePopover && connectionState === "connected" && (
        <div
          className="fixed left-2 right-2 z-40 flex justify-center pointer-events-none"
          style={{ top: "calc(60px + env(safe-area-inset-top, 0px))" }}
        >
          <div
            data-testid={`rd-popover-${activePopover}`}
            className="pointer-events-auto w-full max-w-[340px] rounded-2xl p-3 flex flex-col gap-1.5"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.96)",
              backdropFilter: "blur(24px) saturate(170%)",
              WebkitBackdropFilter: "blur(24px) saturate(170%)",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              color: "#F5F5F7",
              boxShadow: "0 16px 40px rgba(0, 0, 0, 0.55)",
            }}
          >
            {activePopover === "display" && (
              <>
                <div className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1" style={{ color: "#A1A1AA" }}>
                  {copy.displayLabel}
                </div>
                {displays.map((d) => {
                  const selected = d.id === activeDisplayId;
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => {
                        setActiveDisplayId(d.id);
                        clientRef.current?.switchDisplay(d.id);
                        setActivePopover(null);
                      }}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-left text-[12.5px] cursor-pointer transition-colors"
                      style={{
                        backgroundColor: selected ? "var(--aurora-accent-soft)" : "transparent",
                        color: selected ? "var(--aurora-accent)" : "#F5F5F7",
                        border: selected ? "1px solid var(--aurora-accent-border)" : "1px solid transparent",
                      }}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <Icon name="devices" size={14} />
                        <span className="truncate font-medium">{d.label}</span>
                        {d.primary && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded-full"
                            style={{ backgroundColor: "rgba(255,255,255,0.10)", color: "#D4D4D8" }}
                          >
                            {copy.primaryBadge}
                          </span>
                        )}
                      </span>
                      <span className="text-[11px] shrink-0 font-mono" style={{ color: "#A1A1AA" }}>
                        {d.width}x{d.height}
                      </span>
                    </button>
                  );
                })}
              </>
            )}

            {activePopover === "quality" && (
              <>
                <div className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1" style={{ color: "#A1A1AA" }}>
                  {copy.qualityMenuAria}
                </div>
                {(["auto", "smooth", "hd", "ultra"] as RemoteDesktopQuality[]).map((q) => {
                  const selected = q === quality;
                  return (
                    <button
                      key={q}
                      type="button"
                      onClick={() => {
                        setQuality(q);
                        clientRef.current?.setQuality(q);
                        setActivePopover(null);
                      }}
                      className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-left text-[12.5px] cursor-pointer transition-colors"
                      style={{
                        backgroundColor: selected ? "var(--aurora-accent-soft)" : "transparent",
                        color: selected ? "var(--aurora-accent)" : "#F5F5F7",
                        border: selected ? "1px solid var(--aurora-accent-border)" : "1px solid transparent",
                      }}
                    >
                      <span className="font-medium">{formatQualityLabel(q, copy)}</span>
                      {selected && <Icon name="check" size={14} />}
                    </button>
                  );
                })}
              </>
            )}

            {activePopover === "clipboard" && (
              <>
                <div className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1" style={{ color: "#A1A1AA" }}>
                  {copy.clipboard}
                </div>
                <button
                  type="button"
                  disabled={viewOnly}
                  onClick={() => {
                    void handlePushClipboard();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-[12.5px] hover:bg-white/10 disabled:opacity-40 cursor-pointer"
                  style={{ color: "#F5F5F7" }}
                >
                  <Icon name="upload" size={14} />
                  <span>{copy.pushClipboard}</span>
                </button>
                <button
                  type="button"
                  onClick={handlePullClipboard}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-[12.5px] hover:bg-white/10 cursor-pointer"
                  style={{ color: "#F5F5F7" }}
                >
                  <Icon name="download" size={14} />
                  <span>{copy.pullClipboard}</span>
                </button>
                {pulledClipboard && (
                  <div
                    className="mt-1 p-2.5 rounded-xl flex flex-col gap-2"
                    style={{ backgroundColor: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.10)" }}
                  >
                    <div className="text-[11.5px] font-mono break-all max-h-24 overflow-y-auto" style={{ color: "#E5E5EA" }}>
                      {pulledClipboard}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void handleCopyPulledLocally();
                      }}
                      className="self-end inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer"
                      style={{
                        backgroundColor: "var(--aurora-accent-soft)",
                        color: "var(--aurora-accent)",
                        border: "1px solid var(--aurora-accent-border)",
                      }}
                    >
                      <Icon name="copy" size={12} />
                      <span>{copy.copyPulled}</span>
                    </button>
                  </div>
                )}
              </>
            )}

            {activePopover === "shortcuts" && (
              <>
                <div className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1" style={{ color: "#A1A1AA" }}>
                  {copy.shortcuts}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {shortcutsList.map((sc) => (
                    <button
                      key={sc.id}
                      type="button"
                      disabled={viewOnly}
                      onClick={() => {
                        clientRef.current?.sendShortcut(sc.keys);
                        setActivePopover(null);
                      }}
                      className="px-2.5 py-2 rounded-xl text-[12px] font-mono font-medium text-center hover:bg-white/15 disabled:opacity-40 cursor-pointer"
                      style={{
                        backgroundColor: "rgba(255,255,255,0.07)",
                        border: "1px solid rgba(255,255,255,0.10)",
                        color: "#F5F5F7",
                      }}
                    >
                      {sc.label}
                    </button>
                  ))}
                </div>
                <div className="h-px my-1" style={{ backgroundColor: "rgba(255,255,255,0.10)" }} />
                <button
                  type="button"
                  onClick={() => {
                    clientRef.current?.wakeDisplay();
                    showToast("info", copy.wakeSent);
                    setActivePopover(null);
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-[12.5px] hover:bg-white/10 cursor-pointer"
                  style={{ color: "#F5F5F7" }}
                >
                  <Icon name="sun" size={14} />
                  <span>{copy.wakeDisplay}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Subtle status badges (view-only / dragging / zoom reset / toast) */}
      <div
        className="fixed right-3 z-30 flex flex-col items-end gap-2 pointer-events-none"
        style={{
          bottom:
            touchBarEnabled && connectionState === "connected"
              ? "calc(86px + env(safe-area-inset-bottom, 0px))"
              : "calc(16px + env(safe-area-inset-bottom, 0px))",
        }}
      >
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto rounded-full px-3.5 py-1.5 text-[12px] font-medium flex items-center gap-2"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.92)",
              border: `1px solid ${
                toast.level === "error"
                  ? "var(--aurora-danger)"
                  : toast.level === "warn"
                    ? "var(--aurora-warn)"
                    : "rgba(255,255,255,0.16)"
              }`,
              color: "#F5F5F7",
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.42)",
            }}
          >
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor:
                  toast.level === "error"
                    ? "var(--aurora-danger)"
                    : toast.level === "warn"
                      ? "var(--aurora-warn)"
                      : "var(--aurora-success)",
              }}
            />
            <span>{toast.text}</span>
          </div>
        )}

        {isTrackpadDragging && connectionState === "connected" && (
          <div
            className="rounded-full px-3 py-1 text-[11.5px] font-medium"
            style={{
              backgroundColor: "var(--aurora-accent-soft)",
              border: "1px solid var(--aurora-accent-border)",
              color: "var(--aurora-accent)",
            }}
          >
            {copy.draggingBadge}
          </div>
        )}

        {zoomScale > 1.05 && connectionState === "connected" && (
          <button
            type="button"
            onClick={() => updateZoomPan(1, { x: 0, y: 0 })}
            className="pointer-events-auto rounded-full px-3 py-1 text-[11.5px] font-medium flex items-center gap-1.5 cursor-pointer"
            style={{
              backgroundColor: "rgba(24, 27, 33, 0.90)",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              color: "#F5F5F7",
            }}
          >
            <Icon name="zoom_out" size={12} />
            <span>{zoomScale.toFixed(1)}x</span>
            <span className="opacity-50">·</span>
            <span>{copy.resetZoom}</span>
          </button>
        )}
      </div>

      {/* Main Video Stage */}
      <div
        ref={stageRef}
        tabIndex={0}
        data-testid="rd-video-stage"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onDoubleClick={handleStageDoubleClick}
        onTouchStart={handleStageTouchStart}
        onTouchMove={handleStageTouchMove}
        onTouchEnd={handleStageTouchEnd}
        onTouchCancel={handleStageTouchEnd}
        className={`relative flex-1 w-full h-full flex items-center justify-center outline-none ${
          fitMode === "actual" ? "overflow-auto" : "overflow-hidden"
        }`}
        style={{
          touchAction: "none",
          cursor: viewOnly ? "default" : touchBarEnabled && touchInputMode === "trackpad" ? "none" : "crosshair",
        }}
      >
        <div
          className={
            fitMode === "actual"
              ? "relative flex items-center justify-center"
              : "relative w-full h-full flex items-center justify-center"
          }
          style={{
            transform:
              zoomScale > 1.01 || panOffset.x !== 0 || panOffset.y !== 0
                ? `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomScale})`
                : undefined,
            transformOrigin: "center center",
          }}
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={!audioEnabled}
            data-testid="rd-video"
            className={
              fitMode === "contain"
                ? "w-full h-full object-contain block"
                : "max-w-none block"
            }
            style={{
              display: connectionState === "connected" || connectionState === "reconnecting" ? "block" : "none",
              backgroundColor: "#000000",
            }}
          />

          {/* Virtual trackpad cursor indicator */}
          {connectionState === "connected" && touchBarEnabled && touchInputMode === "trackpad" && !viewOnly && (
            <div
              aria-hidden="true"
              data-testid="rd-virtual-cursor"
              className="pointer-events-none absolute z-20"
              style={{
                left: `${(virtualCursor.x * 100).toFixed(2)}%`,
                top: `${(virtualCursor.y * 100).toFixed(2)}%`,
                transform: "translate(-50%, -50%)",
              }}
            >
              <div
                className="w-4 h-4 rounded-full flex items-center justify-center"
                style={{
                  border: `2px solid ${isTrackpadDragging ? "var(--aurora-accent)" : "#FFFFFF"}`,
                  backgroundColor: isTrackpadDragging ? "var(--aurora-accent-soft)" : "rgba(0, 0, 0, 0.35)",
                  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.65), 0 2px 8px rgba(0, 0, 0, 0.5)",
                }}
              >
                <span className="w-1 h-1 rounded-full" style={{ backgroundColor: "#FFFFFF" }} />
              </div>
            </div>
          )}
        </div>

        {/* Connecting / Reconnecting overlay */}
        {(connectionState === "connecting" || connectionState === "reconnecting") && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(11, 13, 16, 0.72)" }}>
            <Glass
              padding={24}
              radius={20}
              className="w-full max-w-[360px] text-center"
              style={{
                backgroundColor: "rgba(24, 27, 33, 0.92)",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                color: "#F5F5F7",
              }}
            >
              <div
                className="w-10 h-10 rounded-full mx-auto mb-3.5 border-2 animate-spin"
                style={{
                  borderColor: "rgba(255, 255, 255, 0.16)",
                  borderTopColor: "var(--aurora-accent)",
                }}
              />
              <div className="text-[15px] font-semibold mb-1">{displayName}</div>
              <div className="text-[12.5px]" style={{ color: "#A1A1AA" }}>
                {connectionState === "connecting" ? copy.connecting : copy.reconnecting}
              </div>
            </Glass>
          </div>
        )}

        {/* Pre-connect / Permission Guidance / Offline / Error Card */}
        {showGuidanceScreen && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center p-4 overflow-y-auto"
            style={{
              paddingTop: "calc(16px + env(safe-area-inset-top, 0px))",
              paddingBottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
              backgroundColor: "var(--aurora-bg-grouped)",
              color: "var(--aurora-fg1)",
            }}
          >
            <Glass padding={24} radius={22} className="w-full max-w-[480px]">
              {/* Card Header */}
              <div className="flex items-center justify-between gap-3 mb-5">
                <div className="flex items-center gap-3 min-w-0">
                  <PlatformGlyph name={displayName} size={42} />
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium" style={{ color: "var(--aurora-fg4)" }}>
                      {copy.remoteDesktop}
                    </div>
                    <h1 className="text-[16px] font-semibold truncate m-0" style={{ color: "var(--aurora-fg1)" }}>
                      {displayName}
                    </h1>
                  </div>
                </div>
                <Link
                  href="/devices"
                  className="aurora-btn aurora-btn-sm aurora-btn-ghost shrink-0"
                  style={{ textDecoration: "none" }}
                >
                  <Icon name="arrow_left" size={13} />
                  <span>{copy.backToDevices}</span>
                </Link>
              </div>

              {statusLoading ? (
                <div data-testid="rd-status-loading" className="py-6 text-center">
                  <div
                    className="w-8 h-8 rounded-full mx-auto mb-3 border-2 animate-spin"
                    style={{
                      borderColor: "var(--aurora-border-strong)",
                      borderTopColor: "var(--aurora-accent)",
                    }}
                  />
                  <div className="text-[14px] font-medium mb-1" style={{ color: "var(--aurora-fg1)" }}>
                    {copy.checkingDevice}
                  </div>
                  <div className="text-[12.5px]" style={{ color: "var(--aurora-fg3)" }}>
                    {copy.checkingSubtitle}
                  </div>
                </div>
              ) : statusError ? (
                <GuidanceBlock
                  tone="danger"
                  icon="alert_circle"
                  title={copy.statusLoadError}
                  description={statusError}
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.retryCheck}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : deviceStatus && !deviceStatus.online ? (
                <GuidanceBlock
                  tone="warn"
                  icon="alert"
                  title={copy.offlineTitle}
                  description={deviceStatus.reason || copy.offlineDesc}
                  testId="rd-guide-offline"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.retryCheck}
                    </Btn>
                    <Link
                      href="/devices"
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="arrow_left" size={13} />
                      <span>{copy.backToDevices}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : deviceStatus && !deviceStatus.supported ? (
                <GuidanceBlock
                  tone="warn"
                  icon="info"
                  title={copy.unsupportedTitle}
                  description={deviceStatus.reason || copy.unsupportedDesc}
                  testId="rd-guide-unsupported"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                    <Link
                      href="/devices"
                      className="aurora-btn aurora-btn-sm aurora-btn-glass"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="arrow_left" size={13} />
                      <span>{copy.backToDevices}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : missingScreenRecording ? (
                <GuidanceBlock
                  tone="warn"
                  icon="lock"
                  title={copy.macScreenTitle}
                  description={copy.macScreenDesc}
                  steps={copy.macScreenSteps}
                  testId="rd-guide-mac-screen"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.recheckPermissions}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="video"
                      onClick={() => {
                        void startConnection(false);
                      }}
                    >
                      {copy.tryConnectAnyway}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : missingAccessibility ? (
                <GuidanceBlock
                  tone="warn"
                  icon="lock"
                  title={copy.macAccessTitle}
                  description={copy.macAccessDesc}
                  steps={copy.macAccessSteps}
                  testId="rd-guide-mac-accessibility"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="eye"
                      onClick={() => {
                        void startConnection(true);
                      }}
                    >
                      {copy.continueViewOnly}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="refresh"
                      onClick={() => {
                        setStatusLoading(true);
                        setStatusRefreshTick((n) => n + 1);
                      }}
                    >
                      {copy.recheckPermissions}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              ) : (
                <GuidanceBlock
                  tone={connectionState === "failed" ? "danger" : "accent"}
                  icon={connectionState === "failed" ? "alert_circle" : "devices"}
                  title={
                    connectionState === "failed"
                      ? copy.connectionFailed
                      : connectionState === "disconnected"
                        ? copy.disconnected
                        : copy.remoteDesktop
                  }
                  description={
                    connectionDetail ||
                    (effectivePermissions?.uacNotice ?? copy.checkingSubtitle)
                  }
                  testId="rd-guide-ready"
                >
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Btn
                      size="sm"
                      variant="primary"
                      icon="play"
                      onClick={() => {
                        void startConnection(false);
                      }}
                    >
                      {connectionState === "idle" ? copy.startConnect : copy.reconnect}
                    </Btn>
                    <Btn
                      size="sm"
                      variant="glass"
                      icon="eye"
                      onClick={() => {
                        void startConnection(true);
                      }}
                    >
                      {copy.continueViewOnly}
                    </Btn>
                    <Link
                      href={terminalFallbackHref}
                      className="aurora-btn aurora-btn-sm aurora-btn-ghost"
                      style={{ textDecoration: "none" }}
                    >
                      <Icon name="terminal" size={13} />
                      <span>{copy.openRemoteTerminal}</span>
                    </Link>
                  </div>
                </GuidanceBlock>
              )}
            </Glass>
          </div>
        )}
      </div>

      {/* Collapsible Bottom Touch Shortcut Bar (Mobile / Tablet / Desktop Preview) */}
      {connectionState === "connected" && touchBarEnabled && (
        <div
          data-testid="rd-touch-bar"
          className="fixed left-0 right-0 bottom-0 z-30 flex flex-col items-center pointer-events-none"
          style={{
            paddingLeft: "max(6px, env(safe-area-inset-left, 0px))",
            paddingRight: "max(6px, env(safe-area-inset-right, 0px))",
            paddingBottom: "max(8px, env(safe-area-inset-bottom, 0px))",
          }}
        >
          {/* Collapse / Expand handle */}
          <button
            type="button"
            aria-label={touchBarCollapsed ? copy.expandTouchBar : copy.collapseTouchBar}
            onClick={() => setTouchBarCollapsed((v) => !v)}
            className="pointer-events-auto mb-1 inline-flex items-center gap-1 rounded-full px-3 py-0.5 text-[11px] font-medium cursor-pointer"
            style={{
              backgroundColor: "rgba(22, 24, 29, 0.84)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              color: "#D4D4D8",
            }}
          >
            <Icon name={touchBarCollapsed ? "chevron_up" : "chevron_down"} size={12} />
            {touchBarCollapsed && <span>{copy.touchKeyboard}</span>}
          </button>

          {!touchBarCollapsed && (
            <div
              className="pointer-events-auto w-full max-w-[780px] rounded-2xl p-2 flex flex-col gap-1.5"
              style={{
                backgroundColor: "rgba(20, 22, 27, 0.92)",
                backdropFilter: "blur(22px) saturate(160%)",
                WebkitBackdropFilter: "blur(22px) saturate(160%)",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                boxShadow: "0 -6px 28px rgba(0, 0, 0, 0.45)",
              }}
            >
              {/* Native IME Chinese / UTF-8 Input Strip */}
              {imeOpen && (
                <div className="flex flex-col gap-1 pb-1 border-b" style={{ borderColor: "rgba(255,255,255,0.10)" }}>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={imeInputRef}
                      type="text"
                      value={imeText}
                      data-testid="rd-ime-input"
                      placeholder={copy.imePlaceholder}
                      onChange={(e) => setImeText(e.target.value)}
                      onCompositionStart={() => setImeComposing(true)}
                      onCompositionEnd={() => setImeComposing(false)}
                      onKeyDown={handleImeKeyDown}
                      autoComplete="off"
                      autoCorrect="off"
                      className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-[14px] outline-none"
                      style={{
                        backgroundColor: "rgba(255, 255, 255, 0.08)",
                        border: "1px solid rgba(255, 255, 255, 0.16)",
                        color: "#F5F5F7",
                      }}
                    />
                    <button
                      type="button"
                      data-testid="rd-ime-send-btn"
                      onClick={handleImeSubmit}
                      className="aurora-btn aurora-btn-sm shrink-0"
                    >
                      <Icon name="send" size={12} />
                      <span>{copy.imeSend}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={copy.collapseTouchBar}
                      onClick={() => setImeOpen(false)}
                      className="inline-flex items-center justify-center w-8 h-8 rounded-lg shrink-0 cursor-pointer"
                      style={{ backgroundColor: "rgba(255,255,255,0.08)", color: "#E5E5EA" }}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                  <div className="text-[10.5px] px-1" style={{ color: "#A1A1AA" }}>
                    {copy.imeHint}
                  </div>
                </div>
              )}

              {/* Quick combo letter keys shown whenever Ctrl / Cmd / Alt is latched */}
              {hasAnyLatch && (
                <div
                  data-testid="rd-combo-strip"
                  className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b"
                  style={{ borderColor: "rgba(255,255,255,0.10)" }}
                >
                  <span className="text-[10.5px] shrink-0 px-1" style={{ color: "var(--aurora-accent)" }}>
                    {copy.comboHint}
                  </span>
                  {QUICK_COMBO_LETTERS.map((letter) => (
                    <TouchKeyButton
                      key={letter}
                      label={letter}
                      testId={`rd-combo-key-${letter}`}
                      onClick={() => sendTouchKey(letter)}
                    />
                  ))}
                </div>
              )}

              {/* Main Touch Shortcut Keys Row */}
              <div className="flex items-center gap-1.5 overflow-x-auto py-0.5">
                <TouchKeyButton
                  icon="edit"
                  label={copy.touchKeyboard}
                  active={imeOpen}
                  testId="rd-touch-keyboard-btn"
                  onClick={() => {
                    setImeOpen((v) => {
                      const next = !v;
                      if (next) {
                        setTimeout(() => imeInputRef.current?.focus(), 20);
                      }
                      return next;
                    });
                  }}
                />
                <TouchKeyButton
                  label={touchInputMode === "trackpad" ? copy.touchTrackpad : copy.touchDirect}
                  active={touchInputMode === "direct"}
                  testId="rd-touch-mode-btn"
                  onClick={() => setTouchInputMode((m) => (m === "trackpad" ? "direct" : "trackpad"))}
                />
                <TouchKeyButton
                  label={copy.leftClick}
                  disabled={viewOnly}
                  onClick={() => sendVirtualMouseClick("left")}
                />
                <TouchKeyButton
                  label={copy.rightClick}
                  disabled={viewOnly}
                  onClick={() => sendVirtualMouseClick("right")}
                />
                <TouchKeyButton
                  label="Esc"
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Escape", "Escape")}
                />
                <TouchKeyButton
                  label="Tab"
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Tab", "Tab")}
                />
                <TouchKeyButton
                  label="Ctrl"
                  active={latchedModifiers.ctrl}
                  disabled={viewOnly}
                  testId="rd-mod-ctrl"
                  onClick={() => toggleModifierLatch("ctrl")}
                />
                <TouchKeyButton
                  label={hostIsMac ? "Cmd" : "Win"}
                  active={latchedModifiers.meta}
                  disabled={viewOnly}
                  testId="rd-mod-meta"
                  onClick={() => toggleModifierLatch("meta")}
                />
                <TouchKeyButton
                  label="Alt"
                  active={latchedModifiers.alt}
                  disabled={viewOnly}
                  testId="rd-mod-alt"
                  onClick={() => toggleModifierLatch("alt")}
                />
                <TouchKeyButton
                  icon="arrow_up"
                  ariaLabel={copy.arrowUp}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowUp", "ArrowUp")}
                />
                <TouchKeyButton
                  icon="arrow_down"
                  ariaLabel={copy.arrowDown}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowDown", "ArrowDown")}
                />
                <TouchKeyButton
                  icon="arrow_left"
                  ariaLabel={copy.arrowLeft}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowLeft", "ArrowLeft")}
                />
                <TouchKeyButton
                  icon="arrow_right"
                  ariaLabel={copy.arrowRight}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("ArrowRight", "ArrowRight")}
                />
                <TouchKeyButton
                  label={copy.keyCopy}
                  disabled={viewOnly}
                  testId="rd-touch-copy-btn"
                  onClick={() => clientRef.current?.sendShortcut([hostIsMac ? "Meta" : "Control", "c"])}
                />
                <TouchKeyButton
                  label={copy.keyPaste}
                  disabled={viewOnly}
                  testId="rd-touch-paste-btn"
                  onClick={() => clientRef.current?.sendShortcut([hostIsMac ? "Meta" : "Control", "v"])}
                />
                <TouchKeyButton
                  label={copy.keyEnter}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Enter", "Enter")}
                />
                <TouchKeyButton
                  label={copy.keyBackspace}
                  disabled={viewOnly}
                  onClick={() => sendTouchKey("Backspace", "Backspace")}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  icon,
  label,
  active,
  ariaLabel,
  onClick,
}: {
  icon: IconName;
  label?: string;
  active?: boolean;
  ariaLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-pressed={active}
      onClick={onClick}
      className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[12px] font-medium shrink-0 transition-colors cursor-pointer"
      style={{
        backgroundColor: active ? "var(--aurora-accent-soft)" : "rgba(255, 255, 255, 0.06)",
        color: active ? "var(--aurora-accent)" : "#E5E5EA",
        border: active ? "1px solid var(--aurora-accent-border)" : "1px solid rgba(255, 255, 255, 0.08)",
      }}
    >
      <Icon name={icon} size={13.5} />
      {label && <span className="hidden md:inline whitespace-nowrap">{label}</span>}
    </button>
  );
}

function TouchKeyButton({
  icon,
  label,
  active,
  disabled,
  ariaLabel,
  testId,
  onClick,
}: {
  icon?: IconName;
  label?: string;
  active?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={ariaLabel || label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex items-center justify-center gap-1 min-h-[34px] min-w-[36px] px-2.5 rounded-xl text-[12px] font-medium shrink-0 transition-colors active:scale-95 disabled:opacity-40 cursor-pointer"
      style={{
        backgroundColor: active ? "var(--aurora-accent-soft)" : "rgba(255, 255, 255, 0.08)",
        color: active ? "var(--aurora-accent)" : "#F5F5F7",
        border: active ? "1px solid var(--aurora-accent-border)" : "1px solid rgba(255, 255, 255, 0.12)",
      }}
    >
      {icon && <Icon name={icon} size={13.5} />}
      {label && <span className="whitespace-nowrap">{label}</span>}
    </button>
  );
}

function GuidanceBlock({
  tone,
  icon,
  title,
  description,
  steps,
  testId,
  children,
}: {
  tone: "accent" | "warn" | "danger";
  icon: IconName;
  title: string;
  description: string;
  steps?: string[];
  testId?: string;
  children: React.ReactNode;
}) {
  const toneColors =
    tone === "danger"
      ? { bg: "var(--aurora-danger-soft)", fg: "var(--aurora-danger)" }
      : tone === "warn"
        ? { bg: "var(--aurora-warn-soft)", fg: "var(--aurora-warn)" }
        : { bg: "var(--aurora-accent-soft)", fg: "var(--aurora-accent)" };

  return (
    <div data-testid={testId}>
      <div className="flex items-start gap-3">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          style={{ backgroundColor: toneColors.bg, color: toneColors.fg }}
        >
          <Icon name={icon} size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold m-0 mb-1" style={{ color: "var(--aurora-fg1)" }}>
            {title}
          </h2>
          <p className="text-[13px] leading-relaxed m-0" style={{ color: "var(--aurora-fg3)" }}>
            {description}
          </p>
        </div>
      </div>

      {steps && steps.length > 0 && (
        <ol
          className="mt-4 mb-0 pl-5 flex flex-col gap-1.5 text-[12.5px] leading-relaxed"
          style={{
            color: "var(--aurora-fg2)",
            backgroundColor: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            borderRadius: 14,
            padding: "12px 14px 12px 30px",
          }}
        >
          {steps.map((step, idx) => (
            <li key={idx}>{step}</li>
          ))}
        </ol>
      )}

      {children}
    </div>
  );
}

export default RemoteDesktopViewer;
