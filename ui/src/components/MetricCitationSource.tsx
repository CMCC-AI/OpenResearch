import { parseMetricCitation } from "../metricCitation";
import { m } from "../paraglide/messages.js";

export function MetricCitationSource({ citation }: { citation: unknown }) {
  const metric = parseMetricCitation(citation);
  if (!metric) return <p role="status" className="mt-2 text-xs text-accent-amber">{m.metric_cite_incomplete()}</p>;
  return <div aria-label={m.metric_cite_aria()} className="mt-2 min-w-0 rounded-lg border border-border p-3 text-xs">
    <p className="break-words font-medium">{metric.selection.name} · {metric.selection.split} · step {metric.selection.step}</p>
    <p className="break-words">{m.metric_cite_value({ value: String(metric.value), unit: metric.unit })}</p>
    <p className="mt-1 break-all text-subtext">{m.metric_cite_ids({ evidenceId: metric.selection.evidenceId, runId: metric.runId })}</p>
    <details className="mt-1 text-subtext"><summary className="cursor-pointer">{m.metric_cite_identity()}</summary>
      <p className="break-all">{m.metric_cite_snapshot_sha({ sha: metric.snapshotSha256 })}</p>
      <p className="break-all">{m.metric_cite_report_sha({ sha: metric.reportSha256 })}</p>
      <p className="break-all">{m.metric_cite_code({ commit: metric.commitSha, sha: metric.sourceSha256 })}</p>
      <p className="break-words">{m.metric_cite_time({ time: new Date(metric.measuredAt).toISOString(), producer: metric.producerVersion })}</p>
    </details>
    <p className="mt-2 break-words text-subtext">{m.metric_cite_disclaimer()}</p>
  </div>;
}
