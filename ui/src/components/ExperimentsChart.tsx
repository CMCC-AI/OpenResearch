import { ArrowDown, ArrowUp, TrendingUp } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { useEffect, useMemo, useState } from "react";
import type { Experiment, Run } from "../api";
import type { TabOpenIntent } from "../tabPreview";
import {
  buildExperimentChartSeries,
  discoverAvailableMetrics,
  inferMetricDirection,
  metricDisplayLabel,
  type ExperimentChartPoint,
  type MetricDirection,
} from "./experimentsChartData";
import { WorkspaceEmptyState } from "./WorkspaceEmptyState";

const SVG_WIDTH = 760;
const SVG_HEIGHT = 280;
const PAD = { top: 24, right: 28, bottom: 42, left: 60 };

function fmtVal(value: number): string {
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1000 || abs < 0.001) return value.toExponential(2);
  if (abs >= 10) return value.toFixed(2);
  return value.toFixed(4).replace(/\.?0+$/, "");
}

/** Responsive inline SVG hill-climbing progression chart with best-so-far frontier. */
export function ExperimentsChart({
  experiments,
  runs,
  onOpen,
}: {
  experiments: Experiment[];
  runs: Run[];
  onOpen: (experiment: Experiment, intent: TabOpenIntent) => void;
}) {
  const availableMetrics = useMemo(() => discoverAvailableMetrics(runs), [runs]);
  const [selectedMetric, setSelectedMetric] = useState<string>(() => availableMetrics[0]?.key ?? "");
  const [directionOverride, setDirectionOverride] = useState<Record<string, MetricDirection>>({});
  const [hovered, setHovered] = useState<ExperimentChartPoint | null>(null);

  useEffect(() => {
    if (availableMetrics.length === 0) return;
    if (!availableMetrics.some((item) => item.key === selectedMetric)) {
      setSelectedMetric(availableMetrics[0].key);
    }
  }, [availableMetrics, selectedMetric]);

  const activeMetric = selectedMetric || availableMetrics[0]?.key || "";
  const direction: MetricDirection = activeMetric
    ? directionOverride[activeMetric] ?? inferMetricDirection(activeMetric)
    : "maximize";

  const series = useMemo(
    () => buildExperimentChartSeries(experiments, runs, activeMetric, direction),
    [experiments, runs, activeMetric, direction],
  );

  const expById = useMemo(
    () => new Map(experiments.map((exp) => [exp.id, exp])),
    [experiments],
  );

  if (availableMetrics.length === 0 || series.points.length === 0) {
    return (
      <WorkspaceEmptyState
        icon={TrendingUp}
        title={m.exp_chart_empty_title()}
        description={m.exp_chart_empty_desc()}
      />
    );
  }

  const values = series.points.map((pt) => pt.value);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin || Math.abs(rawMax) * 0.1 || 1;
  const yMin = rawMin - span * 0.12;
  const yMax = rawMax + span * 0.12;
  const plotW = SVG_WIDTH - PAD.left - PAD.right;
  const plotH = SVG_HEIGHT - PAD.top - PAD.bottom;

  const xOf = (idx: number) =>
    series.points.length === 1
      ? PAD.left + plotW / 2
      : PAD.left + (idx / (series.points.length - 1)) * plotW;
  const yOf = (val: number) => PAD.top + (1 - (val - yMin) / (yMax - yMin)) * plotH;

  const rawLine = series.points
    .map((pt, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(pt.value).toFixed(1)}`)
    .join(" ");

  const frontierPath = series.points
    .map((pt, i) => {
      const x = xOf(i).toFixed(1);
      const y = yOf(pt.frontierValue).toFixed(1);
      if (i === 0) return `M${x},${y}`;
      const prevY = yOf(series.points[i - 1].frontierValue).toFixed(1);
      return `L${x},${prevY} L${x},${y}`;
    })
    .join(" ");

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + (yMax - yMin) * t);
  const deltaText = series.deltaFromBaseline === null
    ? "—"
    : `${series.deltaFromBaseline >= 0 ? "+" : ""}${fmtVal(series.deltaFromBaseline)}`;
  const activePoint = hovered ?? series.bestPoint;

  return (
    <div className="absolute inset-0 flex flex-col gap-4 overflow-auto bg-background p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-subtext">
            <span>{m.exp_chart_metric_label()}</span>
            <select
              aria-label={m.exp_chart_metric_aria()}
              value={activeMetric}
              onChange={(event) => setSelectedMetric(event.target.value)}
              className="h-7 rounded border border-border bg-panel px-2 text-xs text-text focus:border-primary focus:outline-none"
            >
              {availableMetrics.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label} ({item.count})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            aria-label={m.exp_chart_dir_aria()}
            onClick={() =>
              setDirectionOverride((prev) => ({
                ...prev,
                [activeMetric]: direction === "maximize" ? "minimize" : "maximize",
              }))
            }
            className="inline-flex h-7 items-center gap-1 rounded border border-border bg-panel px-2.5 text-xs text-text hover:bg-surface focus-visible:outline-2 focus-visible:outline-primary"
          >
            {direction === "maximize" ? (
              <>
                <ArrowUp size={12} className="text-accent-green" aria-hidden="true" />
                <span>{m.exp_chart_higher_better()}</span>
              </>
            ) : (
              <>
                <ArrowDown size={12} className="text-primary" aria-hidden="true" />
                <span>{m.exp_chart_lower_better()}</span>
              </>
            )}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <span className="text-subtext">
            {m.exp_chart_points()} <strong className="font-mono text-text">{series.points.length}</strong>
          </span>
          <span className="text-subtext">
            {m.exp_chart_best_prefix()}{" "}
            <strong className="font-mono text-primary">
              {series.bestPoint ? fmtVal(series.bestPoint.value) : "—"}
            </strong>
            {series.bestPoint ? ` (${series.bestPoint.slug})` : ""}
          </span>
          <span className="text-subtext">
            {m.exp_chart_delta()} <strong className="font-mono text-text">{deltaText}</strong>
          </span>
        </div>
      </div>

      <div className="rounded-lg border border-border bg-surface p-3">
        <svg
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          className="h-auto w-full max-w-full"
          role="img"
          aria-label={m.exp_chart_svg_aria({ metric: metricDisplayLabel(activeMetric) })}
        >
          {ticks.map((tick) => {
            const y = yOf(tick);
            return (
              <g key={tick}>
                <line
                  x1={PAD.left}
                  y1={y}
                  x2={SVG_WIDTH - PAD.right}
                  y2={y}
                  stroke="var(--border-variant)"
                  strokeDasharray="3 3"
                />
                <text
                  x={PAD.left - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="var(--muted)"
                  fontSize="11"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {fmtVal(tick)}
                </text>
              </g>
            );
          })}

          {series.points.length > 1 && (
            <>
              <path
                d={rawLine}
                fill="none"
                stroke="var(--subtext)"
                strokeOpacity="0.4"
                strokeWidth="1.5"
              />
              <path
                d={frontierPath}
                fill="none"
                stroke="var(--primary)"
                strokeWidth="2.2"
                strokeDasharray="6 3"
              />
            </>
          )}

          {series.points.map((pt, i) => {
            const cx = xOf(i);
            const cy = yOf(pt.value);
            const exp = expById.get(pt.experimentId);
            return (
              <g
                key={`${pt.runId}-${i}`}
                className="cursor-pointer"
                onMouseEnter={() => setHovered(pt)}
                onFocus={() => setHovered(pt)}
                onClick={() => {
                  if (exp) onOpen(exp, "preview");
                }}
              >
                <title>{`${pt.label} · ${fmtVal(pt.value)}${pt.isGlobalBest ? m.exp_chart_best_suffix() : ""}`}</title>
                <circle cx={cx} cy={cy} r={12} fill="transparent" />
                {pt.isGlobalBest && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={9}
                    fill="none"
                    stroke="var(--primary)"
                    strokeWidth="2"
                    strokeOpacity="0.45"
                  />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={pt.isBestSoFar ? 5 : 3.5}
                  fill={pt.isBestSoFar ? "var(--primary)" : "var(--background)"}
                  stroke={pt.isBestSoFar ? "var(--primary)" : "var(--subtext)"}
                  strokeWidth="1.75"
                />
                {(series.points.length <= 12 || i === 0 || i === series.points.length - 1 || pt.isGlobalBest) && (
                  <text
                    x={cx}
                    y={SVG_HEIGHT - 16}
                    textAnchor="middle"
                    fill="var(--muted)"
                    fontSize="10"
                  >
                    #{i + 1}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {activePoint && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-t-border-variant pt-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-mono text-muted">#{activePoint.index + 1}</span>
              <span className="truncate font-medium text-text">{activePoint.label}</span>
              {activePoint.isGlobalBest && (
                <span className="rounded bg-primary-subtle px-1.5 py-0.5 text-primary">{m.exp_chart_best_badge()}</span>
              )}
            </div>
            <span className="font-mono tabular-nums text-text">
              {metricDisplayLabel(activeMetric)} = {fmtVal(activePoint.value)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
