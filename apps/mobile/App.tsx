import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import * as Linking from "expo-linking";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { parseDeepLink } from "./src/logic/deeplink.ts";
import {
  getInitialNotificationUrl,
  subscribeNotificationTap,
} from "./src/services/notifications.ts";
import { ThemeProvider, useTheme } from "./src/theme/ThemeProvider.tsx";
import { WireynProvider, useWireyn } from "./src/store/WireynProvider.tsx";
import { OnboardingScreen } from "./src/screens/OnboardingScreen.tsx";
import { ChatScreen } from "./src/screens/ChatScreen.tsx";
import { ActivitiesScreen } from "./src/screens/ActivitiesScreen.tsx";
import { ActivityDetailScreen } from "./src/screens/ActivityDetailScreen.tsx";
import { CodexThreadsScreen } from "./src/screens/CodexThreadsScreen.tsx";
import { CodexThreadDetailScreen } from "./src/screens/CodexThreadDetailScreen.tsx";
import { SettingsScreen } from "./src/screens/SettingsScreen.tsx";

type Route =
  | { name: "chat" }
  | { name: "activities"; sessionId?: string }
  | { name: "activityDetail"; activityId: string }
  | { name: "codexThreads"; deviceId?: string }
  | { name: "codexThreadDetail"; deviceId: string; threadId: string }
  | { name: "settings" };

function RootNavigator() {
  const { theme } = useTheme();
  const { booting, credentials, needsIdentitySetup, selectSession } = useWireyn();
  const [stack, setStack] = useState<Route[]>([{ name: "chat" }]);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const wasConnectedRef = useRef(false);

  const push = useCallback((route: Route) => {
    setStack((prev) => [...prev, route]);
  }, []);

  const pop = useCallback(() => {
    setStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  const handleUrl = useCallback(
    (url: string) => {
      const target = parseDeepLink(url);
      if (!target) return;
      if (target.kind === "activity") {
        setStack([{ name: "chat" }, { name: "activityDetail", activityId: target.id }]);
      } else {
        void selectSession(target.id);
        setStack([{ name: "chat" }]);
      }
    },
    [selectSession],
  );

  useEffect(() => {
    let active = true;
    const receive = (url: string | null | undefined) => {
      if (active && url) setPendingUrl(url);
    };

    void Promise.all([
      Linking.getInitialURL().catch(() => null),
      getInitialNotificationUrl(),
    ]).then(([initialUrl, notificationUrl]) => {
      if (!active) return;
      setPendingUrl((current) => current ?? notificationUrl ?? initialUrl);
    });

    const linkSub = Linking.addEventListener("url", (event) => receive(event.url));
    const unsubNotif = subscribeNotificationTap(receive);
    return () => {
      active = false;
      linkSub.remove();
      unsubNotif();
    };
  }, []);

  useEffect(() => {
    if (!booting && credentials) {
      wasConnectedRef.current = true;
      return;
    }
    if (booting) return;

    setStack([{ name: "chat" }]);
    if (wasConnectedRef.current) {
      wasConnectedRef.current = false;
      setPendingUrl(null);
    }
  }, [booting, credentials]);

  const navigationReady = !booting && Boolean(credentials) && !needsIdentitySetup;

  useEffect(() => {
    if (!navigationReady || !pendingUrl) return;
    const url = pendingUrl;
    setPendingUrl(null);
    handleUrl(url);
  }, [handleUrl, navigationReady, pendingUrl]);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (stack.length > 1) {
        pop();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [stack.length, pop]);

  if (booting) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.bg,
        }}
      >
        <ActivityIndicator color={theme.colors.accent} />
      </View>
    );
  }

  if (!credentials || needsIdentitySetup) {
    return (
      <>
        <StatusBar style={theme.isDark ? "light" : "dark"} />
        <OnboardingScreen />
      </>
    );
  }

  const current = stack[stack.length - 1] ?? { name: "chat" };

  return (
    <>
      <StatusBar style={theme.isDark ? "light" : "dark"} />
      {current.name === "chat" && (
        <ChatScreen
          onOpenActivities={(sessionId) => push({ name: "activities", sessionId })}
          onOpenActivityDetail={(activityId) =>
            push({ name: "activityDetail", activityId })
          }
          onOpenCodexThreads={() => push({ name: "codexThreads" })}
          onOpenSettings={() => push({ name: "settings" })}
        />
      )}
      {current.name === "activities" && (
        <ActivitiesScreen
          scopedSessionId={current.sessionId}
          onBack={pop}
          onSelectActivity={(activityId) =>
            push({ name: "activityDetail", activityId })
          }
        />
      )}
      {current.name === "activityDetail" && (
        <ActivityDetailScreen key={current.activityId} activityId={current.activityId} onBack={pop} />
      )}
      {current.name === "codexThreads" && (
        <CodexThreadsScreen
          initialDeviceId={current.deviceId}
          onBack={pop}
          onSelectThread={(deviceId, threadId) =>
            push({ name: "codexThreadDetail", deviceId, threadId })
          }
        />
      )}
      {current.name === "codexThreadDetail" && (
        <CodexThreadDetailScreen
          deviceId={current.deviceId}
          threadId={current.threadId}
          onBack={pop}
          onResumedActivity={(activityId) =>
            push({ name: "activityDetail", activityId })
          }
        />
      )}
      {current.name === "settings" && (
        <SettingsScreen
          onBack={pop}
          onOpenDeviceThreads={(deviceId) => push({ name: "codexThreads", deviceId })}
        />
      )}
    </>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <WireynProvider>
          <RootNavigator />
        </WireynProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
