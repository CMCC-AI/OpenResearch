import { useEffect, useId, useRef, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronUp, Cloud, Cpu, History, House, Laptop, LogOut, Settings, Gauge, ShieldCheck, UserRound } from "lucide-react";
import { useAuthSession } from "../product/AuthSession";
import { useRuntime } from "../RemoteRuntime";
import { m } from "../paraglide/messages.js";
import { usePopover } from "./ModelPicker";
import { MenuItem } from "./ui";
import { WorkspaceConnection } from "./WorkspaceConnection";

export function AccountMenu({ connectionInfo }: { connectionInfo?: ReactNode }) {
  const { user, logout, canAccessResearch, accountUrl } = useAuthSession();
  const runtime = useRuntime();
  const navigate = useNavigate();
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const menu = usePopover(trigger);
  useEffect(() => {
    if (menu.open) menu.ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [menu.open, menu.ref]);
  if (!user && runtime.kind !== "ssh") return null;
  const userName = user?.name ?? "工作区用户";
  const userEmail = user?.email ?? "远程连接";
  const isCloud = typeof location !== "undefined" && (/^[0-9a-f-]{36}\./.test(location.hostname) || (Boolean(accountUrl) && location.origin === accountUrl));
  const cloudPortalUrl = accountUrl && !isCloud ? accountUrl : null;
  return <div className="relative mt-2 shrink-0">
    <button ref={trigger} type="button" aria-label={`个人用户菜单 · ${userName}`} aria-haspopup="menu" aria-expanded={menu.open} aria-controls={menuId} onClick={() => menu.setOpen(!menu.open)} className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-border-variant bg-canvas p-2.5 text-start text-text hover:bg-surface">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-subtle text-primary"><UserRound size={16} /></span>
      <span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{userName}</strong><span className="block truncate text-xs text-muted">{userEmail}</span></span>
      <ChevronUp size={14} className="shrink-0 text-subtext" />
    </button>
    <div ref={menu.ref} id={menuId} hidden={!menu.open} role="menu" aria-label="个人用户配置" className="absolute bottom-[calc(100%_+_8px)] start-0 z-50 w-60 rounded-lg border border-border bg-background p-1.5 shadow-menu" onKeyDown={(event) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      if (!items.length) return;
      event.preventDefault(); event.stopPropagation();
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>
      <div className="mb-1 flex items-center gap-1.5 rounded-md bg-surface px-2.5 py-1.5 text-xs text-subtext">
        {isCloud ? <Cloud size={13} className="shrink-0 text-primary" /> : <Laptop size={13} className="shrink-0 text-primary" />}
        <span className="truncate">{isCloud ? "云端空间 · 云端项目与对话" : "本地工作区 · 本地文件夹"}</span>
      </div>
      {user && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/" }); }}><span className="flex items-center gap-2.5"><House size={15} />回到首页</span></MenuItem>}
      {user?.isAdmin && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/admin/users" }); }}><span className="flex items-center gap-2.5"><ShieldCheck size={15} />系统管理</span></MenuItem>}
      {user && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/settings/quota" }); }}><span className="flex items-center gap-2.5"><Gauge size={15} />Token 额度</span></MenuItem>}
      {user && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/settings/account" }); }}><span className="flex items-center gap-2.5"><Settings size={15} />个人设置</span></MenuItem>}
      {user && !isCloud && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/settings/account", hash: "cloud-history" }); }}><span className="flex items-center gap-2.5"><History size={15} />云端历史索引</span></MenuItem>}
      {canAccessResearch && ([{ id: "compute", label: m.settings_page_compute(), Icon: Cpu }, ...(!user ? [{ id: "settings", label: m.settings_page_settings(), Icon: Settings } as const] : [])] as const).map(({ id, label, Icon }) => <MenuItem key={id} role="menuitem" onClick={() => { menu.setOpen(false); void navigate({ to: "/settings/$tab", params: { tab: id } }); }}><span className="flex items-center gap-2.5"><Icon size={15} />{label}</span></MenuItem>)}
      {cloudPortalUrl && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); window.open(cloudPortalUrl, "_blank", "noopener,noreferrer"); }}><span className="flex items-center gap-2.5"><Cloud size={15} />打开云端网页空间</span></MenuItem>}
      <div className="my-1 border-t border-border-variant" />
      <details className="px-2 py-1 text-sm text-subtext"><summary role="menuitem" className="cursor-pointer rounded-md py-1 focus-visible:outline-2 focus-visible:outline-primary">连接状态与版本</summary>{canAccessResearch ? connectionInfo ?? <WorkspaceConnection runtime={runtime} /> : <p className="text-xs">MobileSci {runtime.version}</p>}</details>
      <div className="my-1 border-t border-border-variant" />
      {user && <MenuItem role="menuitem" onClick={() => { menu.setOpen(false); void logout(); }}><span className="flex items-center gap-2.5"><LogOut size={15} />退出登录</span></MenuItem>}
    </div>
  </div>;
}
