"use client";

/**
 * Light/Dark theme context defaulting to KingsCode's warm editorial light canvas
 * with localStorage persistence and zero-flash hydration script in layout.tsx.
 */

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export type SiteTheme = "light" | "dark";

interface ThemeContextValue {
  readonly theme: SiteTheme;
  readonly toggleTheme: () => void;
  readonly setTheme: (next: SiteTheme) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "light",
  toggleTheme: () => {},
  setTheme: () => {},
});

const STORAGE_KEY = "kingscode-marketing-theme";
const THEME_COLORS: Record<SiteTheme, string> = { light: "#c7eaff", dark: "#040d32" };

// Keep the browser chrome in step with the site theme. The initial hints come
// from the viewport metadata (OS preference); once the visitor picks a theme,
// replace them with a single authoritative tag.
function syncThemeColor(next: SiteTheme) {
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.remove();
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = THEME_COLORS[next];
  document.head.append(meta);
}

export function ThemeProvider({ children }: { readonly children: ReactNode }) {
  const [theme, setThemeState] = useState<SiteTheme>("light");

  useEffect(() => {
    const isDark = document.documentElement.classList.contains("dark");
    setThemeState(isDark ? "dark" : "light");
  }, []);

  function applyTheme(next: SiteTheme) {
    setThemeState(next);
    syncThemeColor(next);
    const root = document.documentElement;
    if (next === "dark") {
      root.classList.add("dark");
      root.style.colorScheme = "dark";
    } else {
      root.classList.remove("dark");
      root.style.colorScheme = "light";
    }
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage errors in private browsing.
    }
  }

  function toggleTheme() {
    applyTheme(theme === "light" ? "dark" : "light");
  }

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme: applyTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useSiteTheme() {
  return useContext(ThemeContext);
}
