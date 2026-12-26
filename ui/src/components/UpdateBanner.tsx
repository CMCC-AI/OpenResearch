import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Download, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { appHref } from "../appBasePath";
import {
  applyUpdate,
  openUpdateInstaller,
  restartApp,
  type UpdateStatus,
} from "../api";
import { ltr } from "../i18n";
import { m } from "../paraglide/messages.js";
import { isCurrentScope, queryClient, setScopedQueryData } from "../queries/client";
import { getUpdateStatusQuery } from "../queries/settings";
import { Button, IconButton } from "./ui";

export interface UpdateState {
  status: UpdateStatus | null;
  /** The initial fetch failed — distinct from "still loading". */
  error: string | null;
  /** Adopt a status returned by a mutating call, so the card reflects the write
   *  immediately instead of waiting for the next SSE sample. */
  apply: (status: UpdateStatus) => void;
}

/** Live update status: the initial fetch plus every `update.status` SSE frame.
 *  Exported because the Updates settings card renders the same state. */
export function useUpdateStatus(enabled = true): UpdateState {
  const options = getUpdateStatusQuery();
  const query = useQuery({ ...options, enabled });
  return {
    status: query.data ?? null,
    error: query.error?.message ?? null,
    apply: (status) => setScopedQueryData(options.queryKey, status),
  };
}

/** How long to wait for the relaunched server before giving up on the reload. It may
 *  download and install a held-back update first, which the server bounds at 5 minutes. */
const RESTART_TIMEOUT_MS = 360_000;
const RESTART_POLL_MS = 500;

export interface RestartState {
  restarting: boolean;
  error: string | null;
  restart: () => void;
}

export const releaseNotesUrl = (_tag?: string | null, status?: UpdateStatus | null) =>
  status?.changelogUrl || status?.downloadPageUrl || appHref("/download");

/** Ask the server to relaunch, then reload once a different server process
 *  answers — the page itself is the old build until it reloads. */
export function useRestartApp(status: UpdateStatus | null): RestartState {
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);

  const previous = status?.restartRequired ? status.instance : null;
  const restart = () => {
    if (!previous || restarting) return;
    const options = getUpdateStatusQuery();
    const retired = () => unmounted.current || !isCurrentScope(options.queryKey);
    setRestarting(true);
    setError(null);
    void (async () => {
      try {
        await restartApp();
        if (retired()) return;
        const deadline = Date.now() + RESTART_TIMEOUT_MS;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, RESTART_POLL_MS));
          if (retired()) return;
          const next = await queryClient.fetchQuery({ ...options, staleTime: 0 }).catch(() => null);
          if (retired()) return;
          if (next && next.instance !== previous) {
            window.location.reload();
            return;
          }
        }
        throw new Error(m.update_banner_restart_timed_out());
      } catch (e) {
        if (retired()) return;
        setError(e instanceof Error ? e.message : String(e));
        setRestarting(false);
      }
    })();
  };
  return { restarting, error, restart };
}

/** Handles three self-hosted update states cleanly:
 *  1. `restartRequired`: in-place update staged, click to restart.
 *  2. `forceUpdate`: below `minSupportedVersion`, non-dismissible upgrade bar.
 *  3. `updateAvailable` (guided mode): download & open verified installer. */
export function UpdateBanner({ status }: { status: UpdateStatus | null }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [busy, setBusy] = useState<"download" | "open" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { restarting, error: restartError, restart } = useRestartApp(status);

  if (!status) return null;

  const updateKey = getUpdateStatusQuery().queryKey;
  const applyStatus = (next: UpdateStatus) => setScopedQueryData(updateKey, next);

  const handleDownload = async () => {
    setBusy("download");
    setActionError(null);
    try {
      applyStatus(await applyUpdate());
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const handleOpen = async () => {
    setBusy("open");
    setActionError(null);
    try {
      await openUpdateInstaller();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // 1. In-place update already installed on disk.
  if (status.restartRequired && status.installedVersion) {
    const version = status.installedVersion;
    if (dismissed === version && !status.forceUpdate) return null;
    return (
      <div
        className="update-banner flex items-center gap-2 shrink-0 py-1.5 px-3.5 mac-titlebar:ps-20 win-titlebar:pe-36 text-sm text-text bg-accent-blue-subtle border-b border-b-accent-blue-border"
        role="status"
      >
        <RefreshCw size={13} className={`shrink-0 text-accent-blue-strong${restarting ? " animate-spin" : ""}`} />
        <span className="min-w-0">
          {restartError
            ? m.update_banner_restart_failed({ error: restartError })
            : m.update_banner_complete({ version: ltr(version) })}
        </span>
        <a
          href={releaseNotesUrl(status.installedTag, status)}
          target="_blank"
          rel="noreferrer"
          className="text-sm text-subtext underline shrink-0"
        >
          {m.settings_release_notes()}
        </a>
        {status.canRestart && (
          <Button type="button" size="small" disabled={restarting} onClick={restart}>
            {restarting ? m.update_banner_restarting() : m.update_banner_restart()}
          </Button>
        )}
        <IconButton
          type="button"
          size="small"
          className="ms-auto"
          aria-label={m.update_banner_dismiss()}
          disabled={restarting}
          onClick={() => setDismissed(version)}
        >
          <X size={13} />
        </IconButton>
      </div>
    );
  }

  // 2 & 3. Guided update available (or forced upgrade below minSupportedVersion).
  const isGuided = status.updateMode === "installer-guided" || status.forceUpdate;
  if (!isGuided || (!status.updateAvailable && !status.forceUpdate)) return null;
  const targetVersion = status.latest ?? status.minSupportedVersion;
  if (!targetVersion) return null;
  if (!status.forceUpdate && dismissed === targetVersion) return null;

  const isDownloaded = Boolean(
    status.downloadedPath && status.downloadedVersion === status.latest,
  );
  const bannerTone = status.forceUpdate
    ? "bg-accent-amber-subtle border-b-accent-amber-border"
    : "bg-accent-blue-subtle border-b-accent-blue-border";

  return (
    <div
      className={`update-banner flex flex-wrap items-center gap-2 shrink-0 py-1.5 px-3.5 mac-titlebar:ps-20 win-titlebar:pe-36 text-sm text-text border-b ${bannerTone}`}
      role={status.forceUpdate ? "alert" : "status"}
    >
      {status.forceUpdate ? (
        <AlertTriangle size={14} className="shrink-0 text-accent-amber" />
      ) : (
        <Download size={13} className="shrink-0 text-accent-blue-strong" />
      )}
      <span className="min-w-0">
        {actionError
          ? actionError
          : status.forceUpdate
            ? `当前客户端版本过低（${status.current}），请升级至 v${targetVersion} 后继续使用云端能力`
            : `发现新版本 v${targetVersion}${status.releaseNotesSummary ? `：${status.releaseNotesSummary}` : ""}`}
      </span>
      <a
        href={releaseNotesUrl(status.latestTag, status)}
        target="_blank"
        rel="noreferrer"
        className="text-sm text-subtext underline shrink-0"
      >
        更新详情
      </a>
      {status.downloadUrl && (
        isDownloaded ? (
          <Button type="button" size="small" variant="primary" disabled={busy !== null} onClick={() => void handleOpen()}>
            {busy === "open" ? "正在打开…" : "打开安装包升级"}
          </Button>
        ) : (
          <Button type="button" size="small" variant="primary" disabled={busy !== null} onClick={() => void handleDownload()}>
            {busy === "download" ? "正在下载…" : "下载更新"}
          </Button>
        )
      )}
      {!status.forceUpdate && (
        <IconButton
          type="button"
          size="small"
          className="ms-auto"
          aria-label={m.update_banner_dismiss()}
          disabled={busy !== null}
          onClick={() => setDismissed(targetVersion)}
        >
          <X size={13} />
        </IconButton>
      )}
    </div>
  );
}
