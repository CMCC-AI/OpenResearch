import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderOpen, Info, Monitor, RefreshCw } from "lucide-react";
import { useState } from "react";
import {
  getDesktopSettings,
  openDesktopDir,
  testDesktopProxy,
  updateDesktopSettings,
  type CloseBehavior,
  type DesktopPrefs,
  type DesktopPrefsPatch,
  type ProxyMode,
  type ProxyProtocol,
} from "../../api";
import { desktopPlatform, isNativeDesktop, sendDesktopIpc } from "../../desktopBridge";
import { m } from "../../paraglide/messages.js";
import { useRuntime } from "../../RemoteRuntime";
import { useOptionalAuthSession } from "../../product/AuthSession";
import { isCloudHostEnvironment } from "../../product/CloudWorkspace";
import { Badge, Button, Input, LoadingRow, showAlert, Spinner, Switch } from "../ui";

const DEFAULT_PREFS: DesktopPrefs = {
  rememberWindowBounds: true,
  windowBounds: null,
  alwaysOnTop: false,
  closeBehavior: desktopPlatform() === "macos" ? "hide" : "tray",
  confirmQuitWithActiveTasks: true,
  zoomFactor: 1.0,
  preventSleepWhileRunning: true,
  launchAtLogin: false,
  trayEnabled: true,
  trayShowActiveCount: true,
  desktopNotifications: true,
  notificationSound: false,
  proxyMode: "direct",
  proxyProtocol: "http",
  proxyHost: "",
  proxyPort: 7890,
  proxyBypass: "localhost,127.0.0.1",
  externalLinkPolicy: "system_browser",
  downloadPolicy: "ask",
  downloadDir: "",
};

const ROW_CLASS =
  "settings-row-pad flex items-center justify-between gap-4 border-t border-border-variant first:border-t-0 max-sm:flex-col max-sm:items-start";
const GROUP_CLASS = "settings-group-surface overflow-hidden rounded-lg border border-border-variant";
const SELECT_CLASS =
  "h-8 min-w-44 rounded-lg border border-border bg-background px-2.5 text-sm text-text focus-visible:outline-2 focus-visible:outline-primary";

export function DesktopTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const qc = useQueryClient();
  const inDesktop = isNativeDesktop();
  const isCloud = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const canQuery = runtime.kind === "local" && !isCloud;
  const plat = desktopPlatform();
  const isMac = plat === "macos";

  const settingsQuery = useQuery({
    queryKey: ["desktop-settings"],
    queryFn: ({ signal }) => getDesktopSettings(signal),
    enabled: canQuery,
    staleTime: 10_000,
    retry: false,
  });

  const patchMutation = useMutation({
    mutationFn: (patch: DesktopPrefsPatch) => updateDesktopSettings(patch),
    onSuccess: (data) => {
      qc.setQueryData(["desktop-settings"], data);
    },
    onError: (err) => {
      showAlert(err instanceof Error ? err.message : m.desktop_save_failed(), "error");
    },
  });

  const [proxyDraft, setProxyDraft] = useState<{
    host?: string;
    port?: string;
    bypass?: string;
  }>({});
  const [proxyStatus, setProxyStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [testingProxy, setTestingProxy] = useState(false);

  const prefs = settingsQuery.data?.prefs ?? DEFAULT_PREFS;
  const effectivePlatform = settingsQuery.data?.platform ?? (plat === "web" ? "macos" : plat);
  const effectiveIsMac = effectivePlatform === "macos";
  const disabled = !canQuery || patchMutation.isPending;

  const update = (patch: DesktopPrefsPatch) => {
    if (!canQuery) return;
    patchMutation.mutate(patch);
  };

  const proxyHost = proxyDraft.host ?? prefs.proxyHost;
  const proxyPortStr = proxyDraft.port ?? String(prefs.proxyPort || 7890);
  const proxyBypass = proxyDraft.bypass ?? prefs.proxyBypass;

  const handleSaveProxy = () => {
    const parsedPort = Number.parseInt(proxyPortStr, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      showAlert(m.desktop_proxy_port_invalid(), "error");
      return;
    }
    update({
      proxyMode: prefs.proxyMode,
      proxyProtocol: prefs.proxyProtocol,
      proxyHost: proxyHost.trim(),
      proxyPort: parsedPort,
      proxyBypass: proxyBypass.trim(),
    });
    setProxyDraft({});
    showAlert(m.desktop_proxy_saved(), "success");
  };

  const handleTestProxy = async () => {
    const parsedPort = Number.parseInt(proxyPortStr, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setProxyStatus({ ok: false, message: m.desktop_proxy_port_invalid() });
      return;
    }
    setTestingProxy(true);
    setProxyStatus(null);
    try {
      const res = await testDesktopProxy({
        proxyMode: prefs.proxyMode,
        proxyProtocol: prefs.proxyProtocol,
        proxyHost: proxyHost.trim(),
        proxyPort: parsedPort,
        proxyBypass: proxyBypass.trim(),
      });
      setProxyStatus({ ok: res.ok, message: res.message });
    } catch (err) {
      setProxyStatus({ ok: false, message: err instanceof Error ? err.message : m.desktop_proxy_test_failed() });
    } finally {
      setTestingProxy(false);
    }
  };

  const handleOpenDir = async (target: "data" | "logs" | "downloads") => {
    try {
      await openDesktopDir(target);
    } catch (err) {
      showAlert(err instanceof Error ? err.message : m.desktop_open_dir_failed(), "error");
    }
  };

  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 text-lg font-semibold text-text">{m.desktop_title()}</h2>
          <p className="m-0 mt-1 text-sm text-subtext">
            {m.desktop_subtitle()}
          </p>
        </div>
        <Badge variant={inDesktop ? "success" : "default"}>
          {inDesktop
            ? effectiveIsMac
              ? m.desktop_badge_macos()
              : m.desktop_badge_windows()
            : m.desktop_badge_browser()}
        </Badge>
      </div>

      {!inDesktop && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-blue-border bg-accent-blue-subtle px-4 py-3 text-sm text-text">
          <span>
            {canQuery
              ? m.desktop_browser_notice_local()
              : m.desktop_browser_notice_cloud()}
          </span>
          {!canQuery && (
            <Link
              to="/download"
              className="inline-flex h-8 shrink-0 items-center rounded-lg bg-primary px-3 text-xs font-medium text-background no-underline transition-colors hover:bg-primary-hover"
            >
              {m.desktop_go_download()}
            </Link>
          )}
        </div>
      )}

      {canQuery && settingsQuery.isPending ? (
        <LoadingRow>
          <Spinner /> {m.desktop_loading()}
        </LoadingRow>
      ) : (
        <>
          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.desktop_section_window()}</h3>
            <div className={GROUP_CLASS}>
              <div id="row-win-memory" className={`${ROW_CLASS} ${hl("row-win-memory")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_win_memory_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_win_memory_desc()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.rememberWindowBounds}
                  disabled={disabled}
                  aria-label={m.desktop_win_memory_title()}
                  onClick={() => update({ rememberWindowBounds: !prefs.rememberWindowBounds })}
                />
              </div>

              <div id="row-always-top" className={`${ROW_CLASS} ${hl("row-always-top")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_always_top_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_always_top_desc()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.alwaysOnTop}
                  disabled={disabled}
                  aria-label={m.desktop_always_top_title()}
                  onClick={() => {
                    const next = !prefs.alwaysOnTop;
                    update({ alwaysOnTop: next });
                    if (inDesktop) sendDesktopIpc(`window:always_on_top:${next}`);
                  }}
                />
              </div>

              <div id="row-close-behavior" className={`${ROW_CLASS} ${hl("row-close-behavior")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_close_behavior_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? m.desktop_close_behavior_desc_mac()
                      : m.desktop_close_behavior_desc_win()}
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.closeBehavior}
                  aria-label={m.desktop_close_behavior_title()}
                  onChange={(e) => update({ closeBehavior: e.target.value as CloseBehavior })}
                >
                  {effectiveIsMac ? (
                    <>
                      <option value="hide">{m.desktop_close_hide_mac()}</option>
                      <option value="quit">{m.desktop_close_quit()}</option>
                    </>
                  ) : (
                    <>
                      <option value="tray">{m.desktop_close_tray_win()}</option>
                      <option value="taskbar">{m.desktop_close_taskbar_win()}</option>
                      <option value="quit">{m.desktop_close_quit()}</option>
                    </>
                  )}
                </select>
              </div>

              <div id="row-quit-confirm" className={`${ROW_CLASS} ${hl("row-quit-confirm")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_quit_confirm_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_quit_confirm_desc()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.confirmQuitWithActiveTasks}
                  disabled={disabled}
                  aria-label={m.desktop_quit_confirm_title()}
                  onClick={() =>
                    update({ confirmQuitWithActiveTasks: !prefs.confirmQuitWithActiveTasks })
                  }
                />
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.desktop_section_background()}</h3>
            <div className={GROUP_CLASS}>
              <div id="row-keep-awake" className={`${ROW_CLASS} ${hl("row-keep-awake")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_keep_awake_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? m.desktop_keep_awake_desc_mac()
                      : m.desktop_keep_awake_desc_win()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.preventSleepWhileRunning}
                  disabled={disabled}
                  aria-label={m.desktop_keep_awake_title()}
                  onClick={() =>
                    update({ preventSleepWhileRunning: !prefs.preventSleepWhileRunning })
                  }
                />
              </div>

              <div id="row-autostart" className={`${ROW_CLASS} ${hl("row-autostart")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_autostart_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_autostart_desc()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.launchAtLogin}
                  disabled={disabled}
                  aria-label={m.desktop_autostart_title()}
                  onClick={() => update({ launchAtLogin: !prefs.launchAtLogin })}
                />
              </div>

              <div id="row-tray" className={`${ROW_CLASS} ${hl("row-tray")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">
                    {effectiveIsMac ? m.desktop_tray_title_mac() : m.desktop_tray_title_win()}
                  </div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? m.desktop_tray_desc_mac()
                      : m.desktop_tray_desc_win()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.trayEnabled}
                  disabled={disabled}
                  aria-label={effectiveIsMac ? m.desktop_tray_title_mac() : m.desktop_tray_title_win()}
                  onClick={() => update({ trayEnabled: !prefs.trayEnabled })}
                />
              </div>

              {prefs.trayEnabled && (
                <div className={ROW_CLASS}>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-text">{m.desktop_tray_count_title()}</div>
                    <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                      {m.desktop_tray_count_desc()}
                    </div>
                  </div>
                  <Switch
                    type="button"
                    checked={prefs.trayShowActiveCount}
                    disabled={disabled}
                    aria-label={m.desktop_tray_count_title()}
                    onClick={() => update({ trayShowActiveCount: !prefs.trayShowActiveCount })}
                  />
                </div>
              )}

              <div id="row-notify" className={`${ROW_CLASS} ${hl("row-notify")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_notify_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_notify_desc()}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.desktopNotifications}
                  disabled={disabled}
                  aria-label={m.desktop_notify_title()}
                  onClick={() => update({ desktopNotifications: !prefs.desktopNotifications })}
                />
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.desktop_section_proxy()}</h3>
            <div className={GROUP_CLASS}>
              <div id="row-proxy" className={`${ROW_CLASS} ${hl("row-proxy")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_proxy_mode_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_proxy_mode_desc()}
                  </div>
                </div>
                <div className="inline-flex shrink-0 gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
                  {(
                    [
                      ["direct", m.desktop_proxy_direct()],
                      ["system", m.desktop_proxy_system()],
                      ["custom", m.desktop_proxy_custom()],
                    ] as [ProxyMode, string][]
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setProxyStatus(null);
                        if (mode !== "custom") {
                          update({ proxyMode: mode });
                        } else {
                          qc.setQueryData(
                            ["desktop-settings"],
                            (prev: typeof settingsQuery.data) =>
                              prev
                                ? { ...prev, prefs: { ...prev.prefs, proxyMode: "custom" } }
                                : prev,
                          );
                        }
                      }}
                      className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${
                        prefs.proxyMode === mode
                          ? "bg-primary-subtle text-primary"
                          : "text-subtext hover:text-text"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {prefs.proxyMode === "custom" && (
                <div className="settings-row-pad space-y-3 border-t border-border-variant">
                  <div className="grid grid-cols-[110px_1fr_92px] gap-2 max-sm:grid-cols-1">
                    <label className="flex flex-col gap-1 text-xs text-subtext">
                      {m.desktop_proxy_protocol()}
                      <select
                        className="h-8 rounded-lg border border-border bg-background px-2 text-sm text-text"
                        disabled={disabled}
                        value={prefs.proxyProtocol}
                        onChange={(e) =>
                          update({ proxyProtocol: e.target.value as ProxyProtocol })
                        }
                      >
                        <option value="http">HTTP</option>
                        <option value="https">HTTPS</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-subtext">
                      {m.desktop_proxy_host()}
                      <Input
                        value={proxyHost}
                        disabled={disabled}
                        placeholder="127.0.0.1"
                        className="h-8 font-mono text-sm"
                        onChange={(e) =>
                          setProxyDraft((prev) => ({ ...prev, host: e.target.value }))
                        }
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-subtext">
                      {m.desktop_proxy_port()}
                      <Input
                        value={proxyPortStr}
                        disabled={disabled}
                        placeholder="7890"
                        className="h-8 font-mono text-sm"
                        onChange={(e) =>
                          setProxyDraft((prev) => ({ ...prev, port: e.target.value }))
                        }
                      />
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-xs text-subtext">
                    {m.desktop_proxy_bypass()}
                    <Input
                      value={proxyBypass}
                      disabled={disabled}
                      placeholder="localhost,127.0.0.1"
                      className="h-8 font-mono text-sm"
                      onChange={(e) =>
                        setProxyDraft((prev) => ({ ...prev, bypass: e.target.value }))
                      }
                    />
                  </label>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`text-xs ${
                        proxyStatus
                          ? proxyStatus.ok
                            ? "text-accent-green"
                            : "text-accent-red"
                          : "text-muted"
                      }`}
                    >
                      {proxyStatus ? proxyStatus.message : m.desktop_proxy_hint()}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        size="small"
                        disabled={disabled || testingProxy}
                        onClick={() => void handleTestProxy()}
                      >
                        {testingProxy ? m.desktop_proxy_testing() : m.desktop_proxy_test()}
                      </Button>
                      <Button
                        size="small"
                        variant="primary"
                        disabled={disabled}
                        onClick={handleSaveProxy}
                      >
                        {m.desktop_proxy_save()}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.desktop_section_links()}</h3>
            <div className={GROUP_CLASS}>
              <div id="row-links" className={`${ROW_CLASS} ${hl("row-links")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_links_title()}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {m.desktop_links_desc()}
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.externalLinkPolicy}
                  aria-label={m.desktop_links_title()}
                  onChange={(e) =>
                    update({
                      externalLinkPolicy: e.target.value as DesktopPrefs["externalLinkPolicy"],
                    })
                  }
                >
                  <option value="system_browser">{m.desktop_links_browser()}</option>
                  <option value="ask">{m.desktop_links_ask()}</option>
                </select>
              </div>

              <div className={ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">{m.desktop_download_title()}</div>
                  <div className="mt-0.5 break-all text-xs leading-relaxed text-subtext">
                    {prefs.downloadPolicy === "default_dir"
                      ? m.desktop_download_desc_default({
                          dir: prefs.downloadDir || settingsQuery.data?.defaultDownloadDir || m.desktop_download_system_dir(),
                        })
                      : m.desktop_download_desc_ask()}
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.downloadPolicy}
                  aria-label={m.desktop_download_title()}
                  onChange={(e) =>
                    update({
                      downloadPolicy: e.target.value as DesktopPrefs["downloadPolicy"],
                    })
                  }
                >
                  <option value="ask">{m.desktop_download_ask()}</option>
                  <option value="default_dir">{m.desktop_download_default()}</option>
                </select>
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.desktop_section_quick_ops()}</h3>
            <div id="row-quick-ops" className={`grid grid-cols-2 gap-2 max-sm:grid-cols-1 ${hl("row-quick-ops")}`}>
              <button
                type="button"
                disabled={!inDesktop}
                onClick={() => {
                  sendDesktopIpc("window:reset_bounds");
                  showAlert(m.desktop_bounds_reset(), "success");
                }}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <Monitor size={15} className="shrink-0 text-subtext" />
                <span>{m.desktop_reset_window()}</span>
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface"
              >
                <RefreshCw size={15} className="shrink-0 text-subtext" />
                <span>{m.desktop_reload_ui()}</span>
              </button>
              <button
                type="button"
                disabled={!canQuery}
                onClick={() => void handleOpenDir("data")}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <FolderOpen size={15} className="shrink-0 text-subtext" />
                <span>{isMac ? m.desktop_open_data_mac() : m.desktop_open_data_win()}</span>
              </button>
              <button
                type="button"
                disabled={!canQuery}
                onClick={() => void handleOpenDir("logs")}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <Info size={15} className="shrink-0 text-subtext" />
                <span>{m.desktop_open_logs()}</span>
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
