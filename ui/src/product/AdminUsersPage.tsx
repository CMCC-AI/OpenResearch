import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Search,
  ShieldCheck,
  UserCheck,
  UserX,
  Users,
  KeyRound,
  UserCog,
  Trash2,
  Gauge,
  X,
  RefreshCw,
  Eye,
  Pencil,
} from "lucide-react";
import { Badge, Button, Input } from "../components/ui";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { useAuthSession } from "./AuthSession";
import { useCasesBase } from "./FeaturedCases";
import { caseRequest, caseWrite } from "./featuredCasesApi";
import { WebPortalNotice } from "./WebPortalNotice";

export const USER_NOTE_MAX_LENGTH = 500;

export interface UserTokenQuota {
  enabled: boolean;
  period?: string;
  timezone?: string;
  monthlyLimit?: number;
  granted?: number;
  used?: number;
  reserved?: number;
  available?: number;
}

interface UserSummary {
  total: number;
  enabled: number;
  disabled: number;
  admins: number;
}
export interface ManagedUser {
  id: string;
  name: string;
  email: string;
  note: string | null;
  is_admin: boolean;
  disabled: boolean;
  created_at: string;
  last_login_at: string | null;
  token_quota?: UserTokenQuota;
}
interface UsersResult {
  summary: UserSummary;
  users: ManagedUser[];
  total: number;
  page: number;
  pageSize: number;
}

export function normalizeUserNote(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function AdminUsersPage() {
  const locale = useLocale();
  const base = useCasesBase();
  const { user, accountUrl, sessionSource, logout } = useAuthSession();
  const webAdminOnly = sessionSource === "gateway";
  const queryClient = useQueryClient();
  const [action, setAction] = useState<"password" | "role" | "delete">("password");
  const [isAdmin, setIsAdmin] = useState(false);
  const [deleteEmail, setDeleteEmail] = useState("");
  const [target, setTarget] = useState<ManagedUser | null>(null);
  const [detailTarget, setDetailTarget] = useState<ManagedUser | null>(null);
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const detailDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (target) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [target]);

  useEffect(() => {
    const dialog = detailDialogRef.current;
    if (!dialog) return;
    if (detailTarget) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [detailTarget]);

  function closeDialog() {
    setTarget(null);
    setDeleteEmail("");
    setPassword("");
    setConfirmation("");
    setAdminPassword("");
    setError("");
  }

  function openDetail(item: ManagedUser, startEditingNote = false) {
    setDetailTarget(item);
    setEditingNote(startEditingNote);
    setNoteDraft(item.note ?? "");
    setNoteError("");
  }

  function closeDetail() {
    setDetailTarget(null);
    setEditingNote(false);
    setNoteDraft("");
    setNoteError("");
  }

  const result = useQuery({
    queryKey: ["admin-users", base, user?.id, page, query],
    queryFn: () =>
      caseRequest<UsersResult>(
        base,
        `admin/users?page=${page}&q=${encodeURIComponent(query)}`,
      ),
    enabled: Boolean(!webAdminOnly && base && user?.isAdmin),
    retry: false,
  });

  const detailResult = useQuery({
    queryKey: ["admin-user-detail", base, user?.id, detailTarget?.id],
    queryFn: () =>
      caseRequest<ManagedUser>(base, `admin/users/${detailTarget!.id}`),
    enabled: Boolean(!webAdminOnly && base && user?.isAdmin && detailTarget?.id),
    retry: false,
  });

  const detailUser = detailResult.data ?? detailTarget;

  const data = result.error ? undefined : result.data;

  async function saveNote() {
    if (!detailUser) return;
    const normalized = normalizeUserNote(noteDraft);
    if (normalized && normalized.length > USER_NOTE_MAX_LENGTH) {
      setNoteError(m.au_note_too_long({ max: USER_NOTE_MAX_LENGTH }));
      return;
    }
    setNoteBusy(true);
    setNoteError("");
    try {
      const response = await caseWrite<{ ok: boolean; user: ManagedUser }>(
        base,
        `admin/users/${detailUser.id}/note`,
        { note: normalized },
      );
      setDetailTarget(response.user);
      setNoteDraft(response.user.note ?? "");
      setEditingNote(false);
      setMessage(
        response.user.note
          ? m.au_note_updated({ email: response.user.email })
          : m.au_note_cleared({ email: response.user.email }),
      );
      queryClient.setQueryData(
        ["admin-user-detail", base, user?.id, response.user.id],
        response.user,
      );
      await queryClient.invalidateQueries({ queryKey: ["admin-users", base, user?.id] });
    } catch (cause) {
      setNoteError(cause instanceof Error ? cause.message : m.au_note_save_failed());
    } finally {
      setNoteBusy(false);
    }
  }

  async function saveUser() {
    if (!target) return;
    if (action === "password" && password !== confirmation) {
      setError(m.au_password_mismatch());
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await caseWrite<{ reauthenticate: boolean }>(
        base,
        `admin/users/${target.id}/${action}`,
        action === "password"
          ? { password, adminPassword }
          : action === "role"
            ? { isAdmin, adminPassword }
            : { email: deleteEmail, adminPassword },
      );
      setMessage(
        action === "password"
          ? m.au_password_updated({ email: target.email })
          : action === "role"
            ? m.au_role_updated({ email: target.email, role: isAdmin ? m.au_role_admin() : m.au_role_user() })
            : m.au_user_deleted({ email: target.email }),
      );
      closeDialog();
      if (action !== "password") {
        if (action === "delete" && data?.users.length === 1 && page > 1) {
          setPage(page - 1);
        } else {
          await result.refetch();
        }
      }
      if (response.reauthenticate) await logout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.au_action_failed());
      setPassword("");
      setConfirmation("");
      setAdminPassword("");
    } finally {
      setBusy(false);
    }
  }

  const formatDate = (value: string | null) =>
    value ? new Date(value).toLocaleString(locale) : m.au_never_logged_in();

  const summaryCards = data
    ? [
        { label: m.au_stat_total(), value: data.summary.total, Icon: Users, tone: "bg-primary-subtle text-primary" },
        { label: m.au_stat_enabled(), value: data.summary.enabled, Icon: UserCheck, tone: "bg-accent-green-subtle text-accent-green" },
        { label: m.au_stat_disabled(), value: data.summary.disabled, Icon: UserX, tone: "bg-accent-red-subtle text-accent-red" },
        { label: m.au_stat_admins(), value: data.summary.admins, Icon: ShieldCheck, tone: "bg-accent-blue-subtle text-accent-blue" },
      ]
    : [];

  if (webAdminOnly) {
    return (
      <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
        <div className="mx-auto flex max-w-290 flex-col gap-6">
          <header className="flex flex-col gap-1">
            <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">{m.au_page_title()}</h1>
            <p className="m-0 text-sm text-subtext">
              {m.au_page_desc_short()}
            </p>
          </header>
          <WebPortalNotice
            accountUrl={accountUrl || base}
            targetPath="/admin/users"
            headingId="web-users-admin-title"
            description={m.au_desktop_desc()}
            openLabel={m.au_desktop_open_label()}
          />
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
      <div className="mx-auto flex max-w-290 flex-col gap-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">{m.au_page_title()}</h1>
            <p className="m-0 text-sm text-subtext">
              {m.au_page_desc()}
            </p>
          </div>
          <Button
            type="button"
            disabled={result.isFetching}
            onClick={() => void result.refetch()}
          >
            <RefreshCw size={14} className={result.isFetching ? "animate-spin" : undefined} />
            <span>{m.au_refresh_btn()}</span>
          </Button>
        </header>

        {message && (
          <div
            role="status"
            className="flex items-center justify-between gap-3 rounded-xl border border-accent-green/40 bg-accent-green-subtle/60 px-4 py-3 text-sm text-text"
          >
            <span>{message}</span>
            <button
              type="button"
              aria-label={m.au_dismiss_notice_aria()}
              onClick={() => setMessage("")}
              className="rounded p-1 text-subtext hover:bg-surface hover:text-text"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {data && (
          <section aria-label={m.au_overview_aria()} className="grid grid-cols-4 gap-4 max-md:grid-cols-2">
            {summaryCards.map(({ label, value, Icon, tone }) => (
              <div
                key={label}
                className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs"
              >
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-subtext">{label}</span>
                  <strong className="mt-1.5 block text-2xl font-semibold tabular-nums text-text">
                    {value.toLocaleString()}
                  </strong>
                </div>
                <span className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${tone}`}>
                  <Icon size={18} />
                </span>
              </div>
            ))}
          </section>
        )}

        <form
          className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-background p-3 shadow-xs"
          onSubmit={(event) => {
            event.preventDefault();
            setPage(1);
            setQuery(search.trim());
          }}
        >
          <div className="relative min-w-60 flex-1">
            <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted" />
            <Input
              aria-label={m.au_search_aria()}
              type="search"
              maxLength={120}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={m.au_search_ph()}
              className="h-9 ps-9"
            />
          </div>
          {query && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setSearch("");
                setQuery("");
                setPage(1);
              }}
            >
              {m.au_clear_filter()}
            </Button>
          )}
          <Button type="submit" variant="primary">
            {m.au_search_btn()}
          </Button>
        </form>

        {result.isFetching && !data && (
          <p role="status" className="text-sm text-subtext">
            {m.au_loading()}
          </p>
        )}

        {result.error && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red"
          >
            <span>{result.error.message}</span>
            <Button size="small" onClick={() => void result.refetch()}>
              {m.cases_retry()}
            </Button>
          </div>
        )}

        {data && (
          <div className="flex flex-col gap-3">
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="admin-users-table-caption"
              className="overflow-x-auto rounded-xl border border-border bg-background shadow-xs focus-visible:outline-2 focus-visible:outline-primary"
            >
              <table className="w-full border-collapse text-start text-sm">
                <caption id="admin-users-table-caption" className="sr-only">
                  {m.au_table_aria()}
                </caption>
                <thead className="sticky top-0 z-10 bg-surface/85 backdrop-blur-xs">
                  <tr>
                    {[m.au_col_user(), m.au_col_email(), m.au_col_note(), m.au_col_quota(), m.au_col_role(), m.au_col_status(), m.au_col_created(), m.au_col_last_login(), m.au_col_actions()].map((label) => (
                      <th
                        key={label}
                        scope="col"
                        className="whitespace-nowrap border-b border-border px-4 py-3 text-start text-xs font-medium text-subtext"
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-variant">
                  {data.users.map((item) => {
                    const initial = (item.name || item.email || "?").trim().slice(0, 1).toUpperCase();
                    const quota = item.token_quota;
                    return (
                      <tr key={item.id} className="transition-colors hover:bg-hover-faint">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => openDetail(item)}
                            className="flex items-center gap-2.5 text-start font-medium text-text hover:text-primary"
                          >
                            <span
                              aria-hidden="true"
                              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface text-xs font-medium text-subtext ring-1 ring-border-variant"
                            >
                              {initial}
                            </span>
                            <span className="truncate">{item.name}</span>
                          </button>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-subtext">{item.email}</td>
                        <td className="max-w-52 px-4 py-3">
                          {item.note ? (
                            <button
                              type="button"
                              title={item.note}
                              onClick={() => openDetail(item, true)}
                              className="block max-w-full truncate text-start text-xs text-text hover:text-primary"
                            >
                              {item.note}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openDetail(item, true)}
                              className="text-xs text-muted hover:text-primary"
                            >
                              {m.au_note_empty()}
                            </button>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs tabular-nums">
                          {quota?.enabled ? (
                            <div className="flex flex-col gap-0.5">
                              <span className="font-medium text-text">
                                {m.au_quota_monthly({ amount: (quota.monthlyLimit ?? 0).toLocaleString() })}
                              </span>
                              <span className="text-subtext">
                                {m.au_quota_available()}
                                <span
                                  className={
                                    (quota.available ?? 0) === 0 ? "font-medium text-accent-red" : undefined
                                  }
                                >
                                  {(quota.available ?? 0).toLocaleString()}
                                </span>
                                {" · "}{m.au_quota_used({ amount: (quota.used ?? 0).toLocaleString() })}
                                {(quota.reserved ?? 0) > 0 && m.au_quota_reserved({ amount: quota.reserved!.toLocaleString() })}
                              </span>
                            </div>
                          ) : (
                            <span className="text-muted">{m.au_quota_disabled()}</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <Badge size="small" variant={item.is_admin ? "warning" : "default"}>
                            {item.is_admin ? m.au_role_admin() : m.au_role_user()}
                          </Badge>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <Badge size="small" variant={item.disabled ? "error" : "success"}>
                            {item.disabled ? m.au_status_disabled() : m.au_status_active()}
                          </Badge>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs tabular-nums text-subtext">
                          {formatDate(item.created_at)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs tabular-nums text-subtext">
                          {formatDate(item.last_login_at)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="small"
                              onClick={() => openDetail(item)}
                            >
                              <Eye size={12} />
                              <span>{m.au_btn_detail()}</span>
                            </Button>
                            <Link
                              to="/admin/quotas"
                              search={{ email: item.email }}
                              className="inline-flex h-7 items-center gap-1 rounded-sm border border-border-variant bg-surface/60 px-2.5 text-xs font-medium text-primary no-underline transition-colors hover:bg-primary-subtle"
                            >
                              <Gauge size={12} />
                              <span>{m.au_btn_quota()}</span>
                            </Link>
                            <Button
                              size="small"
                              onClick={() => {
                                closeDialog();
                                setMessage("");
                                setAction("password");
                                setTarget(item);
                              }}
                            >
                              <KeyRound size={12} />
                              <span>{m.au_btn_password()}</span>
                            </Button>
                            <Button
                              size="small"
                              disabled={item.id === user?.id || item.disabled}
                              onClick={() => {
                                closeDialog();
                                setMessage("");
                                setAction("role");
                                setIsAdmin(item.is_admin);
                                setTarget(item);
                              }}
                            >
                              <UserCog size={12} />
                              <span>{m.au_btn_role()}</span>
                            </Button>
                            <Button
                              size="small"
                              variant="danger"
                              disabled={item.id === user?.id}
                              onClick={() => {
                                closeDialog();
                                setMessage("");
                                setAction("delete");
                                setTarget(item);
                              }}
                            >
                              <Trash2 size={12} />
                              <span>{m.au_btn_delete()}</span>
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {!data.users.length && (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                  <Users size={28} className="text-muted" />
                  <p className="m-0 text-sm text-subtext">{m.au_empty_users()}</p>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-subtext">
              <span className="tabular-nums">
                {m.au_pagination({ total: data.total.toLocaleString(), page, pages: Math.max(1, Math.ceil(data.total / data.pageSize)) })}
              </span>
              <div className="flex gap-2">
                <Button
                  size="small"
                  disabled={page === 1 || result.isFetching}
                  onClick={() => setPage((value) => value - 1)}
                >
                  {m.au_prev_page()}
                </Button>
                <Button
                  size="small"
                  disabled={page * data.pageSize >= data.total || result.isFetching}
                  onClick={() => setPage((value) => value + 1)}
                >
                  {m.au_next_page()}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      <dialog
        ref={dialogRef}
        aria-labelledby="user-action-dialog-title"
        onCancel={(event) => {
          if (busy) {
            event.preventDefault();
            return;
          }
          closeDialog();
        }}
        className="m-auto w-full max-w-lg rounded-2xl border border-border bg-background p-6 text-text shadow-modal backdrop:bg-modal-backdrop backdrop:backdrop-blur-xs"
      >
        {target && (
          <div className="flex flex-col gap-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="user-action-dialog-title" className="m-0 text-lg font-semibold text-text">
                  {action === "password"
                    ? m.au_modal_password_title()
                    : action === "role"
                      ? m.au_modal_role_title()
                      : m.au_modal_delete_title()}
                </h2>
                <p className="mb-0 mt-1 break-all text-xs text-subtext">
                  {target.name} ({target.email})
                </p>
              </div>
              <button
                type="button"
                aria-label={m.au_modal_close_aria()}
                disabled={busy}
                onClick={closeDialog}
                className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text disabled:opacity-45"
              >
                <X size={16} />
              </button>
            </div>

            <p className="m-0 rounded-lg border border-border-variant bg-surface/60 px-3 py-2.5 text-xs text-subtext">
              {action === "delete"
                ? m.au_modal_delete_desc()
                : action === "role"
                  ? m.au_modal_role_desc()
                  : m.au_modal_password_desc()}
            </p>

            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void saveUser();
              }}
            >
              <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                {m.au_admin_current_pw()}
                <Input
                  autoFocus
                  type="password"
                  autoComplete="current-password"
                  required
                  maxLength={256}
                  value={adminPassword}
                  disabled={busy}
                  onChange={(event) => setAdminPassword(event.target.value)}
                />
              </label>

              {action === "password" && (
                <>
                  <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                    {m.au_new_pw()}
                    <Input
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={256}
                      value={password}
                      disabled={busy}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                    {m.au_confirm_pw()}
                    <Input
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={256}
                      value={confirmation}
                      disabled={busy}
                      onChange={(event) => setConfirmation(event.target.value)}
                    />
                  </label>
                </>
              )}

              {action === "role" && (
                <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                  {m.au_system_role()}
                  <select
                    value={isAdmin ? "admin" : "user"}
                    disabled={busy}
                    onChange={(event) => setIsAdmin(event.target.value === "admin")}
                    className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
                  >
                    <option value="user">{m.au_role_user()}</option>
                    <option value="admin">{m.au_role_admin()}</option>
                  </select>
                </label>
              )}

              {action === "delete" && (
                <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                  {m.au_confirm_email_label()}
                  <Input
                    type="email"
                    required
                    placeholder={target.email}
                    value={deleteEmail}
                    disabled={busy}
                    onChange={(event) => setDeleteEmail(event.target.value)}
                  />
                </label>
              )}

              {error && (
                <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
                  {error}
                </p>
              )}

              <div className="flex justify-end gap-2.5 pt-2">
                <Button type="button" disabled={busy} onClick={closeDialog}>
                  {m.mc_cancel()}
                </Button>
                <Button
                  type="submit"
                  variant={action === "delete" ? "danger" : "primary"}
                  disabled={busy || (action === "delete" && deleteEmail !== target.email)}
                >
                  {busy
                    ? m.atq_saving()
                    : action === "password"
                      ? m.au_save_new_pw()
                      : action === "role"
                        ? m.au_save_role()
                        : m.au_confirm_delete()}
                </Button>
              </div>
            </form>
          </div>
        )}
      </dialog>
      <dialog
        ref={detailDialogRef}
        aria-labelledby="user-detail-dialog-title"
        onCancel={(event) => {
          if (noteBusy) {
            event.preventDefault();
            return;
          }
          closeDetail();
        }}
        className="m-auto w-full max-w-2xl rounded-2xl border border-border bg-background p-6 text-text shadow-modal backdrop:bg-modal-backdrop backdrop:backdrop-blur-xs"
      >
        {detailUser && (
          <div className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary-subtle text-sm font-semibold text-primary"
                >
                  {(detailUser.name || detailUser.email || "?").trim().slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 id="user-detail-dialog-title" className="m-0 truncate text-lg font-semibold text-text">
                      {detailUser.name}
                    </h2>
                    <Badge size="small" variant={detailUser.is_admin ? "warning" : "default"}>
                      {detailUser.is_admin ? m.au_role_admin() : m.au_role_user()}
                    </Badge>
                    <Badge size="small" variant={detailUser.disabled ? "error" : "success"}>
                      {detailUser.disabled ? m.au_status_disabled() : m.au_status_active()}
                    </Badge>
                  </div>
                  <p className="mb-0 mt-0.5 truncate font-mono text-xs text-subtext">
                    {detailUser.email}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label={m.au_detail_close_aria()}
                disabled={noteBusy}
                onClick={closeDetail}
                className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text disabled:opacity-45"
              >
                <X size={16} />
              </button>
            </div>

            {detailResult.error && (
              <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
                {m.au_detail_refresh_failed({ error: detailResult.error.message })}
              </p>
            )}

            <dl className="m-0 grid grid-cols-3 gap-3 text-xs max-sm:grid-cols-1">
              <div className="rounded-xl border border-border-variant bg-surface/40 p-3">
                <dt className="text-subtext">{m.au_detail_user_id()}</dt>
                <dd className="m-0 mt-1 truncate font-mono text-text" title={detailUser.id}>
                  {detailUser.id}
                </dd>
              </div>
              <div className="rounded-xl border border-border-variant bg-surface/40 p-3">
                <dt className="text-subtext">{m.au_col_created()}</dt>
                <dd className="m-0 mt-1 tabular-nums text-text">
                  {formatDate(detailUser.created_at)}
                </dd>
              </div>
              <div className="rounded-xl border border-border-variant bg-surface/40 p-3">
                <dt className="text-subtext">{m.au_col_last_login()}</dt>
                <dd className="m-0 mt-1 tabular-nums text-text">
                  {formatDate(detailUser.last_login_at)}
                </dd>
              </div>
            </dl>

            <section className="flex flex-col gap-2.5 rounded-xl border border-border-variant bg-surface/40 p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="m-0 text-sm font-semibold text-text">{m.au_detail_note_title()}</h3>
                  <p className="m-0 text-xs text-subtext">
                    {m.au_detail_note_desc()}
                  </p>
                </div>
                {!editingNote && (
                  <Button
                    size="small"
                    onClick={() => {
                      setNoteDraft(detailUser.note ?? "");
                      setNoteError("");
                      setEditingNote(true);
                    }}
                  >
                    <Pencil size={12} />
                    <span>{detailUser.note ? m.au_detail_note_edit() : m.au_detail_note_add()}</span>
                  </Button>
                )}
              </div>

              {editingNote ? (
                <form
                  className="flex flex-col gap-2.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveNote();
                  }}
                >
                  <textarea
                    aria-label={m.au_detail_note_title()}
                    rows={3}
                    maxLength={USER_NOTE_MAX_LENGTH}
                    value={noteDraft}
                    disabled={noteBusy}
                    onChange={(event) => setNoteDraft(event.target.value)}
                    placeholder={m.au_detail_note_ph()}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-text placeholder:text-muted focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
                  />
                  {noteError && (
                    <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
                      {noteError}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs tabular-nums text-muted">
                      {noteDraft.trim().length} / {USER_NOTE_MAX_LENGTH}
                    </span>
                    <div className="flex items-center gap-2">
                      {noteDraft.trim().length > 0 && (
                        <Button
                          type="button"
                          size="small"
                          variant="ghost"
                          disabled={noteBusy}
                          onClick={() => setNoteDraft("")}
                        >
                          {m.au_detail_note_clear()}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="small"
                        disabled={noteBusy}
                        onClick={() => {
                          setEditingNote(false);
                          setNoteDraft(detailUser.note ?? "");
                          setNoteError("");
                        }}
                      >
                        {m.mc_cancel()}
                      </Button>
                      <Button type="submit" size="small" variant="primary" disabled={noteBusy}>
                        {noteBusy ? m.atq_saving() : m.au_detail_note_save()}
                      </Button>
                    </div>
                  </div>
                </form>
              ) : detailUser.note ? (
                <p className="m-0 whitespace-pre-wrap break-words rounded-lg border border-border-variant bg-background px-3 py-2.5 text-sm text-text">
                  {detailUser.note}
                </p>
              ) : (
                <p className="m-0 rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted">
                  {m.au_detail_note_none()}
                </p>
              )}
            </section>

            <section className="flex flex-col gap-3 rounded-xl border border-border-variant bg-surface/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="m-0 text-sm font-semibold text-text">{m.au_detail_quota_title()}</h3>
                  {detailUser.token_quota?.enabled && detailUser.token_quota.period && (
                    <Badge size="small">{m.atq_period_badge({ period: detailUser.token_quota.period })}</Badge>
                  )}
                </div>
                <Link
                  to="/admin/quotas"
                  search={{ email: detailUser.email }}
                  onClick={closeDetail}
                  className="inline-flex h-7 items-center gap-1 rounded-sm border border-border-variant bg-background px-2.5 text-xs font-medium text-primary no-underline transition-colors hover:bg-primary-subtle"
                >
                  <Gauge size={12} />
                  <span>{m.au_detail_quota_manage()}</span>
                </Link>
              </div>

              {detailUser.token_quota?.enabled ? (
                <dl className="m-0 grid grid-cols-4 gap-2.5 text-xs max-sm:grid-cols-2">
                  {[
                    [m.au_detail_quota_monthly(), (detailUser.token_quota.monthlyLimit ?? 0).toLocaleString()],
                    [m.au_detail_quota_used(), (detailUser.token_quota.used ?? 0).toLocaleString()],
                    [m.au_detail_quota_reserved(), (detailUser.token_quota.reserved ?? 0).toLocaleString()],
                    [m.au_detail_quota_available(), (detailUser.token_quota.available ?? 0).toLocaleString()],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-lg border border-border-variant bg-background p-2.5">
                      <dt className="text-subtext">{label}</dt>
                      <dd className="m-0 mt-1 text-sm font-semibold tabular-nums text-text">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="m-0 text-xs text-muted">
                  {m.au_detail_quota_disabled()}
                </p>
              )}
            </section>

            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" disabled={noteBusy} onClick={closeDetail}>
                {m.tracking_close()}
              </Button>
            </div>
          </div>
        )}
      </dialog>
    </main>
  );
}
