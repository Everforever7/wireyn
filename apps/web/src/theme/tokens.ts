export type ThemeMode = "light" | "dark" | "system";
export type ThemeDensity = "comfortable" | "compact";

/**
 * Core palette shared verbatim with apps/mobile/src/theme/tokens.ts, plus
 * reserved extension tokens for desktop/web layouts and future theme packs.
 */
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
  // Reserved extension slots for theme packs & desktop shells
  sidebarBg: string;
  surfaceElevated: string;
  accentSoft: string;
  focusRing: string;
  codeBg: string;
  codeText: string;
};

export type ThemeSpacing = {
  xs: number;
  sm: number;
  md: number;
  lg: number;
  xl: number;
  xxl: number;
};

export type ThemeRadii = {
  sm: number;
  md: number;
  lg: number;
  xl: number;
  pill: number;
};

export type ThemeTypography = {
  fontSans: string;
  fontMono: string;
  titleSize: number;
  headingSize: number;
  bodySize: number;
  captionSize: number;
  microSize: number;
};

export type ThemeShadows = {
  subtle: string;
  elevated: string;
  drawer: string;
};

export type ThemePack = {
  id: string;
  name: string;
  description: string;
  light: ColorPalette;
  dark: ColorPalette;
  typography?: Partial<ThemeTypography>;
  radii?: Partial<ThemeRadii>;
  density?: ThemeDensity;
  /** Reserved for future theme wallpapers (URL or CSS gradient). */
  wallpaper?: {
    light?: string;
    dark?: string;
  };
  /** Reserved escape hatch for custom theme pack CSS variables. */
  customCssVars?: Record<string, string>;
};

export type ThemeOverride = {
  light?: Partial<ColorPalette>;
  dark?: Partial<ColorPalette>;
  typography?: Partial<ThemeTypography>;
  radii?: Partial<ThemeRadii>;
  wallpaper?: {
    light?: string;
    dark?: string;
  };
  customCssVars?: Record<string, string>;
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
  sidebarBg: "#F5F3EF",
  surfaceElevated: "#FFFFFF",
  accentSoft: "rgba(31, 41, 55, 0.08)",
  focusRing: "rgba(31, 41, 55, 0.28)",
  codeBg: "#F2F0EC",
  codeText: "#18181B",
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
  sidebarBg: "#151518",
  surfaceElevated: "#202026",
  accentSoft: "rgba(228, 228, 231, 0.12)",
  focusRing: "rgba(228, 228, 231, 0.32)",
  codeBg: "#1F1F25",
  codeText: "#F4F4F5",
};

export const SPACING_COMFORTABLE: ThemeSpacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 28,
};

export const SPACING_COMPACT: ThemeSpacing = {
  xs: 3,
  sm: 6,
  md: 10,
  lg: 12,
  xl: 16,
  xxl: 22,
};

export const RADII: ThemeRadii = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 22,
  pill: 999,
};

export const TYPOGRAPHY: ThemeTypography = {
  fontSans:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
  fontMono:
    'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  titleSize: 20,
  headingSize: 16,
  bodySize: 15,
  captionSize: 13,
  microSize: 11,
};

export const LIGHT_SHADOWS: ThemeShadows = {
  subtle: "0 2px 8px rgba(24, 24, 27, 0.05)",
  elevated: "0 10px 28px rgba(24, 24, 27, 0.10)",
  drawer: "4px 0 24px rgba(24, 24, 27, 0.14)",
};

export const DARK_SHADOWS: ThemeShadows = {
  subtle: "0 2px 10px rgba(0, 0, 0, 0.28)",
  elevated: "0 12px 32px rgba(0, 0, 0, 0.44)",
  drawer: "4px 0 28px rgba(0, 0, 0, 0.56)",
};

export const DEFAULT_THEME_PACK: ThemePack = {
  id: "wireyn-default",
  name: "Wireyn 默认",
  description: "与移动端一致的暖纸浅色与曜石深色极简主题。",
  light: LIGHT_COLORS,
  dark: DARK_COLORS,
  density: "comfortable",
};

export const BUILTIN_THEME_PACKS: ThemePack[] = [DEFAULT_THEME_PACK];

export type ResolvedTheme = {
  mode: ThemeMode;
  packId: string;
  isDark: boolean;
  density: ThemeDensity;
  colors: ColorPalette;
  spacing: ThemeSpacing;
  radii: ThemeRadii;
  typography: ThemeTypography;
  shadows: ThemeShadows;
  wallpaper: string;
  customCssVars: Record<string, string>;
  motionMs: {
    fast: number;
    normal: number;
  };
};

export function resolveTheme(options: {
  mode: ThemeMode;
  isDark: boolean;
  reduceMotion: boolean;
  pack?: ThemePack;
  density?: ThemeDensity;
  override?: ThemeOverride;
}): ResolvedTheme {
  const pack = options.pack ?? DEFAULT_THEME_PACK;
  const density = options.density ?? pack.density ?? "comfortable";
  const baseColors = options.isDark ? pack.dark : pack.light;
  const overrideColors = options.isDark ? options.override?.dark : options.override?.light;
  const colors: ColorPalette = { ...baseColors, ...(overrideColors ?? {}) };
  const spacing = density === "compact" ? SPACING_COMPACT : SPACING_COMFORTABLE;
  const radii: ThemeRadii = { ...RADII, ...(pack.radii ?? {}), ...(options.override?.radii ?? {}) };
  const typography: ThemeTypography = {
    ...TYPOGRAPHY,
    ...(pack.typography ?? {}),
    ...(options.override?.typography ?? {}),
  };
  const shadows = options.isDark ? DARK_SHADOWS : LIGHT_SHADOWS;
  const wallpaper =
    (options.isDark ? options.override?.wallpaper?.dark : options.override?.wallpaper?.light) ??
    (options.isDark ? pack.wallpaper?.dark : pack.wallpaper?.light) ??
    "none";
  const customCssVars: Record<string, string> = {
    ...(pack.customCssVars ?? {}),
    ...(options.override?.customCssVars ?? {}),
  };
  return {
    mode: options.mode,
    packId: pack.id,
    isDark: options.isDark,
    density,
    colors,
    spacing,
    radii,
    typography,
    shadows,
    wallpaper,
    customCssVars,
    motionMs: {
      fast: options.reduceMotion ? 0 : 140,
      normal: options.reduceMotion ? 0 : 220,
    },
  };
}

function camelToKebab(value: string): string {
  return value.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

export function toCssVariables(theme: ResolvedTheme): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, val] of Object.entries(theme.colors)) {
    vars[`--wireyn-${camelToKebab(key)}`] = val;
  }
  for (const [key, val] of Object.entries(theme.spacing)) {
    vars[`--wireyn-space-${key}`] = `${val}px`;
  }
  for (const [key, val] of Object.entries(theme.radii)) {
    vars[`--wireyn-radius-${key}`] = `${val}px`;
  }
  vars["--wireyn-font-sans"] = theme.typography.fontSans;
  vars["--wireyn-font-mono"] = theme.typography.fontMono;
  vars["--wireyn-text-title"] = `${theme.typography.titleSize}px`;
  vars["--wireyn-text-heading"] = `${theme.typography.headingSize}px`;
  vars["--wireyn-text-body"] = `${theme.typography.bodySize}px`;
  vars["--wireyn-text-caption"] = `${theme.typography.captionSize}px`;
  vars["--wireyn-text-micro"] = `${theme.typography.microSize}px`;
  vars["--wireyn-shadow-subtle"] = theme.shadows.subtle;
  vars["--wireyn-shadow-elevated"] = theme.shadows.elevated;
  vars["--wireyn-shadow-drawer"] = theme.shadows.drawer;
  vars["--wireyn-motion-fast"] = `${theme.motionMs.fast}ms`;
  vars["--wireyn-motion-normal"] = `${theme.motionMs.normal}ms`;
  vars["--wireyn-wallpaper"] = theme.wallpaper;
  for (const [key, val] of Object.entries(theme.customCssVars)) {
    vars[key.startsWith("--") ? key : `--wireyn-custom-${camelToKebab(key)}`] = val;
  }
  return vars;
}
