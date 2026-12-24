import { get, patch, post } from "./client";

export type CloseBehavior = "hide" | "tray" | "taskbar" | "quit";
export type ProxyMode = "direct" | "system" | "custom";
export type ProxyProtocol = "http" | "https";
export type ExternalLinkPolicy = "system_browser" | "ask";
export type DownloadPolicy = "ask" | "default_dir";

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface DesktopPrefs {
  rememberWindowBounds: boolean;
  windowBounds?: WindowBounds | null;
  alwaysOnTop: boolean;
  closeBehavior: CloseBehavior;
  confirmQuitWithActiveTasks: boolean;
  zoomFactor: number;
  preventSleepWhileRunning: boolean;
  launchAtLogin: boolean;
  trayEnabled: boolean;
  trayShowActiveCount: boolean;
  desktopNotifications: boolean;
  notificationSound: boolean;
  proxyMode: ProxyMode;
  proxyProtocol: ProxyProtocol;
  proxyHost: string;
  proxyPort: number;
  proxyBypass: string;
  externalLinkPolicy: ExternalLinkPolicy;
  downloadPolicy: DownloadPolicy;
  downloadDir: string;
}

export type DesktopPrefsPatch = Partial<Omit<DesktopPrefs, "windowBounds">>;

export interface DesktopSettingsResponse {
  desktopApp: boolean;
  platform: "macos" | "windows" | "linux";
  activeTasks: number;
  defaultDownloadDir: string;
  prefs: DesktopPrefs;
}

export interface ProxyTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export const getDesktopSettings = (signal?: AbortSignal) =>
  get<DesktopSettingsResponse>("/api/settings/desktop", signal);

export const updateDesktopSettings = (body: DesktopPrefsPatch) =>
  patch<DesktopSettingsResponse>("/api/settings/desktop", body);

export const testDesktopProxy = (body: {
  proxyMode: ProxyMode;
  proxyProtocol: ProxyProtocol;
  proxyHost: string;
  proxyPort: number;
  proxyBypass: string;
}) => post<ProxyTestResult>("/api/settings/desktop/test-proxy", body);

export const openDesktopDir = (target: "data" | "logs" | "downloads") =>
  post<{ ok: boolean; path: string }>("/api/settings/desktop/open-dir", { target });
