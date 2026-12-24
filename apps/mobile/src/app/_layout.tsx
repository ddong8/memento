import { useEffect, useMemo, useState } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { getCachedPersistedThemeSnapshot, loadPersistedThemeSnapshot, SessionProvider } from "../lib/session";
import { armSplashFallbackTimer, preventSplashAutoHide } from "../lib/splash";
import { getTheme, useTheme } from "../lib/theme";

// Hold the native splash screen until WebShell completes initial load or auth routes to /login,
// and kick off the shared persisted theme snapshot read immediately at module load.
preventSplashAutoHide();
void loadPersistedThemeSnapshot();

function Root() {
  const osTheme = useTheme();
  const [persistedDark, setPersistedDark] = useState<boolean | null>(
    () => getCachedPersistedThemeSnapshot()?.dark ?? null,
  );
  useEffect(() => {
    let cancelled = false;
    void loadPersistedThemeSnapshot().then((snap) => {
      if (!cancelled && snap) setPersistedDark(snap.dark);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => armSplashFallbackTimer(), []);
  const t = persistedDark === null ? osTheme : getTheme(persistedDark ? "dark" : "light");
  const statusBarStyle: "light" | "dark" = t.scheme === "dark" ? "light" : "dark";
  // With UIViewControllerBasedStatusBarAppearance=YES (RN 0.88 / Expo SDK 58), react-native-screens'
  // RNSScreen owns preferredStatusBarStyle on iOS; mirror statusBarStyle onto Stack options as well
  // as <StatusBar> so light/dark in-app themes override OS appearance cleanly.
  const stackScreenOptions = useMemo(
    () => ({
      headerShown: false,
      animation: "fade" as const,
      contentStyle: { backgroundColor: t.bg },
      statusBarStyle,
      statusBarHidden: false,
    }),
    [t.bg, statusBarStyle],
  );
  return (
    <>
      <StatusBar style={statusBarStyle} hidden={false} />
      <Stack screenOptions={stackScreenOptions}>
        <Stack.Screen name="index" />
        <Stack.Screen name="login" />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <Root />
      </SessionProvider>
    </SafeAreaProvider>
  );
}
