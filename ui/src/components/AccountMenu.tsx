import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Check,
  ChevronRight,
  ChevronUp,
  Cloud,
  Download,
  ExternalLink,
  Globe,
  LogOut,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sun,
  UserRound,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { getPlatformGatewayQuota } from "../api";
import { isNativeDesktop, settingsShortcutLabel } from "../desktopBridge";
import { LOCALE_DISPLAY_NAMES, setLocale, useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { isLocale, type Locale } from "../paraglide/runtime.js";
import { useAuthSession } from "../product/AuthSession";
import { fetchLatestClientRelease } from "../product/clientReleases";
import { isCloudHostEnvironment } from "../product/CloudWorkspace";
import { useUpdateStatus } from "./UpdateBanner";
import { ownQuota } from "../product/tokenQuotaApi";
import { buildWebPortalUrl } from "../product/WebPortalNotice";
import { useRuntime } from "../RemoteRuntime";
import { useThemePreference, type ThemePreference } from "../theme";
import { usePopover } from "./ModelPicker";
import { RemoteHostDialog } from "./RemoteHostDialog";
import { useOptionalSettingsModal } from "./settings/SettingsModalContext";
import { SshConfigDialog } from "./SshConfigDialog";
import { MenuItem } from "./ui";

const QUICK_LOCALES: { id: Locale; label: string }[] = [
  { id: "zh-CN", label: LOCALE_DISPLAY_NAMES["zh-CN"] },
  { id: "en", label: LOCALE_DISPLAY_NAMES.en },
];

const THEME_CHOICES: { value: ThemePreference; label: () => string; Icon: typeof Monitor }[] = [
  { value: "system", label: m.settings_theme_system, Icon: Monitor },
  { value: "light", label: m.settings_theme_light, Icon: Sun },
  { value: "dark", label: m.settings_theme_dark, Icon: Moon },
];

export function AccountMenu({
  collapsed = false,
}: {
  connectionInfo?: ReactNode;
  collapsed?: boolean;
}) {
  const { user, logout, accountUrl, sessionSource } = useAuthSession();
  const runtime = useRuntime();
  const navigate = useNavigate();
  const settingsModal = useOptionalSettingsModal();
  const locale = useLocale();
  const [themePref, setThemePref] = useThemePreference();
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const menu = usePopover(trigger);
  const [langOpen, setLangOpen] = useState(false);
  const [hostDialog, setHostDialog] = useState<"hosts" | "config" | null>(null);

  const isCloud = isCloudHostEnvironment(accountUrl, runtime.version);
  const isSsh = runtime.kind === "ssh";
  const inDesktop = isNativeDesktop();
  const desktopAdminExternal = inDesktop || sessionSource === "gateway";
  const updateState = useUpdateStatus(!isCloud && !isSsh);
  const hasDesktopUpdate = Boolean(
    updateState.status?.restartRequired || updateState.status?.updateAvailable,
  );

  const clientReleaseQuery = useQuery({
    queryKey: ["account-menu-client-release", accountUrl],
    queryFn: ({ signal }) => fetchLatestClientRelease(accountUrl, signal),
    enabled: Boolean(isCloud && !inDesktop && menu.open),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const latestClientVersion = clientReleaseQuery.data?.available
    ? clientReleaseQuery.data.manifest?.version ?? null
    : null;

  const quotaQuery = useQuery({
    queryKey: ["account-menu-quota", accountUrl, user?.id, sessionSource ?? "cookie"],
    queryFn: async () => {
      if (sessionSource === "gateway") return await getPlatformGatewayQuota();
      try {
        return await ownQuota(accountUrl);
      } catch (err) {
        if (!isCloud) return await getPlatformGatewayQuota();
        throw err;
      }
    },
    enabled: Boolean(user && menu.open),
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (menu.open) {
      menu.ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    } else {
      setLangOpen(false);
    }
  }, [menu.open, menu.ref]);

  if (!user && !isSsh) return null;

  const userName = user?.name ?? m.account_workspace_user();
  const userEmail = user?.email ?? m.account_remote_connection();
  const initial = (userName.trim().slice(0, 1) || "U").toUpperCase();
  const cloudPortalUrl = accountUrl && !isCloud && !isSsh ? accountUrl : null;
  const adminPortalUrl = desktopAdminExternal
    ? buildWebPortalUrl(accountUrl, "/admin/users")
    : null;
  const curLocaleLabel = QUICK_LOCALES.find((l) => l.id === locale)?.label ?? locale;

  const openSettings = (tab?: Parameters<NonNullable<typeof settingsModal>["openSettings"]>[0]) => {
    menu.setOpen(false);
    if (settingsModal) {
      settingsModal.openSettings(tab);
      return;
    }
    if (tab === "quota") void navigate({ to: "/settings/quota" });
    else if (tab === "account" || tab === "connections") void navigate({ to: "/settings/account" });
    else if (tab === "compute") void navigate({ to: "/settings/$tab", params: { tab: "compute" } });
    else if (tab === "storage") void navigate({ to: "/settings/$tab", params: { tab: "storage" } });
    else void navigate({ to: "/settings/$tab", params: { tab: "settings" } });
  };

  const quota = quotaQuery.data?.enabled ? quotaQuery.data : null;
  const usedPct =
    quota && quota.monthlyLimit > 0
      ? Math.min(100, Math.round(((quota.used + quota.reserved) / quota.monthlyLimit) * 100))
      : 0;
  const remainPct = Math.max(0, 100 - usedPct);

  const envLabel = isCloud
    ? m.account_env_cloud()
    : isSsh
      ? m.account_env_ssh({ host: runtime.session.host })
      : m.account_env_local();
  const envActionLabel = isCloud
    ? m.account_env_manage_devices()
    : isSsh
      ? m.account_env_manage_connection()
      : m.account_env_switch_host();
  const dotTone = isCloud ? "bg-primary" : isSsh ? "bg-accent-teal" : "bg-accent-green";

  return (
    <div className="relative mt-2 shrink-0">
      <button
        ref={trigger}
        type="button"
        aria-label={m.account_menu_aria({ name: userName })}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-controls={menuId}
        title={collapsed ? userName : undefined}
        onClick={() => menu.setOpen(!menu.open)}
        className={
          collapsed
            ? "mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-border-variant bg-canvas text-text hover:bg-surface"
            : "flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-border-variant bg-canvas p-2 text-start text-text hover:bg-surface"
        }
      >
        <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-subtle text-xs font-semibold text-primary">
          {user ? initial : <UserRound size={15} />}
          <span
            aria-hidden="true"
            className={`absolute end-0 bottom-0 size-2.5 rounded-full border-2 border-background ${dotTone}`}
          />
          {!isCloud && !isSsh && hasDesktopUpdate && (
            <span
              aria-hidden="true"
              className="absolute end-0 top-0 size-2 rounded-full border border-background bg-accent-amber"
            />
          )}
        </span>
        {!collapsed && (
          <>
            <span className="min-w-0 flex-1">
              <strong className="block truncate text-xs font-semibold leading-tight">{userName}</strong>
              <span className="block truncate text-xs text-muted">{userEmail}</span>
            </span>
            <ChevronUp size={14} className="shrink-0 text-muted" />
          </>
        )}
      </button>

      <div
        ref={menu.ref}
        id={menuId}
        hidden={!menu.open}
        role="menu"
        aria-label={m.account_menu_dialog_aria()}
        className={`absolute z-50 w-68 rounded-lg border border-border bg-background p-1.5 shadow-menu ${
          collapsed ? "bottom-0 start-[calc(100%_+_10px)]" : "bottom-[calc(100%_+_8px)] start-0"
        }`}
        onKeyDown={(event) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
          if (!items.length) return;
          event.preventDefault();
          event.stopPropagation();
          const current = items.indexOf(document.activeElement as HTMLElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        <div className="px-2 pt-1.5 pb-1.5">
          <div className="mb-2 flex items-center gap-2.5">
            <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-subtle text-xs font-semibold text-primary">
              {user ? initial : <UserRound size={15} />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <strong className="truncate text-sm font-semibold text-text">{userName}</strong>
                {user?.isAdmin && (
                  <span className="shrink-0 rounded-full bg-primary-subtle px-1.5 py-px text-xs font-medium text-primary">
                    {m.account_admin_badge()}
                  </span>
                )}
              </div>
              <span className="block truncate text-xs text-muted">{userEmail}</span>
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              menu.setOpen(false);
              if (isCloud) openSettings("connections");
              else setHostDialog("hosts");
            }}
            className="flex w-full items-center justify-between gap-2 rounded-md border border-border-variant bg-surface px-2.5 py-1.5 text-xs text-text hover:bg-highlight"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${dotTone}`} />
              <span className="truncate">{envLabel}</span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary">
              {envActionLabel}
              <ChevronRight size={12} />
            </span>
          </button>

          {quota && (
            <button
              type="button"
              role="menuitem"
              onClick={() => openSettings("quota")}
              className="mt-1.5 block w-full rounded-md px-2 py-1.5 text-start hover:bg-surface"
            >
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="text-subtext">{m.account_quota_monthly()}</span>
                <span className="inline-flex items-center gap-0.5 font-mono font-medium text-text">
                  {m.account_quota_remaining({ percent: String(remainPct) })}
                  <ChevronRight size={11} className="text-muted" />
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-panel">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${usedPct}%` }}
                />
              </div>
            </button>
          )}
        </div>

        <div className="my-1 border-t border-border-variant" />

        <MenuItem role="menuitem" onClick={() => openSettings()}>
          <span className="flex items-center gap-2.5">
            <Settings size={15} className="text-subtext" />
            <span>{m.account_settings()}</span>
          </span>
          <kbd className="rounded border border-border-variant bg-surface px-1.5 py-0.5 font-mono text-xs text-subtext">
            {settingsShortcutLabel()}
          </kbd>
        </MenuItem>

        <div className="flex min-h-8 items-center justify-between gap-2 rounded-sm px-2 py-1 text-sm">
          <span className="flex items-center gap-2.5 text-text">
            <Palette size={15} className="text-subtext" />
            <span>{m.account_appearance()}</span>
          </span>
          <div
            role="group"
            aria-label={m.account_theme_quick_switch()}
            className="inline-flex gap-0.5 rounded-md border border-border-variant bg-surface p-0.5"
          >
            {THEME_CHOICES.map(({ value, label, Icon }) => {
              const active = themePref === value;
              const text = label();
              return (
                <button
                  key={value}
                  type="button"
                  title={text}
                  aria-label={text}
                  aria-pressed={active}
                  onClick={() => setThemePref(value)}
                  className={`flex h-6 w-6 items-center justify-center rounded ${
                    active ? "bg-background text-primary" : "text-subtext hover:text-text"
                  }`}
                >
                  <Icon size={13} />
                </button>
              );
            })}
          </div>
        </div>

        <MenuItem
          role="menuitem"
          aria-expanded={langOpen}
          onClick={() => setLangOpen((prev) => !prev)}
        >
          <span className="flex items-center gap-2.5">
            <Globe size={15} className="text-subtext" />
            <span>{m.account_language()}</span>
          </span>
          <span className="inline-flex items-center gap-1 text-xs text-muted">
            {curLocaleLabel}
            <ChevronRight size={12} />
          </span>
        </MenuItem>

        {langOpen && (
          <div className="mx-1.5 mb-1 grid grid-cols-2 gap-0.5 rounded-md border border-border-variant bg-surface p-1">
            {QUICK_LOCALES.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (isLocale(item.id)) setLocale(item.id);
                  setLangOpen(false);
                }}
                className={`flex items-center justify-between rounded px-2 py-1 text-xs ${
                  locale === item.id
                    ? "bg-primary-subtle font-medium text-primary"
                    : "text-subtext hover:bg-background hover:text-text"
                }`}
              >
                <span>{item.label}</span>
                {locale === item.id && <Check size={11} />}
              </button>
            ))}
          </div>
        )}

        {(user?.isAdmin || cloudPortalUrl) && (
          <>
            <div className="my-1 border-t border-border-variant" />
            {user?.isAdmin && (
              <MenuItem
                role="menuitem"
                onClick={() => {
                  menu.setOpen(false);
                  if (desktopAdminExternal) {
                    if (adminPortalUrl) {
                      window.open(adminPortalUrl, "_blank", "noopener,noreferrer");
                    }
                    return;
                  }
                  void navigate({ to: "/admin/users" });
                }}
              >
                <span className="flex items-center gap-2.5">
                  <ShieldCheck size={15} className="text-subtext" />
                  <span>{m.account_system_admin()}</span>
                </span>
                <ExternalLink size={12} className="text-muted" />
              </MenuItem>
            )}
            {cloudPortalUrl && (
              <MenuItem
                role="menuitem"
                onClick={() => {
                  menu.setOpen(false);
                  window.open(cloudPortalUrl, "_blank", "noopener,noreferrer");
                }}
              >
                <span className="flex items-center gap-2.5">
                  <Cloud size={15} className="text-subtext" />
                  <span>{m.account_open_cloud_portal()}</span>
                </span>
                <ExternalLink size={12} className="text-muted" />
              </MenuItem>
            )}
          </>
        )}

        {isCloud && !inDesktop && (
          <>
            <div className="my-1 border-t border-border-variant" />
            <MenuItem
              role="menuitem"
              onClick={() => {
                menu.setOpen(false);
                void navigate({ to: "/download" });
              }}
            >
              <span className="flex items-center gap-2.5">
                <Download size={15} className="text-subtext" />
                <span>{m.account_download_desktop()}</span>
              </span>
              {latestClientVersion && (
                <span className="font-mono text-xs text-primary">v{latestClientVersion}</span>
              )}
            </MenuItem>
          </>
        )}

        <div className="my-1 border-t border-border-variant" />

        <MenuItem role="menuitem" onClick={() => openSettings("about")}>
          <span className="flex items-center gap-2.5">
            <RefreshCw size={15} className="text-subtext" />
            <span>{isCloud ? m.account_version_privacy() : m.account_check_updates()}</span>
          </span>
          {!isCloud && !isSsh && hasDesktopUpdate ? (
            <span className="rounded-full bg-accent-amber-subtle px-1.5 py-px font-mono text-xs font-medium text-accent-amber">
              {m.account_update_available()}
            </span>
          ) : (
            <span className="font-mono text-xs text-muted">{runtime.version}</span>
          )}
        </MenuItem>

        {user && (
          <>
            <div className="my-1 border-t border-border-variant" />
            <MenuItem
              role="menuitem"
              danger
              onClick={() => {
                menu.setOpen(false);
                void logout();
              }}
            >
              <span className="flex items-center gap-2.5">
                <LogOut size={15} />
                <span>{m.account_sign_out()}</span>
              </span>
            </MenuItem>
          </>
        )}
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
