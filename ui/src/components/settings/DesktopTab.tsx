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
      showAlert(err instanceof Error ? err.message : "保存桌面设置失败", "error");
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
      showAlert("代理端口必须在 1–65535 之间", "error");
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
    showAlert("已保存网络代理配置", "success");
  };

  const handleTestProxy = async () => {
    const parsedPort = Number.parseInt(proxyPortStr, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setProxyStatus({ ok: false, message: "代理端口必须在 1–65535 之间" });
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
      setProxyStatus({ ok: false, message: err instanceof Error ? err.message : "测试失败" });
    } finally {
      setTestingProxy(false);
    }
  };

  const handleOpenDir = async (target: "data" | "logs" | "downloads") => {
    try {
      await openDesktopDir(target);
    } catch (err) {
      showAlert(err instanceof Error ? err.message : "打开目录失败", "error");
    }
  };

  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 text-lg font-semibold text-text">桌面客户端</h2>
          <p className="m-0 mt-1 text-sm text-subtext">
            配置 Windows / macOS 客户端的窗口行为、后台防休眠、系统托盘与网络代理。
          </p>
        </div>
        <Badge variant={inDesktop ? "success" : "default"}>
          {inDesktop
            ? effectiveIsMac
              ? "macOS 桌面端"
              : "Windows 桌面端"
            : "浏览器预览"}
        </Badge>
      </div>

      {!inDesktop && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-blue-border bg-accent-blue-subtle px-4 py-3 text-sm text-text">
          <span>
            {canQuery
              ? "当前正在浏览器中访问本地工作台。以下配置将写入 desktop-prefs.json，在安装并打开桌面客户端后自动生效。"
              : "当前处于云端或远程工作区，桌面窗口化设置仅在 Windows / macOS 本地桌面客户端中生效。"}
          </span>
          {!canQuery && (
            <Link
              to="/download"
              className="inline-flex h-8 shrink-0 items-center rounded-lg bg-primary px-3 text-xs font-medium text-background no-underline transition-colors hover:bg-primary-hover"
            >
              前往下载桌面客户端
            </Link>
          )}
        </div>
      )}

      {canQuery && settingsQuery.isPending ? (
        <LoadingRow>
          <Spinner /> 正在加载桌面客户端设置…
        </LoadingRow>
      ) : (
        <>
          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">窗口行为</h3>
            <div className={GROUP_CLASS}>
              <div id="row-win-memory" className={`${ROW_CLASS} ${hl("row-win-memory")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">记住窗口大小与位置</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    重新启动时恢复上次关闭前的窗口尺寸与屏幕坐标（自动避开离线副屏）。
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.rememberWindowBounds}
                  disabled={disabled}
                  aria-label="记住窗口大小与位置"
                  onClick={() => update({ rememberWindowBounds: !prefs.rememberWindowBounds })}
                />
              </div>

              <div id="row-always-top" className={`${ROW_CLASS} ${hl("row-always-top")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">窗口始终置顶</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    对照 MS-DIAL、PyMOL、Origin 等软件时保持 MobileSci 窗口在最前。
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.alwaysOnTop}
                  disabled={disabled}
                  aria-label="窗口始终置顶"
                  onClick={() => {
                    const next = !prefs.alwaysOnTop;
                    update({ alwaysOnTop: next });
                    if (inDesktop) sendDesktopIpc(`window:always_on_top:${next}`);
                  }}
                />
              </div>

              <div id="row-close-behavior" className={`${ROW_CLASS} ${hl("row-close-behavior")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">关闭主窗口时行为</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? "控制点击左上角红色关闭按钮时的默认行为。"
                      : "控制点击右上角关闭按钮时的默认行为（可选最小化到系统托盘）。"}
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.closeBehavior}
                  aria-label="关闭主窗口时行为"
                  onChange={(e) => update({ closeBehavior: e.target.value as CloseBehavior })}
                >
                  {effectiveIsMac ? (
                    <>
                      <option value="hide">隐藏到程序坞（保持运行）</option>
                      <option value="quit">直接退出应用</option>
                    </>
                  ) : (
                    <>
                      <option value="tray">最小化到系统托盘</option>
                      <option value="taskbar">最小化到任务栏</option>
                      <option value="quit">直接退出应用</option>
                    </>
                  )}
                </select>
              </div>

              <div id="row-quit-confirm" className={`${ROW_CLASS} ${hl("row-quit-confirm")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">有任务运行中退出前确认</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    存在活跃研究或分析任务时，退出前弹出二次确认防止误中断。
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.confirmQuitWithActiveTasks}
                  disabled={disabled}
                  aria-label="有任务运行中退出前确认"
                  onClick={() =>
                    update({ confirmQuitWithActiveTasks: !prefs.confirmQuitWithActiveTasks })
                  }
                />
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">后台运行、托盘与通知</h3>
            <div className={GROUP_CLASS}>
              <div id="row-keep-awake" className={`${ROW_CLASS} ${hl("row-keep-awake")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">任务运行时防止系统休眠</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? "存在活跃任务时托管 caffeinate 保持唤醒，任务结束后自动释放。"
                      : "存在活跃任务时阻止 Windows 自动休眠，保障长时间实验不中断。"}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.preventSleepWhileRunning}
                  disabled={disabled}
                  aria-label="任务运行时防止系统休眠"
                  onClick={() =>
                    update({ preventSleepWhileRunning: !prefs.preventSleepWhileRunning })
                  }
                />
              </div>

              <div id="row-autostart" className={`${ROW_CLASS} ${hl("row-autostart")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">开机自动启动</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    登录系统后自动启动桌面客户端并保持云端设备在线心跳。
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.launchAtLogin}
                  disabled={disabled}
                  aria-label="开机自动启动"
                  onClick={() => update({ launchAtLogin: !prefs.launchAtLogin })}
                />
              </div>

              <div id="row-tray" className={`${ROW_CLASS} ${hl("row-tray")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">
                    {effectiveIsMac ? "显示菜单栏状态图标" : "显示系统托盘图标"}
                  </div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    {effectiveIsMac
                      ? "在顶部菜单栏右侧驻留快捷入口与任务状态。"
                      : "在任务栏通知区域驻留快捷入口，支持右键打开设置或退出。"}
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.trayEnabled}
                  disabled={disabled}
                  aria-label="显示系统托盘图标"
                  onClick={() => update({ trayEnabled: !prefs.trayEnabled })}
                />
              </div>

              {prefs.trayEnabled && (
                <div className={ROW_CLASS}>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-text">在图标上显示运行中任务数</div>
                    <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                      实时同步当前活跃对话与分析任务计数。
                    </div>
                  </div>
                  <Switch
                    type="button"
                    checked={prefs.trayShowActiveCount}
                    disabled={disabled}
                    aria-label="在图标上显示运行中任务数"
                    onClick={() => update({ trayShowActiveCount: !prefs.trayShowActiveCount })}
                  />
                </div>
              )}

              <div id="row-notify" className={`${ROW_CLASS} ${hl("row-notify")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">桌面通知提醒</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    任务完成、需要人工确认或运行失败时发送系统提醒。
                  </div>
                </div>
                <Switch
                  type="button"
                  checked={prefs.desktopNotifications}
                  disabled={disabled}
                  aria-label="桌面通知提醒"
                  onClick={() => update({ desktopNotifications: !prefs.desktopNotifications })}
                />
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">网络代理</h3>
            <div className={GROUP_CLASS}>
              <div id="row-proxy" className={`${ROW_CLASS} ${hl("row-proxy")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">代理模式</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    用于院所内网或需经 HTTP / HTTPS 代理访问文献接口与云端网关的场景。
                  </div>
                </div>
                <div className="inline-flex shrink-0 gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
                  {(
                    [
                      ["direct", "直连"],
                      ["system", "跟随系统"],
                      ["custom", "自定义"],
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
                      协议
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
                      主机地址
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
                      端口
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
                    不走代理的地址（逗号分隔）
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
                      {proxyStatus ? proxyStatus.message : "修改后请点击保存并测试连接"}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        size="small"
                        disabled={disabled || testingProxy}
                        onClick={() => void handleTestProxy()}
                      >
                        {testingProxy ? "测试中…" : "测试连接"}
                      </Button>
                      <Button
                        size="small"
                        variant="primary"
                        disabled={disabled}
                        onClick={handleSaveProxy}
                      >
                        保存代理
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">链接与下载</h3>
            <div className={GROUP_CLASS}>
              <div id="row-links" className={`${ROW_CLASS} ${hl("row-links")}`}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">外部链接打开方式</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-subtext">
                    仅放行 http / https / mailto 协议，避免未知协议直接唤醒本机程序。
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.externalLinkPolicy}
                  aria-label="外部链接打开方式"
                  onChange={(e) =>
                    update({
                      externalLinkPolicy: e.target.value as DesktopPrefs["externalLinkPolicy"],
                    })
                  }
                >
                  <option value="system_browser">系统默认浏览器</option>
                  <option value="ask">每次询问</option>
                </select>
              </div>

              <div className={ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-text">文件下载保存策略</div>
                  <div className="mt-0.5 break-all text-xs leading-relaxed text-subtext">
                    {prefs.downloadPolicy === "default_dir"
                      ? `默认保存至：${prefs.downloadDir || settingsQuery.data?.defaultDownloadDir || "系统下载目录"}`
                      : "每次下载导出文件时弹窗选择保存位置。"}
                  </div>
                </div>
                <select
                  className={SELECT_CLASS}
                  disabled={disabled}
                  value={prefs.downloadPolicy}
                  aria-label="文件下载保存策略"
                  onChange={(e) =>
                    update({
                      downloadPolicy: e.target.value as DesktopPrefs["downloadPolicy"],
                    })
                  }
                >
                  <option value="ask">每次询问保存位置</option>
                  <option value="default_dir">保存到默认目录</option>
                </select>
              </div>
            </div>
          </section>

          <section className="settings-section-stack">
            <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">快捷操作</h3>
            <div id="row-quick-ops" className={`grid grid-cols-2 gap-2 max-sm:grid-cols-1 ${hl("row-quick-ops")}`}>
              <button
                type="button"
                disabled={!inDesktop}
                onClick={() => {
                  sendDesktopIpc("window:reset_bounds");
                  showAlert("已重置窗口尺寸为 1280×820", "success");
                }}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <Monitor size={15} className="shrink-0 text-subtext" />
                <span>重置默认窗口尺寸</span>
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface"
              >
                <RefreshCw size={15} className="shrink-0 text-subtext" />
                <span>重新加载界面</span>
              </button>
              <button
                type="button"
                disabled={!canQuery}
                onClick={() => void handleOpenDir("data")}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <FolderOpen size={15} className="shrink-0 text-subtext" />
                <span>{isMac ? "在 Finder 中打开数据目录" : "打开数据目录"}</span>
              </button>
              <button
                type="button"
                disabled={!canQuery}
                onClick={() => void handleOpenDir("logs")}
                className="flex items-center gap-2.5 rounded-lg border border-border-variant bg-background px-3 py-2.5 text-start text-sm font-medium text-text transition-colors hover:bg-surface disabled:opacity-45"
              >
                <Info size={15} className="shrink-0 text-subtext" />
                <span>打开日志目录</span>
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
