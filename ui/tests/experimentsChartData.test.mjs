import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExperimentChartSeries,
  extractRunMetrics,
  inferMetricDirection,
  RUNTIME_METRIC_KEY,
} from "../src/components/experimentsChartData.ts";

test("extractRunMetrics parses markdown tables, key-value lines, percentages, and scientific notation", () => {
  const md = `
## Summary
| Metric | Value |
| --- | --- |
| Accuracy | 94.2% |
| val_loss | 0.312 |
| 2026-12-28 | 1 |
**F1 Score**: 0.883
mae = 1.25e-2
`;
  const metrics = extractRunMetrics(md);
  assert.equal(metrics.Accuracy, 94.2);
  assert.equal(metrics.val_loss, 0.312);
  assert.equal(metrics["F1 Score"], 0.883);
  assert.equal(metrics.mae, 0.0125);
  assert.equal(metrics["2026-12-28"], undefined);
});

test("inferMetricDirection handles maximize and minimize metrics", () => {
  assert.equal(inferMetricDirection("val_loss"), "minimize");
  assert.equal(inferMetricDirection("RMSE"), "minimize");
  assert.equal(inferMetricDirection(RUNTIME_METRIC_KEY), "minimize");
  assert.equal(inferMetricDirection("Accuracy"), "maximize");
  assert.equal(inferMetricDirection("F1"), "maximize");
});

test("buildExperimentChartSeries computes hill-climbing frontier for maximize and minimize", () => {
  const exps = [
    { id: "e1", slug: "baseline", title: "Baseline" },
    { id: "e2", slug: "tuned", title: "Tuned" },
    { id: "e3", slug: "reg", title: "Over-regularized" },
  ];
  const runs = [
    { id: "r1", experimentId: "e1", status: "done", createdAt: 1000, endedAt: 9_000, resultMarkdown: "f1: 0.72\nval_loss: 0.50" },
    { id: "r2", experimentId: "e2", status: "done", createdAt: 2000, endedAt: 10_000, resultMarkdown: "f1: 0.85\nval_loss: 0.32" },
    { id: "r3", experimentId: "e3", status: "done", createdAt: 3000, endedAt: 15_000, resultMarkdown: "f1: 0.80\nval_loss: 0.41" },
  ];

  const maxSeries = buildExperimentChartSeries(exps, runs, "f1", "maximize");
  assert.deepEqual(maxSeries.points.map((p) => p.frontierValue), [0.72, 0.85, 0.85]);
  assert.equal(maxSeries.bestPoint?.experimentId, "e2");
  assert.equal(maxSeries.deltaFromBaseline, 0.13);

  const minSeries = buildExperimentChartSeries(exps, runs, "val_loss", "minimize");
  assert.deepEqual(minSeries.points.map((p) => p.frontierValue), [0.5, 0.32, 0.32]);
  assert.equal(minSeries.bestPoint?.experimentId, "e2");
  assert.equal(minSeries.deltaFromBaseline, -0.18);

  const rtSeries = buildExperimentChartSeries(exps, runs, RUNTIME_METRIC_KEY, "minimize");
  assert.equal(rtSeries.bestPoint?.value, 8);
});
