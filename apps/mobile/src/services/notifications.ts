import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import {
  buildPrivacySafeNotification,
  type NotificationKind,
} from "../logic/notifications.ts";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: false,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

export type NotificationPermissionState = "granted" | "denied" | "undetermined" | "unavailable";

export async function configureNotificationChannel(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await Notifications.setNotificationChannelAsync("wireyn-activity", {
      name: "活动提醒",
      importance: Notifications.AndroidImportance.DEFAULT,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
      sound: undefined,
    });
  } catch {
    // Gracefully degrade if notifications module is unavailable.
  }
}

export async function getNotificationPermissionState(): Promise<NotificationPermissionState> {
  if (Platform.OS === "web") return "unavailable";
  try {
    const res = await Notifications.getPermissionsAsync();
    if (res.granted) return "granted";
    if (res.canAskAgain) return "undetermined";
    return "denied";
  } catch {
    return "unavailable";
  }
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (Platform.OS === "web") return "unavailable";
  try {
    const res = await Notifications.requestPermissionsAsync();
    if (res.granted) return "granted";
    if (res.canAskAgain) return "undetermined";
    return "denied";
  } catch {
    return "unavailable";
  }
}

export async function scheduleActivityNotification(
  kind: NotificationKind,
  activityId: string,
): Promise<void> {
  const perm = await getNotificationPermissionState();
  if (perm !== "granted") return;
  const payload = buildPrivacySafeNotification(kind, activityId);
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: payload.title,
        body: payload.body,
        data: payload.data,
      },
      trigger: null,
    });
  } catch {
    // In-app activity list remains the authoritative fallback.
  }
}

function notificationUrl(response: Notifications.NotificationResponse | null): string | null {
  const data = response?.notification.request.content.data as
    | { url?: unknown }
    | undefined;
  return typeof data?.url === "string" ? data.url : null;
}

export async function getInitialNotificationUrl(): Promise<string | null> {
  if (Platform.OS === "web") return null;
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    const url = notificationUrl(response);
    if (response) {
      await Notifications.clearLastNotificationResponseAsync();
    }
    return url;
  } catch {
    return null;
  }
}

export function subscribeNotificationTap(onUrl: (url: string) => void): () => void {
  if (Platform.OS === "web") return () => {};
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    const url = notificationUrl(response);
    if (url) {
      void Notifications.clearLastNotificationResponseAsync().catch(() => {});
      onUrl(url);
    }
  });
  return () => sub.remove();
}
