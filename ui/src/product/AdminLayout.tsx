import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { ShieldCheck, Star, Users, Gauge, Cpu, ArrowLeft, LogOut, ExternalLink } from "lucide-react";
import { useAuthSession } from "./AuthSession";
import { stripAppBase } from "../appBasePath";
import { m } from "../paraglide/messages.js";

const NAV_ITEMS = [
  { to: "/admin/users" as const, get label() { return m.admin_nav_users(); }, get description() { return m.admin_nav_users_desc(); }, Icon: Users },
  { to: "/admin/quotas" as const, get label() { return m.admin_nav_quotas(); }, get description() { return m.admin_nav_quotas_desc(); }, Icon: Gauge },
  { to: "/admin/cases" as const, get label() { return m.admin_nav_cases(); }, get description() { return m.admin_nav_cases_desc(); }, Icon: Star },
  { to: "/admin/opencode" as const, get label() { return m.admin_nav_opencode(); }, get description() { return m.admin_nav_opencode_desc(); }, Icon: Cpu },
];

/** One administration shell; private research permissions remain independent. */
export function AdminLayout() {
  const { user, canAccessResearch, logout } = useAuthSession();
  const pathname = useRouterState({ select: (state) => stripAppBase(state.location.pathname) });

  if (!user?.isAdmin) {
    return (
      <main className="flex h-full flex-col items-center justify-center gap-4 bg-canvas p-6">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-2xl border border-border bg-background p-8 text-center shadow-elevated">
          <div className="flex size-12 items-center justify-center rounded-xl bg-accent-red-subtle text-accent-red">
            <ShieldCheck size={24} />
          </div>
          <h1 className="m-0 text-xl font-semibold text-text">{m.admin_forbidden_title()}</h1>
          <p role="alert" className="m-0 text-sm text-subtext">
            {m.admin_forbidden_desc()}
          </p>
          <Link
            to="/cases"
            className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background no-underline transition-colors hover:bg-primary-hover"
          >
            {m.admin_back_cases()}
          </Link>
        </div>
      </main>
    );
  }

  const currentNav = NAV_ITEMS.find((item) => item.to === pathname) ?? NAV_ITEMS[0]!;
  const avatarInitial = (user.name || user.email || "A").trim().slice(0, 1).toUpperCase();

  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-canvas max-md:flex-col">
      <aside className="product-sidebar flex w-64 shrink-0 flex-col rounded-2xl md:my-2.5 md:ms-2.5 max-md:m-2 max-md:w-auto max-md:rounded-xl max-md:win-titlebar:pe-36">
        <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border-variant/70 px-4">
          <Link
            to="/admin/users"
            className="flex min-w-0 items-center gap-2.5 text-text no-underline"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary-subtle text-primary">
              <ShieldCheck size={17} />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold leading-tight">{m.admin_title()}</span>
              <span className="block truncate text-xs text-muted">{m.admin_console_subtitle()}</span>
            </span>
          </Link>
        </div>

        <nav
          aria-label={m.admin_nav_aria()}
          className="flex flex-1 flex-col gap-1 overflow-y-auto p-2.5 max-md:flex-row max-md:flex-wrap max-md:gap-1.5"
        >
          {NAV_ITEMS.map(({ to, label, Icon }) => {
            const active = pathname === to;
            return (
              <Link
                key={to}
                to={to}
                aria-current={active ? "page" : undefined}
                className={`product-nav-item group flex h-9 items-center gap-2.5 rounded-xl px-3 text-sm no-underline ${
                  active
                    ? "font-semibold text-primary"
                    : "font-medium text-subtext hover:text-text"
                }`}
              >
                <Icon
                  size={16}
                  className={active ? "text-primary" : "text-muted transition-colors group-hover:text-text"}
                />
                <span>{label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="mt-auto flex flex-col gap-2.5 border-t border-border-variant/70 p-3 max-md:hidden">
          <Link
            to={canAccessResearch ? "/projects" : "/cases"}
            className="flex items-center gap-2 rounded-xl border border-border-variant/80 bg-background/70 px-3 py-2 text-xs font-medium text-text no-underline transition-colors hover:bg-background"
          >
            <ArrowLeft size={14} className="text-primary" />
            <span>{canAccessResearch ? m.admin_back_workbench() : m.admin_view_public_cases()}</span>
          </Link>

          <div className="flex items-center gap-2.5 rounded-xl px-1.5 py-1">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-background text-xs font-semibold text-text ring-1 ring-border-variant"
            >
              {avatarInitial}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-medium text-text">{user.name}</span>
                <span className="inline-flex shrink-0 items-center rounded-full bg-surface px-1.5 py-px text-xs text-subtext">{m.admin_role_admin_short()}</span>
              </div>
              <span className="block truncate text-xs text-subtext">{user.email}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void logout()}
            className="flex items-center gap-2 rounded-xl px-3 py-1.5 text-start text-xs text-subtext transition-colors hover:bg-danger-hover hover:text-accent-red"
          >
            <LogOut size={14} />
            <span>{m.admin_logout()}</span>
          </button>
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-15 shrink-0 items-center justify-between gap-4 border-b border-border-variant/70 px-6 max-md:px-4 win-titlebar:pe-38">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="text-muted">{m.admin_title()}</span>
            <span aria-hidden="true" className="text-muted">/</span>
            <span className="truncate font-medium text-text">{currentNav.label}</span>
          </div>
          <div className="flex items-center gap-2.5">
            {canAccessResearch && (
              <Link
                to="/projects"
                className="hidden items-center gap-1.5 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs font-medium text-text no-underline shadow-xs transition-colors hover:bg-surface max-md:inline-flex"
              >
                <ArrowLeft size={13} />
                <span>{m.admin_workbench_short()}</span>
              </Link>
            )}
            <Link
              to="/cases"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-background px-3 py-1.5 text-xs font-medium text-text no-underline shadow-xs transition-colors hover:bg-surface"
            >
              <span>{m.admin_view_public_cases()}</span>
              <ExternalLink size={12} className="text-muted" />
            </Link>
          </div>
        </header>
        <Outlet />
      </div>
    </div>
  );
}
