import { useSyncExternalStore } from "react";

export type DesktopPlatform = "macos" | "windows" | "linux" | "web";
export type SettingsDensity = "comfortable" | "compact";

export function isNativeDesktop(): boolean {
  return typeof window !== "undefined" && "__ORX_DESKTOP__" in window;
}

export function desktopPlatform(): DesktopPlatform {
  if (typeof window === "undefined") return "web";
  const win = window as unknown as {
    __ORX_DESKTOP__?: boolean;
    __ORX_DESKTOP_PLATFORM__?: string;
    __ORX_MAC_TITLEBAR__?: boolean;
    __ORX_WIN_TITLEBAR__?: boolean;
  };
  if (win.__ORX_DESKTOP_PLATFORM__ === "macos" || win.__ORX_MAC_TITLEBAR__) return "macos";
  if (win.__ORX_DESKTOP_PLATFORM__ === "windows" || win.__ORX_WIN_TITLEBAR__) return "windows";
  if (win.__ORX_DESKTOP_PLATFORM__ === "linux") return "linux";
  if (win.__ORX_DESKTOP__) {
    if (/Mac/i.test(navigator.platform)) return "macos";
    if (/Win/i.test(navigator.platform)) return "windows";
    return "linux";
  }
  return "web";
}

export function sendDesktopIpc(message: string): void {
  if (typeof window === "undefined") return;
  const win = window as unknown as { ipc?: { postMessage: (msg: string) => void } };
  win.ipc?.postMessage(message);
}

const DENSITY_KEY = "orx:settings-density";
let density: SettingsDensity = readDensity();
const densityListeners = new Set<() => void>();

function readDensity(): SettingsDensity {
  if (typeof window === "undefined") return "comfortable";
  try {
    return localStorage.getItem(DENSITY_KEY) === "compact" ? "compact" : "comfortable";
  } catch {
    return "comfortable";
  }
}

function applyDensity(): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.settingsDensity = density;
}

export function setSettingsDensity(next: SettingsDensity): void {
  density = next;
  try {
    localStorage.setItem(DENSITY_KEY, next);
  } catch {
    // Ignore storage errors in restricted environments.
  }
  applyDensity();
  for (const listener of densityListeners) listener();
}

applyDensity();

export function useSettingsDensity(): [SettingsDensity, (next: SettingsDensity) => void] {
  const value = useSyncExternalStore<SettingsDensity>(
    (listener) => {
      densityListeners.add(listener);
      return () => densityListeners.delete(listener);
    },
    () => density,
    () => "comfortable",
  );
  return [value, setSettingsDensity];
}

export function settingsShortcutLabel(): string {
  if (typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)) {
    return "⌘,";
  }
  return "Ctrl+,";
}
