import { m } from "./paraglide/messages.js";
import { useRuntime } from "./RemoteRuntime";
import { useOptionalAuthSession } from "./product/AuthSession";
import { isCloudHostEnvironment } from "./product/CloudWorkspace";

export type DesktopOs = "mac" | "windows" | "other";

export function detectDesktopOs(nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined): DesktopOs {
  if (!nav) return "other";
  const uaPlatform = (nav as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? "";
  const raw = `${uaPlatform} ${nav.platform ?? ""} ${nav.userAgent ?? ""}`.toLowerCase();
  if (raw.includes("mac")) return "mac";
  if (raw.includes("win")) return "windows";
  return "other";
}

export function revealInFileManagerLabel(os: DesktopOs = detectDesktopOs()): string {
  if (os === "mac") return m.sidebar_reveal_project();
  if (os === "windows") return m.sidebar_reveal_project_windows();
  return m.file_viewer_reveal_in_file_manager();
}

/** 仅在本地桌面客户端 / 本机运行时允许调用系统文件管理器与展示本机路径；云端与远端工作区隐藏。 */
export function useCanUseLocalFileActions(personal = false): boolean {
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  return !personal && !isCloudHostEnvironment(auth?.accountUrl, runtime.version) && runtime.kind === "local";
}
