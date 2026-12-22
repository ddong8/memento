const { withAppBuildGradle, createRunOncePlugin } = require("@expo/config-plugins");

const PKG_NAME = "memento-android-release-optimize-plugin";
const PKG_VERSION = "1.0.0";

/**
 * Switch Android release R8 configuration from `proguard-android.txt` to
 * `proguard-android-optimize.txt` so full R8 optimizations (inlining, dead-code elimination,
 * class merging) apply cleanly in both CI (`expo prebuild`) and local Gradle builds.
 * Exported for unit testing.
 */
function enableOptimizedProguard(contents) {
  return contents.replace(
    /getDefaultProguardFile\(\s*(["'])proguard-android\.txt\1\s*\)/g,
    'getDefaultProguardFile("proguard-android-optimize.txt")'
  );
}

function withAndroidReleaseOptimize(config) {
  return withAppBuildGradle(config, (modConfig) => {
    modConfig.modResults.contents = enableOptimizedProguard(modConfig.modResults.contents);
    return modConfig;
  });
}

const plugin = createRunOncePlugin(withAndroidReleaseOptimize, PKG_NAME, PKG_VERSION);
plugin.enableOptimizedProguard = enableOptimizedProguard;

module.exports = plugin;
