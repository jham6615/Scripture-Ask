import { openBrowserAsync } from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Fonts, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { fetchLicensedVersions, licensedInfo } from '@/lib/bible/licensed';
import type { VersionMeta } from '@/lib/bible/versions';

/**
 * The copyright page the NLT's licence asks for: opened from the notice under each chapter, it names the
 * version, its abbreviation and its publisher, and links to the publisher's site.
 */
export default function BibleCopyrightScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [licensed, setLicensed] = useState<VersionMeta[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetchLicensedVersions().then((list) => {
      if (!cancelled) setLicensed(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + Spacing.five, paddingBottom: insets.bottom + Spacing.four },
      ]}
    >
      <Text style={[styles.title, { color: theme.text, fontFamily: Fonts.serif }]}>Bible copyright</Text>

      {licensed.map((v) => {
        const info = licensedInfo(v.code);
        if (!info) return null;
        return (
          <View key={v.code} style={styles.entry}>
            <Text style={[styles.name, { color: theme.text }]}>{`${v.name} (${v.code.toUpperCase()})`}</Text>
            {v.copyright ? <Text style={[styles.body, { color: theme.text }]}>{v.copyright}</Text> : null}
            <Text style={[styles.body, { color: theme.textSecondary }]}>
              This text may not be quoted in a publication released under a Creative Commons license, and may not be
              translated into another language.
            </Text>
            <Pressable onPress={() => void openBrowserAsync(info.url)} accessibilityRole="link" hitSlop={8}>
              <Text style={[styles.link, { color: theme.text }]}>{`${info.publisher}: ${info.url.replace('https://www.', '')}`}</Text>
            </Pressable>
          </View>
        );
      })}

      <View style={styles.entry}>
        <Text style={[styles.name, { color: theme.text }]}>Berean Standard Bible (BSB)</Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          Dedicated to the public domain. From bereanbible.com.
        </Text>
      </View>
      <View style={styles.entry}>
        <Text style={[styles.name, { color: theme.text }]}>World English Bible (WEB)</Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>Public domain.</Text>
      </View>

      <Pressable
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        accessibilityRole="button"
        style={[styles.done, { backgroundColor: theme.text }]}
      >
        <Text style={[styles.doneText, { color: theme.background }]}>Done</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: Spacing.four, gap: Spacing.four },
  title: { fontSize: 28, fontWeight: '700' },
  entry: { gap: Spacing.one },
  name: { fontSize: 16, fontWeight: '700' },
  body: { fontSize: 14, lineHeight: 20 },
  link: { fontSize: 14, fontWeight: '600', textDecorationLine: 'underline' },
  done: { borderRadius: 14, paddingVertical: Spacing.three, alignItems: 'center' },
  doneText: { fontSize: 16, fontWeight: '700' },
});
