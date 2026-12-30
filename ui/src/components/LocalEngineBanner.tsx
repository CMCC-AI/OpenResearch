import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Download, RefreshCw } from "lucide-react";
import { getPlatformGateway } from "../api";
import { useRuntime } from "../RemoteRuntime";
import { m } from "../paraglide/messages.js";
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
      ? m.engine_banner_bundled_broken()
      : m.engine_banner_bundled_missing()
    : gatewayReady
      ? m.engine_banner_gateway_ready({ count: String(gw!.modelCount) })
      : engine.installBroken
        ? m.engine_banner_broken()
        : m.engine_banner_missing();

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
              {engine.installBroken ? m.engine_banner_repair() : m.engine_banner_setup()}
            </Button>
          )}
          <Button size="small" disabled={rechecking} onClick={() => void handleRecheck()}>
            <RefreshCw size={12} className={rechecking ? "animate-spin" : ""} aria-hidden="true" />
            {m.engine_banner_recheck()}
          </Button>
        </div>
      </div>
      {!engine.bundled && setupOpen && setupCommands?.opencode && (
        <HarnessSetupDialog
          harness={{ ...engine, name: m.engine_banner_name() }}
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
