import * as ImagePicker from 'expo-image-picker';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { AppState, Pressable, ScrollView, Text, View } from 'react-native';
import { listPendingSharedImages, selectImageForScan, type PendingSharedImage } from '../../modules/qr-scan-ocr';
import { usePreferences } from '../lib/preferences';
import { formatString, getStrings } from '../lib/strings';
import { createPairStyles, getPalette } from '../lib/theme';

export default function ImageScanScreen() {
  const { resolvedTheme, locale } = usePreferences();
  const t = getStrings(locale);
  const styles = useMemo(() => createPairStyles(getPalette(resolvedTheme)), [resolvedTheme]);
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<PendingSharedImage[]>([]);
  const [pendingError, setPendingError] = useState(false);
  const sharedTime = useMemo(() => new Intl.DateTimeFormat(locale, {
    hour: 'numeric', minute: '2-digit', second: '2-digit',
  }), [locale]);

  useFocusEffect(useCallback(() => {
    if (process.env.EXPO_OS !== 'ios') return;
    let active = true;
    let updating = false;
    const refresh = async () => {
      if (updating) return;
      updating = true;
      try {
        const images = await listPendingSharedImages();
        if (active) {
          setPending(images);
          setPendingError(false);
        }
      } catch {
        if (active) {
          setPending([]);
          setPendingError(true);
        }
      } finally {
        updating = false;
      }
    };
    void refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, []));

  const selectImage = async () => {
    if (selecting) return;
    setSelecting(true);
    setError(false);
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: false,
        quality: 1,
      });
      const uri = result.assets?.[0]?.uri;
      if (result.canceled) return;
      if (!uri?.startsWith('file://')) {
        setError(true);
        return;
      }
      if (process.env.EXPO_OS === 'ios') {
        selectImageForScan({ kind: 'photo', uri });
        router.replace('/');
      } else {
        router.replace({ pathname: '/', params: { imageUri: uri } });
      }
    } catch {
      setError(true);
    } finally {
      setSelecting(false);
    }
  };

  return <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.content}>
    <View style={styles.pageIntro}>
      <Text style={styles.eyebrow}>{t.imageScanEyebrow}</Text>
      <Text style={styles.title}>{t.imageScanTitle}</Text>
      <Text style={styles.copy}>{t.imageScanBody}</Text>
    </View>
    {pending.length > 0 && <View style={styles.settingsCard}>
      <View style={styles.settingsSection}>
        <Text accessibilityRole="header" style={styles.settingsLabel}>{t.imageScanShared}</Text>
        {pending.map(({ token, sharedAt }, index) => {
          const label = formatString(t.imageScanSharedItem, { number: index + 1, time: sharedTime.format(sharedAt) });
          return <Pressable key={token} accessibilityRole="button" disabled={selecting} style={styles.secondary} onPress={() => {
            selectImageForScan({ kind: 'shared', token });
            router.replace('/');
          }}><Text style={styles.secondaryText}>{label}</Text></Pressable>;
        })}
      </View>
    </View>}
    <View style={styles.settingsCard}>
      <View style={styles.settingsSection}>
        {pendingError && <Text accessibilityLiveRegion="polite" style={styles.status}>{t.sharedImageUnavailable}</Text>}
        <Pressable accessibilityRole="button" accessibilityLabel={t.imageScanChoose} accessibilityState={{ busy: selecting }} disabled={selecting} style={styles.primary} onPress={() => { void selectImage(); }}><Text style={styles.primaryText}>{selecting ? t.imageScanChoosing : t.imageScanChoose}</Text></Pressable>
        {error && <Text accessibilityLiveRegion="polite" style={styles.status}>{t.imageScanUnavailable}</Text>}
        <Pressable accessibilityRole="button" accessibilityLabel={t.imageScanBack} style={styles.secondary} onPress={() => router.replace('/')}><Text style={styles.secondaryText}>{t.imageScanBack}</Text></Pressable>
      </View>
    </View>
  </ScrollView>;
}
