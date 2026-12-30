import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, Download, ExternalLink, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import {
  applyUpdate,
  checkForUpdates,
  installCli,
  openUpdateInstaller,
  setAutoUpdate as setAutoUpdateApi,
  type InstallChannel,
  type InstalledCli,
} from "../../api";
import { ltr } from "../../i18n";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { formatFileSize } from "../../product/clientReleases";
import { useRestartApp, useUpdateStatus } from "../UpdateBanner";
import { Button, LoadingRow, Spinner, Switch } from "../ui";
import {
  KV_CLASS_NAME,
  PROJECT_DEFAULT_ROW_CLASS_NAME,
  SETTINGS_CARD_CLASS_NAME,
} from "./shared";

const CHANNEL_LABELS: Record<InstallChannel, () => string> = {
  product: m.updates_channel_product,
  installer: m.updates_channel_installer,
  "app-bundle": m.updates_channel_app,
  appimage: m.updates_channel_appimage,
  portable: m.updates_channel_portable,
  cargo: m.updates_channel_cargo,
  homebrew: m.updates_channel_homebrew,
  nix: m.updates_channel_nix,
  unknown: m.updates_channel_unknown,
};

const RELEASE_CHANNEL_LABELS: Record<string, () => string> = {
  production: m.updates_release_production,
  staging: m.updates_release_staging,
  development: m.updates_release_development,
};

export function UpdatesTab({ showInstallCli = true }: { showInstallCli?: boolean } = {}) {
  const locale = useLocale();
  const setAutoUpdateApiMutation = useMutation({
    mutationFn: (args: Parameters<typeof setAutoUpdateApi>) => setAutoUpdateApi(...args),
  });

  const { status, error: loadError, apply } = useUpdateStatus();
  const [busy, setBusy] = useState<"check" | "auto" | "apply" | "open" | "cli" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const restart = useRestartApp(status);
  const locked = busy !== null || restart.restarting;

  if (!status) {
    return (
      <>
        <h2>{m.settings_page_updates()}</h2>
        {loadError ? (
          <div className={SETTINGS_CARD_CLASS_NAME}>
            <div className="error">{loadError}</div>
          </div>
        ) : (
          <LoadingRow>
            <Spinner /> {m.settings_page_loading()}
          </LoadingRow>
        )}
      </>
    );
  }

  const run = async (
    which: "check" | "auto" | "apply" | "open" | "cli",
    action: () => Promise<unknown>,
  ) => {
    setBusy(which);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const isDownloaded = Boolean(
    status.downloadedPath && status.downloadedVersion === status.latest,
  );
  const channelText = status.releaseChannel
    ? `${CHANNEL_LABELS[status.channel]()} · ${RELEASE_CHANNEL_LABELS[status.releaseChannel]?.() ?? status.releaseChannel}`
    : CHANNEL_LABELS[status.channel]();

  return (
    <>
      <h2>{m.settings_page_updates()}</h2>
      <div className={`${SETTINGS_CARD_CLASS_NAME} mt-3`}>
        <div className={`${KV_CLASS_NAME} pb-3.5`}>
          <div className="k">{m.settings_page_version()}</div>
          <div className="v">{status.current}</div>
          <div className="k">{m.settings_page_latest()}</div>
          <div className="v flex flex-wrap items-center gap-2">
            <span>{status.latest ?? "—"}</span>
            {status.signatureVerified && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
                <ShieldCheck size={11} />
                {m.updates_signature_verified()}
              </span>
            )}
          </div>
          <div className="k">{m.settings_page_install()}</div>
          <div className="v">{channelText}</div>
        </div>

        <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
          <div>
            <div className="project-default-title text-base font-medium">
              {status.updateAvailable
                ? m.updates_new_version_found({ version: status.latest ?? "" })
                : status.lastError
                  ? m.updates_last_check_failed()
                  : m.updates_check_title()}
            </div>
            <p>
              {status.forceUpdate
                ? m.updates_force_desc({ version: status.minSupportedVersion ?? "" })
                : status.updateAvailable
                  ? m.updates_available_desc()
                  : status.checkedAt
                    ? m.updates_last_checked({ time: new Date(status.checkedAt * 1000).toLocaleString(locale) })
                    : m.updates_default_desc()}
            </p>
          </div>
          <Button
            size="small"
            type="button"
            disabled={locked}
            onClick={() => void run("check", () => checkForUpdates().then(apply))}
          >
            <RefreshCw size={13} className={busy === "check" ? "animate-spin" : ""} />
            <span className="ms-1">{busy === "check" ? m.updates_checking() : m.updates_check_button()}</span>
          </Button>
        </div>

        {status.restartRequired && (
          <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
            <div>
              <div className="project-default-title text-base font-medium">
                {m.settings_page_restart_to_finish_updating()}
              </div>
              <p>
                {restart.error
                  ? m.update_banner_restart_failed({ error: restart.error })
                  : m.settings_restart_version({
                      installed: ltr(status.installedVersion ?? "—"),
                      current: ltr(status.current ?? status.installedVersion ?? "—"),
                    })}
              </p>
            </div>
            {status.canRestart && (
              <Button size="small" type="button" disabled={locked} onClick={restart.restart}>
                {restart.restarting ? m.update_banner_restarting() : m.update_banner_restart()}
              </Button>
            )}
          </div>
        )}

        {status.selfUpdates ? (
          <>
            <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
              <div>
                <div className="project-default-title text-base font-medium">
                  {m.settings_page_install_updates_automatically()}
                </div>
                <p>
                  {m.settings_page_new_releases_are_downloaded_and_installed_in_the()}
                  {status.envDisabled && m.settings_updates_disabled_by_env()}
                </p>
              </div>
              <Switch
                type="button"
                checked={status.autoUpdate}
                aria-label={m.settings_page_install_updates_automatically()}
                disabled={locked}
                onClick={() =>
                  void run("auto", () =>
                    setAutoUpdateApiMutation.mutateAsync([!status.autoUpdate]).then(apply),
                  )
                }
              />
            </div>
            {status.updateAvailable && (
              <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
                <div>
                  <div className="project-default-title text-base font-medium">
                    {m.settings_update_to_version({ version: ltr(status.latest ?? "—") })}
                  </div>
                  <p>{m.settings_install_release_now()}</p>
                </div>
                <Button
                  size="small"
                  type="button"
                  disabled={locked}
                  onClick={() => void run("apply", () => applyUpdate().then(apply))}
                >
                  {busy === "apply" ? m.chat_working() : m.settings_update_now()}
                </Button>
              </div>
            )}
          </>
        ) : (
          <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
            <div>
              <div className="project-default-title flex items-center gap-1.5 text-base font-medium">
                {isDownloaded && <CheckCircle2 size={15} className="text-accent-green" />}
                <span>
                  {isDownloaded
                    ? m.updates_installer_downloaded({ version: status.latest ?? "" })
                    : status.updateAvailable
                      ? m.updates_installer_available({ version: status.latest ?? "" })
                      : m.updates_installer_guided()}
                </span>
              </div>
              <p>
                {isDownloaded
                  ? m.updates_installer_downloaded_desc({ path: status.downloadedPath ?? "" })
                  : status.updateAvailable
                    ? m.updates_installer_available_desc({
                        size: status.assetSize ? ` (${formatFileSize(status.assetSize)})` : "",
                      })
                    : m.updates_installer_guided_desc()}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {status.downloadPageUrl && (
                <a
                  href={status.downloadPageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-background px-3 text-xs font-medium text-text no-underline hover:bg-surface"
                >
                  <span>{m.updates_download_page()}</span>
                  <ExternalLink size={12} />
                </a>
              )}
              {status.updateAvailable && status.downloadUrl && (
                isDownloaded ? (
                  <Button
                    size="small"
                    variant="primary"
                    type="button"
                    disabled={locked}
                    onClick={() => void run("open", () => openUpdateInstaller())}
                  >
                    {busy === "open" ? m.updates_opening() : m.updates_open_installer()}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="primary"
                    type="button"
                    disabled={locked}
                    onClick={() => void run("apply", () => applyUpdate().then(apply))}
                  >
                    <Download size={13} />
                    <span className="ms-1">
                      {busy === "apply"
                        ? m.updates_downloading()
                        : m.updates_download_installer({
                            size: status.assetSize ? ` (${formatFileSize(status.assetSize)})` : "",
                          })}
                    </span>
                  </Button>
                )
              )}
            </div>
          </div>
        )}

        {showInstallCli && status.channel === "app-bundle" && (
          <InstallCliRow busy={busy} disabled={locked} run={run} />
        )}
        {(error || status.lastError) && (
          <div className="error">{error ?? status.lastError}</div>
        )}
      </div>
    </>
  );
}

/** Offered only inside the macOS app: the bundle carries an `orx` its owner's
 *  terminal can't see until it's linked onto PATH. */
export function InstallCliRow({
  busy,
  disabled,
  run,
}: {
  busy: "check" | "auto" | "apply" | "open" | "cli" | null;
  disabled: boolean;
  run: (which: "cli", action: () => Promise<unknown>) => Promise<void>;
}) {
  const installCliMutation = useMutation({ mutationFn: installCli });

  const [result, setResult] = useState<InstalledCli | null>(null);
  const [needsForce, setNeedsForce] = useState(false);

  const install = (force: boolean) =>
    void run("cli", () =>
      installCliMutation
        .mutateAsync(force)
        .then((r) => {
          setResult(r);
          setNeedsForce(false);
        })
        .catch((e) => {
          setNeedsForce(!force && String(e?.message ?? e).includes("--force"));
          throw e;
        }),
    );

  return (
    <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
      <div>
        <div className="project-default-title text-base font-medium">
          {m.settings_install_cli_title({ command: ltr("msci") })}
        </div>
        {result ? (
          <p>
            {result.alreadyCurrent
              ? m.settings_cli_already_linked({ link: ltr(result.link) })
              : m.settings_cli_linked({ link: ltr(result.link) })}
            {!result.onPath && m.settings_add_to_path({ directory: ltr(result.dir) })}
          </p>
        ) : (
          <p>{m.settings_install_cli_description({ command: ltr("msci") })}</p>
        )}
      </div>
      <Button size="small" type="button" disabled={disabled} onClick={() => install(needsForce)}>
        {busy === "cli"
          ? m.chat_working()
          : needsForce
            ? m.settings_replace_anyway()
            : result
              ? m.settings_relink()
              : m.settings_install()}
      </Button>
    </div>
  );
}
