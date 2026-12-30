const fs = require("fs");
const path = require("path");
const {
  withInfoPlist,
  withAppDelegate,
  withDangerousMod,
  withMainApplication,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-remote-desktop-orientation-plugin";
const PKG_VERSION = "1.0.0";

const REQUIRED_IOS_ORIENTATIONS = [
  "UIInterfaceOrientationPortrait",
  "UIInterfaceOrientationLandscapeLeft",
  "UIInterfaceOrientationLandscapeRight",
];

const REQUIRED_IPAD_ORIENTATIONS = [
  "UIInterfaceOrientationPortrait",
  "UIInterfaceOrientationPortraitUpsideDown",
  "UIInterfaceOrientationLandscapeLeft",
  "UIInterfaceOrientationLandscapeRight",
];

/**
 * Native iOS orientation controller injected into AppDelegate.swift.
 * Keeps iPhone locked to portrait by default, while allowing Remote Desktop
 * sessions to dynamically switch to landscape or sensor auto-rotation via
 * UserDefaults ("memento_orientation_mode") without needing native third-party pods.
 * On iPad (userInterfaceIdiom == .pad), supports all 4 orientations (.all) by default
 * across every screen and only narrows to .landscape when explicitly requested.
 */
const ORIENTATION_CONTROLLER_SWIFT = `@objc public final class MementoOrientationController: NSObject {
  @objc public static let shared = MementoOrientationController()
  private static let defaultsKey = "memento_orientation_mode"

  private let lock = NSLock()
  private var installed = false
  private var currentMode: String = "portrait"

  private static func normalize(_ raw: String?) -> String {
    switch (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "landscape":
      return "landscape"
    case "auto":
      return "auto"
    default:
      return "portrait"
    }
  }

  private static func maskForMode(_ mode: String) -> UIInterfaceOrientationMask {
    if UIDevice.current.userInterfaceIdiom == .pad {
      switch mode {
      case "landscape":
        return .landscape
      case "portrait", "auto":
        return .all
      default:
        return .all
      }
    }
    switch mode {
    case "landscape":
      return .landscape
    case "auto":
      return .allButUpsideDown
    default:
      return .portrait
    }
  }

  @objc public var supportedMask: UIInterfaceOrientationMask {
    lock.lock()
    let mode = currentMode
    lock.unlock()
    return Self.maskForMode(mode)
  }

  @objc public func install() {
    lock.lock()
    if installed {
      lock.unlock()
      return
    }
    installed = true
    currentMode = "portrait"
    lock.unlock()

    // Always launch cleanly in default mode ("portrait" on iPhone, .all on iPad)
    // so a prior force-kill in landscape never sticks.
    UserDefaults.standard.set("portrait", forKey: Self.defaultsKey)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onDefaultsChanged),
      name: UserDefaults.didChangeNotification,
      object: nil
    )
  }

  @objc private func onDefaultsChanged() {
    let nextMode = Self.normalize(UserDefaults.standard.string(forKey: Self.defaultsKey))
    lock.lock()
    let changed = nextMode != currentMode
    if changed {
      currentMode = nextMode
    }
    lock.unlock()
    guard changed else { return }
    applyOrientation(mode: nextMode)
  }

  private func applyOrientation(mode: String) {
    let update = {
      let mask = Self.maskForMode(mode)
      if #available(iOS 16.0, *) {
        for scene in UIApplication.shared.connectedScenes {
          guard let windowScene = scene as? UIWindowScene else { continue }
          for window in windowScene.windows {
            var vc = window.rootViewController
            while let current = vc {
              current.setNeedsUpdateOfSupportedInterfaceOrientations()
              vc = current.presentedViewController
            }
          }
          windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in }
        }
      } else {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        if mode == "landscape" {
          UIDevice.current.setValue(UIInterfaceOrientation.landscapeRight.rawValue, forKey: "orientation")
        } else if mode == "portrait" && !isPad {
          UIDevice.current.setValue(UIInterfaceOrientation.portrait.rawValue, forKey: "orientation")
        }
        UIViewController.attemptRotationToDeviceOrientation()
      }
    }
    if Thread.isMainThread {
      update()
    } else {
      DispatchQueue.main.async(execute: update)
    }
  }
}
`;

const APP_DELEGATE_ORIENTATION_METHOD_SWIFT = `  public override func application(
    _ application: UIApplication,
    supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    return MementoOrientationController.shared.supportedMask
  }`;

const ORIENTATION_MODULE_KT = `package com.ihasy.memento

import android.content.pm.ActivityInfo
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class MementoOrientationModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "MementoOrientation"

  @ReactMethod
  fun setMode(mode: String) {
    val requested = when (mode.trim().lowercase()) {
      "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
      "auto" -> ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR
      else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
    val activity = reactContext.currentActivity ?: return
    activity.runOnUiThread {
      if (!activity.isFinishing && !activity.isDestroyed) {
        activity.requestedOrientation = requested
      }
    }
  }
}
`;

const ORIENTATION_PACKAGE_KT = `package com.ihasy.memento

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class MementoOrientationPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(MementoOrientationModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`;

function mergeOrientations(current, required) {
  const existing = Array.isArray(current) ? [...current] : [];
  for (const orientation of required) {
    if (!existing.includes(orientation)) {
      existing.push(orientation);
    }
  }
  return existing;
}

function modifyInfoPlist(infoPlist) {
  infoPlist.UISupportedInterfaceOrientations = mergeOrientations(
    infoPlist.UISupportedInterfaceOrientations,
    REQUIRED_IOS_ORIENTATIONS
  );
  infoPlist["UISupportedInterfaceOrientations~ipad"] = mergeOrientations(
    infoPlist["UISupportedInterfaceOrientations~ipad"],
    REQUIRED_IPAD_ORIENTATIONS
  );
  return infoPlist;
}

function modifyAppDelegate(contents) {
  if (contents.includes("MementoOrientationController")) {
    return contents;
  }

  let newContents = contents;
  if (!newContents.includes("import UIKit")) {
    if (newContents.includes("import React")) {
      newContents = newContents.replace("import React", "import React\nimport UIKit");
    } else {
      newContents = `import UIKit\n${newContents}`;
    }
  }

  if (newContents.includes("@main\nclass AppDelegate")) {
    newContents = newContents.replace(
      "@main\nclass AppDelegate",
      `\n${ORIENTATION_CONTROLLER_SWIFT}\n@main\nclass AppDelegate`
    );
  } else if (newContents.includes("class AppDelegate")) {
    newContents = newContents.replace(
      "class AppDelegate",
      `\n${ORIENTATION_CONTROLLER_SWIFT}\nclass AppDelegate`
    );
  }

  const superDidFinish = "return super.application(application, didFinishLaunchingWithOptions: launchOptions)";
  if (!newContents.includes("MementoOrientationController.shared.install()") && newContents.includes(superDidFinish)) {
    newContents = newContents.replace(
      superDidFinish,
      `MementoOrientationController.shared.install()\n    ${superDidFinish}`
    );
  }

  if (!newContents.includes("supportedInterfaceOrientationsFor")) {
    const didFinishCloseRe =
      /(return super\.application\(application,\s*didFinishLaunchingWithOptions:\s*launchOptions\)[ \t]*\n[ \t]*\})/;
    if (didFinishCloseRe.test(newContents)) {
      newContents = newContents.replace(
        didFinishCloseRe,
        `$1\n\n${APP_DELEGATE_ORIENTATION_METHOD_SWIFT}`
      );
    } else {
      const appDelegateClassRe = /(class AppDelegate[^{]*\{)/;
      if (appDelegateClassRe.test(newContents)) {
        newContents = newContents.replace(
          appDelegateClassRe,
          `$1\n${APP_DELEGATE_ORIENTATION_METHOD_SWIFT}\n`
        );
      }
    }
  }

  return newContents;
}

function patchMainApplicationKotlin(contents) {
  if (contents.includes("MementoOrientationPackage()")) return contents;
  const marker = "// add(MyReactNativePackage())";
  if (contents.includes(marker)) {
    return contents.replace(marker, `${marker}\n          add(MementoOrientationPackage())`);
  }
  const applyAnchor = "PackageList(this).packages.apply {";
  if (contents.includes(applyAnchor)) {
    return contents.replace(applyAnchor, `${applyAnchor}\n          add(MementoOrientationPackage())`);
  }
  return contents;
}

function withRemoteDesktopOrientation(config) {
  config = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = modifyInfoPlist(modConfig.modResults);
    return modConfig;
  });

  config = withAppDelegate(config, (modConfig) => {
    modConfig.modResults.contents = modifyAppDelegate(modConfig.modResults.contents);
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    if (modConfig.modResults.language === "kt") {
      modConfig.modResults.contents = patchMainApplicationKotlin(modConfig.modResults.contents);
    }
    return modConfig;
  });

  config = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const root = modConfig.modRequest.platformProjectRoot;
      const pkgDir = path.join(root, "app", "src", "main", "java", "com", "ihasy", "memento");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "MementoOrientationModule.kt"), ORIENTATION_MODULE_KT, "utf8");
      fs.writeFileSync(path.join(pkgDir, "MementoOrientationPackage.kt"), ORIENTATION_PACKAGE_KT, "utf8");
      return modConfig;
    },
  ]);

  return config;
}

const plugin = createRunOncePlugin(withRemoteDesktopOrientation, PKG_NAME, PKG_VERSION);
plugin.modifyInfoPlist = modifyInfoPlist;
plugin.modifyAppDelegate = modifyAppDelegate;
plugin.patchMainApplicationKotlin = patchMainApplicationKotlin;
plugin.ORIENTATION_CONTROLLER_SWIFT = ORIENTATION_CONTROLLER_SWIFT;
plugin.ORIENTATION_MODULE_KT = ORIENTATION_MODULE_KT;
plugin.ORIENTATION_PACKAGE_KT = ORIENTATION_PACKAGE_KT;

module.exports = plugin;
