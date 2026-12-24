import { beforeEach, describe, expect, it, vi } from "vitest";

const getPermissionsAsync = vi.fn();
const requestPermissionsAsync = vi.fn();
const scheduleNotificationAsync = vi.fn();
const setNotificationChannelAsync = vi.fn();
const getExpoPushTokenAsync = vi.fn();
const getDevicePushTokenAsync = vi.fn();
const pushTokenListeners: Array<(event: { data: unknown; type: string }) => void> = [];
const addPushTokenListener = vi.fn((cb: (event: { data: unknown; type: string }) => void) => {
  pushTokenListeners.push(cb);
  return {
    remove: () => {
      const idx = pushTokenListeners.indexOf(cb);
      if (idx >= 0) pushTokenListeners.splice(idx, 1);
    },
  };
});

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: { extra: { eas: { projectId: "proj-123" } } },
    easConfig: {},
  },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { MAX: 5 },
  setNotificationHandler: vi.fn(),
  addNotificationReceivedListener: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  addPushTokenListener,
  getPermissionsAsync,
  requestPermissionsAsync,
  scheduleNotificationAsync,
  setNotificationChannelAsync,
  getExpoPushTokenAsync,
  getDevicePushTokenAsync,
}));

const platformState = vi.hoisted(() => ({
  os: "ios" as "ios" | "android",
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return platformState.os;
    },
  },
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn() },
}));

describe("mobile notifications (entitlement safety & real push tokens only)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    platformState.os = "ios";
    const { resetNotifyDedupeForTest, resetNotificationCacheForTest } = await import("../src/lib/notifications");
    resetNotifyDedupeForTest();
    resetNotificationCacheForTest();
    getPermissionsAsync.mockResolvedValue({ status: "undetermined" });
    requestPermissionsAsync.mockResolvedValue({ status: "granted" });
    scheduleNotificationAsync.mockResolvedValue("notif-id");
    setNotificationChannelAsync.mockResolvedValue(undefined);
  });

  it("never requests allowCriticalAlerts or schedules unauthorized timeSensitive interruptions", async () => {
    const { IOS_NOTIFICATION_PERMISSIONS, triggerLocalNotification } = await import("../src/lib/notifications");
    expect("allowCriticalAlerts" in IOS_NOTIFICATION_PERMISSIONS).toBe(false);

    await triggerLocalNotification("任务提醒", "新的构建已就绪", { url: "/ask?id=1" });
    expect(requestPermissionsAsync).toHaveBeenCalledWith({
      ios: expect.not.objectContaining({ allowCriticalAlerts: true }),
    });
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    const scheduled = scheduleNotificationAsync.mock.calls[0]?.[0] as { content: Record<string, unknown> };
    expect(scheduled.content.interruptionLevel).toBeUndefined();
    expect(scheduled.content.title).toBe("任务提醒");
  });

  it("returns null instead of fabricating fake client_* tokens when APNs/Expo tokens are unavailable", async () => {
    const { registerForPushNotificationsAsync, isValidPushToken, syncPushTokenToServer } = await import("../src/lib/notifications");
    getPermissionsAsync.mockResolvedValue({ status: "granted" });
    getExpoPushTokenAsync.mockRejectedValueOnce(new Error("no expo push"));
    getDevicePushTokenAsync.mockRejectedValueOnce(new Error("simulator has no APNs"));

    const token = await registerForPushNotificationsAsync();
    expect(token).toBeNull();

    // Fake legacy client_* strings are strictly rejected from being sent to backend
    expect(isValidPushToken("client_ios_1700000000_abc")).toBe(false);
    expect(isValidPushToken("   ")).toBe(false);
    expect(isValidPushToken("ExponentPushToken[real123]")).toBe(true);

    const fetchMock = vi.fn();
    expect(await syncPushTokenToServer("https://mem.ihasy.com", "jwt", "client_ios_fake", fetchMock)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Real Expo token succeeds and syncs cleanly
    getExpoPushTokenAsync.mockResolvedValueOnce({ data: "ExponentPushToken[real123]" });
    expect(await registerForPushNotificationsAsync()).toBe("ExponentPushToken[real123]");

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect(await syncPushTokenToServer("https://mem.ihasy.com", "jwt", "ExponentPushToken[real123]", fetchMock)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prompts at most once per session when OS notification permission is denied", async () => {
    const { Alert } = await import("react-native");
    const { triggerLocalNotification, resetNotificationPermissionPromptForTest } = await import("../src/lib/notifications");
    resetNotificationPermissionPromptForTest();
    getPermissionsAsync.mockResolvedValue({ status: "denied" });
    requestPermissionsAsync.mockResolvedValue({ status: "denied" });

    await triggerLocalNotification("新消息 1", "第一条内容");
    await triggerLocalNotification("新消息 2", "第二条内容");
    await triggerLocalNotification("新消息 3", "第三条内容");

    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(Alert.alert).toHaveBeenCalledWith(
      "未开启通知权限",
      expect.stringContaining("允许通知"),
      expect.any(Array),
    );
    expect(scheduleNotificationAsync).not.toHaveBeenCalled();

    // Once user grants permission later in the session, local notifications deliver normally
    getPermissionsAsync.mockResolvedValue({ status: "granted" });
    await triggerLocalNotification("新消息 4", "权限开启后的消息");
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  });

  it("delivers foreground notifications once and suppresses duplicates by title/body or dedupeId within the window", async () => {
    const { markAsNotified, triggerLocalNotification } = await import("../src/lib/notifications");
    getPermissionsAsync.mockResolvedValue({ status: "granted" });

    // First foreground delivery succeeds and reaches Notifications.scheduleNotificationAsync
    await triggerLocalNotification("构建完成", "Android APK 已发布", { url: "/tasks/1" }, "feed-101");
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);

    // Duplicate title + body within the dedupe window is suppressed even without dedupeId
    await triggerLocalNotification("构建完成", "Android APK 已发布", { url: "/tasks/1" });
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);

    // Duplicate dedupeId within the dedupe window is suppressed even if copy differs slightly
    await triggerLocalNotification("构建已完成", "APK 发布成功", { url: "/tasks/1" }, "feed-101");
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);

    // Distinct notification with a new dedupeId delivers normally
    await triggerLocalNotification("代码审查就绪", "PR #42 已通过检查", { url: "/ask?id=42" }, "feed-102");
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(2);

    // Notifications already seen via remote push / silent cursor advance are suppressed by dedupeId
    markAsNotified("远端推送", "后台已展示", "apns-999");
    await triggerLocalNotification("远端推送", "后台已展示", { url: "/inbox" }, "apns-999");
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(2);
  });

  it("caches granted permission and Android default channel setup per-process while re-checking if denied", async () => {
    const {
      registerForPushNotificationsAsync,
      resetNotificationCacheForTest,
      triggerLocalNotification,
    } = await import("../src/lib/notifications");

    platformState.os = "android";
    getPermissionsAsync.mockResolvedValue({ status: "granted" });

    // First local notification checks permission and creates Android default channel once
    await triggerLocalNotification("构建 1", "已完成", { url: "/ask?id=1" }, "cache-1");
    expect(getPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    expect(setNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(1);

    // Subsequent local notifications & push registration skip redundant permission and channel IPC
    await triggerLocalNotification("构建 2", "已完成", { url: "/ask?id=2" }, "cache-2");
    await triggerLocalNotification("构建 3", "已完成", { url: "/ask?id=3" }, "cache-3");
    getExpoPushTokenAsync.mockResolvedValueOnce({ data: "ExponentPushToken[test-token-1]" });
    expect(await registerForPushNotificationsAsync()).toBe("ExponentPushToken[test-token-1]");

    expect(getPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(setNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(3);

    // Denied permissions are NOT cached so re-enabling in OS Settings takes effect without restart
    resetNotificationCacheForTest();
    getPermissionsAsync.mockClear();
    requestPermissionsAsync.mockClear();
    setNotificationChannelAsync.mockClear();
    scheduleNotificationAsync.mockClear();

    getPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    requestPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    await triggerLocalNotification("构建 4", "权限未开", undefined, "cache-4");
    expect(getPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(setNotificationChannelAsync).not.toHaveBeenCalled();
    expect(scheduleNotificationAsync).not.toHaveBeenCalled();

    // User enables notifications in Settings -> next notification re-checks, succeeds, and caches
    getPermissionsAsync.mockResolvedValueOnce({ status: "granted" });
    await triggerLocalNotification("构建 5", "权限已开", undefined, "cache-5");
    await triggerLocalNotification("构建 6", "命中缓存", undefined, "cache-6");
    expect(getPermissionsAsync).toHaveBeenCalledTimes(2);
    expect(setNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(2);

    // Channel setup failure does not poison cache; next notification retries channel creation cleanly
    resetNotificationCacheForTest();
    setNotificationChannelAsync.mockClear();
    scheduleNotificationAsync.mockClear();
    getPermissionsAsync.mockResolvedValue({ status: "granted" });
    setNotificationChannelAsync.mockRejectedValueOnce(new Error("transient channel error"));
    await triggerLocalNotification("构建 7", "首次建通道失败", undefined, "cache-7");
    expect(setNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(0);

    setNotificationChannelAsync.mockResolvedValueOnce(undefined);
    await triggerLocalNotification("构建 8", "重试建通道成功", undefined, "cache-8");
    await triggerLocalNotification("构建 9", "复用通道缓存", undefined, "cache-9");
    expect(setNotificationChannelAsync).toHaveBeenCalledTimes(2);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(2);
  });

  it("handles APNs/FCM push token rotations via addPushTokenListener and retries failed cold-start sync on foreground resume", async () => {
    const {
      createPushTokenSyncCoordinator,
      serializeDevicePushTokenData,
      subscribePushTokenUpdates,
    } = await import("../src/lib/notifications");

    pushTokenListeners.length = 0;
    const receivedRotations: string[] = [];
    const unsub = subscribePushTokenUpdates((tok) => receivedRotations.push(tok));
    expect(addPushTokenListener).toHaveBeenCalledTimes(1);

    // Valid APNs/FCM token updates are delivered; fake client_* / empty payloads are ignored
    pushTokenListeners[0]?.({ data: "  apns-token-v2  ", type: "ios" });
    pushTokenListeners[0]?.({ data: "client_ios_fake", type: "ios" });
    pushTokenListeners[0]?.({ data: "", type: "ios" });
    expect(receivedRotations).toEqual(["apns-token-v2"]);
    expect(serializeDevicePushTokenData({ key: "obj" })).toBe('{"key":"obj"}');
    unsub();
    expect(pushTokenListeners).toHaveLength(0);

    // PushTokenSyncCoordinator: cold-start failure retains unsynced state and retries on foreground resume
    const persisted: string[] = [];
    const syncToServer = vi
      .fn<(apiBase: string, authToken: string, pushToken: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false) // cold start fails (offline/502)
      .mockResolvedValueOnce(true) // foreground resume retry succeeds
      .mockResolvedValueOnce(true); // rotated token re-syncs immediately

    const coord = createPushTokenSyncCoordinator({
      persistToken: (tok) => {
        persisted.push(tok);
      },
      syncToServer,
    });

    // 1) Initial cold-start sync returns false -> token is persisted, pair is NOT marked synced
    expect(await coord.syncToken({ apiBase: "https://mem.ihasy.com/", authToken: "jwt-1", pushToken: "apns-v1" })).toBe(false);
    expect(persisted).toEqual(["apns-v1"]);
    expect(coord.isSynced("https://mem.ihasy.com", "apns-v1")).toBe(false);

    // 2) Foreground resume retries and succeeds -> subsequent resume skips redundant network call
    expect(await coord.retryIfNeeded({ apiBase: "https://mem.ihasy.com", authToken: "jwt-1" })).toBe(true);
    expect(coord.isSynced("https://mem.ihasy.com", "apns-v1")).toBe(true);
    expect(syncToServer).toHaveBeenCalledTimes(2);

    expect(await coord.retryIfNeeded({ apiBase: "https://mem.ihasy.com", authToken: "jwt-1" })).toBe(true);
    expect(syncToServer).toHaveBeenCalledTimes(2);

    // 3) OS rotates push token -> persists & syncs new token right away
    expect(await coord.syncToken({ apiBase: "https://mem.ihasy.com", authToken: "jwt-1", pushToken: "apns-v2" })).toBe(true);
    expect(persisted).toEqual(["apns-v1", "apns-v2"]);
    expect(syncToServer).toHaveBeenCalledTimes(3);
    expect(syncToServer).toHaveBeenLastCalledWith("https://mem.ihasy.com", "jwt-1", "apns-v2");

    // 4) Reset clears synced state (on signOut)
    coord.reset();
    expect(coord.isSynced("https://mem.ihasy.com", "apns-v2")).toBe(false);
  });
});
