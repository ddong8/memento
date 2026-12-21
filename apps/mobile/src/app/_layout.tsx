import { useEffect } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { SessionProvider } from "../lib/session";
import { armSplashFallbackTimer, preventSplashAutoHide } from "../lib/splash";
import { useTheme } from "../lib/theme";

// Hold the native splash screen until WebShell completes initial load or auth routes to /login.
preventSplashAutoHide();

function Root() {
  const t = useTheme();
  useEffect(() => armSplashFallbackTimer(), []);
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
