import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Globe,
  Laptop,
  ShieldCheck,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Spinner } from "../components/ui";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { useOptionalAuthSession } from "./AuthSession";
import {
  buildPlatformCards,
  detectClientPlatform,
  detectClientPlatformSync,
  fetchClientReleaseHistory,
  fetchLatestClientRelease,
  formatFileSize,
  formatPlatformLinkLabel,
  pickRecommendedArtifact,
  resolveReleaseAssetUrl,
  type ClientPlatformCard,
  type DetectedClientPlatform,
} from "./clientReleases";

type GuideTab = "macos" | "windows" | "linux";
type DetailsTab = "guide" | "compare" | "packages" | "history";
type ArchModalOs = "linux" | "macos" | null;

function formatDate(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function AppleGlyph({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
    </svg>
  );
}

function WindowsGlyph({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3 5.55 10.35 4.5v7.1H3V5.55zm8.25-1.18L21 3v8.6h-9.75V4.37zM3 12.5h7.35v7.05L3 18.5v-6zm8.25 0H21V21l-9.75-1.37V12.5z" />
    </svg>
  );
}

function LinuxGlyph({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.01 2C9.68 2 8.2 3.87 8.2 6.6c0 1.34.33 2.52.27 3.4-.07 1.07-1.57 2.4-2.25 3.95-.6 1.35-.73 2.83-.3 3.9.25.6.7 1.03 1.24 1.2-.08.35-.25.86-.02 1.28.25.44.82.67 1.72.67 1.02 0 1.9-.24 2.38-.52.49.1.99.1 1.48 0 .48.28 1.36.52 2.38.52.9 0 1.47-.23 1.72-.67.23-.42.06-.93-.02-1.28.54-.17.99-.6 1.24-1.2.43-1.07.3-2.55-.3-3.9-.68-1.55-2.18-2.88-2.25-3.95-.06-.88.27-2.06.27-3.4C15.8 3.87 14.34 2 12.01 2zm-1.4 3.4c.42 0 .76.43.76.96 0 .53-.34.96-.76.96s-.76-.43-.76-.96c0-.53.34-.96.76-.96zm2.8 0c.42 0 .76.43.76.96 0 .53-.34.96-.76.96s-.76-.43-.76-.96c0-.53.34-.96.76-.96zm-1.4 2.1c.9 0 1.7.4 1.7.88 0 .48-.8 1.12-1.7 1.12s-1.7-.64-1.7-1.12c0-.48.8-.88 1.7-.88zm0 3.05c1.55 0 2.9 1.65 3.18 3.7.24 1.74-.2 3.32-1.06 4.02-.58-.34-1.35-.47-2.12-.47s-1.54.13-2.12.47c-.86-.7-1.3-2.28-1.06-4.02.28-2.05 1.63-3.7 3.18-3.7z" />
    </svg>
  );
}

function OsGlyph({ os, size = 20 }: { os: "macos" | "windows" | "linux"; size?: number }) {
  if (os === "macos") return <AppleGlyph size={size} />;
  if (os === "windows") return <WindowsGlyph size={size} />;
  return <LinuxGlyph size={size} />;
}

function useClientDownloadData() {
  const auth = useOptionalAuthSession();
  const accountUrl = auth?.accountUrl || (typeof location !== "undefined" ? location.origin : "");
  const [detected, setDetected] = useState<DetectedClientPlatform>(() => detectClientPlatformSync());

  useEffect(() => {
    let active = true;
    void detectClientPlatform().then((info) => {
      if (active) setDetected(info);
    });
    return () => {
      active = false;
    };
  }, []);

  const releaseQuery = useQuery({
    queryKey: ["client-release-latest", accountUrl],
    queryFn: ({ signal }) => fetchLatestClientRelease(accountUrl, signal),
    staleTime: 60_000,
    retry: 1,
  });

  const historyQuery = useQuery({
    queryKey: ["client-release-history", accountUrl],
    queryFn: ({ signal }) => fetchClientReleaseHistory(accountUrl, signal),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const data = releaseQuery.data;
  const manifest = data?.manifest ?? null;
  const baseUrl = data?.downloadBaseUrl || accountUrl;
  const recommended = pickRecommendedArtifact(manifest, detected);
  const channel = data?.channel ?? manifest?.channel ?? "production";
  const isStaging = channel === "staging";
  const isDev = channel === "development";
  const platformCards = useMemo(() => buildPlatformCards(manifest, recommended), [manifest, recommended]);

  const macCards = useMemo(() => platformCards.filter((card) => card.os === "macos"), [platformCards]);
  const winCard = useMemo(() => platformCards.find((card) => card.os === "windows") ?? null, [platformCards]);
  const linuxCards = useMemo(() => platformCards.filter((card) => card.os === "linux"), [platformCards]);

  return {
    auth,
    detected,
    releaseQuery,
    historyQuery,
    data,
    manifest,
    baseUrl,
    recommended,
    channel,
    isStaging,
    isDev,
    platformCards,
    macCards,
    winCard,
    linuxCards,
  };
}

function CopyShaPill({ sha256 }: { sha256: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sha256);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on insecure origins.
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="landing-dl-sha-pill"
      title={m.download_copy_sha_title({ sha: sha256 })}
    >
      {copied ? <Check size={12} className="landing-dl-sha-ok" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{copied ? m.download_copied() : `${sha256.slice(0, 10)}…`}</span>
    </button>
  );
}

function CopyCommandRow({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on insecure origins.
    }
  };
  return (
    <div className="landing-dl-cmd-row">
      <code>{command}</code>
      <button
        type="button"
        className="landing-dl-cmd-copy"
        onClick={() => void copy()}
        aria-label={m.landing_dl_copy_cmd()}
      >
        {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        <span>{copied ? m.download_copied() : m.landing_dl_copy_cmd()}</span>
      </button>
    </div>
  );
}

function handleLinearTabKeys(event: KeyboardEvent<HTMLElement>) {
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(event.key) || (event.target as HTMLElement).getAttribute("role") !== "tab") {
    return;
  }
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || tabs.length === 0) return;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}

export function HeroDownloadDropdown({ onJumpToSection }: { onJumpToSection: () => void }) {
  const { releaseQuery, data, manifest, baseUrl, platformCards } = useClientDownloadData();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pendingFocusFirstRef = useRef(false);
  const triggerId = useId();
  const menuId = useId();

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const canHover = () =>
    typeof window !== "undefined" && window.matchMedia("(hover: hover)").matches;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    if (open && pendingFocusFirstRef.current) {
      pendingFocusFirstRef.current = false;
      const first = menuRef.current?.querySelector<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"]):not(:disabled)',
      );
      first?.focus();
    }
  }, [open]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"]):not(:disabled)',
      ) ?? []),
    ];
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : current < 0
            ? event.key === "ArrowUp"
              ? items.length - 1
              : 0
            : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    event.preventDefault();
    items[next].focus();
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (open) {
        const first = menuRef.current?.querySelector<HTMLElement>(
          '[role="menuitem"]:not([aria-disabled="true"]):not(:disabled)',
        );
        first?.focus();
      } else {
        pendingFocusFirstRef.current = true;
        setOpen(true);
      }
    }
  };

  return (
    <div
      ref={wrapRef}
      className="landing-dl-hero-wrap"
      onMouseEnter={() => {
        if (!canHover()) return;
        clearCloseTimer();
        setOpen(true);
      }}
      onMouseLeave={() => {
        if (!canHover()) return;
        clearCloseTimer();
        closeTimerRef.current = window.setTimeout(() => setOpen(false), 140);
      }}
    >
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="button landing-dl-hero-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          clearCloseTimer();
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <Download size={17} aria-hidden="true" />
        <span>{m.landing_hero_download()}</span>
        <ChevronDown size={15} className="landing-dl-chevron" aria-hidden="true" />
      </button>

      <div
        ref={menuRef}
        id={menuId}
        role="menu"
        aria-labelledby={triggerId}
        className="landing-dl-menu"
        data-open={open ? "true" : "false"}
        hidden={!open}
        onKeyDown={handleMenuKeyDown}
      >
        {manifest && (
          <div className="landing-dl-menu-head">
            <span>{m.download_hero_badge()}</span>
            <code>v{manifest.version}</code>
          </div>
        )}

        {releaseQuery.isPending ? (
          <div className="landing-dl-menu-state" role="status">
            <Spinner />
            <span>{m.download_checking_latest()}</span>
          </div>
        ) : releaseQuery.isError ? (
          <div className="landing-dl-menu-state is-error">
            <span>{m.download_fetch_failed()}</span>
            <button
              type="button"
              className="landing-dl-menu-retry"
              onClick={() => void releaseQuery.refetch()}
            >
              {m.download_retry()}
            </button>
          </div>
        ) : !data?.available || !manifest ? (
          <div className="landing-dl-menu-state">
            <span>{m.download_unavailable()}</span>
          </div>
        ) : (
          <div className="landing-dl-menu-list">
            {platformCards.map((card) =>
              card.artifact ? (
                <a
                  key={card.key}
                  role="menuitem"
                  href={resolveReleaseAssetUrl(baseUrl, card.artifact.url)}
                  className="landing-dl-menu-item"
                  onClick={() => setOpen(false)}
                >
                  <span className="landing-dl-menu-icon">
                    <OsGlyph os={card.os} size={17} />
                  </span>
                  <span className="landing-dl-menu-label">{card.label}</span>
                  {card.isRecommended ? (
                    <span className="landing-dl-menu-current">{m.landing_dl_current_device()}</span>
                  ) : (
                    <span className="landing-dl-menu-size">{formatFileSize(card.artifact.size)}</span>
                  )}
                </a>
              ) : (
                <span
                  key={card.key}
                  role="menuitem"
                  aria-disabled="true"
                  className="landing-dl-menu-item is-disabled"
                >
                  <span className="landing-dl-menu-icon">
                    <OsGlyph os={card.os} size={17} />
                  </span>
                  <span className="landing-dl-menu-label">{card.label}</span>
                  <span className="landing-dl-menu-size">{m.download_not_published()}</span>
                </span>
              ),
            )}
          </div>
        )}

        <hr className="landing-dl-menu-divider" aria-hidden="true" />
        <a
          role="menuitem"
          href="#download"
          className="landing-dl-menu-footer"
          onClick={(event) => {
            event.preventDefault();
            setOpen(false);
            onJumpToSection();
          }}
        >
          <span>{m.landing_dl_more_options()}</span>
          <ArrowDown size={13} aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}

function ArchSelectionDialog({
  os,
  cards,
  baseUrl,
  onClose,
}: {
  os: ArchModalOs;
  cards: ClientPlatformCard[];
  baseUrl: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const osLabel = os === "linux" ? "Linux" : "macOS";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (os) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [os]);

  const published = cards.filter((card) => Boolean(card.artifact));

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="site-dialog landing-dl-arch-dialog"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <button
        type="button"
        className="dialog-close"
        onClick={onClose}
        aria-label={m.landing_modal_close_aria()}
      >
        <X size={20} aria-hidden="true" />
      </button>

      {os && (
        <>
          <h2 id={titleId}>{m.landing_dl_arch_modal_title({ os: osLabel })}</h2>
          <p className="landing-dl-arch-desc">{m.landing_dl_arch_modal_desc()}</p>

          <div className="landing-dl-arch-grid">
            {published.map((card) => {
              const artifact = card.artifact!;
              return (
                <div
                  key={card.key}
                  className={`landing-dl-arch-card ${card.isRecommended ? "is-recommended" : ""}`}
                >
                  <div className="landing-dl-arch-card-head">
                    <OsGlyph os={card.os} size={22} />
                    {card.isRecommended && (
                      <span className="landing-dl-arch-badge">{m.landing_dl_current_device()}</span>
                    )}
                  </div>
                  <strong>{card.label}</strong>
                  <span className="landing-dl-arch-sub">{card.subtitle}</span>
                  <div className="landing-dl-arch-meta">
                    <code>{formatFileSize(artifact.size)}</code>
                    <CopyShaPill sha256={artifact.sha256} />
                  </div>
                  <a
                    href={resolveReleaseAssetUrl(baseUrl, artifact.url)}
                    className="button button-dark landing-dl-arch-btn"
                  >
                    <Download size={15} aria-hidden="true" />
                    <span>{m.landing_dl_download_now()}</span>
                  </a>
                </div>
              );
            })}
          </div>

          <div className={`landing-dl-arch-helper ${os === "linux" ? "has-terminal" : ""}`}>
            <div className="landing-dl-arch-steps">
              <h3>{m.landing_dl_arch_how_title()}</h3>
              <ol>
                <li>
                  <span>1</span>
                  <p>{os === "linux" ? m.landing_dl_linux_arch_step1() : m.landing_dl_macos_arch_step1()}</p>
                </li>
                <li>
                  <span>2</span>
                  <p>{os === "linux" ? m.landing_dl_linux_arch_step2() : m.landing_dl_macos_arch_step2()}</p>
                </li>
              </ol>
            </div>
            {os === "linux" && (
              <div className="landing-dl-arch-terminal">
                <div className="landing-dl-arch-terminal-line">
                  <span className="landing-dl-term-prompt">$</span>
                  <code>uname -m</code>
                </div>
                <div className="landing-dl-term-out">x86_64</div>
                <CopyCommandRow command="uname -m" />
              </div>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}

export function LandingDownloadSection({
  onStartResearch,
  loading = false,
}: {
  onStartResearch: () => void;
  loading?: boolean;
}) {
  const locale = useLocale();
  const {
    auth,
    detected,
    releaseQuery,
    historyQuery,
    data,
    manifest,
    baseUrl,
    recommended,
    isStaging,
    isDev,
    platformCards,
    macCards,
    winCard,
    linuxCards,
  } = useClientDownloadData();

  const [detailsTab, setDetailsTab] = useState<DetailsTab>("guide");
  const [guideTab, setGuideTab] = useState<GuideTab>(() =>
    detected.os === "windows" ? "windows" : detected.os === "linux" ? "linux" : "macos",
  );
  const [archModal, setArchModal] = useState<ArchModalOs>(null);
  const hasHistory = Boolean(historyQuery.data && historyQuery.data.length > 1);

  useEffect(() => {
    if (detected.os === "macos" || detected.os === "windows" || detected.os === "linux") {
      setGuideTab(detected.os);
    }
  }, [detected.os]);

  useEffect(() => {
    if (detailsTab === "history" && !hasHistory) {
      setDetailsTab("guide");
    }
  }, [detailsTab, hasHistory]);

  const macPublished = macCards.filter((card) => Boolean(card.artifact));
  const linuxPublished = linuxCards.filter((card) => Boolean(card.artifact));
  const macPrimary = macPublished.find((card) => card.isRecommended) ?? macPublished[0] ?? null;

  const macHoverMeta =
    macPublished.length >= 2
      ? m.landing_dl_choose_arch()
      : macPrimary?.artifact
        ? formatFileSize(macPrimary.artifact.size)
        : m.download_not_published();

  const winHoverMeta = winCard?.artifact
    ? formatFileSize(winCard.artifact.size)
    : m.download_not_published();

  const linuxHoverMeta =
    linuxPublished.length >= 2
      ? m.landing_dl_choose_arch()
      : linuxPublished[0]?.artifact
        ? formatFileSize(linuxPublished[0].artifact.size)
        : m.download_not_published();

  const tabs: { id: DetailsTab; label: string }[] = [
    { id: "guide", label: m.landing_dl_tab_guide() },
    { id: "compare", label: m.landing_dl_tab_compare() },
    { id: "packages", label: m.landing_dl_tab_packages() },
    ...(hasHistory ? [{ id: "history" as const, label: m.landing_dl_tab_history() }] : []),
  ];

  return (
    <section id="download" className="section landing-dl-section" aria-labelledby="download-title">
      <div className="landing-dl-header">
        <div className="landing-dl-badges">
          <span className="landing-dl-badge">
            <Laptop size={13} aria-hidden="true" />
            <span>{m.download_hero_badge()}</span>
            {manifest && <code>v{manifest.version}</code>}
          </span>
          {isStaging && <span className="landing-dl-badge is-staging">{m.download_channel_staging()}</span>}
          {isDev && <span className="landing-dl-badge is-neutral">{m.download_channel_dev()}</span>}
          {data?.signature && (
            <span className="landing-dl-badge is-signed">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>{m.download_ed25519_signed()}</span>
            </span>
          )}
        </div>
        <h2 id="download-title">{m.download_hero_heading()}</h2>
        <p className="landing-dl-desc">{m.download_hero_desc()}</p>
      </div>

      {isStaging && (
        <div role="note" className="landing-dl-notice is-staging">
          {m.download_staging_note()}
        </div>
      )}

      {releaseQuery.isPending && (
        <div role="status" className="landing-dl-notice is-status">
          <Spinner />
          <span>{m.download_checking_latest()}</span>
        </div>
      )}

      {releaseQuery.isError && (
        <div role="alert" className="landing-dl-notice is-error">
          <span>
            {releaseQuery.error instanceof Error
              ? releaseQuery.error.message
              : m.download_fetch_failed()}
          </span>
          <button
            type="button"
            className="landing-dl-notice-btn"
            onClick={() => void releaseQuery.refetch()}
          >
            {m.download_retry()}
          </button>
        </div>
      )}

      {!releaseQuery.isPending && !releaseQuery.isError && (!data?.available || !manifest) && (
        <div role="status" className="landing-dl-notice is-neutral">
          {m.download_unavailable()}
        </div>
      )}

      <div className={`landing-dl-groups ${releaseQuery.isError ? "is-web-only" : ""}`}>
        {!releaseQuery.isError && (
          <>
            <div className="landing-dl-group">
              <span className="landing-dl-group-label">{m.landing_dl_group_desktop()}</span>
              <div className="landing-dl-tile-row is-desktop">
                {releaseQuery.isPending ? (
                  <>
                    <div className="landing-dl-tile is-disabled is-loading" aria-busy="true">
                      <span className="landing-dl-tile-face is-default">
                        <AppleGlyph size={34} />
                        <strong>macOS</strong>
                        <span className="landing-dl-tile-skeleton" aria-hidden="true" />
                      </span>
                    </div>
                    <div className="landing-dl-tile is-disabled is-loading" aria-busy="true">
                      <span className="landing-dl-tile-face is-default">
                        <WindowsGlyph size={30} />
                        <strong>Windows</strong>
                        <span className="landing-dl-tile-skeleton" aria-hidden="true" />
                      </span>
                    </div>
                    <div className="landing-dl-tile is-disabled is-loading" aria-busy="true">
                      <span className="landing-dl-tile-face is-default">
                        <LinuxGlyph size={34} />
                        <strong>Linux</strong>
                        <span className="landing-dl-tile-skeleton" aria-hidden="true" />
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    {macPublished.length === 1 && macPrimary?.artifact ? (
                      <a
                        href={resolveReleaseAssetUrl(baseUrl, macPrimary.artifact.url)}
                        className={`landing-dl-tile ${detected.os === "macos" ? "is-current" : ""}`}
                      >
                        {detected.os === "macos" && (
                          <span className="landing-dl-tile-ribbon">{m.landing_dl_current_device()}</span>
                        )}
                        <span className="landing-dl-tile-face is-default">
                          <AppleGlyph size={34} />
                          <strong>macOS</strong>
                          <small>{m.landing_dl_macos_sub()}</small>
                        </span>
                        <span className="landing-dl-tile-face is-hover" aria-hidden="true">
                          <span className="landing-dl-arrow-circle">
                            <ArrowDown size={18} />
                          </span>
                          <strong>{m.landing_dl_for_os({ os: "macOS" })}</strong>
                          <small>{macHoverMeta}</small>
                        </span>
                      </a>
                    ) : macPublished.length >= 2 ? (
                      <button
                        type="button"
                        onClick={() => setArchModal("macos")}
                        className={`landing-dl-tile ${detected.os === "macos" ? "is-current" : ""}`}
                      >
                        {detected.os === "macos" && (
                          <span className="landing-dl-tile-ribbon">{m.landing_dl_current_device()}</span>
                        )}
                        <span className="landing-dl-tile-face is-default">
                          <AppleGlyph size={34} />
                          <strong>macOS</strong>
                          <small>{m.landing_dl_macos_sub()}</small>
                        </span>
                        <span className="landing-dl-tile-face is-hover" aria-hidden="true">
                          <span className="landing-dl-arrow-circle">
                            <ArrowDown size={18} />
                          </span>
                          <strong>{m.landing_dl_for_os({ os: "macOS" })}</strong>
                          <small>{macHoverMeta}</small>
                        </span>
                      </button>
                    ) : (
                      <div className="landing-dl-tile is-disabled" aria-disabled="true">
                        <span className="landing-dl-tile-face is-default">
                          <AppleGlyph size={34} />
                          <strong>macOS</strong>
                          <small>{m.download_not_published()}</small>
                        </span>
                      </div>
                    )}

                    {winCard?.artifact ? (
                      <a
                        href={resolveReleaseAssetUrl(baseUrl, winCard.artifact.url)}
                        className={`landing-dl-tile ${detected.os === "windows" ? "is-current" : ""}`}
                      >
                        {detected.os === "windows" && (
                          <span className="landing-dl-tile-ribbon">{m.landing_dl_current_device()}</span>
                        )}
                        <span className="landing-dl-tile-face is-default">
                          <WindowsGlyph size={30} />
                          <strong>Windows</strong>
                          <small>{m.landing_dl_win_sub()}</small>
                        </span>
                        <span className="landing-dl-tile-face is-hover" aria-hidden="true">
                          <span className="landing-dl-arrow-circle">
                            <ArrowDown size={18} />
                          </span>
                          <strong>{m.landing_dl_for_os({ os: "Windows" })}</strong>
                          <small>{winHoverMeta}</small>
                        </span>
                      </a>
                    ) : (
                      <div className="landing-dl-tile is-disabled" aria-disabled="true">
                        <span className="landing-dl-tile-face is-default">
                          <WindowsGlyph size={30} />
                          <strong>Windows</strong>
                          <small>{m.download_not_published()}</small>
                        </span>
                      </div>
                    )}

                    {linuxPublished.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setArchModal("linux")}
                        className={`landing-dl-tile ${detected.os === "linux" ? "is-current" : ""}`}
                      >
                        {detected.os === "linux" && (
                          <span className="landing-dl-tile-ribbon">{m.landing_dl_current_device()}</span>
                        )}
                        <span className="landing-dl-tile-face is-default">
                          <LinuxGlyph size={34} />
                          <strong>Linux</strong>
                          <small>{m.landing_dl_linux_sub()}</small>
                        </span>
                        <span className="landing-dl-tile-face is-hover" aria-hidden="true">
                          <span className="landing-dl-arrow-circle">
                            <ArrowDown size={18} />
                          </span>
                          <strong>{m.landing_dl_for_os({ os: "Linux" })}</strong>
                          <small>{linuxHoverMeta}</small>
                        </span>
                      </button>
                    ) : (
                      <div className="landing-dl-tile is-disabled" aria-disabled="true">
                        <span className="landing-dl-tile-face is-default">
                          <LinuxGlyph size={34} />
                          <strong>Linux</strong>
                          <small>{m.download_not_published()}</small>
                        </span>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className="landing-dl-group-divider" aria-hidden="true" />
          </>
        )}

        <div className="landing-dl-group">
          <span className="landing-dl-group-label">{m.landing_dl_group_web()}</span>
          <div className="landing-dl-tile-row is-web">
            <button
              type="button"
              disabled={loading}
              onClick={onStartResearch}
              className="landing-dl-tile is-web"
            >
              <span className="landing-dl-tile-face is-default">
                <Globe size={32} strokeWidth={1.6} aria-hidden="true" />
                <strong>{m.landing_dl_web_tile_title()}</strong>
                <small>{m.landing_dl_web_tile_sub()}</small>
              </span>
              <span className="landing-dl-tile-face is-hover" aria-hidden="true">
                <span className="landing-dl-arrow-circle">
                  <ArrowUpRight size={18} />
                </span>
                <strong>{auth?.user ? m.download_enter_workspace() : m.landing_dl_web_tile_hover()}</strong>
                <small>{m.landing_dl_web_tile_sub()}</small>
              </span>
            </button>
          </div>
        </div>
      </div>

      {manifest && recommended && (
        <div className="landing-dl-trust">
          <span className="landing-dl-trust-item">
            <span className="landing-dl-trust-muted">{m.landing_dl_version_label()}</span>
            <code>v{manifest.version}</code>
          </span>
          <span className="landing-dl-trust-item">
            {m.download_published_at({ date: formatDate(manifest.publishedAt, locale) })}
          </span>
          <span className="landing-dl-trust-item">
            <span className="landing-dl-trust-muted">{m.download_sha_label()}</span>
            <CopyShaPill sha256={recommended.artifact.sha256} />
          </span>
          {data?.signature && (
            <span className="landing-dl-trust-item is-signed">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>{m.download_ed25519_signed()}</span>
            </span>
          )}
        </div>
      )}

      <div className="landing-dl-details">
        <div
          className="landing-dl-tablist"
          role="tablist"
          aria-label={m.landing_dl_tab_aria()}
          onKeyDown={handleLinearTabKeys}
        >
          {tabs.map((tab) => {
            const active = detailsTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`dl-tab-${tab.id}`}
                aria-selected={active}
                aria-controls={`dl-panel-${tab.id}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setDetailsTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={`dl-panel-${detailsTab}`}
          aria-labelledby={`dl-tab-${detailsTab}`}
          className="landing-dl-tabpanel"
        >
          {detailsTab === "guide" && (
            <div className="landing-dl-guide">
              <div className="landing-dl-guide-head">
                <p>{m.download_guide_desc()}</p>
                <div className="landing-dl-os-switch" role="group" aria-label={m.download_guide_heading()}>
                  {(
                    [
                      ["macos", "macOS"],
                      ["windows", "Windows"],
                      ["linux", "Linux"],
                    ] as [GuideTab, string][]
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={guideTab === id}
                      onClick={() => setGuideTab(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {guideTab === "macos" && (
                <ol className="landing-dl-steps">
                  <li>{m.download_macos_step1()}</li>
                  <li>{m.download_macos_step2()}</li>
                  <li>
                    <span>{m.download_macos_step3()}</span>
                    <CopyCommandRow command="xattr -dr com.apple.quarantine /Applications/MobileSci.app" />
                  </li>
                </ol>
              )}
              {guideTab === "windows" && (
                <ol className="landing-dl-steps">
                  <li>{m.download_win_step1()}</li>
                  <li>{m.download_win_step2()}</li>
                  <li>{m.download_win_step3()}</li>
                </ol>
              )}
              {guideTab === "linux" && (
                <ol className="landing-dl-steps">
                  <li>
                    <span>{m.download_linux_step1()}</span>
                    <CopyCommandRow command="chmod +x MobileSci-*.AppImage && ./MobileSci-*.AppImage" />
                  </li>
                  <li>
                    <span>{m.download_linux_step2()}</span>
                    <CopyCommandRow command="APPIMAGE_EXTRACT_AND_RUN=1 ./MobileSci-*.AppImage" />
                  </li>
                  <li>{m.download_linux_step3()}</li>
                </ol>
              )}
            </div>
          )}

          {detailsTab === "compare" && (
            <div className="landing-dl-table-wrap">
              <table className="landing-dl-table">
                <caption className="sr-only">{m.download_compare_heading()}</caption>
                <thead>
                  <tr>
                    <th scope="col">{m.download_compare_col_dim()}</th>
                    <th scope="col">{m.download_compare_col_web()}</th>
                    <th scope="col">{m.download_compare_col_desktop()}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">{m.download_compare_r1_label()}</th>
                    <td>{m.download_compare_r1_web()}</td>
                    <td>{m.download_compare_r1_desktop()}</td>
                  </tr>
                  <tr>
                    <th scope="row">{m.download_compare_r2_label()}</th>
                    <td>{m.download_compare_r2_web()}</td>
                    <td>{m.download_compare_r2_desktop()}</td>
                  </tr>
                  <tr>
                    <th scope="row">{m.download_compare_r3_label()}</th>
                    <td>{m.download_compare_r3_web()}</td>
                    <td>{m.download_compare_r3_desktop()}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {detailsTab === "packages" && (
            <div className="landing-dl-packages">
              {platformCards.map((card) => (
                <div key={card.key} className="landing-dl-pkg-row">
                  <div className="landing-dl-pkg-info">
                    <span className="landing-dl-pkg-icon">
                      <OsGlyph os={card.os} size={18} />
                    </span>
                    <div className="landing-dl-pkg-text">
                      <strong>
                        {card.label}
                        {card.isRecommended && (
                          <span className="landing-dl-pkg-badge">{m.landing_dl_current_device()}</span>
                        )}
                      </strong>
                      <span>{card.subtitle}</span>
                    </div>
                  </div>
                  <div className="landing-dl-pkg-actions">
                    {card.artifact ? (
                      <>
                        <code className="landing-dl-pkg-size">{formatFileSize(card.artifact.size)}</code>
                        <CopyShaPill sha256={card.artifact.sha256} />
                        <a
                          href={resolveReleaseAssetUrl(baseUrl, card.artifact.url)}
                          className="landing-dl-pkg-btn"
                        >
                          <Download size={13} aria-hidden="true" />
                          <span>{m.download_file_cta({ filename: card.artifact.filename })}</span>
                        </a>
                      </>
                    ) : (
                      <span className="landing-dl-pkg-empty">
                        {releaseQuery.isPending
                          ? m.download_checking_latest()
                          : releaseQuery.isError
                            ? m.download_fetch_failed()
                            : m.download_not_published()}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {detailsTab === "history" && historyQuery.data && (
            <div className="landing-dl-history">
              {historyQuery.data.map((item) => (
                <div key={item.tag} className="landing-dl-history-row">
                  <div className="landing-dl-history-meta">
                    <code>v{item.version}</code>
                    {manifest?.tag === item.tag && (
                      <span className="landing-dl-pkg-badge is-latest">{m.download_history_latest()}</span>
                    )}
                    <span>{formatDate(item.publishedAt, locale)}</span>
                  </div>
                  <div className="landing-dl-history-links">
                    {Object.entries(item.platforms).map(([platformKey, artifact]) => (
                      <a
                        key={`${platformKey}:${artifact.filename}`}
                        href={resolveReleaseAssetUrl(baseUrl, artifact.url)}
                        className="landing-dl-history-link"
                        title={artifact.filename}
                      >
                        {formatPlatformLinkLabel(platformKey, artifact)}
                      </a>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <ArchSelectionDialog
        os={archModal}
        cards={archModal === "linux" ? linuxCards : macCards}
        baseUrl={baseUrl}
        onClose={() => setArchModal(null)}
      />
    </section>
  );
}
