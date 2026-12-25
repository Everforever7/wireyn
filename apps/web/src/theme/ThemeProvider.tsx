import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import {
  BUILTIN_THEME_PACKS,
  DEFAULT_THEME_PACK,
  resolveTheme,
  toCssVariables,
  type ResolvedTheme,
  type ThemeDensity,
  type ThemeMode,
  type ThemeOverride,
  type ThemePack,
} from "./tokens.ts";

const THEME_MODE_KEY = "wireyn.theme.mode";
const THEME_PACK_KEY = "wireyn.theme.pack";
const THEME_DENSITY_KEY = "wireyn.theme.density";

type ThemeContextValue = {
  theme: ResolvedTheme;
  mode: ThemeMode;
  packId: string;
  density: ThemeDensity;
  packs: ThemePack[];
  setMode: (mode: ThemeMode) => void;
  setPackId: (id: string) => void;
  setDensity: (density: ThemeDensity) => void;
  setCustomOverride: (override: ThemeOverride | undefined) => void;
  reduceMotion: boolean;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    const saved = safeGet(THEME_MODE_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  });
  const [packId, setPackIdState] = useState<string>(() => {
    const saved = safeGet(THEME_PACK_KEY);
    return saved && BUILTIN_THEME_PACKS.some((p) => p.id === saved)
      ? saved
      : DEFAULT_THEME_PACK.id;
  });
  const [density, setDensityState] = useState<ThemeDensity>(() => {
    const saved = safeGet(THEME_DENSITY_KEY);
    return saved === "compact" || saved === "comfortable" ? saved : "comfortable";
  });
  const [customOverride, setCustomOverride] = useState<ThemeOverride | undefined>(undefined);
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (!window.matchMedia) return;
    const schemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onScheme = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    const onMotion = (e: MediaQueryListEvent) => setReduceMotion(e.matches);
    schemeQuery.addEventListener("change", onScheme);
    motionQuery.addEventListener("change", onMotion);
    return () => {
      schemeQuery.removeEventListener("change", onScheme);
      motionQuery.removeEventListener("change", onMotion);
    };
  }, []);

  const pack = useMemo(
    () => BUILTIN_THEME_PACKS.find((p) => p.id === packId) ?? DEFAULT_THEME_PACK,
    [packId],
  );
  const isDark = mode === "system" ? systemDark : mode === "dark";

  const theme = useMemo(
    () =>
      resolveTheme({
        mode,
        isDark,
        reduceMotion,
        pack,
        density,
        override: customOverride,
      }),
    [mode, isDark, reduceMotion, pack, density, customOverride],
  );

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme.isDark ? "dark" : "light");
    root.setAttribute("data-theme-pack", theme.packId);
    root.setAttribute("data-density", theme.density);
    const vars = toCssVariables(theme);
    const appliedKeys: string[] = [];
    for (const [k, v] of Object.entries(vars)) {
      root.style.setProperty(k, v);
      appliedKeys.push(k);
    }
    root.style.backgroundColor = theme.colors.bg;
    root.style.color = theme.colors.text;
    return () => {
      for (const k of appliedKeys) {
        if (k.startsWith("--wireyn-custom-")) {
          root.style.removeProperty(k);
        }
      }
    };
  }, [theme]);

  const setMode = (next: ThemeMode) => {
    setModeState(next);
    safeSet(THEME_MODE_KEY, next);
  };
  const setPackId = (next: string) => {
    setPackIdState(next);
    safeSet(THEME_PACK_KEY, next);
  };
  const setDensity = (next: ThemeDensity) => {
    setDensityState(next);
    safeSet(THEME_DENSITY_KEY, next);
  };

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      mode,
      packId,
      density,
      packs: BUILTIN_THEME_PACKS,
      setMode,
      setPackId,
      setDensity,
      setCustomOverride,
      reduceMotion,
    }),
    [theme, mode, packId, density, reduceMotion],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used inside ThemeProvider");
  return ctx;
}
