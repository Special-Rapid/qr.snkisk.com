import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createControlScanRouter } from '../modules/qr-scan-ocr/src/control-scan-router.ts';

const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('Android Tile starts one-time screen capture without overlay permission', async () => {
  const [manifest, service] = await Promise.all([
    read('../android/app/src/main/AndroidManifest.xml'),
    read('../android/app/src/main/java/com/snkisk/qrscan/ScanTileService.kt'),
  ]);
  assert.match(manifest, /android\.permission\.BIND_QUICK_SETTINGS_TILE/);
  assert.doesNotMatch(manifest, /SYSTEM_ALERT_WINDOW/);
  assert.match(manifest, /FOREGROUND_SERVICE_MEDIA_PROJECTION/);
  assert.doesNotMatch(manifest, /android\.intent\.action\.SEND/);
  assert.match(service, /ScreenCaptureActivity/);
  assert.match(service, /PendingIntent\.FLAG_IMMUTABLE/);
});

test('iOS Control opens the local image selection screen without carrying scan data', async () => {
  const [intent, control, route, imageRoute, nativeModule, rootLayout] = await Promise.all([
    read('../ios/QRScanControls/QRScanIntent.swift'),
    read('../ios/QRScanControls/QRScanControls.swift'),
    read('../src/app/scan.tsx'),
    read('../src/app/image-scan.tsx'),
    read('../modules/qr-scan-ocr/ios/QrScanOcrModule.swift'),
    read('../src/app/_layout.tsx'),
  ]);
  assert.match(control, /ControlWidgetButton\(action: OpenQRScanControlIntent\(\)\)/);
  assert.match(intent, /struct OpenQRScanControlIntent: OpenIntent/);
  assert.match(intent, /struct OpenQRScanIntent: AppIntent[^@]*@MainActor/);
  assert.match(intent, /AppShortcut\(\s*intent: OpenQRScanIntent\(\)/);
  assert.match(intent, /QRScanControlImageScanRequested/);
  assert.doesNotMatch(intent, /OpenURLIntent|qrscan:\/\//);
  assert.doesNotMatch(intent, /token|data|credential/i);
  assert.match(nativeModule, /removeObject\(forKey: controlScanRequestKey\)/);
  assert.match(nativeModule, /age >= 0 && age < controlScanRequestMaximumAge/);
  assert.match(rootLayout, /routeControlScanRequest\([\s\S]*if \(!active\) return false;\s*router\.navigate\('\/image-scan'\)/);
  assert.match(route, /<Redirect href=\{\{ pathname: '\/'/);
  assert.match(imageRoute, /launchImageLibraryAsync/);
});

test('iOS Control reads a new request signaled during an older empty read', async () => {
  const emptyRead = deferred<null>();
  let reads = 0;
  let opened = 0;
  const route = createControlScanRouter(async () => {
    reads += 1;
    return reads === 1 ? emptyRead.promise : Date.now() + 60_000;
  });
  const accept = () => {
    opened += 1;
    return true;
  };

  const startup = route(accept);
  await Promise.resolve();
  assert.equal(reads, 1);
  const notification = route(accept);
  assert.equal(reads, 1);
  emptyRead.resolve(null);
  await Promise.all([startup, notification]);
  assert.equal(reads, 2);
  assert.equal(opened, 1);
});

test('iOS Control keeps an unexpired request for the replacement navigator', async () => {
  const pendingRead = deferred<number>();
  let opened = 0;
  let reads = 0;
  const route = createControlScanRouter(async () => {
    reads += 1;
    return reads === 1 ? pendingRead.promise : null;
  });
  const departed = route(() => false);
  const accept = () => {
    opened += 1;
    return true;
  };
  const replacement = route(accept);
  pendingRead.resolve(Date.now() + 60_000);
  await Promise.all([departed, replacement]);
  await route(accept);
  assert.equal(opened, 1);
});

test('theme and language preferences expose System, Light, Dark, Japanese, and English resources', async () => {
  const [preferences, strings, settings] = await Promise.all([
    read('../src/lib/preferences.tsx'),
    read('../src/lib/strings.ts'),
    read('../src/app/settings.tsx'),
  ]);
  assert.match(preferences, /fallbackLocale: ResolvedLocale = 'ja'/);
  assert.match(preferences, /resolveSystemLocale/);
  assert.match(strings, /ja: \{/);
  assert.match(strings, /en: \{/);
  assert.match(settings, /\['system', 'light', 'dark'\]/);
  assert.match(settings, /\['system', 'ja', 'en'\]/);
});

test('scanner PC link stays an explicit one-line pairing action with an accessible target', async () => {
  const [scanner, strings, theme] = await Promise.all([
    read('../src/app/index.tsx'),
    read('../src/lib/strings.ts'),
    read('../src/lib/theme.ts'),
  ]);
  assert.match(scanner, /router\.push\('\/pair'\)/);
  assert.match(scanner, /numberOfLines=\{1\}/);
  assert.match(scanner, /\{t\.pcLinkSettings\}/);
  assert.match(strings, /pcLinkSettings: 'PC連携'/);
  assert.match(strings, /pcLinkSettings: 'PC link'/);
  assert.match(theme, /topAction: \{ width: 44, height: 44/);
  assert.match(theme, /topActionLink: \{ width: 80, paddingHorizontal: 10 \}/);
});
