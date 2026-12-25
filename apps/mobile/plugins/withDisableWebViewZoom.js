const {
  withAppDelegate,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-disable-webview-zoom-plugin";
const PKG_VERSION = "1.0.0";

/**
 * Native iOS WKWebView anti-zoom guard injected into AppDelegate.swift.
 * Guarantees WKWebView never gets stuck optically zoomed in (zoomScale > 1.0) after
 * input focus, system gesture, or duplicate viewport meta overrides, while leaving
 * JS-driven fullscreen image lightbox pinch gestures completely unaffected.
 */
const ZOOM_GUARD_SWIFT = `private final class MementoWebViewZoomObserverHolder: NSObject {
  var tokens: [NSKeyValueObservation] = []
  var isEnforcing = false
}

private let mementoZoomObserverKey = UnsafeRawPointer(bitPattern: 0x4D454D5A)!

extension WKWebView {
  @objc func memento_swizzled_didMoveToWindow() {
    self.memento_swizzled_didMoveToWindow()
    if self.window != nil {
      MementoWebViewZoomGuard.shared.lock(self)
    }
  }
}

@objc public final class MementoWebViewZoomGuard: NSObject {
  @objc public static let shared = MementoWebViewZoomGuard()
  private var installed = false

  @objc public func install() {
    guard !installed else { return }
    installed = true

    if let original = class_getInstanceMethod(WKWebView.self, #selector(WKWebView.didMoveToWindow)),
       let swizzled = class_getInstanceMethod(WKWebView.self, #selector(WKWebView.memento_swizzled_didMoveToWindow)) {
      method_exchangeImplementations(original, swizzled)
    }

    let nc = NotificationCenter.default
    let names: [Notification.Name] = [
      UIResponder.keyboardWillShowNotification,
      UIResponder.keyboardDidShowNotification,
      UIResponder.keyboardWillHideNotification,
      UIResponder.keyboardDidHideNotification,
      UIApplication.didBecomeActiveNotification,
    ]
    for name in names {
      nc.addObserver(self, selector: #selector(lockAllVisibleWebViews), name: name, object: nil)
    }
  }

  @objc public func lockAllVisibleWebViews() {
    let apply = { [weak self] in
      guard let self = self else { return }
      for scene in UIApplication.shared.connectedScenes {
        guard let windowScene = scene as? UIWindowScene else { continue }
        for window in windowScene.windows {
          self.lockWebViews(in: window)
        }
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func lockWebViews(in view: UIView) {
    if let webView = view as? WKWebView {
      lock(webView)
    }
    for subview in view.subviews {
      lockWebViews(in: subview)
    }
  }

  public func lock(_ webView: WKWebView) {
    let apply = { [weak webView] in
      guard let webView = webView else { return }
      webView.configuration.ignoresViewportScaleLimits = false
      if #available(iOS 14.0, *) {
        if abs(webView.pageZoom - 1.0) > 0.001 {
          webView.pageZoom = 1.0
        }
      }

      let holder = self.ensureObserverHolder(for: webView)
      if holder.isEnforcing { return }
      holder.isEnforcing = true
      defer { holder.isEnforcing = false }

      let sv = webView.scrollView
      sv.bouncesZoom = false
      sv.pinchGestureRecognizer?.isEnabled = false
      if abs(sv.minimumZoomScale - 1.0) > 0.001 {
        sv.minimumZoomScale = 1.0
      }
      if abs(sv.maximumZoomScale - 1.0) > 0.001 {
        sv.maximumZoomScale = 1.0
      }
      if abs(sv.zoomScale - 1.0) > 0.001 {
        sv.setZoomScale(1.0, animated: false)
        if abs(sv.contentOffset.x) > 0.5 {
          sv.setContentOffset(CGPoint(x: 0, y: max(0, sv.contentOffset.y)), animated: false)
        }
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func ensureObserverHolder(for webView: WKWebView) -> MementoWebViewZoomObserverHolder {
    if let existing = objc_getAssociatedObject(webView, mementoZoomObserverKey) as? MementoWebViewZoomObserverHolder {
      return existing
    }
    let holder = MementoWebViewZoomObserverHolder()
    let sv = webView.scrollView
    let maxObs = sv.observe(\\.maximumZoomScale, options: [.new]) { [weak self, weak webView] _, change in
      guard let next = change.newValue, abs(next - 1.0) > 0.001, let webView = webView else { return }
      self?.lock(webView)
    }
    let zoomObs = sv.observe(\\.zoomScale, options: [.new]) { [weak self, weak webView] _, change in
      guard let next = change.newValue, abs(next - 1.0) > 0.001, let webView = webView else { return }
      self?.lock(webView)
    }
    holder.tokens = [maxObs, zoomObs]
    objc_setAssociatedObject(webView, mementoZoomObserverKey, holder, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    return holder
  }
}
`;

function modifyAppDelegate(contents) {
  if (contents.includes("MementoWebViewZoomGuard")) {
    return contents;
  }

  let newContents = contents;
  if (!newContents.includes("import WebKit")) {
    if (newContents.includes("import UIKit")) {
      newContents = newContents.replace(
        "import UIKit",
        "import UIKit\nimport WebKit\nimport ObjectiveC.runtime"
      );
    } else if (newContents.includes("import React")) {
      newContents = newContents.replace(
        "import React",
        "import React\nimport UIKit\nimport WebKit\nimport ObjectiveC.runtime"
      );
    }
  } else if (!newContents.includes("import ObjectiveC.runtime")) {
    newContents = newContents.replace(
      "import WebKit",
      "import WebKit\nimport ObjectiveC.runtime"
    );
  }

  if (newContents.includes("@main\nclass AppDelegate")) {
    newContents = newContents.replace(
      "@main\nclass AppDelegate",
      `\n${ZOOM_GUARD_SWIFT}\n@main\nclass AppDelegate`
    );
  } else if (newContents.includes("class AppDelegate")) {
    newContents = newContents.replace(
      "class AppDelegate",
      `\n${ZOOM_GUARD_SWIFT}\nclass AppDelegate`
    );
  }

  if (!newContents.includes("MementoWebViewZoomGuard.shared.install()")) {
    newContents = newContents.replace(
      "return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      `MementoWebViewZoomGuard.shared.install()\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)`
    );
  }

  return newContents;
}

function withDisableWebViewZoomPlugin(config) {
  return withAppDelegate(config, (config) => {
    config.modResults.contents = modifyAppDelegate(config.modResults.contents);
    return config;
  });
}

const plugin = createRunOncePlugin(withDisableWebViewZoomPlugin, PKG_NAME, PKG_VERSION);
plugin.ZOOM_GUARD_SWIFT = ZOOM_GUARD_SWIFT;
plugin.modifyAppDelegate = modifyAppDelegate;

module.exports = plugin;
