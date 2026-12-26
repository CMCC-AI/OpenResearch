import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, Download, ExternalLink, Info, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import {
  applyUpdate,
  checkForUpdates,
  installCli,
  openUpdateInstaller,
  setAutoUpdate as setAutoUpdateApi,
  setTelemetry,
  type InstallChannel,
  type InstalledCli,
  type TelemetrySettings,
} from "../../api";
import { ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { formatFileSize } from "../../product/clientReleases";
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

const RELEASE_CHANNEL_LABELS: Record<string, string> = {
  production: "生产通道",
  staging: "预发通道",
  development: "开发通道",
};

export function UpdatesTab({ showInstallCli = true }: { showInstallCli?: boolean } = {}) {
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
    ? `${CHANNEL_LABELS[status.channel]()} · ${RELEASE_CHANNEL_LABELS[status.releaseChannel] ?? status.releaseChannel}`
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
                Ed25519 已验签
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
                ? `发现新版本 v${status.latest}`
                : status.lastError
                  ? "上次检查失败"
                  : "检查软件更新"}
            </div>
            <p>
              {status.forceUpdate
                ? `当前版本低于最低兼容版本 v${status.minSupportedVersion}，请尽快升级。`
                : status.updateAvailable
                  ? status.releaseNotesSummary || "已有可用更新，下载并校验后即可安装。"
                  : status.checkedAt
                    ? `上次检查时间：${new Date(status.checkedAt * 1000).toLocaleString()}`
                    : "从当前部署环境同源获取最新版本与校验信息。"}
            </p>
          </div>
          <Button
            size="small"
            type="button"
            disabled={locked}
            onClick={() => void run("check", () => checkForUpdates().then(apply))}
          >
            <RefreshCw size={13} className={busy === "check" ? "animate-spin" : ""} />
            <span className="ms-1">{busy === "check" ? "检查中…" : "检查更新"}</span>
          </Button>
        </div>

        {status.updateAvailable && status.releaseNotesHighlights && status.releaseNotesHighlights.length > 0 && (
          <div className="border-t border-border-variant py-3 text-xs text-subtext">
            <ul className="m-0 space-y-1 ps-4">
              {status.releaseNotesHighlights.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}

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
                  <p>
                    {m.settings_install_release_now()}{" "}
                    <a
                      href={releaseNotesUrl(status.latestTag, status)}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      {m.settings_release_notes()}
                    </a>
                  </p>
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
                    ? `v${status.latest} 安装包已下载并通过校验`
                    : status.updateAvailable
                      ? `下载 v${status.latest} 安装包升级`
                      : "安装包引导更新"}
                </span>
              </div>
              <p>
                {isDownloaded
                  ? `文件位置：${status.downloadedPath}。点击右侧按钮打开安装包完成覆盖升级。`
                  : status.updateAvailable
                    ? `将下载完整安装包${status.assetSize ? `（${formatFileSize(status.assetSize)}）` : ""}并校验 SHA-256，保障内置引擎与界面同步更新。`
                    : "当前平台未配置商业代码签名证书，有新版本时将引导下载并校验完整安装包。"}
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
                  <span>下载页</span>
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
                    {busy === "open" ? "正在打开…" : "打开安装包升级"}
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
                        ? "下载中…"
                        : `下载安装包${status.assetSize ? ` (${formatFileSize(status.assetSize)})` : ""}`}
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

export function TelemetryTab() {
  const setTelemetryMutation = useMutation({ mutationFn: setTelemetry });

  const settingsOptions = getTelemetryQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<TelemetrySettings | null>) => {
    setScopedQueryData(
      settingsOptions.queryKey,
      (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined,
    );
  };
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? settingsQuery.error?.message ?? null;

  const toggle = () => {
    if (!settings || saving) return;
    setSaving(true);
    setError(null);
    void setTelemetryMutation
      .mutateAsync(!settings.preferenceEnabled)
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSaving(false));
  };

  return (
    <>
      <h2>{m.settings_page_usage_analytics()}</h2>
      {!settings ? (
        error ? (
          <div className="error">{error}</div>
        ) : (
          <LoadingRow>
            <Spinner /> {m.settings_page_loading()}
          </LoadingRow>
        )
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
