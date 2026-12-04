// Light or dark, following the system until the user picks the other one. The choice is stored
// host-only in localStorage and applied as `data-theme` on <html>; the tokens in styles.css do
// the rest with `light-dark()`.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";

export type ThemePreference = "system" | "light" | "dark";
export type ColorScheme = "light" | "dark";

const THEME_STORAGE_KEY = "sprockt:theme";

/** The browser chrome color behind the status bar on phones: the page ground. */
const CHROME_COLOR: Readonly<Record<ColorScheme, string>> = { light: "#ffffff", dark: "#0a0d14" };

export function parsePreference(value: string | null | undefined): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function resolveScheme(preference: ThemePreference, systemScheme: ColorScheme): ColorScheme {
  return preference === "system" ? systemScheme : preference;
}

/** Picking the theme the system already uses goes back to following the system. */
export function preferenceFor(scheme: ColorScheme, systemScheme: ColorScheme): ThemePreference {
  return scheme === systemScheme ? "system" : scheme;
}

function readStored(): ThemePreference {
  try {
    return parsePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function store(preference: ThemePreference): void {
  try {
    if (preference === "system") localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage can be blocked (private windows, site settings); the choice then lasts this visit.
  }
}

const systemQuery = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;
const systemNow = (): ColorScheme => (systemQuery?.matches === false ? "light" : "dark");
const preference = createSubscribable<ThemePreference>(readStored());
const system = createSubscribable<ColorScheme>(systemNow());
const scheme = createSubscribable<ColorScheme>(resolveScheme(preference.getSnapshot(), system.getSnapshot()));

/** The scheme in effect right now, for things CSS cannot reach (the terminal's canvas). */
export const colorScheme: Subscribable<ColorScheme> = scheme;

function metaScheme(media: string, systemScheme: ColorScheme): ColorScheme {
  if (media.includes("light")) return "light";
  if (media.includes("dark")) return "dark";
  return systemScheme;
}

/**
 * Lands every theme color in the same frame. Without it, each control that transitions a color
 * (buttons, links, inputs) fades to the new theme on its own clock after the page around it has
 * already switched. styles.css turns transitions off while `data-theme-switching` is set.
 */
function switchWithoutTransitions(root: HTMLElement, change: () => void): void {
  root.dataset.themeSwitching = "";
  change();
  // Reading layout resolves the new colors now, while transitions are still off.
  void root.offsetWidth;
  delete root.dataset.themeSwitching;
}

function writeExplicitScheme(root: HTMLElement, explicit: ColorScheme | undefined): void {
  if (explicit === undefined) {
    delete root.dataset.theme;
    delete root.dataset.wbColorScheme;
    return;
  }
  root.dataset.theme = explicit;
  root.dataset.wbColorScheme = explicit;
}

/** Writes the document first, so effects that read resolved CSS colors see the new theme. */
function applyToDocument(next: ThemePreference, systemScheme: ColorScheme): void {
  const root = document.documentElement;
  const explicit = next === "system" ? undefined : next;
  // Startup and every surface that mounts re-apply the stored choice; only a real change pays for the flush.
  if (root.dataset.theme !== explicit || root.dataset.wbColorScheme !== explicit) {
    switchWithoutTransitions(root, () => writeExplicitScheme(root, explicit));
  }
  // index.html has one theme-color per system scheme; an explicit choice sets both to its color.
  const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (metas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
    metas.push(meta);
  }
  for (const meta of metas) {
    meta.content = CHROME_COLOR[resolveScheme(next, metaScheme(meta.media, systemScheme))];
  }
}

/** The two-state toggle: show the page in `scheme`. */
export function setColorScheme(nextScheme: ColorScheme): void {
  const currentSystem = system.getSnapshot();
  const next = preferenceFor(nextScheme, currentSystem);
  store(next);
  applyToDocument(next, currentSystem);
  preference.set(next);
  scheme.set(resolveScheme(next, currentSystem));
}

let started = false;

/** Applies the stored choice and follows system changes. Call once at startup. */
export function applyStoredTheme(): void {
  applyToDocument(preference.getSnapshot(), system.getSnapshot());
  if (started) return;
  started = true;
  systemQuery?.addEventListener("change", () => {
    const nextSystem = systemNow();
    const currentPreference = preference.getSnapshot();
    applyToDocument(currentPreference, nextSystem);
    system.set(nextSystem);
    scheme.set(resolveScheme(currentPreference, nextSystem));
  });
}
