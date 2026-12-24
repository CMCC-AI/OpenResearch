import { useMutation, useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { useState } from "react";
import {
  applyUpdate,
  installCli,
  setAutoUpdate as setAutoUpdateApi,
  setTelemetry,
  type InstallChannel,
  type InstalledCli,
  type TelemetrySettings,
} from "../../api";
import { ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { setScopedQueryData } from "../../queries/client";
import { getTelemetryQuery } from "../../queries/settings";
import { releaseNotesUrl, useRestartApp, useUpdateStatus } from "../UpdateBanner";
import { Button, LoadingRow, Spinner, Switch, Tooltip } from "../ui";
import {
  KV_CLASS_NAME,
  PROJECT_DEFAULT_ROW_CLASS_NAME,
  SETTINGS_CARD_CLASS_NAME,
} from "./shared";

const CHANNEL_LABELS: Record<InstallChannel, () => string> = {
  product: () => "产品发行版",
  installer: m.updates_channel_installer,
  "app-bundle": m.updates_channel_app,
  appimage: m.updates_channel_appimage,
  portable: m.updates_channel_portable,
  cargo: m.updates_channel_cargo,
  homebrew: m.updates_channel_homebrew,
  nix: m.updates_channel_nix,
  unknown: m.updates_channel_unknown,
};

/** What to do about updates when orx can't do them itself. */
const MANUAL_UPDATE_HINT: Partial<Record<InstallChannel, () => string>> = {
  cargo: m.updates_hint_cargo,
  homebrew: m.updates_hint_homebrew,
  nix: m.updates_hint_nix,
};

export function UpdatesTab({ showInstallCli = true }: { showInstallCli?: boolean } = {}) {
  const setAutoUpdateApiMutation = useMutation({ mutationFn: (args: Parameters<typeof setAutoUpdateApi>) => setAutoUpdateApi(...args) });

  const { status, error: loadError, apply } = useUpdateStatus();
  // Per-action only so the right button reads "Working…"; any write disables
  // all of them, since they mutate overlapping state.
  const [busy, setBusy] = useState<"auto" | "apply" | "cli" | null>(null);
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

  // Every mutating call returns the authoritative status; adopting it is what
  // keeps the switch honest when a write fails or another client changes it.
  const run = async (which: "auto" | "apply" | "cli", action: () => Promise<unknown>) => {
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

  return (
    <>
      <h2>{m.settings_page_updates()}</h2>
      <div className={`${SETTINGS_CARD_CLASS_NAME} mt-3`}>
        <div className={`${KV_CLASS_NAME} pb-3.5`}>
          <div className="k">{m.settings_page_version()}</div>
          <div className="v">{status.current}</div>
          <div className="k">{m.settings_page_latest()}</div>
          <div className="v">{status.latest ?? "—"}</div>
          <div className="k">{m.settings_page_install()}</div>
          <div className="v">{CHANNEL_LABELS[status.channel]()}</div>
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
                  : m.settings_restart_version({ installed: ltr(status.installedVersion ?? "—"), current: ltr(status.current ?? status.installedVersion ?? "—") })}
              </p>
            </div>
            {status.canRestart && (
              <Button
                size="small"
                type="button"
                disabled={locked}
                onClick={restart.restart}
              >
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
                  {status.envDisabled &&
                    m.settings_updates_disabled_by_env()}
                </p>
              </div>
              <Switch
                type="button"
                checked={status.autoUpdate}
                aria-label={m.settings_page_install_updates_automatically()}
                disabled={locked}
                onClick={() =>
                  void run("auto", () => setAutoUpdateApiMutation.mutateAsync([!status.autoUpdate]).then(apply))
                }
              />
            </div>
            <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
              <div>
                <div className="project-default-title text-base font-medium">
                  {status.updateAvailable ? m.settings_update_to_version({ version: ltr(status.latest ?? "—") }) : m.settings_check_for_updates()}
                </div>
                <p>
                  {status.updateAvailable
                    ? m.settings_install_release_now()
                    : m.settings_checks_automatically()}
                  {status.updateAvailable && status.latestTag && (
                    <> <a href={releaseNotesUrl(status.latestTag)} target="_blank" rel="noreferrer" className="underline">{m.settings_release_notes()}</a></>
                  )}
                </p>
              </div>
              <Button size="small"
                type="button"

                disabled={locked}
                onClick={() => void run("apply", () => applyUpdate().then(apply))}
              >
                {busy === "apply"
                  ? m.chat_working()
                  : status.updateAvailable
                    ? m.settings_update_now()
                    : m.settings_check_now()}
              </Button>
            </div>
          </>
        ) : (
          <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
            <div>
              <div className="project-default-title text-base font-medium">
                {m.settings_page_orx_can_t_update_this_install()}
              </div>
              <p>
                {status.channel === "product"
                  ? "此版本由产品发行包更新。新版通过项目官方渠道发布后再安装。"
                  : MANUAL_UPDATE_HINT[status.channel]?.() ??
                    m.settings_reinstall_for_updates()}
              </p>
            </div>
          </div>
        )}

        {showInstallCli && status.channel === "app-bundle" && (
          <InstallCliRow busy={busy} disabled={locked} run={run} />
        )}
        {error && <div className="error">{error}</div>}
      </div>
    </>
  );
}

export function TelemetryTab() {
  const setTelemetryMutation = useMutation({ mutationFn: setTelemetry });

  const settingsOptions = getTelemetryQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<TelemetrySettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? settingsQuery.error?.message ?? null;

  const toggle = () => {
    if (!settings || saving) return;
    setSaving(true);
    setError(null);
    void setTelemetryMutation.mutateAsync(!settings.preferenceEnabled)
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSaving(false));
  };

  return (
    <>
      <h2>{m.settings_page_usage_analytics()}</h2>
      {!settings ? (
        error ? <div className="error">{error}</div> : <LoadingRow><Spinner /> {m.settings_page_loading()}</LoadingRow>
      ) : (
        <div className={`${SETTINGS_CARD_CLASS_NAME} mt-3`}>
          <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
            <div>
              <div className="project-default-title inline-flex items-center gap-1.5 text-base font-medium">
                {m.settings_page_anonymous_usage_analytics()}
                {settings.locked && settings.reason && (
                  <Tooltip
                    content={`${m.settings_page_currently_off()} ${settings.reason}.`}
                    className="text-subtext"
                  >
                    <Info size={15} />
                  </Tooltip>
                )}
              </div>
              <p>{m.settings_page_no_code_prompts_file_contents_or_account_identifiers()}</p>
            </div>
            <Switch
              type="button"
              checked={settings.enabled}
              aria-label={m.settings_page_anonymous_usage_analytics()}
              disabled={saving || settings.locked}
              onClick={toggle}
            />
          </div>
          {error && <div className="error">{error}</div>}
        </div>
      )}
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
  busy: "auto" | "apply" | "cli" | null;
  disabled: boolean;
  run: (which: "cli", action: () => Promise<unknown>) => Promise<void>;
}) {
  const installCliMutation = useMutation({ mutationFn: installCli });

  const [result, setResult] = useState<InstalledCli | null>(null);
  // Set once a plain install was refused for an existing orx on PATH; the retry
  // is what makes the backend's "re-run with --force" reachable from here.
  const [needsForce, setNeedsForce] = useState(false);

  const install = (force: boolean) =>
    void run("cli", () =>
      installCliMutation.mutateAsync(force)
        .then((r) => {
          setResult(r);
          setNeedsForce(false);
        })
        .catch((e) => {
          // Only the PATH-collision refusal is retryable with force; an
          // unrelated failure must not relabel the button "Replace anyway".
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
          <p>
            {m.settings_install_cli_description({ command: ltr("msci") })}
          </p>
        )}
      </div>
      <Button size="small"
        type="button"

        disabled={disabled}
        onClick={() => install(needsForce)}
      >
        {busy === "cli" ? m.chat_working() : needsForce ? m.settings_replace_anyway() : result ? m.settings_relink() : m.settings_install()}
      </Button>
    </div>
  );
}
