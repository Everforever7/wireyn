import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type { ActivityState } from "@wireyn/client";
import { getActivityStatusMeta, type StatusTone } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";

export function useToneColors(tone: StatusTone) {
  const { theme } = useTheme();
  switch (tone) {
    case "attention":
      return { fg: theme.colors.statusAttention, bg: theme.colors.statusAttentionBg };
    case "running":
      return { fg: theme.colors.statusRunning, bg: theme.colors.statusRunningBg };
    case "success":
      return { fg: theme.colors.statusSuccess, bg: theme.colors.statusSuccessBg };
    case "danger":
      return { fg: theme.colors.statusDanger, bg: theme.colors.statusDangerBg };
    case "muted":
      return { fg: theme.colors.statusMuted, bg: theme.colors.statusMutedBg };
  }
}

export function StatusIcon({ state, size = 24 }: { state: ActivityState; size?: number }) {
  const meta = getActivityStatusMeta(state);
  const { fg, bg } = useToneColors(meta.tone);
  return (
    <View
      accessible
      accessibilityLabel={meta.accessibilityLabel}
      style={[
        styles.iconWrap,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: bg },
      ]}
    >
      <Text style={[styles.iconText, { color: fg, fontSize: Math.round(size * 0.54) }]}>
        {meta.icon}
      </Text>
    </View>
  );
}

export function StatusPill({ state }: { state: ActivityState }) {
  const { theme } = useTheme();
  const meta = getActivityStatusMeta(state);
  const { fg, bg } = useToneColors(meta.tone);
  return (
    <View
      accessible
      accessibilityLabel={meta.accessibilityLabel}
      style={[
        styles.pill,
        { backgroundColor: bg, borderRadius: theme.radii.pill },
      ]}
    >
      <Text style={[styles.pillText, { color: fg, fontSize: theme.typography.micro.fontSize }]}>
        {meta.icon} {meta.label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
  iconText: {
    fontWeight: "700",
  },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    alignSelf: "flex-start",
  },
  pillText: {
    fontWeight: "600",
  },
});
