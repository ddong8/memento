// What the page hangs on window for the native shells (React Native WebView on phones, Electron on desktop) and
// for its own parts to reach each other, plus the speech API browsers still ship prefixed. Typed here so callers
// don't need `window as any` or `window as unknown as ...`.

interface MementoSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: { readonly transcript: string };
}

interface MementoSpeechRecognitionEvent {
  readonly resultIndex: number;
  readonly results: { readonly length: number; [index: number]: MementoSpeechRecognitionResult };
}

interface MementoSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onresult: ((event: MementoSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  onstart?: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface Window {
  mementoDesktop?: import("@/lib/desktop").MementoDesktop;
  ReactNativeWebView?: { postMessage(message: string): void };
  __memento_client_push?: (path: string) => void;
  __memento_open_chat?: (id: string, options?: { force?: boolean }) => void;
  __memento_navigate?: (url: string) => void;
  __memento_haptic?: (style: string) => void;
  __memento_stop_task?: (convId?: string) => void;
  SpeechRecognition?: new () => MementoSpeechRecognition;
  webkitSpeechRecognition?: new () => MementoSpeechRecognition;
}
