import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.226",
    isPackaged: false,
    getPath: () => tmpdir(),
  },
  BrowserWindow: class {},
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })) },
  Menu: class {
    items: unknown[] = [];
    append(item: unknown) {
      this.items.push(item);
    }
    popup() {}
  },
  MenuItem: class {},
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
  utilityProcess: { fork: vi.fn() },
}));

import {
  bindWindowActivityThrottling,
  buildMainWindowBaseOptions,
  createAppActiveDispatchGate,
  DESKTOP_APP_ACTIVE_MIN_BLUR_MS,
  syncWindowInactiveAttribute,
} from "../src/desktop-window-chrome";

function createFakeWindow(opts?: {
  destroyed?: boolean;
  wcDestroyed?: boolean;
  visible?: boolean;
  minimized?: boolean;
  focused?: boolean;
  execImpl?: (script: string) => Promise<unknown>;
}) {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let destroyed = opts?.destroyed ?? false;
  let wcDestroyed = opts?.wcDestroyed ?? false;
  let visible = opts?.visible ?? true;
  let minimized = opts?.minimized ?? false;
  let focused = opts?.focused ?? true;

  const executeJavaScript = vi.fn(opts?.execImpl ?? (async () => true));
  const webContents = Object.assign(wcEmitter, {
    isDestroyed: () => wcDestroyed,
    executeJavaScript,
  });

  const win = Object.assign(winEmitter, {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    webContents,
  });

  return {
    win: win as unknown as Electron.BrowserWindow,
    winEmitter,
    wcEmitter,
    executeJavaScript,
    setState(next: { destroyed?: boolean; wcDestroyed?: boolean; visible?: boolean; minimized?: boolean; focused?: boolean }) {
      if (next.destroyed !== undefined) destroyed = next.destroyed;
      if (next.wcDestroyed !== undefined) wcDestroyed = next.wcDestroyed;
      if (next.visible !== undefined) visible = next.visible;
      if (next.minimized !== undefined) minimized = next.minimized;
      if (next.focused !== undefined) focused = next.focused;
    },
  };
}

describe("desktop Electron backgroundThrottling & inactive animation pausing", () => {
  it("explicitly enables webPreferences.backgroundThrottling = true in buildMainWindowBaseOptions", () => {
    const opts = buildMainWindowBaseOptions({
      staticDir: join(__dirname, "..", "static"),
      baseDir: join(__dirname, "..", "dist"),
      backgroundColor: "#131620",
      dark: true,
      glassEnabled: true,
    });
    expect(opts.webPreferences?.backgroundThrottling).toBe(true);
    expect(opts.webPreferences?.contextIsolation).toBe(true);
    expect(opts.webPreferences?.sandbox).toBe(true);
    expect(opts.webPreferences?.nodeIntegration).toBe(false);
  });

  it("sets data-desktop-inactive on hide/minimize/blur and clears immediately on show/restore/focus", () => {
    const fake = createFakeWindow({ visible: true, minimized: false, focused: true });
    const unbind = bindWindowActivityThrottling(fake.win);

    for (const ev of ["hide", "minimize", "blur"] as const) {
      fake.executeJavaScript.mockClear();
      fake.winEmitter.emit(ev);
      expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
      expect(fake.executeJavaScript.mock.calls[0]?.[0]).toContain('setAttribute("data-desktop-inactive","1")');
    }

    for (const ev of ["show", "restore", "focus"] as const) {
      fake.executeJavaScript.mockClear();
      fake.winEmitter.emit(ev);
      expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
      expect(fake.executeJavaScript.mock.calls[0]?.[0]).toContain('removeAttribute("data-desktop-inactive")');
    }

    // did-finish-load syncs actual window visibility/focus state (e.g. launched --hidden into tray)
    fake.executeJavaScript.mockClear();
    fake.setState({ visible: false, focused: false });
    fake.wcEmitter.emit("did-finish-load");
    expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(fake.executeJavaScript.mock.calls[0]?.[0]).toContain('setAttribute("data-desktop-inactive","1")');

    fake.executeJavaScript.mockClear();
    fake.setState({ visible: true, minimized: false, focused: true });
    fake.wcEmitter.emit("did-finish-load");
    expect(fake.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(fake.executeJavaScript.mock.calls[0]?.[0]).toContain('removeAttribute("data-desktop-inactive")');

    // Unbinding detaches all listeners cleanly
    fake.executeJavaScript.mockClear();
    unbind();
    fake.winEmitter.emit("blur");
    fake.winEmitter.emit("focus");
    fake.wcEmitter.emit("did-finish-load");
    expect(fake.executeJavaScript).not.toHaveBeenCalled();
  });

  it("never throws or leaks unhandled rejections when window/webContents is destroyed or executeJavaScript fails", async () => {
    const destroyedWin = createFakeWindow({ destroyed: true });
    expect(() => syncWindowInactiveAttribute(destroyedWin.win, true)).not.toThrow();
    expect(destroyedWin.executeJavaScript).not.toHaveBeenCalled();

    const destroyedWc = createFakeWindow({ wcDestroyed: true });
    expect(() => syncWindowInactiveAttribute(destroyedWc.win, false)).not.toThrow();
    expect(destroyedWc.executeJavaScript).not.toHaveBeenCalled();

    const rejectingWin = createFakeWindow({
      execImpl: () => Promise.reject(new Error("Render frame was disposed")),
    });
    expect(() => syncWindowInactiveAttribute(rejectingWin.win, true)).not.toThrow();
    await Promise.resolve();

    const throwingWin = createFakeWindow({
      execImpl: () => {
        throw new Error("webContents not ready");
      },
    });
    expect(() => syncWindowInactiveAttribute(throwingWin.win, false)).not.toThrow();
  });

  it("gates desktop memento_app_active on OS sleep/unlock or long blur (>=30s), suppressing short Alt/Cmd-Tab SSE storms", () => {
    expect(DESKTOP_APP_ACTIVE_MIN_BLUR_MS).toBe(30_000);
    let now = 1_000_000;
    const gate = createAppActiveDispatchGate(DESKTOP_APP_ACTIVE_MIN_BLUR_MS, () => now);

    // 1) Initial focus without prior blur does not dispatch
    expect(gate.consumeFocusShouldDispatch()).toBe(false);

    // 2) Short Alt/Cmd-Tab switch (< 30s) suppresses memento_app_active
    gate.noteBlurred();
    now += 5_000;
    expect(gate.consumeFocusShouldDispatch()).toBe(false);

    gate.noteBlurred();
    now += DESKTOP_APP_ACTIVE_MIN_BLUR_MS - 1;
    expect(gate.consumeFocusShouldDispatch()).toBe(false);

    // 3) Long blur (>= 30s) dispatches once, and duplicate focus does not re-fire
    gate.noteBlurred();
    now += 10_000;
    // Subsequent hide/minimize while already blurred preserves the earliest blur timestamp
    gate.noteBlurred();
    now += 20_000;
    expect(gate.consumeFocusShouldDispatch()).toBe(true);
    expect(gate.consumeFocusShouldDispatch()).toBe(false);

    // 4) OS sleep resume / screen unlock dispatches immediately even after a short blur
    gate.noteBlurred();
    now += 2_000;
    gate.noteSystemWake();
    expect(gate.consumeFocusShouldDispatch()).toBe(true);
    expect(gate.consumeFocusShouldDispatch()).toBe(false);

    // 5) main.ts wires appActiveGate on blur/hide/minimize/focus and powerMonitor resume/unlock-screen
    const mainSrc = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    expect(mainSrc).toContain("createAppActiveDispatchGate()");
    expect(mainSrc).toContain("appActiveGate.noteBlurred()");
    expect(mainSrc).toContain("appActiveGate.noteSystemWake()");
    expect(mainSrc).toContain("appActiveGate.consumeFocusShouldDispatch()");
    expect(mainSrc).toContain('powerMonitor.on("unlock-screen"');
  });
});
