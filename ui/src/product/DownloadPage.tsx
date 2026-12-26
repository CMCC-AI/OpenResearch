import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  HardDrive,
  Laptop,
  Monitor,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import brand from "../assets/workbench/brand.svg";
import { Badge, Button, Spinner } from "../components/ui";
import { useOptionalAuthSession } from "./AuthSession";
import {
  ALL_PLATFORM_SLOTS,
  detectClientPlatform,
  detectClientPlatformSync,
  fetchClientReleaseHistory,
  fetchLatestClientRelease,
  formatFileSize,
  pickRecommendedArtifact,
  resolveReleaseAssetUrl,
  type ClientPlatformArtifact,
  type DetectedClientPlatform,
} from "./clientReleases";

type GuideTab = "macos" | "windows" | "linux";

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function CopyShaButton({ sha256 }: { sha256: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sha256);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on insecure origins.
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="inline-flex items-center gap-1 rounded border border-border-variant bg-background px-2 py-0.5 font-mono text-xs text-subtext transition-colors hover:bg-surface hover:text-text"
      title={`复制 SHA-256：${sha256}`}
    >
      {copied ? <Check size={11} className="text-accent-green" /> : <Copy size={11} />}
      <span>{copied ? "已复制" : `${sha256.slice(0, 10)}…`}</span>
    </button>
  );
}

export function DownloadPage() {
  const auth = useOptionalAuthSession();
  const accountUrl = auth?.accountUrl || (typeof location !== "undefined" ? location.origin : "");
  const [detected, setDetected] = useState<DetectedClientPlatform>(() => detectClientPlatformSync());
  const [guideTab, setGuideTab] = useState<GuideTab>(() => {
    const sync = detectClientPlatformSync();
    return sync.os === "windows" ? "windows" : sync.os === "linux" ? "linux" : "macos";
  });

  useEffect(() => {
    document.title = "下载桌面客户端 · MobileSci";
    let active = true;
    void detectClientPlatform().then((info) => {
      if (!active) return;
      setDetected(info);
      if (info.os === "macos" || info.os === "windows" || info.os === "linux") {
        setGuideTab(info.os);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const releaseQuery = useQuery({
    queryKey: ["client-release-latest", accountUrl],
    queryFn: ({ signal }) => fetchLatestClientRelease(accountUrl, signal),
    staleTime: 60_000,
    retry: 1,
  });

  const historyQuery = useQuery({
    queryKey: ["client-release-history", accountUrl],
    queryFn: ({ signal }) => fetchClientReleaseHistory(accountUrl, signal),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const data = releaseQuery.data;
  const manifest = data?.manifest ?? null;
  const baseUrl = data?.downloadBaseUrl || accountUrl;
  const recommended = pickRecommendedArtifact(manifest, detected);
  const channel = data?.channel ?? manifest?.channel ?? "production";
  const isStaging = channel === "staging";
  const isDev = channel === "development";

  const platformCards = ALL_PLATFORM_SLOTS.map((slot) => {
    const artifact: ClientPlatformArtifact | null = manifest?.platforms[slot.key] ?? null;
    const isRecommended = recommended?.key === slot.key;
    return { ...slot, artifact, isRecommended };
  });

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-canvas text-text">
      <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center justify-between gap-4 border-b border-border-variant bg-background/95 px-6 backdrop-blur">
        <div className="flex min-w-0 items-center gap-3">
          <Link to="/" className="inline-flex items-center gap-2.5 text-text no-underline">
            <img src={brand} width={30} height={30} alt="" className="shrink-0" />
            <span className="text-base font-semibold">MobileSci</span>
          </Link>
          {isStaging && <Badge variant="warning">预发测试通道</Badge>}
          {isDev && <Badge variant="default">本地开发通道</Badge>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Link
            to="/"
            className="inline-flex h-8 items-center rounded-lg px-3 text-sm text-subtext no-underline transition-colors hover:bg-surface hover:text-text max-sm:hidden"
          >
            产品首页
          </Link>
          {auth?.user ? (
            <Link
              to="/projects"
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-primary px-3.5 text-sm font-medium text-background no-underline transition-colors hover:bg-primary-hover"
            >
              <span>进入工作台</span>
              <ArrowRight size={14} />
            </Link>
          ) : (
            <Button size="small" variant="primary" onClick={() => auth?.login()}>
              登录网页版
            </Button>
          )}
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl space-y-10 px-6 py-10">
        {isStaging && (
          <div
            role="note"
            className="rounded-xl border border-accent-amber-border bg-accent-amber-subtle px-4 py-3 text-sm text-text"
          >
            当前下载源指向<strong>预发与内测环境</strong>，下载的客户端将默认连接预发账号与测试额度，请勿分发给正式生产用户。
          </div>
        )}

        {/* Hero 推荐下载区 */}
        <section className="rounded-2xl border border-border bg-background p-8 shadow-xs max-sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-6">
            <div className="min-w-0 flex-1 space-y-3">
              <div className="inline-flex items-center gap-2 rounded-full bg-primary-subtle px-3 py-1 text-xs font-medium text-primary">
                <Laptop size={13} />
                <span>MobileSci 桌面客户端</span>
              </div>
              <h1 className="m-0 text-2xl font-semibold tracking-tight text-text sm:text-3xl">
                下载 MobileSci 桌面版
              </h1>
              <p className="m-0 max-w-2xl text-sm leading-relaxed text-subtext">
                与网页版共用同一账号、模型网关与月度 Token 额度，直接操作本机项目文件夹与几十 GB 原始实验数据，无需配置 Docker。
              </p>

              {releaseQuery.isPending ? (
                <div className="flex items-center gap-2 pt-2 text-sm text-subtext">
                  <Spinner /> <span>正在查询当前环境最新版本…</span>
                </div>
              ) : releaseQuery.isError ? (
                <div className="flex flex-wrap items-center gap-3 pt-2 text-sm text-accent-red">
                  <span>{releaseQuery.error instanceof Error ? releaseQuery.error.message : "读取版本信息失败"}</span>
                  <Button size="small" onClick={() => void releaseQuery.refetch()}>
                    重试
                  </Button>
                </div>
              ) : !data?.available || !manifest ? (
                <div className="rounded-xl border border-border-variant bg-surface px-4 py-3 text-sm text-subtext">
                  当前环境暂未发布桌面客户端安装包。管理员完成构建并发布后，此页面将自动展示 macOS、Windows 与 Linux 下载入口。
                </div>
              ) : recommended ? (
                <div className="flex flex-wrap items-center gap-3 pt-2">
                  <a
                    href={resolveReleaseAssetUrl(baseUrl, recommended.artifact.url)}
                    className="inline-flex h-11 items-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-background no-underline transition-colors hover:bg-primary-hover"
                  >
                    <Download size={16} />
                    <span>下载 {recommended.artifact.label}</span>
                  </a>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-subtext">
                    <span className="font-mono font-medium text-text">v{manifest.version}</span>
                    <span>·</span>
                    <span>{formatFileSize(recommended.artifact.size)}</span>
                    <span>·</span>
                    <span>发布于 {formatDate(manifest.publishedAt)}</span>
                  </div>
                </div>
              ) : null}

              {manifest && recommended && (
                <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted">
                  <span>SHA-256 校验：</span>
                  <CopyShaButton sha256={recommended.artifact.sha256} />
                  {data?.signature && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
                      <ShieldCheck size={12} />
                      <span>Ed25519 已签名清单</span>
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* 全平台下载卡片 */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-lg font-semibold text-text">全部平台安装包</h2>
            <span className="text-xs text-subtext">
              支持断点续传 · 内置 OpenCode 与科研工具链
            </span>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {platformCards.map(({ key, os, label, subtitle, artifact, isRecommended }) => {
              const Icon = os === "linux" ? Terminal : os === "windows" ? Monitor : Laptop;
              return (
                <div
                  key={key}
                  className={`flex flex-col justify-between gap-4 rounded-xl border bg-background p-5 ${
                    isRecommended ? "border-primary" : "border-border"
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Icon size={17} className="text-primary" />
                        <strong className="text-sm font-semibold text-text">{label}</strong>
                      </div>
                      {isRecommended && <Badge variant="default">推荐当前设备</Badge>}
                    </div>
                    <p className="m-0 text-xs text-subtext">{subtitle}</p>
                    {artifact && (
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted">
                        <span className="font-mono">{formatFileSize(artifact.size)}</span>
                        <span>·</span>
                        <CopyShaButton sha256={artifact.sha256} />
                      </div>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    {artifact ? (
                      <a
                        href={resolveReleaseAssetUrl(baseUrl, artifact.url)}
                        className={`inline-flex h-9 items-center gap-1.5 rounded-lg px-4 text-xs font-medium no-underline transition-colors ${
                          isRecommended
                            ? "bg-primary text-background hover:bg-primary-hover"
                            : "border border-border bg-background text-text hover:bg-surface"
                        }`}
                      >
                        <Download size={13} />
                        <span>下载 {artifact.filename}</span>
                      </a>
                    ) : (
                      <Button size="small" disabled>
                        暂未发布
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* 更新日志 */}
        {manifest?.releaseNotes && (
          <section className="rounded-xl border border-border bg-background p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="m-0 text-lg font-semibold text-text">
                v{manifest.version} 更新内容
              </h2>
              {manifest.releaseNotes.changelogUrl && (
                <a
                  href={resolveReleaseAssetUrl(baseUrl, manifest.releaseNotes.changelogUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-primary no-underline hover:underline"
                >
                  <span>查看完整更新日志</span>
                  <ExternalLink size={12} />
                </a>
              )}
            </div>
            <p className="m-0 mt-2 text-sm text-subtext">{manifest.releaseNotes.summary}</p>
            {manifest.releaseNotes.highlights.length > 0 && (
              <ul className="mt-3 mb-0 space-y-1.5 ps-5 text-sm text-text">
                {manifest.releaseNotes.highlights.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* 首次安装指引（针对未商业签名过渡期） */}
        <section className="rounded-xl border border-border bg-background p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="m-0 text-lg font-semibold text-text">安装与首次打开指引</h2>
              <p className="m-0 mt-1 text-xs text-subtext">
                当前为过渡期内部发行包（已完成 Ed25519 清单签名与 SHA-256 校验），首次打开如遇系统提示可按以下步骤放行。
              </p>
            </div>
            <div className="inline-flex gap-0.5 rounded-lg border border-border-variant bg-surface p-0.5">
              {(
                [
                  ["macos", "macOS"],
                  ["windows", "Windows"],
                  ["linux", "Linux"],
                ] as [GuideTab, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setGuideTab(id)}
                  className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${
                    guideTab === id
                      ? "bg-background text-primary shadow-xs"
                      : "text-subtext hover:text-text"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {guideTab === "macos" && (
            <ol className="m-0 space-y-2 ps-5 text-sm leading-relaxed text-subtext">
              <li>双击下载的 <code className="font-mono text-text">.dmg</code> 镜像，将 <strong className="text-text">MobileSci.app</strong> 拖入 <code className="font-mono text-text">Applications</code> 文件夹。</li>
              <li>首次打开若提示“无法验证开发者”，请在应用程序中<strong className="text-text">右键点击 MobileSci → 打开</strong>，或前往「系统设置 → 隐私与安全性」点击「仍要打开」。</li>
              <li>也可以在终端执行：<code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text">xattr -dr com.apple.quarantine /Applications/MobileSci.app</code></li>
            </ol>
          )}
          {guideTab === "windows" && (
            <ol className="m-0 space-y-2 ps-5 text-sm leading-relaxed text-subtext">
              <li>双击运行 <code className="font-mono text-text">MobileSci-Setup.exe</code>，默认安装到当前用户目录，无需管理员权限。</li>
              <li>若出现 Windows SmartScreen 蓝色提示，请点击<strong className="text-text">「更多信息」→「仍要运行」</strong>。</li>
              <li>若系统缺少 Microsoft Edge WebView2 运行时，安装器会自动引导完成安装。</li>
            </ol>
          )}
          {guideTab === "linux" && (
            <ol className="m-0 space-y-2 ps-5 text-sm leading-relaxed text-subtext">
              <li>赋予可执行权限并运行：<code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text">chmod +x MobileSci-*.AppImage && ./MobileSci-*.AppImage</code></li>
              <li>若运行环境无 FUSE，请使用：<code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text">APPIMAGE_EXTRACT_AND_RUN=1 ./MobileSci-*.AppImage</code></li>
              <li>建议将 AppImage 放置在可写目录（如 <code className="font-mono text-text">~/Applications</code>），以便后续支持原地原子更新。</li>
            </ol>
          )}
        </section>

        {/* 网页版 vs 桌面客户端 */}
        <section className="overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex items-center gap-2 border-b border-border-variant px-6 py-4">
            <HardDrive size={16} className="text-primary" />
            <h2 className="m-0 text-base font-semibold text-text">网页版 vs 桌面客户端</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-start text-sm">
              <thead className="bg-surface text-xs text-subtext">
                <tr>
                  <th className="px-6 py-3 text-start font-medium">能力维度</th>
                  <th className="px-6 py-3 text-start font-medium">网页版（云端托管）</th>
                  <th className="px-6 py-3 text-start font-medium">桌面客户端（本地工作区）</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-variant text-subtext">
                <tr>
                  <td className="px-6 py-3 font-medium text-text">账号与 Token 额度</td>
                  <td className="px-6 py-3">统一账号登录、共用月度额度</td>
                  <td className="px-6 py-3">浏览器一键 PKCE 授权、共用同一额度</td>
                </tr>
                <tr>
                  <td className="px-6 py-3 font-medium text-text">数据存放与体量</td>
                  <td className="px-6 py-3">服务端隔离卷，适合轻量/中等数据</td>
                  <td className="px-6 py-3">直读本机文件夹，支持几十 GB 原始质谱数据零上传</td>
                </tr>
                <tr>
                  <td className="px-6 py-3 font-medium text-text">本地专业软件协同</td>
                  <td className="px-6 py-3">可通过在线心跳查看本地节点状态</td>
                  <td className="px-6 py-3">直接调用 ProteoWizard / MS-DIAL / Python 等本机软件</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* 历史版本 */}
        {historyQuery.data && historyQuery.data.length > 1 && (
          <section className="rounded-xl border border-border bg-background p-6">
            <h2 className="m-0 mb-3 text-base font-semibold text-text">最近历史版本</h2>
            <div className="divide-y divide-border-variant">
              {historyQuery.data.map((item) => (
                <div key={item.tag} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-medium text-text">v{item.version}</span>
                    {manifest?.tag === item.tag && <Badge variant="success">当前最新</Badge>}
                    <span className="text-xs text-muted">{formatDate(item.publishedAt)}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {Object.values(item.platforms).map((artifact) => (
                      <a
                        key={artifact.filename}
                        href={resolveReleaseAssetUrl(baseUrl, artifact.url)}
                        className="rounded border border-border-variant px-2 py-0.5 text-xs text-subtext no-underline hover:bg-surface hover:text-text"
                      >
                        {artifact.os === "macos" ? "macOS" : artifact.os === "windows" ? "Windows" : "Linux"}
                      </a>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
