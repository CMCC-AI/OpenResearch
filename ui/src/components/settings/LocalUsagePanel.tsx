import { useQuery } from "@tanstack/react-query";
import { Cpu, HardDrive, RefreshCw } from "lucide-react";
import type { LocalMachine } from "../../api/compute";
import { getLocalUsageQuery } from "../../queries/settings";
import { m } from "../../paraglide/messages.js";
import { Button } from "../ui";
import { formatMemoryRatio, formatVramRatio, usagePercent, usageToneClass } from "./localUsageFormat";

function MeterBar({ percent, label }: { percent: number | null; label: string }) {
  const width = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  return (
    <div
      className="h-2 w-full overflow-hidden rounded-full bg-panel"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent === null ? undefined : Math.round(percent)}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-300 ${usageToneClass(percent)}`}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

/** Real-time CPU, RAM, and GPU resource utilization card for the local compute backend. */
export function LocalUsagePanel({ hardware }: { hardware: LocalMachine | null }) {
  const usageQuery = useQuery(getLocalUsageQuery(true));
  const usage = usageQuery.data ?? null;
  if (usageQuery.error && !usage) {
    return null;
  }
  const cpuPct = usage?.cpuPercent == null ? null : Math.round(Math.min(100, Math.max(0, usage.cpuPercent)) * 10) / 10;
  const memPct = usagePercent(usage?.memUsedBytes ?? null, usage?.memTotalBytes ?? null);

  return (
    <section
      aria-label={m.local_usage_title()}
      className="mb-8 rounded-lg border border-border bg-surface p-4"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Cpu size={15} className="shrink-0 text-primary" aria-hidden="true" />
          <h2 className="m-0 text-sm font-semibold text-text">{m.local_usage_title()}</h2>
          {hardware && (
            <span className="truncate text-xs text-muted">
              {hardware.chip ?? `${hardware.os}/${hardware.arch}`}
            </span>
          )}
        </div>
        <Button
          size="small"
          disabled={usageQuery.isFetching}
          onClick={() => void usageQuery.refetch()}
        >
          <RefreshCw
            size={12}
            className={usageQuery.isFetching ? "animate-[spin_0.9s_linear_infinite]" : ""}
            aria-hidden="true"
          />
          <span>{m.local_usage_refresh()}</span>
        </Button>
      </div>

      {usageQuery.error && !usage ? (
        <p role="alert" className="m-0 text-xs text-accent-red">
          {m.local_usage_load_failed({ error: usageQuery.error.message })}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-text">{m.local_usage_cpu_load()}</span>
              <span className="font-mono tabular-nums text-subtext">
                {cpuPct !== null ? `${cpuPct.toFixed(1)}%` : "—"}
                {usage?.loadAvg1m != null ? ` · load ${usage.loadAvg1m.toFixed(2)}` : ""}
                {usage?.cpuCount ? m.local_usage_cpu_cores({ count: usage.cpuCount }) : ""}
              </span>
            </div>
            <MeterBar percent={cpuPct} label={m.local_usage_cpu_aria()} />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="flex items-center gap-1 font-medium text-text">
                <HardDrive size={12} className="text-subtext" aria-hidden="true" />
                {m.local_usage_memory()}
              </span>
              <span className="font-mono tabular-nums text-subtext">
                {memPct !== null ? `${memPct.toFixed(1)}% · ` : ""}
                {formatMemoryRatio(usage?.memUsedBytes ?? null, usage?.memTotalBytes ?? null)}
              </span>
            </div>
            <MeterBar percent={memPct} label={m.local_usage_memory_aria()} />
          </div>

          {usage && usage.gpus.length > 0 && (
            <div className="flex flex-col gap-2.5 border-t border-t-border-variant pt-3 sm:col-span-2">
              {usage.gpus.map((gpu) => {
                const vramPct = usagePercent(gpu.memUsedMib, gpu.memTotalMib);
                const gpuPct = gpu.utilPercent === null ? null : Math.round(Math.min(100, Math.max(0, gpu.utilPercent)) * 10) / 10;
                return (
                  <div key={`${gpu.index}-${gpu.name}`} className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate font-medium text-text">
                        GPU {gpu.index} · {gpu.name}
                      </span>
                      <span className="font-mono tabular-nums text-subtext">
                        {gpuPct !== null
                          ? m.local_usage_gpu_compute({ percent: gpuPct.toFixed(0) })
                          : m.local_usage_gpu_compute_unknown()}
                        {m.local_usage_gpu_vram()}
                        {formatVramRatio(gpu.memUsedMib, gpu.memTotalMib)}
                        {gpu.tempC !== null ? ` · ${gpu.tempC}°C` : ""}
                      </span>
                    </div>
                    <MeterBar percent={vramPct ?? gpuPct} label={m.local_usage_gpu_aria({ index: gpu.index })} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
