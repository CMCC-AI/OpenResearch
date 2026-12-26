import { Monitor, X } from "lucide-react";
import { useEffect, useState } from "react";
import { appHref } from "../appBasePath";
import { m } from "../paraglide/messages.js";

import { ButtonLink, IconButton } from "./ui";

const DISMISSED_KEY = "desktop-app-banner-dismissed-on";

// Null when the platform names no asset: send the viewer to the download center.
function platformAlias(): string | null {
  const platform = navigator.platform;
  if (/Mac/.test(platform)) return "macos";
  if (/Win/.test(platform)) return "windows";
  if (/Linux x86_64/.test(platform)) return "linux-x64";
  if (/Linux aarch64/.test(platform)) return "linux-arm64";
  return null;
}

// Dismissing lasts until the viewer's next calendar day.
function today(): string {
  return new Date().toDateString();
}

function dismissedToday(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === today();
  } catch {
    return false;
  }
}

/** Points browser-dashboard users at the desktop app, which reads the same projects. */
export function DesktopAppBanner() {
  const [dismissed, setDismissed] = useState(dismissedToday);
  // Dashboards stay open for days: re-check when the tab comes back.
  useEffect(() => {
    const recheck = () => setDismissed(dismissedToday());
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);
  if ("__ORX_DESKTOP__" in window || dismissed) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISSED_KEY, today());
    } catch {
      // Storage is off: the banner returns on the next load.
    }
    setDismissed(true);
  };

  const alias = platformAlias();
  return (
    <div className="desktop-app-banner flex items-center gap-2 shrink-0 py-1.5 px-3.5 text-sm text-text bg-accent-blue-subtle border-b border-b-accent-blue-border">
      <Monitor size={13} className="shrink-0 text-accent-blue-strong" />
      <span className="min-w-0">{m.desktop_app_banner_text()}</span>
      <ButtonLink
        size="small"
        href={alias ? `/downloads/latest/${alias}` : appHref("/download")}
      >
        {m.desktop_app_banner_download()}
      </ButtonLink>
      <IconButton type="button" size="small" className="ms-auto" aria-label={m.desktop_app_banner_dismiss()} onClick={dismiss}>
        <X size={13} />
      </IconButton>
    </div>
  );
}
