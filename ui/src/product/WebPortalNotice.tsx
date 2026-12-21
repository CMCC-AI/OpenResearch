import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";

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
  title = "请在网页管理后台操作",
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
          当前平台地址：{homeUrl ? homeUrl.replace(/\/$/, "") : "未配置"}。若平台部署在{" "}
          <code className="font-mono">/mobilesci</code> 等子路径下，请先点击“打开平台首页”登录后再进入对应页面。
          {!targetUrl && (
            <>
              {" "}
              <Link to="/settings/account" className="text-primary no-underline hover:underline">
                前往设置平台地址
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
            <span>打开平台首页</span>
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {!compact && (
          <Link
            to="/settings/account"
            className="inline-flex h-9 items-center rounded-lg border border-border-variant px-3 text-sm text-subtext no-underline transition-colors hover:bg-surface hover:text-text"
          >
            核对平台地址
          </Link>
        )}
        {showCasesBackLink && (
          <Link
            to="/cases"
            className="inline-flex h-9 items-center px-2 text-sm text-primary no-underline hover:underline"
          >
            返回案例集
          </Link>
        )}
      </div>
    </section>
  );
}
