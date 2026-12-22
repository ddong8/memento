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
});
