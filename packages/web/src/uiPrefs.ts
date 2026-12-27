// Client-side appearance preferences for the settings center (ADR-014).
// Stored in localStorage only (per browser); applied as CSS variables on <html>.

export type ThemePref = "system" | "light" | "dark";
export type FontScale = "100" | "110" | "115" | "120" | "125" | "150";

export interface AccentPreset {
  id: string;
  label: string;
  light: string;
  dark: string;
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { id: "indigo", label: "靛蓝", light: "#6366f1", dark: "#818cf8" },
  { id: "blue", label: "蓝色", light: "#2563eb", dark: "#60a5fa" },
  { id: "teal", label: "青绿", light: "#0d9488", dark: "#2dd4bf" },
  { id: "green", label: "绿色", light: "#16a34a", dark: "#4ade80" },
  { id: "orange", label: "橙色", light: "#ea580c", dark: "#fb923c" },
  { id: "pink", label: "粉色", light: "#db2777", dark: "#f472b6" },
  { id: "violet", label: "紫色", light: "#7c3aed", dark: "#a78bfa" },
];

export const FONT_SCALES: FontScale[] = ["100", "110", "115", "120", "125", "150"];

export interface UiPrefs {
  theme: ThemePref;
  accent: string;
  fontSize: FontScale;
}

const STORAGE_KEY = "reprise-lab.uiPrefs";

export function defaultUiPrefs(): UiPrefs {
  return { theme: "system", accent: "blue", fontSize: "100" };
}

export function loadUiPrefs(): UiPrefs {
  const base = defaultUiPrefs();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<UiPrefs> | null;
    if (!parsed || typeof parsed !== "object") return base;
    const theme: ThemePref = parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "system" ? parsed.theme : base.theme;
    const accent = ACCENT_PRESETS.some((p) => p.id === parsed.accent) ? (parsed.accent as string) : base.accent;
    const fontSize = FONT_SCALES.includes(parsed.fontSize as FontScale) ? (parsed.fontSize as FontScale) : base.fontSize;
    return { theme, accent, fontSize };
  } catch {
    return base;
  }
}

export function saveUiPrefs(prefs: UiPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable (private mode etc.): preferences stay in-memory only
  }
}

export function prefersDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

export function applyUiPrefs(prefs: UiPrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (prefs.theme === "system") delete root.dataset.theme;
  else root.dataset.theme = prefs.theme;
  const dark = prefs.theme === "dark" || (prefs.theme === "system" && prefersDark());
  const preset = ACCENT_PRESETS.find((p) => p.id === prefs.accent) ?? ACCENT_PRESETS[1]!;
  const accent = dark ? preset.dark : preset.light;
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-soft", `color-mix(in srgb, ${accent} 18%, transparent)`);
  root.style.setProperty("--user-bubble", preset.light);
  root.style.fontSize = `${prefs.fontSize}%`;
}
