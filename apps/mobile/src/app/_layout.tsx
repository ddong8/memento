import { useEffect, useState } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { loadPersistedThemeSnapshot, SessionProvider } from "../lib/session";
import { armSplashFallbackTimer, preventSplashAutoHide } from "../lib/splash";
import { getTheme, useTheme } from "../lib/theme";

// Hold the native splash screen until WebShell completes initial load or auth routes to /login.
preventSplashAutoHide();

function Root() {
  const osTheme = useTheme();
  const [persistedDark, setPersistedDark] = useState<boolean | null>(null);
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
  return (
    <>
      <StatusBar style={t.scheme === "dark" ? "light" : "dark"} />
      <Stack screenOptions={{ headerShown: false, animation: "fade", contentStyle: { backgroundColor: t.bg } }}>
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
