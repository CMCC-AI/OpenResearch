import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  Cloud,
  Cpu,
  Database,
  ExternalLink,
  FolderOpen,
  Gauge,
  GitBranch,
  Info,
  Laptop,
  Palette,
  Search,
  SlidersHorizontal,
  UserRound,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getDesktopSettings, openDesktopDir, updateDesktopSettings } from "../../api";
import { useChatWidth, type ChatWidth } from "../../chatWidth";
import {
  desktopPlatform,
  isNativeDesktop,
  sendDesktopIpc,
  settingsShortcutLabel,
  useSettingsDensity,
} from "../../desktopBridge";
import { setLocale, useLocale } from "../../locale";
import { isLocale, type Locale } from "../../paraglide/runtime.js";
import { useOptionalAuthSession } from "../../product/AuthSession";
import { isCloudHostEnvironment } from "../../product/CloudWorkspace";
import {
  AccountPasswordCard,
  AccountProfileCard,
  CloudHistoryCard,
  ConnectedLocalClientsCard,
  LocalGatewayCard,
  PersonalQuota,
} from "../../product/PersonalSettingsPage";
import { useRuntime } from "../../RemoteRuntime";
import { useThemePreference, type ThemePreference } from "../../theme";
import { OptionPicker } from "../ModelPicker";
import { RemoteHostDialog } from "../RemoteHostDialog";
import { SshConfigDialog } from "../SshConfigDialog";
import { Button, IconButton, showAlert } from "../ui";
import { ComputeTab } from "./ComputeTab";
import { DesktopTab } from "./DesktopTab";
import { InstanceHistory } from "./InstancesSection";
import { OverleafCard, ProjectDefaultsTab } from "./ProjectAndGitTabs";
import type { SettingsModalTab } from "./SettingsModalContext";
import { StorageTab } from "./StorageTab";
import { InstallCliRow, TelemetryTab, UpdatesTab } from "./UpdatesAndTelemetryTab";

const LOCALE_CHOICES: { id: Locale; label: string }[] = [
  { id: "zh-CN", label: "简体中文" },
  { id: "en", label: "English" },
  { id: "ja", label: "日本語" },
  { id: "ko", label: "한국어" },
  { id: "es", label: "Español" },
  { id: "fa", label: "فارسی" },
  { id: "ar", label: "العربية" },
  { id: "hi", label: "हिन्दी" },
  { id: "pl", label: "Polski" },
];

const ZOOM_STEPS = [80, 90, 100, 110, 125, 150];

interface NavItem {
  id: SettingsModalTab;
  label: string;
  icon: typeof SlidersHorizontal;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

export const SETTINGS_NAV_GROUPS: NavGroup[] = [
  {
    label: "个人与偏好",
    items: [
      { id: "general", label: "通用", icon: SlidersHorizontal },
      { id: "appearance", label: "外观", icon: Palette },
      { id: "account", label: "账户与安全", icon: UserRound },
      { id: "quota", label: "用量与额度", icon: Gauge },
    ],
  },
  {
    label: "客户端与连接",
    items: [
      { id: "desktop", label: "桌面客户端", icon: Laptop },
      { id: "connections", label: "云端连接与设备", icon: Cloud },
    ],
  },
  {
    label: "科研与算力",
    items: [
      { id: "compute", label: "算力调度", icon: Cpu },
      { id: "integrations", label: "项目与集成", icon: GitBranch },
    ],
  },
  {
    label: "数据与系统",
    items: [
      { id: "storage", label: "存储与历史", icon: Database },
      { id: "about", label: "隐私、更新与关于", icon: Info },
    ],
  },
];

export interface SettingsSearchEntry {
  tab: SettingsModalTab;
  rowId: string;
  title: string;
  tabLabel: string;
  keywords: string;
}

export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  { tab: "general", rowId: "row-lang", title: "界面语言", tabLabel: "通用", keywords: "language locale 中文 english" },
  { tab: "general", rowId: "row-width", title: "对话与文档阅读宽度", tabLabel: "通用", keywords: "标准 宽屏 全宽 balanced wide full" },
  { tab: "general", rowId: "row-shortcuts", title: "键盘快捷键", tabLabel: "通用", keywords: "shortcut cmd ctrl 设置 刷新" },
  { tab: "appearance", rowId: "row-theme", title: "外观主题", tabLabel: "外观", keywords: "深色 浅色 跟随系统 dark light theme" },
  { tab: "appearance", rowId: "row-zoom", title: "界面缩放比例", tabLabel: "外观", keywords: "zoom dpi 放大 缩小" },
  { tab: "appearance", rowId: "row-density", title: "设置界面密度", tabLabel: "外观", keywords: "舒适 紧凑 density compact" },
  { tab: "account", rowId: "row-profile", title: "账户资料与安全", tabLabel: "账户与安全", keywords: "姓名 邮箱 密码 password" },
  { tab: "quota", rowId: "row-quota", title: "本月 Token 额度", tabLabel: "用量与额度", keywords: "quota token 配额 用量 预占" },
  { tab: "desktop", rowId: "row-win-memory", title: "记住窗口大小与位置", tabLabel: "桌面客户端", keywords: "window bounds 多屏 记忆" },
  { tab: "desktop", rowId: "row-always-top", title: "窗口始终置顶", tabLabel: "桌面客户端", keywords: "always on top 钉住 置顶" },
  { tab: "desktop", rowId: "row-close-behavior", title: "关闭主窗口时行为", tabLabel: "桌面客户端", keywords: "托盘 程序坞 退出 close tray dock" },
  { tab: "desktop", rowId: "row-quit-confirm", title: "运行中任务退出前确认", tabLabel: "桌面客户端", keywords: "confirm quit 误退" },
  { tab: "desktop", rowId: "row-keep-awake", title: "任务运行时防止系统休眠", tabLabel: "桌面客户端", keywords: "caffeinate sleep awake 休眠 唤醒" },
  { tab: "desktop", rowId: "row-autostart", title: "开机自动启动", tabLabel: "桌面客户端", keywords: "autostart launch login 自启" },
  { tab: "desktop", rowId: "row-tray", title: "系统托盘与菜单栏图标", tabLabel: "桌面客户端", keywords: "tray menubar 托盘 图标" },
  { tab: "desktop", rowId: "row-notify", title: "桌面通知提醒", tabLabel: "桌面客户端", keywords: "notification alert 通知" },
  { tab: "desktop", rowId: "row-proxy", title: "网络代理", tabLabel: "桌面客户端", keywords: "proxy http https 直连 代理" },
  { tab: "desktop", rowId: "row-links", title: "外部链接与下载策略", tabLabel: "桌面客户端", keywords: "link download 下载 浏览器" },
  { tab: "desktop", rowId: "row-quick-ops", title: "桌面快捷操作", tabLabel: "桌面客户端", keywords: "重置窗口 finder 资源管理器 日志目录" },
  { tab: "connections", rowId: "row-connections", title: "云端连接与已接入设备", tabLabel: "云端连接与设备", keywords: "gateway device msconvert msdial 吊销" },
  { tab: "connections", rowId: "row-ssh-host", title: "SSH 远程主机", tabLabel: "云端连接与设备", keywords: "ssh remote host 远程" },
  { tab: "compute", rowId: "row-compute", title: "算力调度与实例历史", tabLabel: "算力调度", keywords: "slurm ray k8s modal hf tinker ssh 实例" },
  { tab: "integrations", rowId: "row-github", title: "GitHub 默认同步", tabLabel: "项目与集成", keywords: "github gh cli 仓库" },
  { tab: "integrations", rowId: "row-overleaf", title: "Overleaf 集成凭证", tabLabel: "项目与集成", keywords: "overleaf token session cookie" },
  { tab: "integrations", rowId: "row-cli", title: "命令行工具 msci / orx", tabLabel: "项目与集成", keywords: "cli path 终端" },
  { tab: "storage", rowId: "row-datadir", title: "本地数据目录与迁移", tabLabel: "存储与历史", keywords: "storage directory 迁移 磁盘" },
  { tab: "storage", rowId: "row-cloud-history", title: "云端历史索引", tabLabel: "存储与历史", keywords: "history archive 归档 报告" },
  { tab: "about", rowId: "row-updates", title: "软件更新与版本", tabLabel: "隐私、更新与关于", keywords: "update version 更新 版本" },
  { tab: "about", rowId: "row-telemetry", title: "隐私与匿名使用分析", tabLabel: "隐私、更新与关于", keywords: "telemetry privacy 遥测 隐私" },
  { tab: "about", rowId: "row-about", title: "关于 MobileSci", tabLabel: "隐私、更新与关于", keywords: "about home 产品首页" },
];

function GeneralTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const locale = useLocale();
  const [chatWidth, setChatWidth] = useChatWidth();
  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-5">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">通用</h2>
        <p className="m-0 mt-1 text-sm text-subtext">界面语言、阅读宽度与常用键盘快捷键。</p>
      </div>
      <div className="settings-group-surface overflow-hidden rounded-lg border border-border-variant">
        <div id="row-lang" className={`settings-row-pad flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-start ${hl("row-lang")}`}>
          <div>
            <div className="text-sm font-medium text-text">界面语言</div>
            <div className="mt-0.5 text-xs text-subtext">切换菜单、对话与设置界面的显示语言。</div>
          </div>
          <div className="w-48 flex-none">
            <OptionPicker
              choices={LOCALE_CHOICES}
              value={locale}
              variant="field"
              dropDown
              onSelect={(next) => {
                if (isLocale(next)) setLocale(next);
              }}
            />
          </div>
        </div>
        <div id="row-width" className={`settings-row-pad flex items-center justify-between gap-4 border-t border-border-variant max-sm:flex-col max-sm:items-start ${hl("row-width")}`}>
          <div>
            <div className="text-sm font-medium text-text">对话与文档阅读宽度</div>
            <div className="mt-0.5 text-xs text-subtext">调整主对话区与报告正文的最大列宽。</div>
          </div>
          <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
            {(
              [
                ["balanced", "标准"],
                ["wide", "宽屏"],
                ["full", "全宽"],
              ] as [ChatWidth, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={chatWidth === value}
                onClick={() => setChatWidth(value)}
                className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${
                  chatWidth === value
                    ? "bg-primary-subtle text-primary"
                    : "text-subtext hover:text-text"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <section className="settings-section-stack">
        <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">键盘快捷键</h3>
        <div id="row-shortcuts" className={`settings-group-surface overflow-hidden rounded-lg border border-border-variant ${hl("row-shortcuts")}`}>
          {[
            ["打开或关闭设置窗口", settingsShortcutLabel()],
            ["重新加载界面", desktopPlatform() === "macos" ? "⌘R" : "Ctrl+R"],
            ["关闭当前弹层或设置窗口", "Esc"],
          ].map(([label, keycap], idx) => (
            <div
              key={label}
              className={`settings-row-pad flex items-center justify-between gap-4 text-sm ${
                idx > 0 ? "border-t border-border-variant" : ""
              }`}
            >
              <span className="text-text">{label}</span>
              <kbd className="rounded-md border border-border-variant bg-background px-1.5 py-0.5 font-mono text-xs text-subtext">
                {keycap}
              </kbd>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function EnhancedAppearanceTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const [preference, setPreference] = useThemePreference();
  const [density, setDensity] = useSettingsDensity();
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const isCloud = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const canQueryDesktop = runtime.kind === "local" && !isCloud;
  const inDesktop = isNativeDesktop();

  const desktopQuery = useQuery({
    queryKey: ["desktop-settings"],
    queryFn: ({ signal }) => getDesktopSettings(signal),
    enabled: canQueryDesktop,
    staleTime: 10_000,
    retry: false,
  });

  const zoomMutation = useMutation({
    mutationFn: (zoomFactor: number) => updateDesktopSettings({ zoomFactor }),
  });

  const currentZoomPct = Math.round((desktopQuery.data?.prefs.zoomFactor ?? 1) * 100);
  const zoomIdx = Math.max(
    0,
    ZOOM_STEPS.reduce(
      (bestIdx, step, idx) =>
        Math.abs(step - currentZoomPct) < Math.abs(ZOOM_STEPS[bestIdx]! - currentZoomPct)
          ? idx
          : bestIdx,
      2,
    ),
  );

  const applyZoom = (pct: number) => {
    const factor = pct / 100;
    if (inDesktop) sendDesktopIpc(`window:zoom:${factor}`);
    if (canQueryDesktop) zoomMutation.mutate(factor);
  };

  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-5">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">外观</h2>
        <p className="m-0 mt-1 text-sm text-subtext">选择主题配色、界面缩放与设置列表密度。</p>
      </div>

      <section id="row-theme" className={hl("row-theme")}>
        <h3 className="m-0 mb-2.5 text-xs font-semibold text-subtext">主题模式</h3>
        <div className="grid grid-cols-3 gap-3 max-sm:grid-cols-1" role="radiogroup" aria-label="主题模式">
          {(
            [
              ["system", "跟随系统"],
              ["light", "浅色"],
              ["dark", "深色"],
            ] as [ThemePreference, string][]
          ).map(([value, label]) => {
            const active = preference === value;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setPreference(value)}
                className={`rounded-lg border p-2 text-start transition-colors ${
                  active
                    ? "border-primary bg-primary-subtle"
                    : "settings-group-surface border-border-variant hover:border-border"
                }`}
              >
                <div className="flex h-16 overflow-hidden rounded-md border border-border-variant">
                  {value === "system" ? (
                    <>
                      <div className="theme-preview-light-bg flex w-1/2">
                        <div className="theme-preview-light-side w-2/5" />
                        <div className="flex flex-1 flex-col gap-1.5 p-2">
                          <div className="theme-preview-light-accent h-1.5 w-3/4 rounded-full" />
                          <div className="theme-preview-light-bar h-1.5 w-full rounded-full" />
                        </div>
                      </div>
                      <div className="theme-preview-dark-bg flex w-1/2 flex-col gap-1.5 p-2">
                        <div className="theme-preview-dark-accent h-1.5 w-3/4 rounded-full" />
                        <div className="theme-preview-dark-bar h-1.5 w-full rounded-full" />
                        <div className="theme-preview-dark-bar h-1.5 w-2/3 rounded-full" />
                      </div>
                    </>
                  ) : value === "light" ? (
                    <div className="theme-preview-light-bg flex w-full">
                      <div className="theme-preview-light-side w-1/4" />
                      <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                        <div className="theme-preview-light-accent h-1.5 w-1/2 rounded-full" />
                        <div className="theme-preview-light-bar h-1.5 w-full rounded-full" />
                        <div className="theme-preview-light-bar h-1.5 w-2/3 rounded-full" />
                      </div>
                    </div>
                  ) : (
                    <div className="theme-preview-dark-bg flex w-full">
                      <div className="theme-preview-dark-side w-1/4" />
                      <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                        <div className="theme-preview-dark-accent h-1.5 w-1/2 rounded-full" />
                        <div className="theme-preview-dark-bar h-1.5 w-full rounded-full" />
                        <div className="theme-preview-dark-bar h-1.5 w-2/3 rounded-full" />
                      </div>
                    </div>
                  )}
                </div>
                <div className="mt-2 flex items-center justify-between px-0.5 text-xs font-medium text-text">
                  <span>{label}</span>
                  <span
                    aria-hidden="true"
                    className={`size-3.5 rounded-full border ${
                      active ? "border-primary bg-primary" : "border-border"
                    }`}
                  />
                </div>
              </button>
            );
          })}
        </div>
      </section>

      <div className="settings-group-surface overflow-hidden rounded-lg border border-border-variant">
        <div id="row-zoom" className={`settings-row-pad flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-start ${hl("row-zoom")}`}>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-text">界面缩放比例</span>
              <span className="rounded-full bg-background px-2 py-0.5 font-mono text-xs text-subtext">
                {ZOOM_STEPS[zoomIdx]}%
              </span>
            </div>
            <div className="mt-0.5 text-xs text-subtext">
              {inDesktop ? "通过原生 WebView 缩放适配高分屏。" : "在桌面客户端中实时调整原生窗口缩放。"}
            </div>
          </div>
          <div className="flex w-56 items-center gap-2.5">
            <input
              type="range"
              min={0}
              max={ZOOM_STEPS.length - 1}
              step={1}
              disabled={!canQueryDesktop}
              value={zoomIdx}
              aria-label="界面缩放比例"
              onChange={(e) => applyZoom(ZOOM_STEPS[Number(e.target.value)] ?? 100)}
              className="flex-1 accent-primary"
            />
            <Button size="small" disabled={!canQueryDesktop || zoomIdx === 2} onClick={() => applyZoom(100)}>
              重置
            </Button>
          </div>
        </div>

        <div id="row-density" className={`settings-row-pad flex items-center justify-between gap-4 border-t border-border-variant max-sm:flex-col max-sm:items-start ${hl("row-density")}`}>
          <div>
            <div className="text-sm font-medium text-text">设置界面密度</div>
            <div className="mt-0.5 text-xs text-subtext">调整设置窗口的行高与分组间距。</div>
          </div>
          <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
            {(
              [
                ["comfortable", "舒适"],
                ["compact", "紧凑"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={density === value}
                onClick={() => setDensity(value)}
                className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${
                  density === value
                    ? "bg-primary-subtle text-primary"
                    : "text-subtext hover:text-text"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function ConnectionsTab({
  onOpenHosts,
  rowHighlight,
}: {
  onOpenHosts: () => void;
  rowHighlight?: string | null;
}) {
  const runtime = useRuntime();
  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");
  return (
    <div className="space-y-4">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">云端连接与设备</h2>
        <p className="m-0 mt-1 text-sm text-subtext">管理本机模型网关、已授权桌面客户端与 SSH 远程主机。</p>
      </div>
      <div id="row-connections" className={`space-y-4 ${hl("row-connections")}`}>
        <ConnectedLocalClientsCard />
        <LocalGatewayCard />
      </div>
      <div id="row-ssh-host" className={`settings-group-surface flex items-center justify-between gap-4 rounded-lg border border-border-variant p-4 max-sm:flex-col max-sm:items-start ${hl("row-ssh-host")}`}>
        <div>
          <div className="text-sm font-medium text-text">SSH 远程主机</div>
          <div className="mt-0.5 text-xs text-subtext">
            {runtime.kind === "ssh"
              ? `当前已连接至 ${runtime.session.host}`
              : "当前处于本地工作区，可随时切换至远程 Linux / GPU 服务器。"}
          </div>
        </div>
        <Button size="small" onClick={onOpenHosts}>
          管理远程主机
        </Button>
      </div>
    </div>
  );
}

function IntegrationsTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const runtime = useRuntime();
  const remote = runtime.kind === "ssh";
  const isMac = desktopPlatform() === "macos";
  const [busy, setBusy] = useState<"auto" | "apply" | "cli" | null>(null);
  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-4">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">项目与集成</h2>
        <p className="m-0 mt-1 text-sm text-subtext">GitHub 默认同步、Overleaf 凭证与命令行工具。</p>
      </div>
      <div id="row-github" className={hl("row-github")}>
        <ProjectDefaultsTab remote={remote} />
      </div>
      <div id="row-overleaf" className={hl("row-overleaf")}>
        <OverleafCard />
      </div>
      {isMac && !remote && (
        <div id="row-cli" className={`settings-group-surface rounded-lg border border-border-variant p-4 ${hl("row-cli")}`}>
          <h3 className="m-0 mb-2 text-sm font-semibold text-text">命令行工具</h3>
          <InstallCliRow
            busy={busy}
            disabled={busy !== null}
            run={async (which, action) => {
              setBusy(which);
              try {
                await action();
              } catch (err) {
                showAlert(err instanceof Error ? err.message : String(err), "error");
              } finally {
                setBusy(null);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}

function AboutTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const runtime = useRuntime();
  const remote = runtime.kind === "ssh";
  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");
  return (
    <div className="space-y-4">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">隐私、更新与关于</h2>
        <p className="m-0 mt-1 text-sm text-subtext">软件版本、匿名使用分析与产品入口。</p>
      </div>
      {!remote && (
        <div id="row-updates" className={hl("row-updates")}>
          <UpdatesTab showInstallCli={false} />
        </div>
      )}
      <div id="row-telemetry" className={hl("row-telemetry")}>
        <TelemetryTab />
      </div>
      <div id="row-about" className={`settings-group-surface flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-variant p-4 ${hl("row-about")}`}>
        <div>
          <div className="text-sm font-semibold text-text">MobileSci {runtime.version}</div>
          <div className="mt-0.5 text-xs text-subtext">面向科研团队的本地 + 云端协同智能体平台。</div>
        </div>
        <Link
          to="/"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-text no-underline hover:bg-surface"
        >
          <span>访问产品首页</span>
          <ExternalLink size={12} />
        </Link>
      </div>
    </div>
  );
}

function SettingsBody({
  tab,
  initialRowId,
  computeView,
  onSelectTab,
  onComputeViewChange,
}: {
  tab: SettingsModalTab;
  initialRowId?: string | null;
  computeView: "backends" | "instances";
  onSelectTab: (tab: SettingsModalTab) => void;
  onComputeViewChange: (view: "backends" | "instances") => void;
}) {
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const user = auth?.user ?? null;
  const canAccessResearch = auth?.canAccessResearch ?? runtime.kind === "ssh";
  const isCloud = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const remote = runtime.kind === "ssh";
  const [search, setSearch] = useState("");
  const [hostDialog, setHostDialog] = useState<"hosts" | "config" | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [highlightRow, setHighlightRow] = useState<string | null>(initialRowId ?? null);

  useEffect(() => {
    setHighlightRow(initialRowId ?? null);
    if (!initialRowId) return;
    const raf = requestAnimationFrame(() => {
      const scroller = contentRef.current;
      const target = document.getElementById(initialRowId);
      if (scroller && target) {
        const sRect = scroller.getBoundingClientRect();
        const tRect = target.getBoundingClientRect();
        scroller.scrollTop = Math.max(0, scroller.scrollTop + (tRect.top - sRect.top) - 24);
      }
    });
    const timer = setTimeout(() => setHighlightRow(null), 1000);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [initialRowId, tab]);

  const visibleGroups = useMemo(() => {
    return SETTINGS_NAV_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if ((item.id === "account" || item.id === "quota") && !user) return false;
        if ((item.id === "compute" || item.id === "integrations") && !canAccessResearch) return false;
        return true;
      }),
    })).filter((group) => group.items.length > 0);
  }, [user, canAccessResearch]);

  const visibleTabIds = useMemo(
    () => new Set(visibleGroups.flatMap((g) => g.items.map((i) => i.id))),
    [visibleGroups],
  );

  const searchResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (entry) =>
        visibleTabIds.has(entry.tab) &&
        `${entry.title} ${entry.tabLabel} ${entry.keywords}`.toLowerCase().includes(q),
    );
  }, [search, visibleTabIds]);

  const handleOpenDataDir = async () => {
    try {
      await openDesktopDir("data");
    } catch (err) {
      showAlert(err instanceof Error ? err.message : "打开目录失败", "error");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden max-sm:flex-col">
      <nav
        aria-label="设置分类"
        className="flex w-56 shrink-0 flex-col border-e border-border-variant bg-canvas max-sm:max-h-48 max-sm:w-full max-sm:border-e-0 max-sm:border-b"
      >
        <div className="relative px-3 pt-3 pb-2">
          <Search
            size={14}
            className="pointer-events-none absolute start-5.5 top-1/2 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索设置项…"
            aria-label="搜索设置项"
            className="h-8 w-full rounded-lg border border-border-variant bg-background ps-8 pe-7 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="清除搜索"
              className="absolute end-4.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted hover:bg-surface hover:text-text"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
          {search.trim() ? (
            searchResults.length ? (
              searchResults.map((entry) => (
                <button
                  key={`${entry.tab}:${entry.rowId}`}
                  type="button"
                  onClick={() => {
                    onSelectTab(entry.tab);
                    setHighlightRow(entry.rowId);
                    setSearch("");
                    requestAnimationFrame(() => {
                      const scroller = contentRef.current;
                      const target = document.getElementById(entry.rowId);
                      if (scroller && target) {
                        const sRect = scroller.getBoundingClientRect();
                        const tRect = target.getBoundingClientRect();
                        scroller.scrollTop = Math.max(
                          0,
                          scroller.scrollTop + (tRect.top - sRect.top) - 24,
                        );
                      }
                    });
                  }}
                  className="mb-0.5 flex w-full flex-col rounded-lg px-2.5 py-2 text-start hover:bg-surface"
                >
                  <span className="text-xs font-medium text-text">{entry.title}</span>
                  <span className="text-xs text-muted">{entry.tabLabel}</span>
                </button>
              ))
            ) : (
              <p className="m-0 px-2 py-4 text-center text-xs text-muted">未找到匹配项</p>
            )
          ) : (
            visibleGroups.map((group) => (
              <div key={group.label} className="mb-3 last:mb-0">
                <div className="px-2.5 py-1 text-xs font-medium text-muted">{group.label}</div>
                {group.items.map(({ id, label, icon: Icon }) => {
                  const active = tab === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        onSelectTab(id);
                        if (contentRef.current) contentRef.current.scrollTop = 0;
                      }}
                      className={`mb-0.5 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-start text-sm font-medium transition-colors ${
                        active
                          ? "bg-primary-subtle text-primary"
                          : "text-subtext hover:bg-surface hover:text-text"
                      }`}
                    >
                      <Icon size={15} className="shrink-0" />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </nav>

      <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto bg-background px-7 py-6 max-sm:px-4 max-sm:py-4">
        <div className="mx-auto max-w-2xl">
          {tab === "general" && <GeneralTab rowHighlight={highlightRow} />}
          {tab === "appearance" && <EnhancedAppearanceTab rowHighlight={highlightRow} />}
          {tab === "account" && (
            <div id="row-profile" className={`space-y-4 ${highlightRow === "row-profile" ? "settings-row-highlight" : ""}`}>
              <div>
                <h2 className="m-0 text-lg font-semibold text-text">账户与安全</h2>
                <p className="m-0 mt-1 text-sm text-subtext">查看个人资料与修改登录密码。</p>
              </div>
              <AccountProfileCard />
              <AccountPasswordCard />
            </div>
          )}
          {tab === "quota" && (
            <div id="row-quota" className={`space-y-4 ${highlightRow === "row-quota" ? "settings-row-highlight" : ""}`}>
              <div>
                <h2 className="m-0 text-lg font-semibold text-text">用量与额度</h2>
                <p className="m-0 mt-1 text-sm text-subtext">查看当前自然月平台模型 Token 配额使用情况。</p>
              </div>
              <PersonalQuota />
            </div>
          )}
          {tab === "desktop" && <DesktopTab rowHighlight={highlightRow} />}
          {tab === "connections" && (
            <ConnectionsTab
              onOpenHosts={() => setHostDialog("hosts")}
              rowHighlight={highlightRow}
            />
          )}
          {tab === "compute" && (
            <div id="row-compute" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="m-0 text-lg font-semibold text-text">算力调度</h2>
                  <p className="m-0 mt-1 text-sm text-subtext">管理默认执行后端与运行实例历史。</p>
                </div>
                <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-canvas p-0.5">
                  <button
                    type="button"
                    onClick={() => onComputeViewChange("backends")}
                    className={`h-7 rounded-md px-3 text-xs font-medium ${
                      computeView === "backends"
                        ? "bg-primary-subtle text-primary"
                        : "text-subtext hover:text-text"
                    }`}
                  >
                    算力后端
                  </button>
                  <button
                    type="button"
                    onClick={() => onComputeViewChange("instances")}
                    className={`h-7 rounded-md px-3 text-xs font-medium ${
                      computeView === "instances"
                        ? "bg-primary-subtle text-primary"
                        : "text-subtext hover:text-text"
                    }`}
                  >
                    实例历史
                  </button>
                </div>
              </div>
              {computeView === "backends" ? (
                <ComputeTab
                  project={null}
                  remote={remote}
                  onViewHistory={() => onComputeViewChange("instances")}
                />
              ) : (
                <InstanceHistory onBack={() => onComputeViewChange("backends")} />
              )}
            </div>
          )}
          {tab === "integrations" && <IntegrationsTab rowHighlight={highlightRow} />}
          {tab === "storage" && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="m-0 text-lg font-semibold text-text">存储与历史</h2>
                  <p className="m-0 mt-1 text-sm text-subtext">管理本地数据目录与云端历史归档索引。</p>
                </div>
                {!remote && !isCloud && (
                  <Button size="small" onClick={() => void handleOpenDataDir()}>
                    <FolderOpen size={14} />
                    打开数据目录
                  </Button>
                )}
              </div>
              {!remote && (
                <div id="row-datadir" className={highlightRow === "row-datadir" ? "settings-row-highlight" : ""}>
                  <StorageTab />
                </div>
              )}
              <div id="row-cloud-history" className={highlightRow === "row-cloud-history" ? "settings-row-highlight" : ""}>
                <CloudHistoryCard />
              </div>
            </div>
          )}
          {tab === "about" && <AboutTab rowHighlight={highlightRow} />}
        </div>
      </div>

      {hostDialog === "hosts" && (
        <RemoteHostDialog
          onClose={() => setHostDialog(null)}
          onConfigureSsh={() => setHostDialog("config")}
        />
      )}
      {hostDialog === "config" && <SshConfigDialog onClose={() => setHostDialog("hosts")} />}
    </div>
  );
}

export function SettingsModalDialog({
  tab,
  initialRowId,
  computeView,
  onSelectTab,
  onComputeViewChange,
  onClose,
}: {
  tab: SettingsModalTab;
  initialRowId?: string | null;
  computeView: "backends" | "instances";
  onSelectTab: (tab: SettingsModalTab) => void;
  onComputeViewChange: (view: "backends" | "instances") => void;
  onClose: () => void;
}) {
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const isCloud = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const scopeLabel =
    runtime.kind === "ssh"
      ? "SSH 远程"
      : isCloud
        ? "云端空间"
        : isNativeDesktop()
          ? "本地桌面端"
          : "本地网页版";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-200 flex items-center justify-center bg-modal-backdrop p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="设置窗口"
        className="flex h-[min(680px,86vh)] w-[min(940px,92vw)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-modal"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-variant px-4">
          <div className="flex items-center gap-2.5">
            <h1 className="m-0 text-sm font-semibold text-text">设置</h1>
            <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary">
              {scopeLabel}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <kbd className="rounded-md border border-border-variant bg-canvas px-1.5 py-0.5 font-mono text-xs text-muted max-sm:hidden">
              Esc
            </kbd>
            <IconButton size="small" aria-label="关闭设置窗口" onClick={onClose}>
              <X size={16} />
            </IconButton>
          </div>
        </header>
        <SettingsBody
          tab={tab}
          initialRowId={initialRowId}
          computeView={computeView}
          onSelectTab={onSelectTab}
          onComputeViewChange={onComputeViewChange}
        />
      </section>
    </div>
  );
}

export function SettingsStandalonePage({
  initialTab,
  initialComputeView = "backends",
}: {
  initialTab: SettingsModalTab;
  initialComputeView?: "backends" | "instances";
}) {
  const [tab, setTab] = useState<SettingsModalTab>(initialTab);
  const [computeView, setComputeView] = useState<"backends" | "instances">(initialComputeView);
  const hashRow =
    typeof window !== "undefined" && window.location.hash === "#cloud-history"
      ? "row-cloud-history"
      : null;

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border-variant px-5 win-titlebar:pe-38">
        <div className="flex items-center gap-3">
          <Link
            to="/projects"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-variant px-2.5 text-xs font-medium text-text no-underline hover:bg-surface"
          >
            <ArrowLeft size={14} />
            <span>返回科研工作台</span>
          </Link>
          <h1 className="m-0 text-sm font-semibold text-text">设置</h1>
        </div>
      </header>
      <SettingsBody
        tab={hashRow ? "storage" : tab}
        initialRowId={hashRow}
        computeView={computeView}
        onSelectTab={setTab}
        onComputeViewChange={setComputeView}
      />
    </div>
  );
}
