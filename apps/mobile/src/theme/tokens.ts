export type ThemeMode = "light" | "dark" | "system";

export type ColorPalette = {
  bg: string;
  surface: string;
  surfaceMuted: string;
  border: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentText: string;
  userBubble: string;
  userBubbleText: string;
  tempBannerBg: string;
  tempBannerText: string;
  statusAttention: string;
  statusAttentionBg: string;
  statusRunning: string;
  statusRunningBg: string;
  statusSuccess: string;
  statusSuccessBg: string;
  statusDanger: string;
  statusDangerBg: string;
  statusMuted: string;
  statusMutedBg: string;
  overlay: string;
};

export const LIGHT_COLORS: ColorPalette = {
  bg: "#FAF9F7",
  surface: "#FFFFFF",
  surfaceMuted: "#F2F0EC",
  border: "#E6E2DC",
  text: "#18181B",
  textSecondary: "#52525B",
  textMuted: "#8A8A93",
  accent: "#1F2937",
  accentText: "#FFFFFF",
  userBubble: "#EEEBE5",
  userBubbleText: "#18181B",
  tempBannerBg: "#FEF3C7",
  tempBannerText: "#92400E",
  statusAttention: "#B45309",
  statusAttentionBg: "#FEF3C7",
  statusRunning: "#1D4ED8",
  statusRunningBg: "#DBEAFE",
  statusSuccess: "#15803D",
  statusSuccessBg: "#DCFCE7",
  statusDanger: "#B91C1C",
  statusDangerBg: "#FEE2E2",
  statusMuted: "#52525B",
  statusMutedBg: "#F4F4F5",
  overlay: "rgba(24, 24, 27, 0.36)",
};

export const DARK_COLORS: ColorPalette = {
  bg: "#111113",
  surface: "#1A1A1E",
  surfaceMuted: "#232329",
  border: "#2E2E36",
  text: "#F4F4F5",
  textSecondary: "#B4B4BE",
  textMuted: "#7E7E8A",
  accent: "#E4E4E7",
  accentText: "#111113",
  userBubble: "#26262D",
  userBubbleText: "#F4F4F5",
  tempBannerBg: "#3B2F13",
  tempBannerText: "#FCD34D",
  statusAttention: "#FBBF24",
  statusAttentionBg: "#3B2F13",
  statusRunning: "#60A5FA",
  statusRunningBg: "#172554",
  statusSuccess: "#4ADE80",
  statusSuccessBg: "#142B1E",
  statusDanger: "#F87171",
  statusDangerBg: "#3B1818",
  statusMuted: "#A1A1AA",
  statusMutedBg: "#27272A",
  overlay: "rgba(0, 0, 0, 0.56)",
};

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 28,
} as const;

export const RADII = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 22,
  pill: 999,
} as const;

export const TYPOGRAPHY = {
  title: { fontSize: 20, fontWeight: "600" as const, lineHeight: 26 },
  heading: { fontSize: 16, fontWeight: "600" as const, lineHeight: 22 },
  body: { fontSize: 15, fontWeight: "400" as const, lineHeight: 22 },
  bodyMedium: { fontSize: 15, fontWeight: "500" as const, lineHeight: 22 },
  caption: { fontSize: 13, fontWeight: "400" as const, lineHeight: 18 },
  captionMedium: { fontSize: 13, fontWeight: "500" as const, lineHeight: 18 },
  micro: { fontSize: 11, fontWeight: "500" as const, lineHeight: 14 },
} as const;

export const SHADOWS = {
  subtle: {
    shadowColor: "#000000",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  drawer: {
    shadowColor: "#000000",
    shadowOpacity: 0.16,
    shadowRadius: 16,
    shadowOffset: { width: 4, height: 0 },
    elevation: 8,
  },
} as const;

export type Theme = {
  mode: ThemeMode;
  isDark: boolean;
  colors: ColorPalette;
  spacing: typeof SPACING;
  radii: typeof RADII;
  typography: typeof TYPOGRAPHY;
  shadows: typeof SHADOWS;
  motionMs: {
    fast: number;
    normal: number;
  };
};

export function createTheme(mode: ThemeMode, isDark: boolean, reduceMotion: boolean): Theme {
  return {
    mode,
    isDark,
    colors: isDark ? DARK_COLORS : LIGHT_COLORS,
    spacing: SPACING,
    radii: RADII,
    typography: TYPOGRAPHY,
    shadows: SHADOWS,
    motionMs: {
      fast: reduceMotion ? 0 : 140,
      normal: reduceMotion ? 0 : 220,
    },
  };
}
