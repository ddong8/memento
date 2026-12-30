import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { NATIVE_SHELL_CSS, VIEWPORT_META_CONTENT } from "../src/lib/injected-client-helpers";
import { MEMENTO_WEBVIEW_STATIC_PROPS } from "../src/lib/webview-bridge";

// On Android, react-native-webview passes props to the native (C++) props parser unconverted, so a
// string given to a prop the native spec types as a number or an array crashes the app as soon as the
// web view mounts (v1.0.107 and earlier: dataDetectorTypes="none" → SIGSEGV right after sign-in).
const require = createRequire(import.meta.url);
const specPath = join(dirname(require.resolve("react-native-webview/package.json")), "src/RNCWebViewNativeComponent.ts");
const spec = readFileSync(specPath, "utf8");

function nonStringProps(): string[] {
  const names = new Set<string>();
  const re = /^ {2}(\w+)\?: (?:WithDefault<\s*)?(Double|Float|Int32|ReadonlyArray)\b/gm;
  for (const m of spec.matchAll(re)) names.add(m[1]);
  return [...names];
}

describe("web view props", () => {
  it("the native spec still has number and array props to check", () => {
    expect(nonStringProps()).toEqual(expect.arrayContaining(["dataDetectorTypes", "decelerationRate", "textZoom"]));
  });

  it("runtime MEMENTO_WEBVIEW_STATIC_PROPS passes real array/number/boolean types (never strings) for all native non-string props", () => {
    const specNonString = new Set(nonStringProps());
    const bad: string[] = [];
    for (const [key, value] of Object.entries(MEMENTO_WEBVIEW_STATIC_PROPS)) {
      if (specNonString.has(key) && typeof value === "string") {
        bad.push(key);
      }
    }
    expect(bad).toEqual([]);
    expect(Array.isArray(MEMENTO_WEBVIEW_STATIC_PROPS.dataDetectorTypes)).toBe(true);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.dataDetectorTypes).toEqual(["none"]);
    expect(typeof MEMENTO_WEBVIEW_STATIC_PROPS.decelerationRate).toBe("number");
    expect(typeof MEMENTO_WEBVIEW_STATIC_PROPS.textZoom).toBe("number");
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.startInLoadingState).toBe(true);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.mediaPlaybackRequiresUserAction).toBe(false);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.mediaCapturePermissionGrantType).toBe("prompt");
  });

  it("injected mobile CSS avoids optimizeLegibility and wildcard overflow-scrolling and locks native shell viewport against accidental WKWebView zoom", () => {
    expect(NATIVE_SHELL_CSS).not.toContain("optimizeLegibility");
    expect(NATIVE_SHELL_CSS).not.toContain("-webkit-overflow-scrolling");
    expect(NATIVE_SHELL_CSS).toContain("overflow-x: clip !important");
    expect(NATIVE_SHELL_CSS).not.toContain("scale: 0.975 !important");
    expect(NATIVE_SHELL_CSS).not.toMatch(/transform:\s*scale\(/);
    expect(NATIVE_SHELL_CSS).not.toContain("white-space: pre-wrap");
    expect(NATIVE_SHELL_CSS).toContain("max-width: 100vw !important");
    expect(NATIVE_SHELL_CSS).toContain("touch-action: pan-x pan-y");
    expect(VIEWPORT_META_CONTENT).toContain("user-scalable=no");
    expect(VIEWPORT_META_CONTENT).toContain("maximum-scale=1.0");
    expect(VIEWPORT_META_CONTENT).toContain("width=device-width");
    expect(VIEWPORT_META_CONTENT).toContain("viewport-fit=cover");
    // Mobile .ask-footer-extras inputs stay >=16px so iOS WKWebView never triggers focus auto-zoom
    expect(NATIVE_SHELL_CSS).toMatch(/\.ask-footer-extras select,\s*\.ask-footer-extras input\s*\{\s*font-size:\s*16px;/);
  });

  it("registers withDisableWebViewZoom Expo config plugin and idempotently injects native iOS WKWebView anti-zoom guard", () => {
    const appJson = JSON.parse(readFileSync(join(import.meta.dirname, "../app.json"), "utf8"));
    expect(appJson.expo.plugins).toContain("./plugins/withDisableWebViewZoom.js");

    const plugin = require("../plugins/withDisableWebViewZoom.js");
    const sampleAppDelegate = [
      "import React",
      "import UIKit",
      "@main",
      "class AppDelegate: ExpoAppDelegate {",
      "  public override func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {",
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      "  }",
      "}",
    ].join("\n");

    const once = plugin.modifyAppDelegate(sampleAppDelegate);
    expect(once).toContain("import WebKit");
    expect(once).toContain("MementoWebViewZoomGuard.shared.install()");
    expect(once).toContain("ignoresViewportScaleLimits = false");
    expect(once).toContain("pinchGestureRecognizer?.isEnabled = false");
    expect(once).toContain("sv.maximumZoomScale = 1.0");
    expect(once).toContain("sv.setZoomScale(1.0, animated: false)");
    // Idempotent across repeated prebuild runs
    expect(plugin.modifyAppDelegate(once)).toBe(once);
  });
});
