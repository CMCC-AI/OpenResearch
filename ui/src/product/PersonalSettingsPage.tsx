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
      aria-label="设置导航"
      className="flex flex-wrap gap-2 text-sm [&_a]:rounded-lg [&_a]:px-3 [&_a]:py-2 [&_a]:text-subtext [&_a]:no-underline"
    >
      <Link
        to="/settings/account"
        activeProps={{
          className: "bg-primary-subtle font-semibold text-primary",
        }}
      >
        账户与安全
      </Link>
      <Link
        to="/settings/quota"
        activeProps={{
          className: "bg-primary-subtle font-semibold text-primary",
        }}
      >
        Token 额度
      </Link>
      {canAccessResearch && (
        <Link
          to="/settings/$tab"
          params={{ tab: "settings" }}
          activeProps={{
            className: "bg-primary-subtle font-semibold text-primary",
          }}
        >
          工作区设置
        </Link>
      )}
    </nav>
  );
}

export function QuotaUsage({ quota }: { quota: QuotaBalance }) {
  return (
    <dl className="grid grid-cols-2 gap-3 text-sm">
      {[
        ["当前月份", `${quota.period}（上海时间）`],
        ["月额度", quota.monthlyLimit.toLocaleString()],
        ["已用", quota.used.toLocaleString()],
        ["在途及待确认", quota.reserved.toLocaleString()],
        ["可用", quota.available.toLocaleString()],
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
              系统管理员
            </span>
          )}
          <Button size="small" onClick={() => void logout()}>
            退出登录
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
      setError("两次输入的新密码不一致");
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
      setError(cause instanceof Error ? cause.message : "密码修改失败");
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
        title="修改密码"
        description="当前桌面客户端通过本机令牌登录，暂不支持直接调用平台改密接口。请在系统浏览器中打开网页端个人设置修改密码；保存后本机令牌会同步失效，需要重新登录。"
        openLabel="在浏览器中修改密码"
      />
    );
  }
  return (
    <section className={accountCard}>
      <h2 className="mb-2 text-lg font-semibold">修改密码</h2>
      <p className="mb-4 text-sm text-subtext">
        保存后将退出所有登录会话，请使用新密码重新登录。
      </p>
      <form
        onSubmit={(event) => void changePassword(event)}
        className="flex flex-col gap-4"
      >
        {(
          [
            {
              name: "current",
              label: "当前密码",
              autoComplete: "current-password",
            },
            {
              name: "password",
              label: "新密码",
              autoComplete: "new-password",
            },
            {
              name: "confirmation",
              label: "确认新密码",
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
            {busy ? "正在保存…" : "保存并重新登录"}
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

function formatDeviceTime(value: string | null | undefined): string {
  if (!value) return "尚无记录";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "尚无记录";
  return date.toLocaleString();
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
  if (loading) {
    return <p className="m-0 text-xs text-subtext">正在加载已接入设备…</p>;
  }
  if (error) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
        <span>{error instanceof Error ? error.message : "读取已接入设备失败"}</span>
        <Button size="small" onClick={onRetry}>
          重试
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
                    当前设备
                  </span>
                )}
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    dev.online
                      ? "bg-accent-green-subtle text-accent-green"
                      : "bg-surface text-muted"
                  }`}
                >
                  {dev.online ? "在线" : "离线"}
                </span>
                {dev.expired && (
                  <span className="rounded bg-accent-amber-subtle px-1.5 py-0.5 text-accent-amber">
                    已过期
                  </span>
                )}
                {latestClientVersion &&
                  dev.appVersion &&
                  isVersionOutdated(dev.appVersion, latestClientVersion) && (
                    <Link
                      to="/download"
                      className="rounded bg-accent-amber-subtle px-1.5 py-0.5 text-accent-amber no-underline hover:underline"
                    >
                      可升级至 v{latestClientVersion}
                    </Link>
                  )}
              </div>
              <div className="text-muted">
                {[dev.os, dev.arch, dev.appVersion].filter(Boolean).join(" · ") || "桌面客户端"}
                {typeof dev.projectsCount === "number" && dev.projectsCount > 0
                  ? ` · 本地项目 ${dev.projectsCount}`
                  : ""}
                {typeof dev.activeJobsCount === "number" && dev.activeJobsCount > 0
                  ? ` · 运行任务 ${dev.activeJobsCount}`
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
                      {sw.name} {sw.ready ? "就绪" : "未就绪"}
                    </span>
                  ))}
                </div>
              )}
              <div className="text-muted">
                最近心跳：{formatDeviceTime(dev.lastHeartbeatAt)} · 最近使用：
                {formatDeviceTime(dev.lastUsedAt)}
              </div>
            </div>
            <Button
              size="small"
              disabled={working}
              onClick={() => onRevoke(dev.id, Boolean(dev.current))}
            >
              {dev.current ? "退出此设备" : "踢出"}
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
      showAlert("已吊销该本地客户端授权", "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "吊销设备失败", "error");
    } finally {
      setWorking(false);
    }
  };

  return (
    <section id="local-clients" className={accountCard}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-semibold">已接入的本地客户端</h2>
        <Button
          size="small"
          disabled={devicesQuery.isFetching || nodesQuery.isFetching}
          onClick={() => {
            void devicesQuery.refetch();
            void nodesQuery.refetch();
          }}
        >
          刷新
        </Button>
      </div>
      <p className="mb-3 text-sm text-subtext">
        展示当前账号下已授权连接的 Windows / macOS 桌面客户端及实时在线心跳、软件就绪状态。可随时吊销旧设备授权。
      </p>
      <LocalDeviceList
        devices={mergedDevices}
        loading={devicesQuery.isPending}
        error={devicesQuery.error}
        working={working}
        latestClientVersion={latestClientVersion}
        emptyText="当前账号尚未接入任何本地桌面客户端。请在桌面客户端点击“在浏览器中一键授权登录”完成绑定。"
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
            下载桌面客户端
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
          ? `已切换云端服务器地址至 ${res.accountUrl}，请点击“重新授权设备令牌”登录目标环境（同邮箱本地项目将自动迁移）`
          : `已保存云端服务器地址：${res.accountUrl}`,
        res.accountUrlMismatch ? "info" : "success",
      );
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "保存服务器地址失败", "error");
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
      showAlert(`已恢复安装包默认地址：${res.accountUrl}`, "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "恢复默认地址失败", "error");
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
        showAlert("已在系统默认浏览器打开登录授权页，完成后将自动连接", "info");
        setWorking(false);
        return;
      }
      window.location.assign(authorizeUrl);
    } catch (cause) {
      showAlert(
        cause instanceof Error ? cause.message : "发起本机授权失败",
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
      showAlert("已同步平台模型目录与额度网关", "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "刷新失败", "error");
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
      showAlert("已断开本机云端账号绑定", "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "断开失败", "error");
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
      showAlert(`已将 ${res.claimed} 个历史本地项目关联到当前账号`, "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "认领项目失败", "error");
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
        showAlert("已吊销当前设备授权并退出本机连接", "success");
        return;
      }
      await devicesQuery.refetch();
      await statusQuery.refetch();
      showAlert("已吊销该设备授权", "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "吊销设备失败", "error");
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className={accountCard}>
      <h2 className="mb-2 text-lg font-semibold">本机客户端模型网关与云端连接</h2>
      <p className="mb-3 text-sm text-subtext">
        本地安装版连接平台账号后，无需填写供应商 API Key 即可直接调用云端开放模型并共用账号月额度；原始实验文件安全保留在本机硬盘，多账号共用一台实验室电脑时自动隔离项目列表。
      </p>

      <div className="mb-4 flex flex-wrap items-end gap-2">
        <label className="min-w-60 flex-1 text-xs text-subtext">
          云端平台地址
          <input
            type="url"
            value={effectiveUrl}
            onChange={(e) => setServerUrlDraft(e.target.value)}
            placeholder="https://mobilesci.example.org 或 http://localhost:5300"
            className={`${accountInput} mt-1 text-sm`}
          />
        </label>
        <Button disabled={working} onClick={() => void handleSaveServerUrl()}>
          保存地址
        </Button>
      </div>

      {statusQuery.isPending ? (
        <p className="m-0 text-sm text-subtext">正在读取连接状态…</p>
      ) : gw?.connected ? (
        <div className="space-y-3 text-sm">
          <div className="rounded-lg bg-canvas p-3 text-subtext">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                已关联账号：<strong className="text-text">{gw.user?.email}</strong>
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  gw.offline
                    ? "bg-accent-amber-subtle text-accent-amber"
                    : "bg-accent-green-subtle text-accent-green"
                }`}
              >
                {gw.offline ? "离线降级（本地仍可运行）" : "在线已连接"}
              </span>
            </div>
            <div className="mt-1">
              网关状态：
              {gw.gatewayEnabled
                ? `已连通 · 可用模型 ${gw.modelCount} 个`
                : "当前账号服务未开启托管额度网关（仅同步账号身份）"}
            </div>
            {gw.offline && gw.lastError && (
              <div className="mt-1 text-xs text-accent-amber">
                最近网络提示：{gw.lastError}（本地数据与软件不受影响，恢复联网后点刷新即可）
              </div>
            )}
          </div>

          <LocalEngineBanner className="rounded-lg border" />

          {gw.accountUrlMismatch && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs text-text">
              <span className="min-w-0 flex-1">
                当前登录态来自 <strong>{gw.accountUrl}</strong>，与当前目标平台{" "}
                <strong>{gw.configuredAccountUrl}</strong> 不一致。重新授权登录后，同邮箱本地项目将自动迁移。
              </span>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button size="small" variant="primary" disabled={working} onClick={() => void handleAuthorize()}>
                  授权登录目标环境
                </Button>
                {gw.installerAccountUrl && gw.configuredAccountUrl !== gw.installerAccountUrl && (
                  <Button size="small" disabled={working} onClick={() => void handleResetServerUrl()}>
                    恢复安装包默认地址
                  </Button>
                )}
              </div>
            </div>
          )}

          {manifest && (manifest.unownedProjectCount > 0 || (manifest.sameEmailOtherEnvProjectCount ?? 0) > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent-amber-border bg-accent-amber-subtle p-3 text-xs text-text">
              <span>
                发现 {manifest.unownedProjectCount + (manifest.sameEmailOtherEnvProjectCount ?? 0)} 个无归属或同邮箱旧环境的本地项目，是否关联到当前账号？
              </span>
              <Button size="small" disabled={working} onClick={() => void handleClaimProjects()}>
                一键认领到当前账号
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button disabled={working} onClick={() => void handleRefresh()}>
              刷新模型目录与连接
            </Button>
            <Button disabled={working} onClick={() => void handleAuthorize()}>
              重新授权设备令牌
            </Button>
            <Button disabled={working} onClick={() => void handleDisconnect()}>
              断开当前账号
            </Button>
          </div>

          <div className="border-t border-border-variant pt-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-text">
                已接入的本机设备
                {devicesQuery.data ? `（${devicesQuery.data.length}）` : ""}
              </div>
              <Button
                size="small"
                disabled={devicesQuery.isFetching}
                onClick={() => void devicesQuery.refetch()}
              >
                刷新设备
              </Button>
            </div>
            <LocalDeviceList
              devices={devicesQuery.data}
              loading={devicesQuery.isPending}
              error={devicesQuery.error}
              working={working}
              emptyText="当前账号暂无其他在线或已绑定的本机设备。"
              onRetry={() => void devicesQuery.refetch()}
              onRevoke={(id, isCurrent) => void handleRevokeDevice(id, isCurrent)}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="m-0 text-subtext">
            {waitingBrowserAuth
              ? "正在等待系统浏览器完成登录授权…授权完成后本页面将自动连接。"
              : "当前尚未绑定本机模型网关设备令牌。"}
          </p>
          <Button variant="primary" disabled={working} onClick={() => void handleAuthorize()}>
            {inNativeDesktop ? "在浏览器中一键授权登录" : "一键授权连接云端额度网关"}
          </Button>
        </div>
      )}
    </section>
  );
}

export function CloudHistoryCard() {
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
      showAlert("已移除云端历史索引条目", "success");
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : "删除失败", "error");
    }
  };

  return (
    <section ref={sectionRef} id="cloud-history" className={accountCard}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-semibold">云端历史索引（轻量跨端查看）</h2>
        <Button size="small" onClick={() => void historyQuery.refetch()}>
          刷新
        </Button>
      </div>
      <p className="mb-3 text-sm text-subtext">
        云端历史与本地客户端工作区互相独立、不强制同步。此处展示云端任务记录以及您从各台本机工作站主动归档的结果摘要，无需唤醒云端容器即可秒级浏览。
      </p>
      {historyQuery.isPending ? (
        <p className="m-0 text-sm text-subtext">正在加载云端历史索引…</p>
      ) : historyQuery.error ? (
        <p className="m-0 text-sm text-subtext">
          当前离线或未连接云端网关，暂无法拉取云端历史索引。
        </p>
      ) : items.length === 0 ? (
        <p className="m-0 text-sm text-subtext">
          暂无云端历史归档条目。您可在本地代谢组学工作台分析完成后，选择将报告摘要归档至云端。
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
                          ? `本机归档${entry.nodeDeviceName ? ` · ${entry.nodeDeviceName}` : ""}`
                          : "云端工作区"}
                      </span>
                      <strong className="truncate text-text">{entry.title}</strong>
                    </div>
                    <div className="mt-1 text-xs text-muted">
                      领域：{entry.domain} · 状态：{entry.status} · 更新于{" "}
                      {new Date(entry.updatedAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {entry.hasReport && (
                      <Button
                        size="small"
                        onClick={() => setExpandedId(expanded ? null : entry.id)}
                      >
                        {expanded ? "收起报告" : "查看报告"}
                      </Button>
                    )}
                    <Button size="small" onClick={() => void handleDelete(entry.id)}>
                      移除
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
      <h2 className="mb-4 text-lg font-semibold">我的 Token 额度</h2>
      {result.isPending && <p role="status">正在加载额度…</p>}
      {result.error && (
        <p role="alert">
          {result.error.message}{" "}
          <Button onClick={() => void result.refetch()}>重试</Button>
        </p>
      )}
      {result.data?.enabled === false && <p>当前部署尚未启用平台模型额度。</p>}
      {result.data?.enabled && (
        <>
          <QuotaUsage quota={result.data} />
          <p className="mt-4 text-sm text-subtext">
            每月按上海时间重置，余额不累积；仅计入平台提供的模型。在途请求按发起月份结算。
          </p>
          <p className="mt-2 text-sm text-subtext">
            “在途及待确认”是尚未结算的预占额度，包括执行中的请求，以及断流、超时后未取得用量回执的请求，并非已用量。请求先按模型上下文和输出上限预占，取得实际用量后退回差额；未确认的请求需核实后补账。余额不足预占时也会拒绝请求，可选择上限较小的模型或联系管理员。
          </p>
        </>
      )}
    </section>
  );
}

export function PersonalSettingsFrame({ children }: { children: ReactNode }) {
  return (
    <PlatformFrame title="个人设置">
      <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex max-w-2xl flex-col gap-5">
          <h1 className="m-0 text-2xl font-semibold">个人设置</h1>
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
