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
import { LOCALE_DISPLAY_NAMES, setLocale, useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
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
import { InstallCliRow, UpdatesTab } from "./UpdatesAndTelemetryTab";

const LOCALE_CHOICES: { id: Locale; label: string }[] = [
  { id: "zh-CN", label: LOCALE_DISPLAY_NAMES["zh-CN"] },
  { id: "en", label: LOCALE_DISPLAY_NAMES.en },
];

const ZOOM_STEPS = [80, 90, 100, 110, 125, 150];

interface NavItem {
  id: SettingsModalTab;
  label: () => string;
  icon: typeof SlidersHorizontal;
}

interface NavGroup {
  key: string;
  label: () => string;
  items: NavItem[];
}

export const SETTINGS_NAV_GROUPS: NavGroup[] = [
  {
    key: "personal",
    label: m.settings_group_personal,
    items: [
      { id: "general", label: m.settings_nav_general, icon: SlidersHorizontal },
      { id: "appearance", label: m.settings_nav_appearance, icon: Palette },
      { id: "account", label: m.settings_nav_account, icon: UserRound },
      { id: "quota", label: m.settings_nav_quota, icon: Gauge },
    ],
  },
  {
    key: "client",
    label: m.settings_group_client,
    items: [
      { id: "desktop", label: m.settings_nav_desktop, icon: Laptop },
      { id: "connections", label: m.settings_nav_connections, icon: Cloud },
    ],
  },
  {
    key: "research",
    label: m.settings_group_research,
    items: [
      { id: "compute", label: m.settings_nav_compute, icon: Cpu },
      { id: "integrations", label: m.settings_nav_integrations, icon: GitBranch },
    ],
  },
  {
    key: "system",
    label: m.settings_group_system,
    items: [
      { id: "storage", label: m.settings_nav_storage, icon: Database },
      { id: "about", label: m.settings_nav_about, icon: Info },
    ],
  },
];

export interface SettingsSearchEntry {
  tab: SettingsModalTab;
  rowId: string;
  title: () => string;
  tabLabel: () => string;
  keywords: () => string;
}

export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  { tab: "general", rowId: "row-lang", title: m.settings_search_lang_title, tabLabel: m.settings_nav_general, keywords: m.settings_search_lang_kw },
  { tab: "general", rowId: "row-width", title: m.settings_search_width_title, tabLabel: m.settings_nav_general, keywords: m.settings_search_width_kw },
  { tab: "general", rowId: "row-shortcuts", title: m.settings_search_shortcuts_title, tabLabel: m.settings_nav_general, keywords: m.settings_search_shortcuts_kw },
  { tab: "appearance", rowId: "row-theme", title: m.settings_search_theme_title, tabLabel: m.settings_nav_appearance, keywords: m.settings_search_theme_kw },
  { tab: "appearance", rowId: "row-zoom", title: m.settings_search_zoom_title, tabLabel: m.settings_nav_appearance, keywords: m.settings_search_zoom_kw },
  { tab: "appearance", rowId: "row-density", title: m.settings_search_density_title, tabLabel: m.settings_nav_appearance, keywords: m.settings_search_density_kw },
  { tab: "account", rowId: "row-profile", title: m.settings_search_profile_title, tabLabel: m.settings_nav_account, keywords: m.settings_search_profile_kw },
  { tab: "quota", rowId: "row-quota", title: m.settings_search_quota_title, tabLabel: m.settings_nav_quota, keywords: m.settings_search_quota_kw },
  { tab: "desktop", rowId: "row-win-memory", title: m.settings_search_win_memory_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_win_memory_kw },
  { tab: "desktop", rowId: "row-always-top", title: m.settings_search_always_top_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_always_top_kw },
  { tab: "desktop", rowId: "row-close-behavior", title: m.settings_search_close_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_close_kw },
  { tab: "desktop", rowId: "row-quit-confirm", title: m.settings_search_quit_confirm_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_quit_confirm_kw },
  { tab: "desktop", rowId: "row-keep-awake", title: m.settings_search_keep_awake_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_keep_awake_kw },
  { tab: "desktop", rowId: "row-autostart", title: m.settings_search_autostart_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_autostart_kw },
  { tab: "desktop", rowId: "row-tray", title: m.settings_search_tray_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_tray_kw },
  { tab: "desktop", rowId: "row-notify", title: m.settings_search_notify_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_notify_kw },
  { tab: "desktop", rowId: "row-proxy", title: m.settings_search_proxy_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_proxy_kw },
  { tab: "desktop", rowId: "row-links", title: m.settings_search_links_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_links_kw },
  { tab: "desktop", rowId: "row-quick-ops", title: m.settings_search_quick_ops_title, tabLabel: m.settings_nav_desktop, keywords: m.settings_search_quick_ops_kw },
  { tab: "connections", rowId: "row-connections", title: m.settings_search_connections_title, tabLabel: m.settings_nav_connections, keywords: m.settings_search_connections_kw },
  { tab: "connections", rowId: "row-ssh-host", title: m.settings_search_ssh_title, tabLabel: m.settings_nav_connections, keywords: m.settings_search_ssh_kw },
  { tab: "compute", rowId: "row-compute", title: m.settings_search_compute_title, tabLabel: m.settings_nav_compute, keywords: m.settings_search_compute_kw },
  { tab: "integrations", rowId: "row-github", title: m.settings_search_github_title, tabLabel: m.settings_nav_integrations, keywords: m.settings_search_github_kw },
  { tab: "integrations", rowId: "row-overleaf", title: m.settings_search_overleaf_title, tabLabel: m.settings_nav_integrations, keywords: m.settings_search_overleaf_kw },
  { tab: "integrations", rowId: "row-cli", title: m.settings_search_cli_title, tabLabel: m.settings_nav_integrations, keywords: m.settings_search_cli_kw },
  { tab: "storage", rowId: "row-datadir", title: m.settings_search_datadir_title, tabLabel: m.settings_nav_storage, keywords: m.settings_search_datadir_kw },
  { tab: "storage", rowId: "row-cloud-history", title: m.settings_search_cloud_history_title, tabLabel: m.settings_nav_storage, keywords: m.settings_search_cloud_history_kw },
  { tab: "about", rowId: "row-updates", title: m.settings_search_updates_title, tabLabel: m.settings_nav_about, keywords: m.settings_search_updates_kw },
  { tab: "about", rowId: "row-about", title: m.settings_search_about_title, tabLabel: m.settings_nav_about, keywords: m.settings_search_about_kw },
];

function GeneralTab({ rowHighlight }: { rowHighlight?: string | null }) {
  const locale = useLocale();
  const [chatWidth, setChatWidth] = useChatWidth();
  const hl = (id: string) => (rowHighlight === id ? "settings-row-highlight" : "");

  return (
    <div className="space-y-5">
      <div>
        <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_general()}</h2>
        <p className="m-0 mt-1 text-sm text-subtext">{m.settings_general_subtitle()}</p>
      </div>
      <div className="settings-group-surface overflow-hidden rounded-lg border border-border-variant">
        <div id="row-lang" className={`settings-row-pad flex items-center justify-between gap-4 max-sm:flex-col max-sm:items-start ${hl("row-lang")}`}>
          <div>
            <div className="text-sm font-medium text-text">{m.settings_search_lang_title()}</div>
            <div className="mt-0.5 text-xs text-subtext">{m.settings_lang_desc()}</div>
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
            <div className="text-sm font-medium text-text">{m.settings_search_width_title()}</div>
            <div className="mt-0.5 text-xs text-subtext">{m.settings_width_desc()}</div>
          </div>
          <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
            {(
              [
                ["balanced", m.settings_width_balanced()],
                ["wide", m.settings_width_wide()],
                ["full", m.settings_width_full()],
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
        <h3 className="m-0 mb-2 text-xs font-semibold text-subtext">{m.settings_shortcuts_heading()}</h3>
        <div id="row-shortcuts" className={`settings-group-surface overflow-hidden rounded-lg border border-border-variant ${hl("row-shortcuts")}`}>
          {[
            [m.settings_shortcut_open(), settingsShortcutLabel()],
            [m.settings_shortcut_reload(), desktopPlatform() === "macos" ? "⌘R" : "Ctrl+R"],
            [m.settings_shortcut_close(), "Esc"],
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
        <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_appearance()}</h2>
        <p className="m-0 mt-1 text-sm text-subtext">{m.settings_appearance_subtitle()}</p>
      </div>

      <section id="row-theme" className={hl("row-theme")}>
        <h3 className="m-0 mb-2.5 text-xs font-semibold text-subtext">{m.settings_theme_mode()}</h3>
        <div className="grid grid-cols-3 gap-3 max-sm:grid-cols-1" role="radiogroup" aria-label={m.settings_theme_mode()}>
          {(
            [
              ["system", m.settings_theme_system()],
              ["light", m.settings_theme_light()],
              ["dark", m.settings_theme_dark()],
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
              <span className="text-sm font-medium text-text">{m.settings_zoom_title()}</span>
              <span className="rounded-full bg-background px-2 py-0.5 font-mono text-xs text-subtext">
                {ZOOM_STEPS[zoomIdx]}%
              </span>
            </div>
            <div className="mt-0.5 text-xs text-subtext">
              {inDesktop ? m.settings_zoom_desc_desktop() : m.settings_zoom_desc_browser()}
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
              aria-label={m.settings_zoom_title()}
              onChange={(e) => applyZoom(ZOOM_STEPS[Number(e.target.value)] ?? 100)}
              className="flex-1 accent-primary"
            />
            <Button size="small" disabled={!canQueryDesktop || zoomIdx === 2} onClick={() => applyZoom(100)}>
              {m.settings_zoom_reset()}
            </Button>
          </div>
        </div>

        <div id="row-density" className={`settings-row-pad flex items-center justify-between gap-4 border-t border-border-variant max-sm:flex-col max-sm:items-start ${hl("row-density")}`}>
          <div>
            <div className="text-sm font-medium text-text">{m.settings_density_title()}</div>
            <div className="mt-0.5 text-xs text-subtext">{m.settings_density_desc()}</div>
          </div>
          <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-background p-0.5">
            {(
              [
                ["comfortable", m.settings_density_comfortable()],
                ["compact", m.settings_density_compact()],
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
        <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_connections()}</h2>
        <p className="m-0 mt-1 text-sm text-subtext">{m.settings_connections_subtitle()}</p>
      </div>
      <div id="row-connections" className={`space-y-4 ${hl("row-connections")}`}>
        <ConnectedLocalClientsCard />
        <LocalGatewayCard />
      </div>
      <div id="row-ssh-host" className={`settings-group-surface flex items-center justify-between gap-4 rounded-lg border border-border-variant p-4 max-sm:flex-col max-sm:items-start ${hl("row-ssh-host")}`}>
        <div>
          <div className="text-sm font-medium text-text">{m.settings_ssh_title()}</div>
          <div className="mt-0.5 text-xs text-subtext">
            {runtime.kind === "ssh"
              ? m.settings_ssh_connected({ host: runtime.session.host })
              : m.settings_ssh_local()}
          </div>
        </div>
        <Button size="small" onClick={onOpenHosts}>
          {m.settings_ssh_manage()}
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
        <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_integrations()}</h2>
        <p className="m-0 mt-1 text-sm text-subtext">{m.settings_integrations_subtitle()}</p>
      </div>
      <div id="row-github" className={hl("row-github")}>
        <ProjectDefaultsTab remote={remote} />
      </div>
      <div id="row-overleaf" className={hl("row-overleaf")}>
        <OverleafCard />
      </div>
      {isMac && !remote && (
        <div id="row-cli" className={`settings-group-surface rounded-lg border border-border-variant p-4 ${hl("row-cli")}`}>
          <h3 className="m-0 mb-2 text-sm font-semibold text-text">{m.settings_cli_heading()}</h3>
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
        <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_about()}</h2>
        <p className="m-0 mt-1 text-sm text-subtext">{m.settings_about_subtitle()}</p>
      </div>
      {!remote && (
        <div id="row-updates" className={hl("row-updates")}>
          <UpdatesTab showInstallCli={false} />
        </div>
      )}
      <div id="row-about" className={`settings-group-surface flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-variant p-4 ${hl("row-about")}`}>
        <div>
          <div className="text-sm font-semibold text-text">MobileSci {runtime.version}</div>
          <div className="mt-0.5 text-xs text-subtext">{m.settings_about_tagline()}</div>
        </div>
        <Link
          to="/"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-text no-underline hover:bg-surface"
        >
          <span>{m.settings_about_home()}</span>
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
        `${entry.title()} ${entry.tabLabel()} ${entry.keywords()}`.toLowerCase().includes(q),
    );
  }, [search, visibleTabIds]);

  const handleOpenDataDir = async () => {
    try {
      await openDesktopDir("data");
    } catch (err) {
      showAlert(err instanceof Error ? err.message : m.desktop_open_dir_failed(), "error");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden max-sm:flex-col">
      <nav
        aria-label={m.settings_nav_aria()}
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
            placeholder={m.settings_search_placeholder()}
            aria-label={m.settings_search_aria()}
            className="h-8 w-full rounded-lg border border-border-variant bg-background ps-8 pe-7 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label={m.settings_search_clear()}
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
                  <span className="text-xs font-medium text-text">{entry.title()}</span>
                  <span className="text-xs text-muted">{entry.tabLabel()}</span>
                </button>
              ))
            ) : (
              <p className="m-0 px-2 py-4 text-center text-xs text-muted">{m.settings_search_empty()}</p>
            )
          ) : (
            visibleGroups.map((group) => (
              <div key={group.key} className="mb-3 last:mb-0">
                <div className="px-2.5 py-1 text-xs font-medium text-muted">{group.label()}</div>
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
                      <span className="truncate">{label()}</span>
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
                <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_account()}</h2>
                <p className="m-0 mt-1 text-sm text-subtext">{m.settings_account_subtitle()}</p>
              </div>
              <AccountProfileCard />
              <AccountPasswordCard />
            </div>
          )}
          {tab === "quota" && (
            <div id="row-quota" className={`space-y-4 ${highlightRow === "row-quota" ? "settings-row-highlight" : ""}`}>
              <div>
                <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_quota()}</h2>
                <p className="m-0 mt-1 text-sm text-subtext">{m.settings_quota_subtitle()}</p>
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
                  <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_compute()}</h2>
                  <p className="m-0 mt-1 text-sm text-subtext">{m.settings_compute_subtitle()}</p>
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
                    {m.settings_compute_backends()}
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
                    {m.settings_compute_instances()}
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
                  <h2 className="m-0 text-lg font-semibold text-text">{m.settings_nav_storage()}</h2>
                  <p className="m-0 mt-1 text-sm text-subtext">{m.settings_storage_subtitle()}</p>
                </div>
                {!remote && !isCloud && (
                  <Button size="small" onClick={() => void handleOpenDataDir()}>
                    <FolderOpen size={14} />
                    {m.desktop_open_data_win()}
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
      ? m.settings_scope_ssh()
      : isCloud
        ? m.settings_scope_cloud()
        : isNativeDesktop()
          ? m.settings_scope_desktop()
          : m.settings_scope_web();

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
        aria-label={m.settings_dialog_aria()}
        className="flex h-[min(680px,86vh)] w-[min(940px,92vw)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-modal"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-variant px-4">
          <div className="flex items-center gap-2.5">
            <h1 className="m-0 text-sm font-semibold text-text">{m.settings_dialog_title()}</h1>
            <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary">
              {scopeLabel}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <kbd className="rounded-md border border-border-variant bg-canvas px-1.5 py-0.5 font-mono text-xs text-muted max-sm:hidden">
              Esc
            </kbd>
            <IconButton size="small" aria-label={m.settings_dialog_close()} onClick={onClose}>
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
            <span>{m.settings_back_workbench()}</span>
          </Link>
          <h1 className="m-0 text-sm font-semibold text-text">{m.settings_dialog_title()}</h1>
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
