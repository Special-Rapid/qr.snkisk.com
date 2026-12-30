import { Stack, router, useRootNavigationState } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { routeControlScanRequest, subscribeToControlScanRequests } from '../../modules/qr-scan-ocr';
import { PreferencesProvider, usePreferences } from '../lib/preferences';
import { getPalette } from '../lib/theme';

export default function RootLayout() {
  return <PreferencesProvider><RootNavigator /></PreferencesProvider>;
}
function RootNavigator() {
  const navigationKey = useRootNavigationState()?.key;
  const { resolvedTheme } = usePreferences();
  const isDark = resolvedTheme === 'dark';
  const palette = getPalette(resolvedTheme);
  useEffect(() => {
    if (process.env.EXPO_OS !== 'ios' || !navigationKey) return;
    let active = true;
    const openRequestedScan = () => routeControlScanRequest(() => {
      if (!active) return false;
      router.navigate('/image-scan');
      return true;
    });
    const request = subscribeToControlScanRequests(() => { void openRequestedScan(); });
    const lifecycle = AppState.addEventListener('change', (state) => {
      if (state === 'active') void openRequestedScan();
    });
    void openRequestedScan();
    return () => {
      active = false;
      request?.remove();
      lifecycle.remove();
    };
  }, [navigationKey]);
  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: palette.pairScreenBg },
          headerTintColor: palette.pairTitle,
          headerShadowVisible: false,
          headerTitleStyle: { fontWeight: '700' },
          contentStyle: { backgroundColor: palette.pairScreenBg },
        }}>
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="scan" options={{ headerShown: false }} />
        <Stack.Screen name="pair" options={{ headerShown: false }} />
        <Stack.Screen name="settings" options={{ headerShown: false }} />
        <Stack.Screen name="image-scan" options={{ headerShown: false }} />
      </Stack>
    </>
  );
}
