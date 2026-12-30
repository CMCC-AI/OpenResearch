import { MetricCitationSource } from "./MetricCitationSource";
import { MaterialCitationSource } from "./MaterialCitationSource";
import { m } from "../paraglide/messages.js";
import { getReadOnlyApi } from "../readOnlyApi";
import type { ResearchStudy } from "../research";

/** Keep immutable statements visible while separating the current evidence set. */
export function ResearchEvidence({ study }: { study: ResearchStudy }) {
  if (!study.claims.length) return null;
  const changes = new Map((study.claimChanges ?? []).map(change => [change.claimId, change]));
  const activeIds = study.activeClaimIds ? new Set(study.activeClaimIds) : null;
  const current = study.claims.filter(claim => activeIds ? activeIds.has(claim.id) : !changes.has(claim.id));
  const history = study.claims.filter(claim => !current.includes(claim));
  const statement = (claim: ResearchStudy["claims"][number]) => <div key={claim.id} className="mt-2 min-w-0 border-t border-border py-2 text-sm">
    <p className="break-words">{claim.text}</p>
    <p className="break-words text-xs text-subtext">{claim.support === "experiment" ? m.rev_support_exp() : claim.support === "paper" ? m.rev_support_paper() : m.rev_support_spec()} · {claim.source} {claim.location}</p>
    <p className="break-all text-xs text-muted">{m.rev_claim_id({ id: claim.id })}</p>
    {claim.materialCitation && <MaterialCitationSource key={`${study.id}:${claim.id}:${claim.materialCitation.readEventId}:${getReadOnlyApi()?.id ?? "live"}`} citation={claim.materialCitation} />}
    {claim.metricCitation != null && <MetricCitationSource citation={claim.metricCitation} />}
    {claim.excerpt && <pre className="mt-1 whitespace-pre-wrap break-words text-xs">{claim.excerpt}</pre>}
  </div>;
  return <section aria-label={m.rev_aria()} className="space-y-2">
    {study.evidenceReviewRequired && <p role="status" className="rounded-lg border border-accent-amber bg-accent-amber-subtle p-3 text-sm text-accent-amber">{m.rev_stale_banner()}</p>}
    <details className="rounded-lg border border-border p-3">
      <summary className="cursor-pointer text-sm font-medium">{m.rev_current_claims({ count: current.length })}</summary>
      {current.length ? current.map(statement) : <p className="mt-2 text-sm text-subtext">{m.rev_no_current()}</p>}
    </details>
    {history.length > 0 && <details className="rounded-lg border border-border p-3">
      <summary className="cursor-pointer text-sm font-medium">{m.rev_history_claims({ count: history.length })}</summary>
      {history.map(claim => {
        const change = changes.get(claim.id);
        return <div key={claim.id}>
          {statement(claim)}
          <p className="break-words text-xs text-subtext">{change?.action === "replaced" ? m.rev_replaced() : m.rev_withdrawn()}{change && m.rev_change_reason({ rev: change.revision, reason: change.reason })}</p>
          {change && <p className="break-all text-xs text-muted">{m.rev_change_session({ session: change.actorSessionId, version: change.planVersion })}</p>}
          {change?.replacementId && <p className="break-all text-xs text-subtext">{m.rev_replacement_id({ id: change.replacementId })}</p>}
        </div>;
      })}
    </details>}
  </section>;
}
