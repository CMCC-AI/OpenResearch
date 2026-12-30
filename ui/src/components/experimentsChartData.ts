import type { Experiment, Run } from "../api";
import { m } from "../paraglide/messages.js";

export type MetricDirection = "maximize" | "minimize";

export const RUNTIME_METRIC_KEY = "__runtime_sec__";

const MINIMIZE_PATTERN = /loss|err|error|mse|rmse|mae|mape|ppl|perplexity|latency|time|runtime|cost|wer|cer|brier/i;
const DATE_LIKE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NUMERIC_KEY_PATTERN = /^\d+(?:\.\d+)?$/;

function cleanKey(raw: string): string {
  return raw
    .replace(/[*`~_]+/g, (m) => (m === "_" ? "_" : ""))
    .replace(/^\s*[-*•]\s+/, "")
    .trim()
    .replace(/\s+/g, " ");
}

function parseNumericValue(raw: string): number | null {
  const trimmed = raw
    .replace(/[*`]+/g, "")
    .trim()
    .replace(/,/g, "");
  if (!trimmed) return null;
  const isPercent = trimmed.endsWith("%");
  const numText = isPercent ? trimmed.slice(0, -1).trim() : trimmed;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(numText)) return null;
  const value = Number(numText);
  return Number.isFinite(value) ? value : null;
}

function isValidMetricKey(key: string): boolean {
  if (key.length < 2 || key.length > 48) return false;
  if (NUMERIC_KEY_PATTERN.test(key) || DATE_LIKE_PATTERN.test(key)) return false;
  if (/^https?:\/\//i.test(key) || /^[0-9a-f]{7,40}$/i.test(key)) return false;
  if (!/[a-zA-Z\u4e00-\u9fa5]/.test(key)) return false;
  return true;
}

/**
 * Deterministically extract structured numeric metrics from a run's `resultMarkdown`.
 * Supports 2-column Markdown KPI tables (`| metric | 0.942 |`) and key-value lines
 * (`val_loss: 0.412`, `**F1 Score**: 0.883`, `accuracy = 94.2%`).
 */
export function extractRunMetrics(markdown: string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!markdown) return out;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 2-column Markdown table row
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line.slice(1, -1).split("|").map((c) => c.trim());
      if (cells.length >= 2 && !cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        const key = cleanKey(cells[0]);
        const value = parseNumericValue(cells[1]);
        if (isValidMetricKey(key) && value !== null && !(key in out)) {
          out[key] = value;
        }
      }
      continue;
    }

    // Key-value line (`metric: 0.123` or `metric = 94.2%`)
    const kv = /^([^:=]{2,48}?)\s*[:=]\s*([+-]?(?:\d[\d,]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?%?)(?:\s.*)?$/.exec(line);
    if (kv) {
      const key = cleanKey(kv[1]);
      const value = parseNumericValue(kv[2]);
      if (isValidMetricKey(key) && value !== null && !(key in out)) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function inferMetricDirection(metricName: string): MetricDirection {
  if (metricName === RUNTIME_METRIC_KEY) return "minimize";
  return MINIMIZE_PATTERN.test(metricName) ? "minimize" : "maximize";
}

export function metricDisplayLabel(metricKey: string): string {
  return metricKey === RUNTIME_METRIC_KEY ? m.exp_chart_runtime_label() : metricKey;
}

export interface ExperimentChartOption {
  key: string;
  label: string;
  count: number;
}

export interface ExperimentChartPoint {
  index: number;
  experimentId: string;
  slug: string;
  label: string;
  runId: string;
  status: string;
  timestamp: number;
  value: number;
  frontierValue: number;
  isBestSoFar: boolean;
  isGlobalBest: boolean;
}

export interface ExperimentChartSeries {
  metrics: ExperimentChartOption[];
  points: ExperimentChartPoint[];
  baselineValue: number | null;
  bestPoint: ExperimentChartPoint | null;
  deltaFromBaseline: number | null;
}

function isBetter(candidate: number, current: number, direction: MetricDirection): boolean {
  return direction === "minimize" ? candidate < current : candidate > current;
}

export function discoverAvailableMetrics(runs: readonly Run[]): ExperimentChartOption[] {
  const counts = new Map<string, number>();
  let runtimeCount = 0;
  for (const run of runs) {
    const parsed = extractRunMetrics(run.resultMarkdown);
    for (const key of Object.keys(parsed)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (run.endedAt != null && run.endedAt >= run.createdAt) {
      runtimeCount += 1;
    }
  }
  const options: ExperimentChartOption[] = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => ({ key, label: key, count }));
  if (runtimeCount > 0) {
    options.push({
      key: RUNTIME_METRIC_KEY,
      label: metricDisplayLabel(RUNTIME_METRIC_KEY),
      count: runtimeCount,
    });
  }
  return options;
}

export function buildExperimentChartSeries(
  experiments: readonly Experiment[],
  runs: readonly Run[],
  metricKey: string,
  direction: MetricDirection,
): ExperimentChartSeries {
  const expById = new Map(experiments.map((exp) => [exp.id, exp]));
  const metrics = discoverAvailableMetrics(runs);
  const rawPoints: Omit<ExperimentChartPoint, "index" | "frontierValue" | "isBestSoFar" | "isGlobalBest">[] = [];

  for (const run of runs) {
    const exp = expById.get(run.experimentId);
    if (!exp) continue;
    let value: number | undefined;
    if (metricKey === RUNTIME_METRIC_KEY) {
      if (run.endedAt != null && run.endedAt >= run.createdAt) {
        value = Math.round(((run.endedAt - run.createdAt) / 1000) * 100) / 100;
      }
    } else {
      const parsed = extractRunMetrics(run.resultMarkdown);
      value = parsed[metricKey];
    }
    if (value === undefined || !Number.isFinite(value)) continue;
    rawPoints.push({
      experimentId: exp.id,
      slug: exp.slug,
      label: exp.title || exp.slug,
      runId: run.id,
      status: run.status,
      timestamp: run.endedAt ?? run.createdAt,
      value,
    });
  }

  rawPoints.sort((a, b) => a.timestamp - b.timestamp || a.runId.localeCompare(b.runId));

  let bestSoFar = Number.NaN;
  let globalBestIdx = -1;
  const points: ExperimentChartPoint[] = rawPoints.map((pt, index) => {
    const improves = index === 0 || isBetter(pt.value, bestSoFar, direction);
    if (improves) {
      bestSoFar = pt.value;
      globalBestIdx = index;
    }
    return {
      ...pt,
      index,
      frontierValue: bestSoFar,
      isBestSoFar: improves,
      isGlobalBest: false,
    };
  });

  if (globalBestIdx >= 0) {
    points[globalBestIdx].isGlobalBest = true;
  }
  const baselineValue = points.length > 0 ? points[0].value : null;
  const bestPoint = globalBestIdx >= 0 ? points[globalBestIdx] : null;
  const deltaFromBaseline =
    baselineValue !== null && bestPoint !== null
      ? Math.round((bestPoint.value - baselineValue) * 10000) / 10000
      : null;

  return { metrics, points, baselineValue, bestPoint, deltaFromBaseline };
}
