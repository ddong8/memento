const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-android-file-share-plugin";
const PKG_VERSION = "1.0.0";

const SHARE_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <cache-path name="share_cache" path="share_cache/" />
</paths>
`;

const FILE_SHARE_MODULE_KT = `package com.ihasy.memento

import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File

class MementoFileShareModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "MementoFileShare"

  @ReactMethod
  fun shareFile(
    rawPath: String,
    mimeType: String,
    title: String,
    preferWeChat: Boolean,
    promise: Promise
  ) {
    try {
      val cleanPath = if (rawPath.startsWith("file://")) {
        android.net.Uri.parse(rawPath).path ?: rawPath.removePrefix("file://")
      } else {
        rawPath
      }
      val file = File(cleanPath)
      if (!file.exists() || !file.isFile) {
        promise.reject("ENOENT", "待分享的文件不存在")
        return
      }

      val authority = "\${reactContext.packageName}.memento.fileprovider"
      val contentUri = FileProvider.getUriForFile(reactContext, authority, file)
      val safeMime = mimeType.ifBlank { "*/*" }
      val safeTitle = title.ifBlank { file.name }

      val baseIntent = Intent(Intent.ACTION_SEND).apply {
        type = safeMime
        putExtra(Intent.EXTRA_STREAM, contentUri)
        clipData = ClipData.newRawUri(safeTitle, contentUri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }

      val hostActivity = reactContext.currentActivity

      if (preferWeChat) {
        try {
          val wechatPkg = "com.tencent.mm"
          reactContext.grantUriPermission(
            wechatPkg,
            contentUri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION
          )
          val wechatIntent = Intent(baseIntent).apply {
            component = ComponentName(wechatPkg, "com.tencent.mm.ui.tools.ShareImgUI")
            if (hostActivity == null) {
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
          }
          if (hostActivity != null) {
            hostActivity.startActivity(wechatIntent)
          } else {
            reactContext.startActivity(wechatIntent)
          }
          promise.resolve("wechat")
          return
        } catch (_: Exception) {
          // WeChat not installed or activity rejected MIME/component -> fall through to Android Sharesheet
        }
      }

      val chooser = Intent.createChooser(baseIntent, safeTitle).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (hostActivity == null) {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      }
      if (hostActivity != null) {
        hostActivity.startActivity(chooser)
      } else {
        reactContext.startActivity(chooser)
      }
      promise.resolve("chooser")
    } catch (err: Exception) {
      promise.reject("SHARE_FAILED", err.message ?: "文件分享失败", err)
    }
  }
}
`;

const FILE_SHARE_PACKAGE_KT = `package com.ihasy.memento

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class MementoFileSharePackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(MementoFileShareModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`;

function applyAndroidFileShareManifest(androidManifest) {
  const manifest = androidManifest.manifest || (androidManifest.manifest = {});
  const applications = manifest.application;
  if (Array.isArray(applications) && applications.length > 0) {
    const app = applications[0];
    if (!Array.isArray(app.provider)) app.provider = [];
    const authority = "${applicationId}.memento.fileprovider";
    const alreadyExists = app.provider.some((p) => p?.$?.["android:authorities"] === authority);
    if (!alreadyExists) {
      app.provider.push({
        $: {
          "android:name": "androidx.core.content.FileProvider",
          "android:authorities": authority,
          "android:exported": "false",
          "android:grantUriPermissions": "true",
        },
        "meta-data": [
          {
            $: {
              "android:name": "android.support.FILE_PROVIDER_PATHS",
              "android:resource": "@xml/memento_share_paths",
            },
          },
        ],
      });
    }
  }

  if (!Array.isArray(manifest.queries) || manifest.queries.length === 0) {
    manifest.queries = [{}];
  }
  const queriesBlock = manifest.queries[0];
  if (!Array.isArray(queriesBlock.package)) {
    queriesBlock.package = [];
  }
  const hasWeChatPkg = queriesBlock.package.some((p) => p?.$?.["android:name"] === "com.tencent.mm");
  if (!hasWeChatPkg) {
    queriesBlock.package.push({
      $: { "android:name": "com.tencent.mm" },
    });
  }

  return androidManifest;
}

function patchMainApplicationKotlin(contents) {
  if (contents.includes("MementoFileSharePackage()")) return contents;
  const marker = "// add(MyReactNativePackage())";
  if (contents.includes(marker)) {
    return contents.replace(marker, `${marker}\n          add(MementoFileSharePackage())`);
  }
  const applyAnchor = "PackageList(this).packages.apply {";
  if (contents.includes(applyAnchor)) {
    return contents.replace(applyAnchor, `${applyAnchor}\n          add(MementoFileSharePackage())`);
  }
  return contents;
}

function withAndroidFileShare(config) {
  config = withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidFileShareManifest(modConfig.modResults);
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
      const xmlDir = path.join(root, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "memento_share_paths.xml"), SHARE_PATHS_XML, "utf8");

      const pkgDir = path.join(root, "app", "src", "main", "java", "com", "ihasy", "memento");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "MementoFileShareModule.kt"), FILE_SHARE_MODULE_KT, "utf8");
      fs.writeFileSync(path.join(pkgDir, "MementoFileSharePackage.kt"), FILE_SHARE_PACKAGE_KT, "utf8");
      return modConfig;
    },
  ]);

  return config;
}

const plugin = createRunOncePlugin(withAndroidFileShare, PKG_NAME, PKG_VERSION);
plugin.applyAndroidFileShareManifest = applyAndroidFileShareManifest;
plugin.patchMainApplicationKotlin = patchMainApplicationKotlin;
plugin.SHARE_PATHS_XML = SHARE_PATHS_XML;

module.exports = plugin;
