import { describe, expect, it } from "vitest";
import { PLATFORM_SCRIPT } from "../src/lib/platform-script";

/** Runs the head script against a fake page and returns the <html> attributes it set. */
function run(ua: string, win: Record<string, unknown> = {}, maxTouchPoints = 0): Record<string, string> {
  const attrs: Record<string, string> = {};
  const document = { documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) } };
  const navigator = { userAgent: ua, maxTouchPoints };
  new Function("document", "navigator", "window", PLATFORM_SCRIPT)(document, navigator, win);
  return attrs;
}

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36";
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36";

describe("platform markers before the first paint", () => {
  it("tells the desktop app, the mobile app and a browser apart", () => {
    expect(run(MAC, { mementoDesktop: { isDesktop: true, nativeGlass: true } })).toEqual({
      "data-client": "desktop",
      "data-os": "mac",
      "data-glass": "on",
      "data-native-glass": "1",
      "data-theme": "light",
      "data-skin": "aurora",
    });
    expect(run(WIN, { mementoDesktop: { isDesktop: true } })).toEqual({
      "data-client": "desktop",
      "data-os": "windows",
      "data-glass": "on",
      "data-native-glass": "0",
      "data-theme": "light",
      "data-skin": "aurora",
    });
    expect(run("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 MementoMobile/1.0.125")).toEqual({
      "data-client": "mobile",
      "data-os": "ios",
      "data-glass": "on",
      "data-native-glass": "0",
      "data-theme": "light",
      "data-skin": "aurora",
    });
    expect(run("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36", { ReactNativeWebView: {} })).toEqual({
      "data-client": "mobile",
      "data-os": "android",
      "data-glass": "on",
      "data-native-glass": "0",
      "data-theme": "light",
      "data-skin": "aurora",
    });
    expect(run("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36")).toEqual({
      "data-client": "web",
      "data-os": "linux",
      "data-glass": "on",
      "data-native-glass": "0",
      "data-theme": "light",
      "data-skin": "aurora",
    });
  });

  it("knows HarmonyOS and an iPad that reports itself as a Mac", () => {
    expect(run("Mozilla/5.0 (Linux; Android 12; HarmonyOS; NOH-AN00) AppleWebKit/537.36 Chrome/114 Mobile Safari/537.36")["data-os"]).toBe("harmony");
    expect(run("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15", {}, 5)["data-os"]).toBe("ios");
  });

  it("marks the floating-tab-bar shell (mobile app 1.0.156+) even when the app's own early script missed <html>", () => {
    const classesFor = (ua: string) => {
      const classes = new Set<string>();
      const document = {
        documentElement: { setAttribute: () => undefined, classList: { add: (...c: string[]) => c.forEach((x) => classes.add(x)) } },
      };
      new Function("document", "navigator", "window", PLATFORM_SCRIPT)(document, { userAgent: ua, maxTouchPoints: 0 }, {});
      return [...classes].sort();
    };
    const android = (v: string) => `Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36 MementoMobile/${v}`;
    expect(classesFor(android("1.0.159"))).toEqual(["memento-glass-tabbar", "memento-native-shell"]);
    expect(classesFor(android("1.0.156"))).toEqual(["memento-glass-tabbar", "memento-native-shell"]);
    expect(classesFor(android("1.1.0"))).toEqual(["memento-glass-tabbar", "memento-native-shell"]);
    // Older shells dock a solid tab bar below the web view: no extra bottom padding for them
    expect(classesFor(android("1.0.155"))).toEqual([]);
    expect(classesFor("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Safari/605.1.15")).toEqual([]);
  });

  it("locks SSR viewport metas in-place (without removing React-owned nodes) and removes only our early placeholder inside MementoMobile", () => {
    const runViewport = (ua: string) => {
      const attrs = new Map<string, string>();
      const metas: Array<{
        name: string;
        content: string;
        attrs: Map<string, string>;
        parentNode: unknown;
        getAttribute: (k: string) => string | null;
        setAttribute: (k: string, v: string) => void;
      }> = [];
      const head = {
        appendChild: (el: (typeof metas)[number]) => {
          el.parentNode = head;
          if (!metas.includes(el)) metas.push(el);
        },
        removeChild: (el: (typeof metas)[number]) => {
          const idx = metas.indexOf(el);
          if (idx >= 0) metas.splice(idx, 1);
          el.parentNode = null;
        },
      };
      const mkMeta = (content: string, isPlaceholder = false) => {
        const elAttrs = new Map<string, string>();
        if (isPlaceholder) elAttrs.set("data-memento-vp", "1");
        const el = {
          name: "viewport",
          content,
          attrs: elAttrs,
          parentNode: head as unknown,
          getAttribute(k: string) {
            if (k === "content") return this.content;
            return this.attrs.get(k) ?? null;
          },
          setAttribute(k: string, v: string) {
            if (k === "content") this.content = v;
            else this.attrs.set(k, v);
          },
        };
        metas.push(el);
        return el;
      };
      // Simulate AtDocumentStart placeholder + Next.js React-managed maximum-scale=5 viewport meta
      const placeholder = mkMeta("width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover", true);
      const reactMeta = mkMeta("width=device-width, initial-scale=1, maximum-scale=5, viewport-fit=cover", false);

      const observers: Array<{ cb: () => void }> = [];
      class FakeObserver {
        cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
          observers.push(this);
        }
        observe() {}
        disconnect() {}
      }
      const docListeners = new Map<string, Array<(ev: { cancelable: boolean; preventDefault: () => void }) => void>>();
      const fakeDoc = {
        head,
        documentElement: {
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          classList: { add: () => undefined },
        },
        querySelectorAll: () => [...metas],
        createElement: () => mkMeta(""),
        addEventListener: (ev: string, fn: (e: { cancelable: boolean; preventDefault: () => void }) => void) => {
          const arr = docListeners.get(ev) ?? [];
          arr.push(fn);
          docListeners.set(ev, arr);
        },
      };
      const fakeWin = { addEventListener: () => undefined };
      new Function("document", "navigator", "window", "MutationObserver", PLATFORM_SCRIPT)(
        fakeDoc,
        { userAgent: ua, maxTouchPoints: 5 },
        fakeWin,
        FakeObserver,
      );
      return { metas, placeholder, reactMeta, mkMeta, observers, attrs, docListeners };
    };

    // 1) Inside MementoMobile, early placeholder is removed while React's own meta stays in <head> and is locked in-place
    const mobile = runViewport("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 MementoMobile/1.0.269");
    expect(mobile.metas).toHaveLength(1);
    expect(mobile.metas[0]).toBe(mobile.reactMeta);
    expect(mobile.placeholder.parentNode).toBeNull();
    expect(mobile.reactMeta.content).toContain("maximum-scale=1.0");
    expect(mobile.reactMeta.content).toContain("user-scalable=no");

    // 2) If Next.js mutates or inserts another maximum-scale=5 meta, head MutationObserver locks it in-place without deleting React nodes
    const secondReactMeta = mobile.mkMeta("width=device-width, initial-scale=1, maximum-scale=5, viewport-fit=cover", false);
    mobile.observers.forEach((o) => o.cb());
    expect(secondReactMeta.parentNode).not.toBeNull();
    expect(secondReactMeta.content).toContain("maximum-scale=1.0");
    expect(secondReactMeta.content).toContain("user-scalable=no");

    // 3) gesturestart is blocked on normal pages but allowed when a fullscreen media overlay is active
    let prevented = false;
    mobile.docListeners.get("gesturestart")?.forEach((fn) => fn({ cancelable: true, preventDefault: () => (prevented = true) }));
    expect(prevented).toBe(true);
    prevented = false;
    mobile.attrs.set("data-overlay", "1");
    mobile.docListeners.get("gesturestart")?.forEach((fn) => fn({ cancelable: true, preventDefault: () => (prevented = true) }));
    expect(prevented).toBe(false);

    // 4) Regular mobile Safari keeps its original viewport untouched
    const browser = runViewport("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Safari/605.1.15");
    expect(browser.metas).toHaveLength(2);
    expect(browser.reactMeta.content).toContain("maximum-scale=5");
  });
});
