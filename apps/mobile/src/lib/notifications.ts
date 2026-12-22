import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Alert, Linking, Platform } from "react-native";

import { fetchWithTimeout, type FetchLike } from "./api";
import { logMobileDiagIfUnexpected } from "./diag-log";
import { createNotifyDedupe } from "./notify-dedupe";

export const IOS_NOTIFICATION_PERMISSIONS = {
  allowAlert: true,
  allowBadge: true,
  allowSound: true,
  allowDisplayInCarPlay: true,
} as const;

// Configure how notifications appear when the app is in the foreground
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

// Sliding-window deduplication across remote APNs, Expo pushes, feed polling, and bridge (60 seconds)
const notifyDedupe = createNotifyDedupe();
export const { isRecentlyNotified, markAsNotified } = notifyDedupe;

/** @internal Exposed for unit tests to clear in-memory notification dedupe history. */
export function resetNotifyDedupeForTest(): void {
  notifyDedupe.clear();
}

// Only prompt once per app session when OS notification permission is denied so users are never spammed by repeated Alerts.
let hasPromptedForNotificationPermission = false;
// Per-process caches avoiding redundant native IPC on every local notification:
// - Once permission is confirmed "granted", skip repeated getPermissionsAsync() calls;
//   if previously not granted, still re-check so enabling permissions in Settings works immediately.
// - Once Android's "default" notification channel is configured in this process, skip repeated setNotificationChannelAsync().
let cachedNotificationPermissionGranted = false;
let cachedAndroidDefaultChannelReady = false;
let androidDefaultChannelInFlight: Promise<void> | null = null;

/** @internal Exposed for unit tests to reset per-session notification permission prompt state. */
export function resetNotificationPermissionPromptForTest(): void {
  hasPromptedForNotificationPermission = false;
  cachedNotificationPermissionGranted = false;
}

/** @internal Exposed for unit tests to reset per-process notification permission and channel caches. */
export function resetNotificationCacheForTest(): void {
  cachedNotificationPermissionGranted = false;
  cachedAndroidDefaultChannelReady = false;
  androidDefaultChannelInFlight = null;
}

async function ensureNotificationPermissionGranted(): Promise<boolean> {
  if (cachedNotificationPermissionGranted) {
    return true;
  }
  const { status: existingStatus } = await Notifications.getPermissionsAsync();
  let finalStatus = existingStatus;
  if (existingStatus !== "granted") {
    const { status } = await Notifications.requestPermissionsAsync({
      ios: IOS_NOTIFICATION_PERMISSIONS,
    });
    finalStatus = status;
  }
  if (finalStatus === "granted") {
    cachedNotificationPermissionGranted = true;
    hasPromptedForNotificationPermission = false;
    return true;
  }
  return false;
}

async function ensureAndroidDefaultChannel(): Promise<void> {
  if (Platform.OS !== "android" || cachedAndroidDefaultChannelReady) {
    return;
  }
  if (!androidDefaultChannelInFlight) {
    androidDefaultChannelInFlight = Notifications.setNotificationChannelAsync("default", {
      name: "Memento 通知",
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: "#2B4C7E",
      enableVibrate: true,
      showBadge: true,
    })
      .then(() => {
        cachedAndroidDefaultChannelReady = true;
      })
      .finally(() => {
        androidDefaultChannelInFlight = null;
      });
  }
  await androidDefaultChannelInFlight;
}

// Automatically record any incoming remote (APNs / Expo) notification
// so that local foreground polling or webview bridge will NEVER double-notify the same content.
if (Platform.OS !== "web") {
  try {
    Notifications.addNotificationReceivedListener((notification) => {
      const c = notification.request.content;
      markAsNotified(c.title, c.body, notification.request.identifier);
    });

    Notifications.addNotificationResponseReceivedListener((response) => {
      const c = response.notification.request.content;
      markAsNotified(c.title, c.body, response.notification.request.identifier);
    });
  } catch (err) {
    console.warn("Failed to attach notification listeners:", err);
  }
}

/** Reject empty or legacy fabricated `client_*` placeholder strings before sending to backend. */
export function isValidPushToken(token: string | null | undefined): token is string {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (!trimmed || trimmed.startsWith("client_")) return false;
  return true;
}

/**
 * Trigger an immediate native system notification with sound and banner on device.
 * Deduplicates by `dedupeId` (when provided) or `title + body` within the sliding window.
 */
export async function triggerLocalNotification(
  title: string,
  body: string,
  data?: Record<string, unknown>,
  dedupeId?: string | null,
): Promise<void> {
  if (Platform.OS === "web") return;
  if (isRecentlyNotified(title, body, dedupeId)) {
    return;
  }
  markAsNotified(title, body, dedupeId);
  try {
    const granted = await ensureNotificationPermissionGranted();
    if (!granted) {
      if (!hasPromptedForNotificationPermission) {
        hasPromptedForNotificationPermission = true;
        Alert.alert(
          "未开启通知权限",
          "Memento 需要系统通知权限才能在手机顶部弹出提醒横幅。请前往系统设置开启「允许通知」。",
          [
            { text: "去设置", onPress: () => void Linking.openSettings() },
            { text: "知道了", style: "cancel" },
          ],
        );
      }
      return;
    }

    await ensureAndroidDefaultChannel();

    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        sound: true,
        badge: 1,
        data: data || {},
        ...(Platform.OS === "android" ? { channelId: "default" } : {}),
      },
      trigger: null,
    });
  } catch (err) {
    console.warn("Failed to trigger local notification:", err);
  }
}

/**
 * Request notification permissions and fetch the real Push Token for this device.
 * Prioritizes Expo Push Token, with automatic fallback to native APNs/FCM token.
 * Returns null if neither real push token can be obtained (never fabricates fake tokens).
 */
export async function registerForPushNotificationsAsync(): Promise<string | null> {
  if (Platform.OS === "web") return null;

  await ensureAndroidDefaultChannel();

  const granted = await ensureNotificationPermissionGranted();
  if (!granted) {
    return null;
  }

  // 1. Try Expo Push Token if EAS projectId is configured
  try {
    const projectId =
      Constants?.expoConfig?.extra?.eas?.projectId ??
      Constants?.easConfig?.projectId;
    if (projectId) {
      const tokenData = await Notifications.getExpoPushTokenAsync({ projectId });
      if (isValidPushToken(tokenData?.data)) {
        return tokenData.data.trim();
      }
    }
  } catch (err) {
    // fallback to native APNs / FCM
    logMobileDiagIfUnexpected("notifications.expo_push_token", err);
  }

  // 2. Fallback to native APNs / FCM device push token
  try {
    const deviceToken = await Notifications.getDevicePushTokenAsync();
    if (deviceToken?.data) {
      const serialized =
        typeof deviceToken.data === "string"
          ? deviceToken.data.trim()
          : JSON.stringify(deviceToken.data);
      if (isValidPushToken(serialized)) {
        return serialized;
      }
    }
  } catch (err) {
    console.warn("Native device push token error:", err);
  }

  return null;
}

/**
 * Register this device's real push token with the Memento backend.
 */
export async function syncPushTokenToServer(
  server: string,
  authToken: string,
  deviceToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  if (!isValidPushToken(deviceToken)) return false;
  try {
    const base = server.replace(/\/+$/, "");
    const res = await fetchWithTimeout(
      `${base}/api/notify/device-token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ token: deviceToken.trim(), platform: Platform.OS }),
      },
      10_000,
      fetchImpl,
    );
    return res.ok;
  } catch (err) {
    console.warn("Failed to sync push token to server:", err);
    return false;
  }
}

/**
 * Unregister this device's push token from the Memento backend upon sign-out.
 */
export async function unregisterPushTokenFromServer(
  server: string,
  authToken: string,
  deviceToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (!isValidPushToken(deviceToken)) return;
  try {
    const base = server.replace(/\/+$/, "");
    await fetchWithTimeout(
      `${base}/api/notify/device-token`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ token: deviceToken.trim(), platform: Platform.OS }),
      },
      8_000,
      fetchImpl,
    );
  } catch (err) {
    console.warn("Failed to unregister push token:", err);
  }
}
