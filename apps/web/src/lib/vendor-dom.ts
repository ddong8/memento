// Browser APIs that only exist with a vendor prefix (Safari/iOS, old Firefox/Edge) or aren't in TypeScript's DOM
// types yet. The media viewers feature-test them before use; these types let them do it without `any`.

export type VendorDocument = Document & {
  webkitFullscreenElement?: Element | null;
  mozFullScreenElement?: Element | null;
  msFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  mozCancelFullScreen?: () => Promise<void> | void;
  msExitFullscreen?: () => Promise<void> | void;
};

export type VendorElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
  mozRequestFullScreen?: () => Promise<void> | void;
  msRequestFullscreen?: () => Promise<void> | void;
};

/** iOS Safari plays video full screen only through these. */
export type VendorVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

/** lock/unlock are in the spec but missing from TypeScript's ScreenOrientation, and absent on iOS. */
export type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: string) => Promise<void>;
  unlock?: () => void;
};

export type VendorWindow = Window & { webkitAudioContext?: typeof AudioContext };
