import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => {
  const files = new Map<string, string>();
  const fileTextSpy = vi.fn(async (path: string) => files.get(path) ?? "");
  return {
    files,
    fileTextSpy,
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: <T,>(obj: Record<string, T>) => obj.ios ?? obj.default },
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Linking: { getInitialURL: vi.fn(async () => null), addEventListener: vi.fn(() => ({ remove: vi.fn() })), openURL: vi.fn(async () => {}) },
  Settings: { set: vi.fn() },
  useColorScheme: () => "light",
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK: "AFTER_FIRST_UNLOCK",
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));

vi.mock("expo-file-system", () => {
  class MockDirectory {
    readonly path: string;
    constructor(...parts: Array<string | { path: string }>) {
      this.path = parts.map((p) => (typeof p === "string" ? p : p.path)).join("/");
    }
    get exists(): boolean {
      const prefix = `${this.path}/`;
      for (const k of mockState.files.keys()) {
        if (k.startsWith(prefix)) return true;
      }
      return false;
    }
    create(): void {}
    delete(): void {
      const prefix = `${this.path}/`;
      for (const k of [...mockState.files.keys()]) {
        if (k.startsWith(prefix)) mockState.files.delete(k);
      }
    }
  }
  class MockFile {
    readonly path: string;
    constructor(...parts: Array<string | { path: string }>) {
      this.path = parts.map((p) => (typeof p === "string" ? p : p.path)).join("/");
    }
    get exists(): boolean {
      return mockState.files.has(this.path);
    }
    write(content: string): void {
      mockState.files.set(this.path, content);
    }
    async text(): Promise<string> {
      return mockState.fileTextSpy(this.path);
    }
    delete(): void {
      mockState.files.delete(this.path);
    }
  }
  return {
    Paths: { document: { path: "/mock-doc" } },
    Directory: MockDirectory,
    File: MockFile,
  };
});

vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationReceivedListener: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  getPermissionsAsync: vi.fn(async () => ({ status: "denied" })),
  requestPermissionsAsync: vi.fn(async () => ({ status: "denied" })),
  AndroidImportance: { MAX: 5 },
}));

import { buildWebViewAuthBootstrapScript, buildWebViewAuthSyncScript } from "../src/lib/injected-client-helpers";
import {
  clearLocalSnapshots,
  getCachedPersistedThemeSnapshot,
  loadPersistedThemeSnapshot,
  resetPersistedThemeSnapshotCacheForTests,
  savePersistedThemeSnapshot,
  SNAPSHOT_THEME_KEY,
} from "../src/lib/session";
import { SNAPSHOT_DIR_NAME, snapshotFileName } from "../src/lib/session-helpers";
import type { PersistedThemeSnapshot } from "../src/lib/webview-bridge";

describe("round 9 mobile cold-start SSE, inject dedup, theme singleton, and iOS keyboard optimizations", () => {
  beforeEach(() => {
    mockState.files.clear();
    mockState.fileTextSpy.mockClear();
    resetPersistedThemeSnapshotCacheForTests();
  });

  it("buildWebViewAuthSyncScript without dispatchApiBaseChanged never fires memento_api_base_changed when value matches seeded state, and fires on real diff", () => {
    const origin = "https://mem.ihasy.com";
    const loc = { origin, pathname: "/ask" };
    const store = new Map<string, string>();
    const dispatched: Array<{ type: string; detail: unknown }> = [];

    const runScript = (script: string) => {
      const localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      };
      class FakeCustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      }
      const win = {
        location: loc,
        dispatchEvent: (ev: { type: string; detail: unknown }) => {
          dispatched.push({ type: ev.type, detail: ev.detail });
          return true;
        },
      };
      new Function("window", "localStorage", "CustomEvent", script)(win, localStorage, FakeCustomEvent);
    };

    // 1) Cold-start bootstrap seeds cloud mode (customApiBase: null)
    runScript(buildWebViewAuthBootstrapScript({ origin, token: "tok-1", customApiBase: null, tokenUpdatedAt: 1000 }));
    expect(store.has("memento_custom_server")).toBe(false);

    // 2) Syncing identical customApiBase (null -> null) WITHOUT dispatchApiBaseChanged dispatches ZERO events (protects initial SSE & caches)
    runScript(buildWebViewAuthSyncScript({ origin, customApiBase: null, syncCustomApiBase: true, updatedAt: 1001 }));
    expect(dispatched).toEqual([]);

    // 3) Switching to a relay customApiBase (null -> relayUrl) dispatches memento_api_base_changed exactly once
    const relayUrl = "https://mem.ihasy.com/api/relay/t/r9";
    runScript(buildWebViewAuthSyncScript({ origin, customApiBase: relayUrl, syncCustomApiBase: true, updatedAt: 1002 }));
    expect(dispatched).toEqual([{ type: "memento_api_base_changed", detail: relayUrl }]);

    // 4) Re-syncing the same relayUrl dispatches ZERO duplicate events
    runScript(buildWebViewAuthSyncScript({ origin, customApiBase: relayUrl, syncCustomApiBase: true, updatedAt: 1003 }));
    expect(dispatched).toHaveLength(1);
  });

  it("loadPersistedThemeSnapshot shares a module-level singleton Promise across concurrent/repeated callers and updates cache on save/clear", async () => {
    const sample: PersistedThemeSnapshot = {
      bg: "#1C1C1E",
      pageBg: "#161618",
      surface: "#242426",
      accent: "#70BCFF",
      dark: true,
      glass: true,
    };
    const themePath = `/mock-doc/${SNAPSHOT_DIR_NAME}/${snapshotFileName(SNAPSHOT_THEME_KEY)}`;
    mockState.files.set(themePath, JSON.stringify(sample));

    // Concurrent calls from _layout.tsx, SessionProvider, and index.tsx return the exact same Promise and hit disk ONCE
    const p1 = loadPersistedThemeSnapshot();
    const p2 = loadPersistedThemeSnapshot();
    const p3 = loadPersistedThemeSnapshot();
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(sample);
    expect(r2).toEqual(sample);
    expect(r3).toEqual(sample);
    expect(mockState.fileTextSpy).toHaveBeenCalledTimes(1);
    expect(getCachedPersistedThemeSnapshot()).toEqual(sample);

    // Subsequent call resolves from the cached singleton with ZERO extra disk reads
    expect(await loadPersistedThemeSnapshot()).toEqual(sample);
    expect(mockState.fileTextSpy).toHaveBeenCalledTimes(1);

    // savePersistedThemeSnapshot updates the singleton cache immediately without re-reading disk
    const light: PersistedThemeSnapshot = { bg: "#FFFFFF", pageBg: "#F5F5F7", dark: false, glass: false };
    await savePersistedThemeSnapshot(light);
    expect(getCachedPersistedThemeSnapshot()).toEqual(light);
    expect(await loadPersistedThemeSnapshot()).toEqual(light);
    expect(mockState.fileTextSpy).toHaveBeenCalledTimes(1);

    // clearLocalSnapshots clears the cached singleton immediately
    await clearLocalSnapshots();
    expect(getCachedPersistedThemeSnapshot()).toBeNull();
    expect(await loadPersistedThemeSnapshot()).toBeNull();
    expect(mockState.fileTextSpy).toHaveBeenCalledTimes(1);
  });

  it("wires mobile cold-start deduplication, static expo-file-system import, parallel theme preload, and single-shot iOS keyboard height", () => {
    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    const layoutSrc = readFileSync(join(__dirname, "../src/app/_layout.tsx"), "utf8");
    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");

    // 1) Never forces unconditional dispatchApiBaseChanged on cold start; tracks refs to skip redundant injectJavaScript
    expect(indexSrc).not.toContain("dispatchApiBaseChanged: true");
    expect(indexSrc).toContain("prevCustomApiBaseRef");
    expect(indexSrc).toContain("lastInjectedAuthRef");
    expect(indexSrc).toContain("lastInjectedTabBarKeyRef");

    // 2) Static import of expo-file-system (no dynamic await import) and early parallel preload in _layout.tsx & SessionProvider
    expect(sessionSrc).toContain('import * as FileSystem from "expo-file-system"');
    expect(sessionSrc).not.toContain('await import("expo-file-system")');
    expect(layoutSrc).toContain("void loadPersistedThemeSnapshot();");
    expect(sessionSrc).toContain("void loadPersistedThemeSnapshot();");

    // 3) No per-frame JS Animated.timing(useNativeDriver: false) on iOS keyboard avoidance
    expect(indexSrc).not.toContain("keyboardHeightAnim");
    expect(indexSrc).not.toContain("useNativeDriver: false");
    expect(indexSrc).toContain("iosKeyboardHeight");
  });
});
