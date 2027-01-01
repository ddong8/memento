const {
  withAppDelegate,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-ios-urlcache-optimize-plugin";
const PKG_VERSION = "1.0.0";

const MEMORY_CAPACITY_BYTES = 32 * 1024 * 1024;
const DISK_CAPACITY_BYTES = 150 * 1024 * 1024;

const MARKER =
  "// [Memento] Persistent URLCache expansion (32MB memory / 150MB disk) for all server origins";

const SWIFT_URL_CACHE_LINE =
  "URLCache.shared = URLCache(memoryCapacity: 32 * 1024 * 1024, diskCapacity: 150 * 1024 * 1024, directory: nil)";

const OBJC_URL_CACHE_ALLOC =
  "NSURLCache *mementoSharedCache = [[NSURLCache alloc] initWithMemoryCapacity:(32 * 1024 * 1024) diskCapacity:(150 * 1024 * 1024) directoryURL:nil];";
const OBJC_URL_CACHE_SET = "[NSURLCache setSharedURLCache:mementoSharedCache];";

function isObjCAppDelegate(contents, language) {
  if (language === "objc" || language === "objcpp") return true;
  if (language === "swift") return false;
  return (
    /@implementation\s+AppDelegate\b/.test(contents) ||
    /-\s*\(BOOL\)\s*application:\s*\(UIApplication\s*\*\)/.test(contents)
  );
}

/**
 * Idempotently configures an expanded shared URLCache (32MB RAM / 150MB disk) at iOS launch
 * so WKWebView retains immutable `/_next/static/*` assets across cold starts for EVERY origin
 * (cloud, self-hosted, LAN, Tailscale) without declaring WKAppBoundDomains.
 */
function modifyAppDelegate(contents, language) {
  if (
    contents.includes(MARKER) ||
    contents.includes("URLCache.shared = URLCache(") ||
    contents.includes("[NSURLCache setSharedURLCache:")
  ) {
    return contents;
  }

  let newContents = contents;

  if (isObjCAppDelegate(newContents, language)) {
    const objcReturnRe =
      /^([ \t]*)(return \[super application:application\s+didFinishLaunchingWithOptions:launchOptions\];)/m;
    if (objcReturnRe.test(newContents)) {
      return newContents.replace(
        objcReturnRe,
        `$1${MARKER}\n$1${OBJC_URL_CACHE_ALLOC}\n$1${OBJC_URL_CACHE_SET}\n$1$2`
      );
    }

    const objcDidFinishRe =
      /(-\s*\(BOOL\)\s*application:\s*\(UIApplication\s*\*\)\s*application\s+didFinishLaunchingWithOptions:\s*\(NSDictionary\s*\*\)\s*launchOptions\s*\{[ \t]*\n)/;
    if (objcDidFinishRe.test(newContents)) {
      return newContents.replace(
        objcDidFinishRe,
        `$1  ${MARKER}\n  ${OBJC_URL_CACHE_ALLOC}\n  ${OBJC_URL_CACHE_SET}\n`
      );
    }

    return newContents;
  }

  if (
    !newContents.includes("import Foundation") &&
    !newContents.includes("import UIKit") &&
    !newContents.includes("import Expo")
  ) {
    newContents = `import Foundation\n${newContents}`;
  }

  const swiftReturnRe =
    /^([ \t]*)(return super\.application\(application,\s*didFinishLaunchingWithOptions:\s*launchOptions\))/m;
  if (swiftReturnRe.test(newContents)) {
    return newContents.replace(
      swiftReturnRe,
      `$1${MARKER}\n$1${SWIFT_URL_CACHE_LINE}\n$1$2`
    );
  }

  const swiftDidFinishRe =
    /(func application\([\s\S]*?didFinishLaunchingWithOptions[\s\S]*?\)\s*->\s*Bool\s*\{[ \t]*\n)/;
  if (swiftDidFinishRe.test(newContents)) {
    return newContents.replace(
      swiftDidFinishRe,
      `$1    ${MARKER}\n    ${SWIFT_URL_CACHE_LINE}\n`
    );
  }

  return newContents;
}

function withIosUrlCacheOptimizePlugin(config) {
  return withAppDelegate(config, (modConfig) => {
    modConfig.modResults.contents = modifyAppDelegate(
      modConfig.modResults.contents,
      modConfig.modResults.language
    );
    return modConfig;
  });
}

const plugin = createRunOncePlugin(
  withIosUrlCacheOptimizePlugin,
  PKG_NAME,
  PKG_VERSION
);
plugin.MARKER = MARKER;
plugin.MEMORY_CAPACITY_BYTES = MEMORY_CAPACITY_BYTES;
plugin.DISK_CAPACITY_BYTES = DISK_CAPACITY_BYTES;
plugin.SWIFT_URL_CACHE_LINE = SWIFT_URL_CACHE_LINE;
plugin.OBJC_URL_CACHE_ALLOC = OBJC_URL_CACHE_ALLOC;
plugin.OBJC_URL_CACHE_SET = OBJC_URL_CACHE_SET;
plugin.modifyAppDelegate = modifyAppDelegate;

module.exports = plugin;
