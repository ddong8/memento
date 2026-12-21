import { beforeEach, describe, expect, it, vi } from "vitest";

const getPermissionsAsync = vi.fn();
const requestPermissionsAsync = vi.fn();
const scheduleNotificationAsync = vi.fn();
const setNotificationChannelAsync = vi.fn();
const getExpoPushTokenAsync = vi.fn();
const getDevicePushTokenAsync = vi.fn();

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
  getPermissionsAsync,
  requestPermissionsAsync,
  scheduleNotificationAsync,
  setNotificationChannelAsync,
  getExpoPushTokenAsync,
  getDevicePushTokenAsync,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn() },
}));

describe("mobile notifications (entitlement safety & real push tokens only)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetNotifyDedupeForTest } = await import("../src/lib/notifications");
    resetNotifyDedupeForTest();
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
});
