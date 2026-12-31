import { useCasesBase } from "./FeaturedCases";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  authorizePlatformGateway,
  claimUnownedProjects,
  deleteCloudHistoryIndex,
  deletePlatformGatewayHistory,
  disconnectPlatformGateway,
  getCloudHistoryIndex,
  getCloudLocalDevices,
  getCloudLocalNodes,
  getLocalServiceManifest,
  getPlatformGateway,
  getPlatformGatewayDevices,
  getPlatformGatewayHistory,
  getPlatformGatewayQuota,
  refreshPlatformGateway,
  revokeCloudLocalDevice,
  revokePlatformGatewayDevice,
  updatePlatformAccountUrl,
  type HistoryIndexEntry,
  type LocalDeviceInfo,
} from "../api";
import { Button, showAlert } from "../components/ui";
import { LocalEngineBanner } from "../components/LocalEngineBanner";
import { workspaceKey } from "../queries/client";
import { getHarnessesQuery } from "../queries/settings";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { useRuntime } from "../RemoteRuntime";
import { useAuthSession } from "./AuthSession";
import { fetchLatestClientRelease, isVersionOutdated } from "./clientReleases";
import { isCloudHostEnvironment } from "./CloudWorkspace";
import { PlatformFrame } from "./ProductNav";
import { caseWrite } from "./featuredCasesApi";
import { ownQuota, type QuotaBalance } from "./tokenQuotaApi";
import { WebPortalNotice } from "./WebPortalNotice";

export const accountInput =
  "w-full rounded-lg border border-border bg-background p-2 text-text";
export const accountCard = "rounded-xl border border-border bg-background p-5";

export function PersonalSettingsNav() {
  const { canAccessResearch } = useAuthSession();
  return (
    <nav
      aria-label={m.personal_settings_nav_aria()}
      className="flex flex-wrap gap-2 text-sm [&_a]:rounded-lg [&_a]:px-3 [&_a]:py-2 [&_a]:text-subtext [&_a]:no-underline"
    >
      <Link
        to="/settings/account"
        activeProps={{
          className: "bg-primary-subtle font-semibold text-primary",
        }}
      >
        {m.personal_nav_account()}
      </Link>
      <Link
        to="/settings/quota"
        activeProps={{
          className: "bg-primary-subtle font-semibold text-primary",
        }}
      >
        {m.personal_nav_quota()}
      </Link>
      {canAccessResearch && (
        <Link
          to="/settings/$tab"
          params={{ tab: "settings" }}
          activeProps={{
            className: "bg-primary-subtle font-semibold text-primary",
          }}
        >
          {m.personal_nav_workspace()}
        </Link>
      )}
    </nav>
  );
}

export function QuotaUsage({ quota }: { quota: QuotaBalance }) {
  const locale = useLocale();
  return (
    <dl className="grid grid-cols-2 gap-3 text-sm">
      {[
        [m.personal_quota_period(), m.personal_quota_period_val({ period: quota.period })],
        [m.personal_quota_limit(), quota.monthlyLimit.toLocaleString(locale)],
        [m.personal_quota_used(), quota.used.toLocaleString(locale)],
        [m.personal_quota_reserved(), quota.reserved.toLocaleString(locale)],
        [m.personal_quota_available(), quota.available.toLocaleString(locale)],
      ].map(([label, value]) => (
        <div key={label} className="min-w-0 rounded-lg bg-canvas p-3">
          <dt className="text-subtext">{label}</dt>
          <dd className="m-0 mt-1 break-words font-semibold text-text">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function AccountProfileCard() {
  const { user, logout } = useAuthSession();
  return (
    <section className={accountCard}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-base font-semibold text-text">{user?.name}</h2>
          <p className="m-0 mt-1 break-all font-mono text-xs text-subtext">{user?.email}</p>
        </div>
        <div className="flex items-center gap-2">
          {user?.isAdmin && (
            <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary">
              {m.personal_profile_admin()}
            </span>
          )}
          <Button size="small" onClick={() => void logout()}>
            {m.personal_profile_logout()}
          </Button>
        </div>
      </div>
    </section>
  );
}

export function AccountPasswordCard() {
  const { accountUrl: authAccountUrl, sessionSource, logout } = useAuthSession();
  const accountUrl = useCasesBase();
  const webAccountOnly = sessionSource === "gateway";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    if (data.password !== data.confirmation) {
      setError(m.personal_password_mismatch());
      return;
    }
    setBusy(true);
    setError("");
    try {
      await caseWrite(accountUrl, "password", {
        current: data.current,
        password: data.password,
      });
      form.reset();
      await logout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.personal_password_failed());
    } finally {
      setBusy(false);
    }
  }
  if (webAccountOnly) {
    return (
      <WebPortalNotice
        compact
        showCasesBackLink={false}
        accountUrl={authAccountUrl || accountUrl}
        targetPath="/settings/account"
        headingId="web-password-settings-title"
        title={m.personal_password_title()}
        description={m.personal_password_web_desc()}
        openLabel={m.personal_password_web_btn()}
      />
    );
  }
  return (
    <section className={accountCard}>
      <h2 className="mb-2 text-lg font-semibold">{m.personal_password_title()}</h2>
      <p className="mb-4 text-sm text-subtext">
        {m.personal_password_desc()}
      </p>
      <form
        onSubmit={(event) => void changePassword(event)}
        className="flex flex-col gap-4"
      >
        {(
          [
            {
              name: "current",
              label: m.personal_password_current(),
              autoComplete: "current-password",
            },
            {
              name: "password",
              label: m.personal_password_new(),
              autoComplete: "new-password",
            },
            {
              name: "confirmation",
              label: m.personal_password_confirm(),
              autoComplete: "new-password",
            },
          ] as const
        ).map((field) => (
          <label key={field.name} className="flex flex-col gap-1 text-sm">
            {field.label}
            <input
              className={accountInput}
              name={field.name}
              type="password"
              autoComplete={field.autoComplete}
              minLength={field.name === "current" ? undefined : 12}
              maxLength={256}
              required
              disabled={busy}
            />
          </label>
        ))}
        {error && (
          <p role="alert" className="text-sm text-accent-red">
            {error}
          </p>
        )}
        <div>
          <Button type="submit" disabled={busy}>
            {busy ? m.personal_password_saving() : m.personal_password_save()}
          </Button>
        </div>
      </form>
    </section>
  );
}

function AccountSecurity() {
  return (
    <>
      <AccountProfileCard />
      <AccountPasswordCard />
      <ConnectedLocalClientsCard />
      <LocalGatewayCard />
      <CloudHistoryCard />
    </>
  );
}

function formatDeviceTime(value: string | null | undefined, locale: string): string {
  if (!value) return m.personal_device_no_record();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return m.personal_device_no_record();
  return date.toLocaleString(locale);
}

function LocalDeviceList({
  devices,
  loading,
  error,
  working,
  emptyText,
  latestClientVersion,
  onRetry,
  onRevoke,
}: {
  devices: LocalDeviceInfo[] | undefined;
  loading: boolean;
  error: unknown;
  working: boolean;
  emptyText: string;
  latestClientVersion?: string | null;
  onRetry: () => void;
  onRevoke: (deviceId: string, isCurrent?: boolean) => void;
}) {
  const locale = useLocale();
  if (loading) {
    return <p className="m-0 text-xs text-subtext">{m.personal_device_loading()}</p>;
  }
  if (error) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
        <span>{error instanceof Error ? error.message : m.personal_device_load_failed()}</span>
        <Button size="small" onClick={onRetry}>
          {m.personal_device_retry()}
        </Button>
      </div>
    );
  }
  if (!devices || devices.length === 0) {
    return <p className="m-0 text-xs text-subtext">{emptyText}</p>;
  }
  return (
    <div className="space-y-1.5">
      {devices.map((dev) => {
        const swList = dev.capabilities?.software?.filter(
          (sw) => sw.id === "msconvert" || sw.id === "msdial",
        );
        return (
          <div
            key={dev.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-variant bg-canvas px-3 py-2.5 text-xs"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-text">{dev.deviceName}</span>
                {dev.current && (
                  <span className="rounded bg-primary-subtle px-1.5 py-0.5 text-primary">
                    {m.personal_device_current()}
                  </span>
                )}
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    dev.online
                      ? "bg-accent-green-subtle text-accent-green"
                      : "bg-surface text-muted"
                  }`}
                >
                  {dev.online ? m.personal_device_online() : m.personal_device_offline()}
                </span>
                {dev.expired && (
                  <span className="rounded bg-accent-amber-subtle px-1.5 py-0.5 text-accent-amber">
                    {m.personal_device_expired()}
                  </span>
                )}
                {latestClientVersion &&
                  dev.appVersion &&
                  isVersionOutdated(dev.appVersion, latestClientVersion) && (
                    <Link
                      to="/download"
                      className="rounded bg-accent-amber-subtle px-1.5 py-0.5 text-accent-amber no-underline hover:underline"
                    >
                      {m.personal_device_upgrade({ version: latestClientVersion })}
                    </Link>
                  )}
              </div>
              <div className="text-muted">
                {[dev.os, dev.arch, dev.appVersion].filter(Boolean).join(" · ") || m.personal_device_fallback_name()}
                {typeof dev.projectsCount === "number" && dev.projectsCount > 0
                  ? m.personal_device_projects({ count: dev.projectsCount })
                  : ""}
                {typeof dev.activeJobsCount === "number" && dev.activeJobsCount > 0
                  ? m.personal_device_jobs({ count: dev.activeJobsCount })
                  : ""}
              </div>
              {swList && swList.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {swList.map((sw) => (
                    <span
                      key={sw.id}
                      className={`rounded-full px-2 py-0.5 ${
                        sw.ready
                          ? "bg-accent-green-subtle text-accent-green"
                          : "border border-border-variant bg-background text-muted"
                      }`}
                    >
                      {sw.name} {sw.ready ? m.personal_device_ready() : m.personal_device_not_ready()}
                    </span>
                  ))}
                </div>
              )}
              <div className="text-muted">
                {m.personal_device_meta({
                  heartbeat: formatDeviceTime(dev.lastHeartbeatAt, locale),
                  used: formatDeviceTime(dev.lastUsedAt, locale),
                })}
              </div>
            </div>
            <Button
              size="small"
              disabled={working}
              onClick={() => onRevoke(dev.id, Boolean(dev.current))}
            >
              {dev.current ? m.personal_device_signout() : m.personal_device_revoke()}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

export function ConnectedLocalClientsCard() {
  const { user, accountUrl } = useAuthSession();
  const runtime = useRuntime();
  const isCloud = isCloudHostEnvironment(accountUrl, runtime.version);
  const [working, setWorking] = useState(false);

  const devicesQuery = useQuery({
    queryKey: ["cloud-local-devices", accountUrl, user?.id],
    queryFn: ({ signal }) => getCloudLocalDevices(accountUrl, signal),
    enabled: isCloud && Boolean(user),
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });

  const nodesQuery = useQuery({
    queryKey: ["cloud-local-nodes", accountUrl, user?.id],
    queryFn: ({ signal }) => getCloudLocalNodes(accountUrl, signal),
    enabled: isCloud && Boolean(user),
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });

  const releaseQuery = useQuery({
    queryKey: ["client-release-latest", accountUrl],
    queryFn: ({ signal }) => fetchLatestClientRelease(accountUrl, signal),
    enabled: isCloud && Boolean(user),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const latestClientVersion = releaseQuery.data?.available
    ? releaseQuery.data.manifest?.version ?? null
    : null;

  if (!isCloud || !user) return null;

  const mergedDevices = (devicesQuery.data ?? []).map((dev) => {
    const matchedNode = (nodesQuery.data ?? []).find((n) => n.id === dev.nodeId);
    if (!matchedNode) return dev;
    return {
      ...dev,
      online: dev.online || matchedNode.online,
      lastHeartbeatAt: matchedNode.lastHeartbeatAt || dev.lastHeartbeatAt,
      capabilities: dev.capabilities ?? matchedNode.capabilities,
      projectsCount: dev.projectsCount ?? matchedNode.projectsSummary.length,
      activeJobsCount: dev.activeJobsCount ?? matchedNode.activeJobs.length,
    };
  });

  const handleRevoke = async (deviceId: string) => {
    setWorking(true);
    try {
      await revokeCloudLocalDevice(accountUrl, deviceId);
      await Promise.all([devicesQuery.refetch(), nodesQuery.refetch()]);
      showAlert(m.personal_clients_revoked(), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_clients_revoke_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  return (
    <section id="local-clients" className={accountCard}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-semibold">{m.personal_clients_title()}</h2>
        <Button
          size="small"
          disabled={devicesQuery.isFetching || nodesQuery.isFetching}
          onClick={() => {
            void devicesQuery.refetch();
            void nodesQuery.refetch();
          }}
        >
          {m.personal_clients_refresh()}
        </Button>
      </div>
      <p className="mb-3 text-sm text-subtext">
        {m.personal_clients_desc()}
      </p>
      <LocalDeviceList
        devices={mergedDevices}
        loading={devicesQuery.isPending}
        error={devicesQuery.error}
        working={working}
        latestClientVersion={latestClientVersion}
        emptyText={m.personal_clients_empty()}
        onRetry={() => {
          void devicesQuery.refetch();
          void nodesQuery.refetch();
        }}
        onRevoke={(id) => void handleRevoke(id)}
      />
      {!devicesQuery.isPending && mergedDevices.length === 0 && (
        <div className="mt-3">
          <Link
            to="/download"
            className="inline-flex h-8 items-center rounded-lg bg-primary px-3.5 text-xs font-medium text-background no-underline transition-colors hover:bg-primary-hover"
          >
            {m.personal_clients_download()}
          </Link>
        </div>
      )}
    </section>
  );
}

export function LocalGatewayCard() {
  const { accountUrl } = useAuthSession();
  const runtime = useRuntime();
  const qc = useQueryClient();
  const isCloud = isCloudHostEnvironment(accountUrl, runtime.version);
  const inNativeDesktop =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __ORX_DESKTOP__?: boolean }).__ORX_DESKTOP__);
  const [working, setWorking] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState<string>("");
  const [waitingBrowserAuth, setWaitingBrowserAuth] = useState(false);

  const statusQuery = useQuery({
    queryKey: ["platform-gateway"],
    queryFn: ({ signal }) => getPlatformGateway(signal),
    enabled: !isCloud,
    staleTime: 15_000,
  });

  const manifestQuery = useQuery({
    queryKey: ["local-service-manifest"],
    queryFn: ({ signal }) => getLocalServiceManifest(signal),
    enabled: !isCloud,
    staleTime: 15_000,
  });

  const devicesQuery = useQuery({
    queryKey: ["platform-gateway-devices"],
    queryFn: ({ signal }) => getPlatformGatewayDevices(signal),
    enabled: !isCloud && Boolean(statusQuery.data?.connected),
    staleTime: 30_000,
    retry: false,
  });

  if (isCloud) return null;
  const gw = statusQuery.data;
  const manifest = manifestQuery.data;
  const effectiveUrl = serverUrlDraft || gw?.accountUrl || accountUrl || "";

  const handleSaveServerUrl = async () => {
    setWorking(true);
    try {
      const res = await updatePlatformAccountUrl(serverUrlDraft.trim() || null);
      setServerUrlDraft(res.accountUrl);
      await statusQuery.refetch();
      await manifestQuery.refetch();
      void devicesQuery.refetch();
      showAlert(
        res.accountUrlMismatch
          ? m.personal_gw_url_switched({ url: res.accountUrl })
          : m.personal_gw_url_saved({ url: res.accountUrl }),
        res.accountUrlMismatch ? "info" : "success",
      );
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_gw_url_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  const handleResetServerUrl = async () => {
    setWorking(true);
    try {
      const res = await updatePlatformAccountUrl(null);
      setServerUrlDraft(res.accountUrl);
      await statusQuery.refetch();
      await manifestQuery.refetch();
      void devicesQuery.refetch();
      showAlert(m.personal_gw_url_reset({ url: res.accountUrl }), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_gw_url_reset_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  const handleAuthorize = async () => {
    setWorking(true);
    try {
      const targetUrl = (serverUrlDraft.trim() || accountUrl || "").trim();
      const { authorizeUrl, openedInBrowser } = await authorizePlatformGateway({
        accountUrl: targetUrl || undefined,
        openInSystemBrowser: inNativeDesktop,
      });
      if (openedInBrowser) {
        setWaitingBrowserAuth(true);
        showAlert(m.personal_gw_auth_opened(), "info");
        setWorking(false);
        return;
      }
      window.location.assign(authorizeUrl);
    } catch (cause) {
      showAlert(
        cause instanceof Error ? cause.message : m.personal_gw_auth_failed(),
        "error",
      );
      setWorking(false);
    }
  };

  const handleRefresh = async () => {
    setWorking(true);
    try {
      await refreshPlatformGateway();
      await statusQuery.refetch();
      void qc.invalidateQueries({ queryKey: getHarnessesQuery().queryKey });
      showAlert(m.personal_gw_refreshed(), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_gw_refresh_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  const handleDisconnect = async () => {
    setWorking(true);
    try {
      await disconnectPlatformGateway();
      await statusQuery.refetch();
      await manifestQuery.refetch();
      void qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      showAlert(m.personal_gw_disconnected(), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_gw_disconnect_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  const handleClaimProjects = async () => {
    setWorking(true);
    try {
      const res = await claimUnownedProjects();
      await manifestQuery.refetch();
      void qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      showAlert(m.personal_gw_claimed({ count: res.claimed }), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_gw_claim_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string, isCurrent?: boolean) => {
    setWorking(true);
    try {
      const res = await revokePlatformGatewayDevice(deviceId);
      if (isCurrent || res.revokedCurrent) {
        if (!res.revokedCurrent) {
          await disconnectPlatformGateway().catch(() => undefined);
        }
        qc.setQueryData(["platform-gateway-devices"], []);
        await statusQuery.refetch();
        await manifestQuery.refetch();
        void qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
        showAlert(m.personal_gw_device_revoked_current(), "success");
        return;
      }
      await devicesQuery.refetch();
      await statusQuery.refetch();
      showAlert(m.personal_gw_device_revoked(), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_clients_revoke_failed(), "error");
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className={accountCard}>
      <h2 className="mb-2 text-lg font-semibold">{m.personal_gw_title()}</h2>
      <p className="mb-3 text-sm text-subtext">
        {m.personal_gw_desc()}
      </p>

      <div className="mb-4 flex flex-wrap items-end gap-2">
        <label className="min-w-60 flex-1 text-xs text-subtext">
          {m.personal_gw_url_label()}
          <input
            type="url"
            value={effectiveUrl}
            onChange={(e) => setServerUrlDraft(e.target.value)}
            placeholder={m.personal_gw_url_placeholder()}
            className={`${accountInput} mt-1 text-sm`}
          />
        </label>
        <Button disabled={working} onClick={() => void handleSaveServerUrl()}>
          {m.personal_gw_url_save()}
        </Button>
      </div>

      {statusQuery.isPending ? (
        <p className="m-0 text-sm text-subtext">{m.personal_gw_loading()}</p>
      ) : gw?.connected ? (
        <div className="space-y-3 text-sm">
          <div className="rounded-lg bg-canvas p-3 text-subtext">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                {m.personal_gw_linked_account()}<strong className="text-text">{gw.user?.email}</strong>
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  gw.offline
                    ? "bg-accent-amber-subtle text-accent-amber"
                    : "bg-accent-green-subtle text-accent-green"
                }`}
              >
                {gw.offline ? m.personal_gw_offline() : m.personal_gw_online()}
              </span>
            </div>
            <div className="mt-1">
              {m.personal_gw_status_prefix()}
              {gw.gatewayEnabled
                ? m.personal_gw_status_enabled({ count: gw.modelCount })
                : m.personal_gw_status_disabled()}
            </div>
            {gw.offline && gw.lastError && (
              <div className="mt-1 text-xs text-accent-amber">
                {m.personal_gw_network_hint({ error: gw.lastError })}
              </div>
            )}
          </div>

          <LocalEngineBanner className="rounded-lg border" />

          {gw.accountUrlMismatch && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs text-text">
              <span className="min-w-0 flex-1">
                {m.personal_gw_mismatch_1()}<strong>{gw.accountUrl}</strong>{m.personal_gw_mismatch_2()}
                <strong>{gw.configuredAccountUrl}</strong>{m.personal_gw_mismatch_3()}
              </span>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button size="small" variant="primary" disabled={working} onClick={() => void handleAuthorize()}>
                  {m.personal_gw_auth_target()}
                </Button>
                {gw.installerAccountUrl && gw.configuredAccountUrl !== gw.installerAccountUrl && (
                  <Button size="small" disabled={working} onClick={() => void handleResetServerUrl()}>
                    {m.personal_gw_reset_url()}
                  </Button>
                )}
              </div>
            </div>
          )}

          {manifest && (manifest.unownedProjectCount > 0 || (manifest.sameEmailOtherEnvProjectCount ?? 0) > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs text-text">
              <span>
                {m.personal_gw_unowned_notice({
                  count: manifest.unownedProjectCount + (manifest.sameEmailOtherEnvProjectCount ?? 0),
                })}
              </span>
              <Button size="small" disabled={working} onClick={() => void handleClaimProjects()}>
                {m.personal_gw_claim_btn()}
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button disabled={working} onClick={() => void handleRefresh()}>
              {m.personal_gw_refresh_btn()}
            </Button>
            <Button disabled={working} onClick={() => void handleAuthorize()}>
              {m.personal_gw_reauth_btn()}
            </Button>
            <Button disabled={working} onClick={() => void handleDisconnect()}>
              {m.personal_gw_disconnect_btn()}
            </Button>
          </div>

          <div className="border-t border-border-variant pt-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-text">
                {m.personal_gw_devices_title()}
                {devicesQuery.data ? ` (${devicesQuery.data.length})` : ""}
              </div>
              <Button
                size="small"
                disabled={devicesQuery.isFetching}
                onClick={() => void devicesQuery.refetch()}
              >
                {m.personal_gw_devices_refresh()}
              </Button>
            </div>
            <LocalDeviceList
              devices={devicesQuery.data}
              loading={devicesQuery.isPending}
              error={devicesQuery.error}
              working={working}
              emptyText={m.personal_gw_devices_empty()}
              onRetry={() => void devicesQuery.refetch()}
              onRevoke={(id, isCurrent) => void handleRevokeDevice(id, isCurrent)}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="m-0 text-subtext">
            {waitingBrowserAuth
              ? m.personal_gw_waiting_browser()
              : m.personal_gw_not_connected()}
          </p>
          <Button variant="primary" disabled={working} onClick={() => void handleAuthorize()}>
            {inNativeDesktop ? m.personal_gw_authorize_browser() : m.personal_gw_authorize_direct()}
          </Button>
        </div>
      )}
    </section>
  );
}

export function CloudHistoryCard() {
  const locale = useLocale();
  const { user, accountUrl } = useAuthSession();
  const runtime = useRuntime();
  const isCloud = isCloudHostEnvironment(accountUrl, runtime.version);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#cloud-history") {
      sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);
  const historyQuery = useQuery({
    queryKey: ["cloud-history-index", isCloud ? "cloud" : "local", user?.id],
    queryFn: ({ signal }) =>
      isCloud
        ? getCloudHistoryIndex(accountUrl, signal)
        : getPlatformGatewayHistory(signal),
    enabled: Boolean(user),
    staleTime: 30_000,
    retry: false,
  });

  if (!user) return null;
  const items: HistoryIndexEntry[] = historyQuery.data ?? [];

  const handleDelete = async (id: string) => {
    try {
      if (isCloud) {
        await deleteCloudHistoryIndex(accountUrl, id);
      } else {
        await deletePlatformGatewayHistory(id);
      }
      await historyQuery.refetch();
      showAlert(m.personal_history_deleted(), "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : m.personal_history_delete_failed(), "error");
    }
  };

  return (
    <section ref={sectionRef} id="cloud-history" className={accountCard}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-semibold">{m.personal_history_title()}</h2>
        <Button size="small" onClick={() => void historyQuery.refetch()}>
          {m.personal_clients_refresh()}
        </Button>
      </div>
      <p className="mb-3 text-sm text-subtext">
        {m.personal_history_desc()}
      </p>
      {historyQuery.isPending ? (
        <p className="m-0 text-sm text-subtext">{m.personal_history_loading()}</p>
      ) : historyQuery.error ? (
        <p className="m-0 text-sm text-subtext">
          {m.personal_history_offline()}
        </p>
      ) : items.length === 0 ? (
        <p className="m-0 text-sm text-subtext">
          {m.personal_history_empty()}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((entry) => {
            const expanded = expandedId === entry.id;
            return (
              <div
                key={entry.id}
                className="rounded-lg border border-border-variant bg-canvas p-3 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-surface px-1.5 py-0.5 text-xs text-subtext">
                        {entry.sourceKind === "local"
                          ? m.personal_history_source_local({
                              device: entry.nodeDeviceName ? ` · ${entry.nodeDeviceName}` : "",
                            })
                          : m.personal_history_source_cloud()}
                      </span>
                      <strong className="truncate text-text">{entry.title}</strong>
                    </div>
                    <div className="mt-1 text-xs text-muted">
                      {m.personal_history_meta({
                        domain: entry.domain,
                        status: entry.status,
                        time: new Date(entry.updatedAt).toLocaleString(locale),
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {entry.hasReport && (
                      <Button
                        size="small"
                        onClick={() => setExpandedId(expanded ? null : entry.id)}
                      >
                        {expanded ? m.personal_history_hide_report() : m.personal_history_view_report()}
                      </Button>
                    )}
                    <Button size="small" onClick={() => void handleDelete(entry.id)}>
                      {m.personal_history_remove()}
                    </Button>
                  </div>
                </div>
                {expanded && entry.reportMarkdown && (
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border-variant bg-background p-2.5 text-xs text-text">
                    {entry.reportMarkdown}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function PersonalQuota() {
  const { user, sessionSource } = useAuthSession();
  const accountUrl = useCasesBase();
  const result = useQuery({
    queryKey: ["token-quota", accountUrl, user?.id, sessionSource ?? "cookie"],
    queryFn: async () => {
      if (sessionSource === "gateway") {
        return await getPlatformGatewayQuota();
      }
      try {
        return await ownQuota(accountUrl);
      } catch (err) {
        if (!isCloudHostEnvironment(accountUrl)) {
          return await getPlatformGatewayQuota();
        }
        throw err;
      }
    },
    enabled: !!user,
    retry: false,
  });
  return (
    <section className={accountCard}>
      <h2 className="mb-4 text-lg font-semibold">{m.personal_quota_title()}</h2>
      {result.isPending && <p role="status">{m.personal_quota_loading()}</p>}
      {result.error && (
        <p role="alert">
          {result.error.message}{" "}
          <Button onClick={() => void result.refetch()}>{m.personal_device_retry()}</Button>
        </p>
      )}
      {result.data?.enabled === false && <p>{m.personal_quota_disabled()}</p>}
      {result.data?.enabled && (
        <>
          <QuotaUsage quota={result.data} />
          <p className="mt-4 text-sm text-subtext">
            {m.personal_quota_note_1()}
          </p>
          <p className="mt-2 text-sm text-subtext">
            {m.personal_quota_note_2()}
          </p>
        </>
      )}
    </section>
  );
}

export function PersonalSettingsFrame({ children }: { children: ReactNode }) {
  return (
    <PlatformFrame title={m.personal_settings_title()}>
      <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-2xl flex-col gap-5">
          <h1 className="m-0 text-2xl font-semibold">{m.personal_settings_title()}</h1>
          <PersonalSettingsNav />
          {children}
        </div>
      </main>
    </PlatformFrame>
  );
}

export function PersonalSettingsPage({
  section,
}: {
  section: "account" | "quota";
}) {
  return (
    <PersonalSettingsFrame>
      {section === "account" ? <AccountSecurity /> : <PersonalQuota />}
    </PersonalSettingsFrame>
  );
}
