import { stripAppBase } from "../appBasePath";
import { Link, useRouterState } from "@tanstack/react-router";
import { useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { LayoutGrid, PanelLeft, Star } from "lucide-react";
import brand from "../assets/workbench/brand.svg";
import newChat from "../assets/workbench/new-chat.svg";
import discover from "../assets/workbench/discover.svg";
import tracking from "../assets/workbench/tracking.svg";
import literature from "../assets/workbench/literature.svg";
import capabilities from "../assets/workbench/capabilities.svg";
import workflowIcon from "../assets/workbench/workflow.svg";
import workflowMonoIcon from "../assets/workbench/workflow-mono.svg";
import { IconButton } from "../components/ui";
import { ResearchProjectNavigation } from "../components/ResearchNavigation";
import { AccountMenu } from "../components/AccountMenu";
import { m } from "../paraglide/messages.js";
import { useAuthSession } from "./AuthSession";

function ProductImageNavLink({ to, label, image, pathname }: { to: "/projects" | "/discover" | "/tracking" | "/literature" | "/capabilities"; label: string; image: string; pathname: string }) {
  const active =
    to === "/projects"
      ? pathname === to
      : pathname === to ||
        pathname.startsWith(`${to}/`) ||
        (to === "/discover" && (pathname === "/paper-library" || pathname.startsWith("/paper-library/")));
  return <Link to={to} title={label} aria-label={label} aria-current={active ? "page" : undefined} className="product-nav-item flex h-9 min-w-0 items-center gap-2.5 rounded-xl px-3 text-sm font-medium text-text no-underline"><img src={image} width={18} height={18} alt="" className="shrink-0" /><span className="research-nav-label truncate">{label}</span></Link>;
}

function WorkflowNavigationLink({ projectId, active }: { projectId?: string; active: boolean }) {
  const label = m.nav_workflows();
  const content = <><img src={active ? workflowIcon : workflowMonoIcon} width={18} height={18} alt="" className="shrink-0" /><span className="research-nav-label truncate">{label}</span></>;
  const props = { title: label, "aria-label": label, "aria-current": active ? "page" as const : undefined, className: "product-nav-item flex h-9 min-w-0 items-center gap-2.5 rounded-xl px-3 text-sm font-medium text-text no-underline" };
  return projectId
    ? <Link to="/projects/$projectId/workflows" params={{ projectId }} {...props}>{content}</Link>
    : <Link to="/workflows" {...props}>{content}</Link>;
}

export function ProductWordmark({ compact = false, heading = false }: { compact?: boolean; heading?: boolean }) {
  return <Link to="/projects" className="no-underline text-text" aria-label={m.nav_home_aria()}>
    <span className={`product-brand inline-flex items-center gap-3 font-semibold ${heading ? "product-brand-heading" : ""}`}>
      <img src={brand} width={heading ? 56 : 38} height={heading ? 56 : 38} alt="" className="shrink-0" />
      {!compact && <span className={`product-brand-text ${heading ? "product-brand-heading-text" : "text-2xl"}`}>MobileSci</span>}
    </span>
  </Link>;
}

export function ProductSidebar({ children, connectionInfo, onCollapse, collapsed = false, width, projectId }: { children?: ReactNode; connectionInfo?: ReactNode; onCollapse?: () => void; collapsed?: boolean; width?: number; projectId?: string }) {
  const pathname = useRouterState({ select: (state) => stripAppBase(state.location.pathname) });
  const { user, canAccessResearch } = useAuthSession();
  const [mobileOpen, setMobileOpen] = useState(false);
  const productLinks = [
    { to: "/projects" as const, label: m.nav_new_chat(), image: newChat },
    { to: "/discover" as const, label: m.nav_discover(), image: discover },
    { to: "/tracking" as const, label: m.nav_tracking(), image: tracking },
    { to: "/literature" as const, label: m.nav_literature(), image: literature },
  ];
  const capabilitiesLink = { to: "/capabilities" as const, label: m.nav_capabilities(), image: capabilities };
  const disciplinesLabel = m.nav_disciplines();
  const casesLabel = m.nav_cases();
  // 桌面端收缩复用窄屏图标栏的那套隐藏规则；窄屏自身的媒体查询行为保持不变。
  const collapsedClasses = "w-16 px-2 [&_.product-brand-text]:hidden [&_.research-nav-label]:hidden [&_.research-projects]:hidden [&_.product-research-navigation>*]:hidden";
  // 拖拽宽度只在大屏生效：内联 width 会盖过窄屏的 w-16 图标栏规则，
  // 所以用 CSS 变量 + 媒体查询消费，窄屏仍保持自己的收缩行为。
  const railStyle = width !== undefined ? ({ "--product-sidebar-width": `${width}px` } as CSSProperties) : undefined;
  return <aside data-mobile-open={mobileOpen ? "true" : undefined} style={railStyle} className={`product-sidebar session-rail [&_.rail-body]:ps-1 [&_.rail-body]:pe-1 flex min-h-0 shrink-0 flex-col py-3.5 [@media((min-width:_821px))]:my-2.5 [@media((min-width:_821px))]:ms-2.5 [@media((min-width:_821px))]:rounded-2xl ${collapsed ? collapsedClasses : "w-70 px-3 [@media((min-width:_821px))]:w-[var(--product-sidebar-width,17.5rem)]"} ${mobileOpen ? "[@media((max-width:_820px))]:absolute [@media((max-width:_820px))]:inset-y-2 [@media((max-width:_820px))]:start-2 [@media((max-width:_820px))]:z-40 [@media((max-width:_820px))]:rounded-2xl" : ""} ${children || mobileOpen || collapsed ? "" : "[@media((max-width:_820px))]:w-16 [@media((max-width:_820px))]:px-2 [@media((max-width:_820px))]:my-2 [@media((max-width:_820px))]:ms-2 [@media((max-width:_820px))]:rounded-2xl [@media((max-width:_820px))]:[&_.product-brand-text]:hidden [@media((max-width:_820px))]:[&_.research-nav-label]:hidden [@media((max-width:_820px))]:[&_.research-projects]:hidden"}`}>
    <div className={`flex shrink-0 items-center ${collapsed ? "justify-center px-0 pb-4" : `justify-between gap-1 px-2 pb-4 ${!children && !mobileOpen ? "[@media((max-width:_820px))]:flex-col [@media((max-width:_820px))]:px-0 [@media((max-width:_820px))]:gap-2" : ""}`}`}>
      {collapsed && onCollapse ? (
        <button
          type="button"
          onClick={onCollapse}
          aria-label={m.nav_expand()}
          title={m.nav_expand()}
          className="group relative flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl text-text transition-colors hover:bg-base/65 focus-visible:bg-base/65 focus-visible:outline-none"
        >
          <img
            src={brand}
            width={30}
            height={30}
            alt=""
            className="shrink-0 transition-all duration-150 group-hover:scale-90 group-hover:opacity-0 group-focus-visible:scale-90 group-focus-visible:opacity-0"
          />
          <PanelLeft
            size={18}
            className="absolute scale-90 text-subtext opacity-0 transition-all duration-150 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:scale-100 group-focus-visible:opacity-100"
          />
        </button>
      ) : (
        <>
          <ProductWordmark compact={collapsed} />
          {!children && <button type="button" aria-label={mobileOpen ? m.nav_collapse_projects() : m.nav_expand_projects()} aria-expanded={mobileOpen} onClick={() => setMobileOpen((value) => !value)} className="hidden [@media((max-width:_820px))]:block"><PanelLeft size={17} /></button>}
          {onCollapse && <IconButton size="small" aria-label={m.nav_collapse()} title={m.nav_collapse()} onClick={onCollapse}><PanelLeft size={17} /></IconButton>}
        </>
      )}
    </div>
    <nav aria-label={m.nav_menu_aria()} className="product-navigation flex shrink-0 flex-col gap-1 pb-4">
      {canAccessResearch && productLinks.map((link) => <ProductImageNavLink key={link.to} {...link} pathname={pathname} />)}
      {canAccessResearch && <WorkflowNavigationLink projectId={projectId} active={pathname === "/workflows" || pathname === `/projects/${encodeURIComponent(projectId ?? "")}/workflows`} />}
      <Link to="/disciplines" title={disciplinesLabel} aria-label={disciplinesLabel} aria-current={pathname === "/disciplines" || pathname.startsWith("/disciplines/") || pathname.startsWith("/apps/") ? "page" : undefined} className="product-nav-item flex h-9 min-w-0 items-center gap-2.5 rounded-xl px-3 text-sm font-medium text-text no-underline"><LayoutGrid size={18} className="shrink-0" /><span className="research-nav-label truncate">{disciplinesLabel}</span></Link>
      <Link to="/cases" title={casesLabel} aria-label={casesLabel} aria-current={pathname === "/cases" || pathname.startsWith("/cases/") ? "page" : undefined} className="product-nav-item flex h-9 min-w-0 items-center gap-2.5 rounded-xl px-3 text-sm font-medium text-text no-underline"><Star size={18} className="shrink-0" /><span className="research-nav-label truncate">{casesLabel}</span></Link>
      {canAccessResearch && <ProductImageNavLink {...capabilitiesLink} pathname={pathname} />}
    </nav>
    <div aria-label={m.nav_projects_aria()} className="product-research-navigation flex min-h-0 flex-1 flex-col border-t border-border-variant pt-2">{children ?? (canAccessResearch ? <ResearchProjectNavigation enabled={Boolean(user) && pathname !== "/settings/account" && pathname !== "/settings/quota"} /> : <p className="px-2 text-xs text-subtext">{m.nav_catalog_only_hint()}</p>)}</div>
    <AccountMenu connectionInfo={connectionInfo} collapsed={collapsed} />
  </aside>;
}

export function ProductHeader({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return <header className="product-header flex h-16 shrink-0 items-center justify-between gap-4 border-b border-border-variant px-6 win-titlebar:pe-38">
    <div className="product-header-title min-w-0 flex-1 overflow-hidden text-sm">{title}</div>
    {actions && <div className="shrink-0">{actions}</div>}
  </header>;
}

// 侧栏宽度可拖拽调整并持久化；不带 title 的页面（如工作流编辑器）不渲染页头横幅。
const SIDEBAR_WIDTH_KEY = "product-sidebar-width";
const SIDEBAR_COLLAPSED_KEY = "product-sidebar-collapsed";
const SIDEBAR_DEFAULT_WIDTH = 280;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 360;

export function storedSidebarWidth(): number {
  try {
    const parsed = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, parsed));
  } catch { /* 隐私模式等场景忽略 */ }
  return SIDEBAR_DEFAULT_WIDTH;
}

export function useProductSidebarWidth() {
  const [width, setWidth] = useState(storedSidebarWidth);
  // 拖侧栏右缘调宽：与工作区右栏同一套指针捕获手法，松手时持久化。
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const rtl = document.documentElement.dir === "rtl";
    const onMove = (moveEvent: PointerEvent) => {
      const delta = rtl ? startX - moveEvent.clientX : moveEvent.clientX - startX;
      setWidth(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, startWidth + delta)));
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      document.body.style.userSelect = prevUserSelect;
      setWidth((current) => {
        try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(current)); } catch { /* 忽略 */ }
        return current;
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  return { width, startResize };
}

export function ProductSidebarResizer({ width, onPointerDown }: { width: number; onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void }) {
  return <div role="separator" aria-orientation="vertical" aria-label={m.product_nav_resize_aria()} className="absolute top-0 mac-titlebar:top-8 bottom-0 z-30 hidden w-1.5 cursor-col-resize [&:hover]:bg-resizer-hover [&:active]:bg-resizer-hover [@media((min-width:_821px))]:block" style={{ insetInlineStart: `${width - 3}px` }} onPointerDown={onPointerDown} />;
}

export function PlatformFrame({ title, actions, children, projectId }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; projectId?: string }) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1"; } catch { return false; }
  });
  const { width, startResize } = useProductSidebarWidth();
  const toggleCollapse = () => setCollapsed((value) => {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, value ? "0" : "1"); } catch { /* 忽略 */ }
    return !value;
  });
  return <div className="product-frame relative flex h-full min-h-0 overflow-hidden">
    <ProductSidebar projectId={projectId} collapsed={collapsed} onCollapse={toggleCollapse} width={width} />
    {!collapsed && <ProductSidebarResizer width={width} onPointerDown={startResize} />}
    <div className="flex min-w-0 flex-1 flex-col">{title != null && <ProductHeader title={title} actions={actions} />}{children}</div>
  </div>;
}
