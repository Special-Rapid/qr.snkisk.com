import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

test('iOS shared images stay in local storage and Android capture remains one frame', async () => {
  const [appConfig, manifest, tile, activity, extension, route, colors, nightColors, strings, japaneseStrings] = await Promise.all([
    read('../app.json'),
    read('../android/app/src/main/AndroidManifest.xml'),
    read('../android/app/src/main/java/com/snkisk/qrscan/ScanTileService.kt'),
    read('../modules/qr-scan-ocr/android/src/main/java/expo/modules/qrscanocr/ScreenCaptureActivity.kt'),
    read('../ios/QRScanShare/Info.plist'),
    read('../src/app/share-image.tsx'),
    read('../modules/qr-scan-ocr/android/src/main/res/values/quick_settings_colors.xml'),
    read('../modules/qr-scan-ocr/android/src/main/res/values-night/quick_settings_colors.xml'),
    read('../modules/qr-scan-ocr/android/src/main/res/values/quick_settings_strings.xml'),
    read('../modules/qr-scan-ocr/android/src/main/res/values-ja/quick_settings_strings.xml'),
  ]);
  assert.match(appConfig, /android\.permission\.FOREGROUND_SERVICE_MEDIA_PROJECTION/);
  assert.match(manifest, /FOREGROUND_SERVICE_MEDIA_PROJECTION/);
  assert.doesNotMatch(manifest, /android\.intent\.action\.SEND/);
  assert.match(tile, /ScreenCaptureActivity/);
  assert.match(activity, /createScreenCaptureIntent/);
  assert.match(activity, /showReadingState/);
  assert.match(activity, /quick_settings_reading_title/);
  assert.match(activity, /quick_settings_reading_background/);
  assert.match(colors, /quick_settings_reading_background/);
  assert.match(nightColors, /quick_settings_reading_background/);
  assert.match(strings, /name="quick_settings_reading_title">Reading this screen/);
  assert.match(strings, /name="quick_settings_reading_body">Looking for QR codes and URL text on this device/);
  assert.match(japaneseStrings, /name="quick_settings_reading_title">画面を読み取り中/);
  assert.match(japaneseStrings, /name="quick_settings_reading_body">この端末内でQRコードとURL文字列を探しています/);
  assert.match(extension, /NSExtensionActivationSupportsImageWithMaxCount/);
  assert.match(extension, /com\.apple\.share-services/);
  assert.match(route, /Redirect href="\/image-scan"/);
  assert.match(route, /EXPO_OS === 'android'[\s\S]*params\.shareToken = token/);
  assert.doesNotMatch(activity, /\?data=/);
});

test('shared-image recognition remains local, covers QR/barcodes and URL text, then removes the temporary copy', async () => {
  const [scanner, nativeModule, androidStore, androidOcr, iosModule, iosStorage] = await Promise.all([
    read('../src/app/index.tsx'),
    read('../modules/qr-scan-ocr/src/QrScanOcrModule.ts'),
    read('../modules/qr-scan-ocr/android/src/main/java/expo/modules/qrscanocr/ScreenCaptureStore.kt'),
    read('../modules/qr-scan-ocr/android/src/main/java/expo/modules/qrscanocr/QrScanOcrModule.kt'),
    read('../modules/qr-scan-ocr/ios/QrScanOcrModule.swift'),
    read('../modules/qr-scan-ocr/ios/SharedImageStorage.swift'),
  ]);
  assert.match(scanner, /recognizeSharedImage/);
  assert.match(scanner, /collectBarcodeCandidates\(recognition\.barcodes\)/);
  assert.match(scanner, /collectOcrUrlCandidates\(recognition\.blocks\)/);
  assert.match(scanner, /deleteSharedImage\(token\)/);
  assert.match(scanner, /retainedShareToken\.current !== shareToken[\s\S]*?deleteSharedImage\(shareToken\)/);
  assert.match(scanner, /<Image source=\{\{ uri: sharedImageUri \}\} resizeMode="contain"/);
  assert.match(scanner, /sharedImageUri \? 'contain' : 'cover'/);
  assert.match(scanner, /takeImageForScan\(\)/);
  assert.match(scanner, /setLocalImage\(null\)/);
  assert.match(scanner, /EXPO_OS === 'android' \? route\.shareToken/);
  assert.doesNotMatch(scanner, /route\.imageUri/);
  assert.match(scanner, /const imageUri = localImage\?\.kind === 'photo'/);
  assert.match(scanner, /selectedImageUri/);
  assert.match(scanner, /imageUri\.startsWith\('file:\/\/'\)/);
  assert.match(scanner, /hasSharedImage = \(typeof shareToken/);
  assert.match(scanner, /imageInputPending/);
  assert.match(scanner, /consumedImageInput\.current = null/);
  assert.match(scanner, /setSharedImageState\('idle'\)/);
  assert.doesNotMatch(scanner, /startScreenCapture/);
  assert.equal(scanner.includes('share-fixture:'), false, 'fixture diagnostics belong in the test host');
  assert.match(nativeModule, /consumeSharedImage/);
  assert.match(androidStore, /context\.cacheDir/);
  assert.match(androidStore, /cleanupExpired\(directory\)/);
  assert.match(androidOcr, /if \(textTask\.isSuccessful\) textTask\.result else null/);
  assert.match(androidOcr, /if \(barcodeTask\.isSuccessful\) barcodeTask\.result else null/);
  assert.match(androidOcr, /SHARED_IMAGE_RECOGNITION_FAILED/);
  assert.match(iosModule, /VNDetectBarcodesRequest/);
  assert.match(iosModule, /storage\.openForPreview\(token\)/);
  assert.match(iosStorage, /containerURL\(forSecurityApplicationGroupIdentifier/);
});

test('both native scanners display only a bounded preview for imported images', async () => {
  const [scanner, iosModule, decoder, androidOcr, imagePickerPatch] = await Promise.all([
    read('../src/app/index.tsx'),
    read('../modules/qr-scan-ocr/ios/QrScanOcrModule.swift'),
    read('../modules/qr-scan-ocr/ios/QrScanImageDecoder.swift'),
    read('../modules/qr-scan-ocr/android/src/main/java/expo/modules/qrscanocr/QrScanOcrModule.kt'),
    read('../scripts/security-patches/image-picker-android.json'),
  ]);
  assert.doesNotMatch(scanner, /setSharedImageUri\(uri\)/);
  assert.match(scanner, /if \(!recognition\.previewUri\) throw[^\n]+\n\s*setSharedImageUri\(recognition\.previewUri\)/);
  assert.match(androidOcr, /return decodeUprightBitmap\(snapshot\)/);
  assert.match(androidOcr, /inSampleSize = sample/);
  assert.match(androidOcr, /"previewUri" to previewUri/);
  assert.match(imagePickerPatch, /size > 24L \* 1024 \* 1024/);
  assert.match(iosModule, /result\["previewUri"\] = QrScanImageDecoder\.previewDataURI\(for: cgImage\)/);
  assert.match(decoder, /SharedImageStorage\.imageSourceForDecoding\(at: url\)/);
});

test('iOS image selection keeps processing local and enters the existing scanner candidate flow', async () => {
  const [route, settings, config, info, shareExtension, storage] = await Promise.all([
    read('../src/app/image-scan.tsx'),
    read('../src/app/settings.tsx'),
    read('../app.json'),
    read('../ios/QRScan/Info.plist'),
    read('../ios/QRScanShare/ShareViewController.swift'),
    read('../modules/qr-scan-ocr/ios/SharedImageStorage.swift'),
  ]);
  assert.match(route, /launchImageLibraryAsync/);
  assert.match(route, /mediaTypes: \['images'\]/);
  assert.doesNotMatch(route, /params: \{ imageUri: uri \}/);
  assert.match(route, /uri\?\.startsWith\('file:\/\/'\)/);
  assert.match(route, /selectImageForScan\(\{ kind: 'shared', token \}\);\s*router\.replace\('\/'\)/);
  assert.match(route, /selectImageForScan\(\{ kind: 'photo', uri \}\);\s*router\.replace\('\/'\)/);
  assert.match(shareExtension, /storage\.store\(source, validate: Self\.validateImage\)/);
  assert.match(shareExtension, /SharedImageStorage\.imageSourceForDecoding\(at: url\)/);
  assert.match(storage, /try validate\(staging\)[\s\S]*?try files\.moveItem\(at: staging/);
  assert.doesNotMatch(shareExtension, /context\.open\(|qrscan:\/\//);
  assert.match(settings, /router\.push\('\/image-scan' as never\)/);
  assert.match(config, /expo-image-picker/);
  assert.match(info, /NSPhotoLibraryUsageDescription/);
});
