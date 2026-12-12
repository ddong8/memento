const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withDangerousMod,
  createRunOncePlugin,
} = require("@expo/config-plugins");

const PKG_NAME = "memento-android-security-and-queries-plugin";
const PKG_VERSION = "1.0.0";

/**
 * Android Network Security Configuration:
 * - Enforces HTTPS for all public domains (replaces blanket android:usesCleartextTraffic="true").
 * - Permits cleartext HTTP strictly for local loopback, Android emulator host, and mDNS `.local` LAN hosts.
 *   Note: Android's XmlConfigSource does not natively support CIDR blocks (10.0.0.0/8, 172.16.0.0/12,
 *   192.168.0.0/16) in <domain>; numeric RFC1918 LAN targets automatically fall back to Tailscale Serve
 *   or the stateless HTTPS blind relay on Android release builds.
 */
const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
    <domain includeSubdomains="true">local</domain>
  </domain-config>
</network-security-config>
`;

/**
 * Apply Android security & `<queries>` rules directly onto an AndroidManifest JSON object.
 * Exported for unit testing.
 */
function applyAndroidSecurityAndQueries(androidManifest) {
  const manifest = androidManifest.manifest || (androidManifest.manifest = {});
  const applications = manifest.application;
  if (Array.isArray(applications) && applications.length > 0) {
    const app = applications[0];
    app.$ = app.$ || {};
    app.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    delete app.$["android:usesCleartextTraffic"];
  }

  if (!Array.isArray(manifest.queries) || manifest.queries.length === 0) {
    manifest.queries = [{ intent: [] }];
  }
  const queriesBlock = manifest.queries[0];
  if (!Array.isArray(queriesBlock.intent)) {
    queriesBlock.intent = [];
  }

  const hasWeixinQuery = queriesBlock.intent.some((intent) => {
    const dataList = Array.isArray(intent?.data) ? intent.data : [];
    return dataList.some((d) => d?.$?.["android:scheme"] === "weixin");
  });

  if (!hasWeixinQuery) {
    queriesBlock.intent.push({
      action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
      data: [{ $: { "android:scheme": "weixin" } }],
    });
  }

  return androidManifest;
}

function withAndroidSecurityAndQueries(config) {
  config = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml"
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, "network_security_config.xml"),
        NETWORK_SECURITY_CONFIG_XML,
        "utf8"
      );
      return modConfig;
    },
  ]);

  config = withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidSecurityAndQueries(modConfig.modResults);
    return modConfig;
  });

  return config;
}

const plugin = createRunOncePlugin(withAndroidSecurityAndQueries, PKG_NAME, PKG_VERSION);
plugin.applyAndroidSecurityAndQueries = applyAndroidSecurityAndQueries;
plugin.NETWORK_SECURITY_CONFIG_XML = NETWORK_SECURITY_CONFIG_XML;

module.exports = plugin;
