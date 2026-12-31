import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { m } from "../paraglide/messages.js";

export function buildWebPortalUrl(rawBase: string, path: string): string | null {
  const trimmed = rawBase.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(path, trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function WebPortalNotice({
  accountUrl,
  targetPath,
  headingId = "web-portal-notice-title",
  title = m.portal_notice_default_title(),
  description,
  openLabel,
  note,
  showCasesBackLink = true,
  compact = false,
}: {
  accountUrl: string;
  targetPath: string;
  headingId?: string;
  title?: string;
  description: string;
  openLabel: string;
  note?: string;
  showCasesBackLink?: boolean;
  compact?: boolean;
}) {
  const targetUrl = buildWebPortalUrl(accountUrl, targetPath);
  const homeUrl = buildWebPortalUrl(accountUrl, "/");

  return (
    <section
      aria-labelledby={headingId}
      className={
        compact
          ? "flex flex-col gap-3 rounded-xl border border-border bg-background p-5"
          : "flex flex-col gap-4 rounded-xl border border-border bg-background p-6 shadow-xs"
      }
    >
      <div className="flex flex-col gap-2">
        <h2
          id={headingId}
          className={
            compact
              ? "m-0 text-lg font-semibold text-text"
              : "m-0 text-base font-semibold text-text"
          }
        >
          {title}
        </h2>
        <p className="m-0 text-sm leading-relaxed text-subtext">{description}</p>
        {note && (
          <p
            role="note"
            className="m-0 rounded-lg border border-border-variant bg-surface/60 px-3 py-2 text-xs text-subtext"
          >
            {note}
          </p>
        )}
        <p className="m-0 text-xs text-muted">
          {m.portal_notice_address({ url: homeUrl ? homeUrl.replace(/\/$/, "") : m.portal_notice_unconfigured() })}{" "}
          {m.portal_notice_subpath_hint()}
          {!targetUrl && (
            <>
              {" "}
              <Link to="/settings/account" className="text-primary no-underline hover:underline">
                {m.portal_notice_configure_url()}
              </Link>
            </>
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3 pt-1">
        {targetUrl && (
          <a
            href={targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-medium text-background no-underline transition-colors hover:bg-primary-hover"
          >
            <span>{openLabel}</span>
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {homeUrl && (
          <a
            href={homeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-4 text-sm font-medium text-text no-underline transition-colors hover:bg-surface"
          >
            <span>{m.portal_notice_open_home()}</span>
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {!compact && (
          <Link
            to="/settings/account"
            className="inline-flex h-9 items-center rounded-lg border border-border-variant px-3 text-sm text-subtext no-underline transition-colors hover:bg-surface hover:text-text"
          >
            {m.portal_notice_verify_url()}
          </Link>
        )}
        {showCasesBackLink && (
          <Link
            to="/cases"
            className="inline-flex h-9 items-center px-2 text-sm text-primary no-underline hover:underline"
          >
            {m.portal_notice_back_cases()}
          </Link>
        )}
      </div>
    </section>
  );
}
