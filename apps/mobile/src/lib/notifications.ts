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

/**
 * Clear the native app icon badge count back to 0 when the app launches or returns to foreground.
 * Swallows platform errors safely via diagnostic logging so callers are never disrupted.
 */
export async function clearAppBadgeAsync(): Promise<void> {
  if (Platform.OS === "web") return;
  if (typeof Notifications.setBadgeCountAsync !== "function") return;
  try {
    await Notifications.setBadgeCountAsync(0);
  } catch (err) {
    logMobileDiagIfUnexpected("notifications.clear_badge", err);
  }
}

/**
 * Re-query OS notification permission status and keep per-process caches synchronized in both directions:
 * - Newly granted (e.g. enabled in system Settings): updates cache to `true` and resets the one-shot prompt flag.
 * - Revoked in system Settings: resets cached `true` back to `false` so future checks stay accurate.
 */
export async function refreshNotificationPermissionStatus(): Promise<boolean> {
  if (Platform.OS === "web") return false;
  try {
    const { status } = await Notifications.getPermissionsAsync();
    const granted = status === "granted";
    cachedNotificationPermissionGranted = granted;
    if (granted) {
      hasPromptedForNotificationPermission = false;
    }
    return granted;
  } catch (err) {
    logMobileDiagIfUnexpected("notifications.refresh_permission", err);
    return cachedNotificationPermissionGranted;
  }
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
      lightColor: "#0071E3",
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

/** Normalize raw Expo / native APNs / FCM push token payloads to a validated string (or null). */
export function serializeDevicePushTokenData(data: unknown): string | null {
  if (!data) return null;
  const serialized = typeof data === "string" ? data.trim() : JSON.stringify(data);
  return isValidPushToken(serialized) ? serialized : null;
}

/**
 * Subscribe to OS APNs/FCM push token rotations and emit normalized valid token strings.
 * Never calls `getDevicePushTokenAsync` inside the callback to avoid listener re-entry loops.
 */
export function subscribePushTokenUpdates(onToken: (pushToken: string) => void): () => void {
  if (Platform.OS === "web") return () => {};
  try {
    const sub = Notifications.addPushTokenListener((event) => {
      const normalized = serializeDevicePushTokenData(event?.data);
      if (normalized) {
        onToken(normalized);
      }
    });
    return () => {
      try {
        sub.remove();
      } catch (err) {
        logMobileDiagIfUnexpected("notifications.remove_push_token_listener", err);
      }
    };
  } catch (err) {
    logMobileDiagIfUnexpected("notifications.add_push_token_listener", err);
    return () => {};
  }
}

export interface PushTokenSyncCoordinator {
  /** Persist and sync a push token to `apiBase`. Skips redundant network calls when `(apiBase, pushToken)` already succeeded. */
  syncToken: (params: { apiBase: string; authToken: string; pushToken: string }) => Promise<boolean>;
  /** Retry syncing on foreground resume if the previous sync failed or `apiBase` changed (optionally registering if no token yet). */
  retryIfNeeded: (params: {
    apiBase: string;
    authToken: string;
    registerIfMissing?: () => Promise<string | null>;
  }) => Promise<boolean>;
  /** Check whether `(apiBase, pushToken)` has already been acknowledged by the server. */
  isSynced: (apiBase: string, pushToken: string) => boolean;
  /** Clear tracked sync state (e.g. on sign-out or server auth reset). */
  reset: () => void;
}

/**
 * Tracks the last successfully synced `(apiBase, pushToken)` pair so:
 * 1) Cold-start sync failures (`false`) are automatically retried on foreground resume;
 * 2) Rotated APNs/FCM tokens are persisted immediately and re-synced;
 * 3) Already-synced pairs incur zero redundant network calls on resume.
 */
export function createPushTokenSyncCoordinator(deps: {
  persistToken: (pushToken: string) => Promise<void> | void;
  syncToServer: (apiBase: string, authToken: string, pushToken: string) => Promise<boolean>;
}): PushTokenSyncCoordinator {
  let lastSyncedKey: string | null = null;
  let inFlightKey: string | null = null;
  let lastPersistedToken: string | null = null;
  let latestPushToken: string | null = null;

  const makeKey = (apiBase: string, pushToken: string) => `${apiBase.trim().replace(/\/+$/, "")}|${pushToken.trim()}`;

  const syncToken = async (params: { apiBase: string; authToken: string; pushToken: string }): Promise<boolean> => {
    const cleanBase = params.apiBase.trim().replace(/\/+$/, "");
    const cleanToken = params.pushToken.trim();
    if (!cleanBase || !params.authToken || !isValidPushToken(cleanToken)) return false;

    latestPushToken = cleanToken;
    if (lastPersistedToken !== cleanToken) {
      try {
        await deps.persistToken(cleanToken);
        lastPersistedToken = cleanToken;
      } catch (err) {
        logMobileDiagIfUnexpected("notifications.persist_push_token", err);
      }
    }

    const key = makeKey(cleanBase, cleanToken);
    if (lastSyncedKey === key) return true;
    if (inFlightKey === key) return false;

    inFlightKey = key;
    try {
      const ok = await deps.syncToServer(cleanBase, params.authToken, cleanToken);
      if (ok) {
        lastSyncedKey = key;
      }
      return ok;
    } catch (err) {
      logMobileDiagIfUnexpected("notifications.sync_push_token", err);
      return false;
    } finally {
      if (inFlightKey === key) {
        inFlightKey = null;
      }
    }
  };

  return {
    syncToken,
    async retryIfNeeded(params) {
      const cleanBase = params.apiBase.trim().replace(/\/+$/, "");
      if (!cleanBase || !params.authToken) return false;
      if (latestPushToken && lastSyncedKey === makeKey(cleanBase, latestPushToken)) {
        return true;
      }
      let candidate = latestPushToken;
      if (!candidate && params.registerIfMissing) {
        try {
          candidate = await params.registerIfMissing();
        } catch (err) {
          logMobileDiagIfUnexpected("notifications.retry_register_push_token", err);
          candidate = null;
        }
      }
      if (!candidate) return false;
      return syncToken({ apiBase: cleanBase, authToken: params.authToken, pushToken: candidate });
    },
    isSynced(apiBase: string, pushToken: string) {
      if (!isValidPushToken(pushToken)) return false;
      return lastSyncedKey === makeKey(apiBase, pushToken);
    },
    reset() {
      lastSyncedKey = null;
      inFlightKey = null;
      lastPersistedToken = null;
      latestPushToken = null;
    },
  };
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
    const serialized = serializeDevicePushTokenData(deviceToken?.data);
    if (serialized) {
      return serialized;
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
