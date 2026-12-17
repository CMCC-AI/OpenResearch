import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Download, RefreshCw } from "lucide-react";
import { getPlatformGateway } from "../api";
import { useRuntime } from "../RemoteRuntime";
import { useOptionalAuthSession } from "../product/AuthSession";
import { isCloudHostEnvironment } from "../product/CloudWorkspace";
import { getHarnessesQuery, getHarnessSetupCommandsQuery, refreshHarness } from "../queries/settings";
import { HarnessSetupDialog } from "./HarnessSetupDialog";
import { Button } from "./ui";

export function LocalEngineBanner({ className = "" }: { className?: string }) {
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const isCloud = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const isLocal = !isCloud && runtime.kind === "local";

  const { data: harnesses = [] } = useQuery({ ...getHarnessesQuery(), enabled: isLocal });
  const { data: setupCommands } = useQuery({ ...getHarnessSetupCommandsQuery(), enabled: isLocal });
  const { data: gw } = useQuery({
    queryKey: ["platform-gateway"],
    queryFn: ({ signal }) => getPlatformGateway(signal),
    enabled: isLocal,
    staleTime: 30_000,
  });

  const [setupOpen, setSetupOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);

  if (!isLocal) return null;
  const engine = harnesses.find((h) => h.id === "opencode");
  if (!engine || engine.catalogPending || (engine.installed && !engine.installBroken)) {
    return null;
  }

  const gatewayReady = Boolean(gw?.connected && gw.gatewayEnabled && gw.modelCount > 0);
  const message = engine.bundled
    ? engine.installBroken
      ? "内置本地 AI 引擎启动异常，请重新运行客户端安装包修复后点击「重新检测」。"
      : "内置本地 AI 引擎组件缺失（可能被安全软件拦截），请重新运行客户端安装包修复后点击「重新检测」。"
    : gatewayReady
      ? `云端模型网关已连通（${gw!.modelCount} 个模型可用），但本地 AI 执行引擎尚未就绪，暂无法展示模型或发起对话。`
      : engine.installBroken
        ? "检测到本地 AI 执行引擎异常，请一键修复后重新检测。"
        : "本地 AI 执行引擎尚未就绪，部署后即可自动加载模型并开始科研对话。";

  const handleRecheck = async () => {
    setRechecking(true);
    try {
      await refreshHarness("opencode");
    } catch {
      /* ignore */
    } finally {
      setRechecking(false);
    }
  };

  return (
    <>
      <div
        role="status"
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-accent-amber-border bg-accent-amber-subtle px-4 py-2 text-xs text-text ${className}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertTriangle size={14} className="shrink-0 text-accent-amber" aria-hidden="true" />
          <span className="leading-relaxed">{message}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!engine.bundled && (
            <Button
              size="small"
              variant="primary"
              disabled={!setupCommands?.opencode}
              onClick={() => setSetupOpen(true)}
            >
              <Download size={12} aria-hidden="true" />
              {engine.installBroken ? "修复引擎" : "一键部署引擎"}
            </Button>
          )}
          <Button size="small" disabled={rechecking} onClick={() => void handleRecheck()}>
            <RefreshCw size={12} className={rechecking ? "animate-spin" : ""} aria-hidden="true" />
            重新检测
          </Button>
        </div>
      </div>
      {!engine.bundled && setupOpen && setupCommands?.opencode && (
        <HarnessSetupDialog
          harness={{ ...engine, name: "本地 AI 引擎" }}
          commands={setupCommands.opencode}
          onReady={() => {
            void refreshHarness("opencode");
          }}
          onClose={() => setSetupOpen(false)}
        />
      )}
    </>
  );
}
