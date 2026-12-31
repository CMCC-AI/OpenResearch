"""Outer-loop Distiller (Proposer) and context-isolated Skeptic (Red-Teamer) agents."""
import copy
import hashlib
import json
import pathlib

from .dag import make_task
from .multi_agent import strict_json
from .rsi_knowledge import task_features, validate_predicates
from .rsi_store import validate_card_schema
from .topology import KINDS


def _compact_active_cards(active_cards):
    return [
        {
            'id': c.get('id'),
            'category': c.get('category'),
            'operations': c.get('operations', []),
            'roles': c.get('roles', []),
            'task_predicates': c.get('task_predicates', {}),
            'mechanism': c.get('mechanism', ''),
        }
        for c in (active_cards or [])
    ]


def _sanitize_adversarial_cases(raw_cases, fallback_op='allgather'):
    """Convert adversarial case specs into validated executable tasks."""
    valid_tasks = []
    for idx, spec in enumerate(raw_cases or []):
        if not isinstance(spec, dict):
            continue
        op = spec.get('op', fallback_op)
        if op not in ('allgather', 'allreduce'):
            continue
        topo = spec.get('topology', 'leaf_spine')
        if topo not in KINDS:
            topo = 'leaf_spine'
        n = int(spec.get('n', 8))
        if n not in (4, 8, 16):
            n = 8
        size = max(4096, int(spec.get('bytes', 65536)))
        pieces = int(spec.get('pieces', 1))
        if pieces < 1 or pieces > 4:
            pieces = 1
        scenario = spec.get('scenario')
        if scenario not in (None, 'base', 'degraded', 'failed', 'recovered'):
            scenario = None
        try:
            task = make_task(op, n, size, topo, pieces, scenario_name=scenario)
            valid_tasks.append({
                'case_id': f'skeptic-adv-{idx + 1}',
                'task': task,
                'rationale': str(spec.get('rationale', 'adversarial boundary probe'))[:300],
            })
        except Exception:
            continue
    return valid_tasks


class OfflineDistillerProvider:
    """Deterministic offline Distiller for zero-cost unit tests and smoke runs."""

    def call(self, _system_prompt, payload):
        phase = payload.get('phase')
        if phase == 'refine_boundary':
            card = payload['card']
            ce = payload.get('counterexample') or {}
            ce_feats = ce.get('task_features') or {}
            new_pred = copy.deepcopy(card.get('task_predicates', {}))
            rationale = 'Narrowed task_predicates to exclude failing Hard Negative regime.'
            # Narrow using dimensionless feature that distinguishes the counterexample.
            if ce_feats.get('size_regime') and 'size_regime' not in new_pred:
                new_pred['size_regime'] = {'$not_in': [ce_feats['size_regime']]}
                rationale = f"Excluded failing size_regime={ce_feats['size_regime']}."
            elif ce_feats.get('heterogeneous_links') is False and 'heterogeneous_links' not in new_pred:
                new_pred['heterogeneous_links'] = True
                rationale = 'Restricted to heterogeneous_links=True after homogeneous counterexample.'
            elif ce_feats.get('bandwidth_ratio') is not None:
                ratio = float(ce_feats['bandwidth_ratio'])
                new_pred['bandwidth_ratio'] = {'$gte': round(ratio + 0.5, 2)}
                rationale = f'Raised bandwidth_ratio threshold above counterexample ({ratio}).'
            else:
                new_pred['has_group_boundary'] = True
                rationale = 'Restricted to multi-group topologies with group boundary.'
            return json.dumps({
                'card_id': card['id'],
                'new_predicates': new_pred,
                'rationale': rationale,
                'updated_misuse': list(card.get('misuse', [])) + [f'Boundary refined: {rationale}'],
            }, ensure_ascii=False)

        # phase == 'distill'
        trajectories = payload.get('trajectories', [])
        existing_ids = {c['id'] for c in payload.get('active_cards', [])} | set(payload.get('existing_ids', []))
        max_cards = int(payload.get('max_cards', 2))
        proposals = []

        # 1. Extract a strategy card from winning / heterogeneous trajectories
        ops = sorted({t.get('task', {}).get('op', 'allgather') for t in trajectories if isinstance(t, dict)}) or ['allgather']
        has_het = any(t.get('task_features', {}).get('heterogeneous_links') for t in trajectories if isinstance(t, dict))
        has_rejected = any(t.get('rejected_count', 0) > 0 for t in trajectories if isinstance(t, dict))

        slug_seed = hashlib.sha256(json.dumps(trajectories, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:8]
        strat_id = f'rsi-strat-{slug_seed}'
        if strat_id not in existing_ids and len(proposals) < max_cards:
            pred = {'heterogeneous_links': True, 'bandwidth_ratio': {'$gte': 1.5}} if has_het else {'size_regime': {'$in': ['balanced', 'bandwidth_dominated']}}
            proposals.append({
                'id': strat_id,
                'category': 'experimental_experience',
                'operations': ops,
                'roles': ['planner', 'auditor'],
                'dimensions': ['heterogeneity', 'message_size'] if has_het else ['message_size', 'dependency'],
                'task_predicates': pred,
                'mechanism': '在异构或带宽主导区间优先采用分层/流水化调度，避免慢链路全局同步阻塞。',
                'conditions': ['仅在满足无量纲物理谓词时激活', '需经 Gatekeeper A/B 实测验证'],
                'tradeoffs': ['小消息延迟主导区间可能引入额外阶段启动开销'],
                'misuse': ['不要在极小消息延迟主导场景盲目增加串行阶段'],
            })

        # 2. Extract a DSL repair card if rejected attempts were observed
        dsl_id = f'rsi-dsl-{slug_seed}'
        if has_rejected and dsl_id not in existing_ids and len(proposals) < max_cards:
            proposals.append({
                'id': dsl_id,
                'category': 'dsl_repair',
                'operations': ops,
                'roles': ['generator'],
                'dimensions': ['execution_constraints', 'dependency'],
                'task_predicates': {'has_qp_cap': False},
                'mechanism': '生成 DSL 时严格校验每个 rank 的 chunk 守恒与同阶段无链路双向竞争。',
                'conditions': ['面向 Generator 首轮生成与失败修复'],
                'tradeoffs': ['可能略微限制激进并发度以换取首轮合法率'],
                'misuse': ['不能替代 audit_plan 确定性校验'],
                'dsl_template': '确保每个 stage 内同一 directed link 最多承载一个活跃 chunk，且 reduce-scatter/allgather 阶段依赖有序闭合。',
            })

        return json.dumps({'proposals': proposals}, ensure_ascii=False)


class OfflineSkepticProvider:
    """Deterministic offline context-isolated Skeptic for testing and smoke runs."""

    def call(self, _system_prompt, payload):
        card = payload['candidate_card']
        active = payload.get('active_cards', [])
        pred = card.get('task_predicates', {})
        op = (card.get('operations') or ['allgather'])[0]
        warnings = []
        conflicts = []
        if not pred:
            warnings.append('Empty task_predicates: high risk of over-generalization across regimes.')
        for ac in active:
            if set(ac.get('operations', [])) & set(card.get('operations', [])) and ac.get('task_predicates') == pred:
                conflicts.append(ac['id'])
        # Design 2 boundary adversarial cases (latency-dominated small msg + degraded heterogeneity)
        adv_cases = [
            {
                'op': op, 'n': 4, 'bytes': 4096, 'topology': 'leaf_spine',
                'pieces': 1, 'scenario': 'base',
                'rationale': 'Small latency-dominated message boundary where extra stages often regress.',
            },
            {
                'op': op, 'n': 8, 'bytes': 65536, 'topology': 'leaf_spine',
                'pieces': 2, 'scenario': 'degraded',
                'rationale': 'Degraded heterogeneous link boundary to test robustness under stragglers.',
            },
        ]
        risk = 'high' if not pred else ('medium' if conflicts else 'low')
        return json.dumps({
            'static_warnings': warnings,
            'conflict_card_ids': conflicts,
            'memorization_risk': risk,
            'adversarial_cases': adv_cases,
        }, ensure_ascii=False)


def _invoke_provider(provider, system_prompt, payload):
    """Support Offline* providers (.call), RoleChatProvider (.propose), and legacy (.complete)."""
    if hasattr(provider, 'call'):
        return provider.call(system_prompt, payload)
    user_msg = json.dumps(payload, ensure_ascii=False)
    if hasattr(provider, 'propose'):
        messages = [
            {'role': 'system', 'content': system_prompt},
            {'role': 'user', 'content': user_msg},
        ]
        out = provider.propose(messages)
        return out[0] if isinstance(out, tuple) else out
    if hasattr(provider, 'complete'):
        out = provider.complete(system_prompt, user_msg)
        return out[0] if isinstance(out, tuple) else out
    raise TypeError(f'Unsupported provider adapter: {type(provider).__name__}')


class DistillerAgent:
    """Outer-loop proposer that distills candidate cards and refines predicates on Hard Negatives."""

    def __init__(self, root, provider=None, offline=False):
        self.root = pathlib.Path(root)
        self.prompt = (self.root / 'agent_roles' / 'distiller.md').read_text(encoding='utf-8')
        self.provider = OfflineDistillerProvider() if (offline or provider is None) else provider

    def distill(self, trajectories, active_cards=(), existing_ids=(), max_cards=2):
        payload = {
            'phase': 'distill',
            'max_cards': int(max_cards),
            'trajectories': trajectories,
            'active_cards': _compact_active_cards(active_cards),
            'existing_ids': sorted(set(existing_ids)),
        }
        parsed = None
        last_err = None
        for _attempt in range(2):
            raw = _invoke_provider(self.provider, self.prompt, payload)
            text = (raw or '').strip()
            if text.startswith('```'):
                text = text.strip('`')
                if text.startswith('json'):
                    text = text[4:].strip()
            try:
                parsed = strict_json(text)
                break
            except ValueError as exc:
                last_err = exc
        if parsed is None:
            raise last_err
        valid_cards = []
        rejected_drafts = []
        for draft in (parsed.get('proposals') or [])[:max_cards]:
            errs = validate_card_schema(draft, enforce_inductive_bias=True)
            if errs:
                rejected_drafts.append({'draft': draft, 'errors': errs})
            else:
                draft = copy.deepcopy(draft)
                draft['knowledge_status'] = 'candidate'
                valid_cards.append(draft)
        return {'proposals': valid_cards, 'rejected_drafts': rejected_drafts, 'raw': parsed}

    def refine_boundary(self, card, counterexample, active_cards=()):
        payload = {
            'phase': 'refine_boundary',
            'card': copy.deepcopy(card),
            'counterexample': copy.deepcopy(counterexample),
            'active_cards': _compact_active_cards(active_cards),
        }
        parsed = None
        last_err = None
        for _attempt in range(2):
            raw = _invoke_provider(self.provider, self.prompt, payload)
            text = (raw or '').strip()
            if text.startswith('```'):
                text = text.strip('`')
                if text.startswith('json'):
                    text = text[4:].strip()
            try:
                parsed = strict_json(text)
                break
            except ValueError as exc:
                last_err = exc
        if parsed is None:
            raise last_err
        new_pred = parsed.get('new_predicates')
        errs = validate_predicates(new_pred)
        if errs:
            raise ValueError('Distiller refined predicates violated inductive bias: ' + '; '.join(errs))
        return {
            'card_id': card['id'],
            'new_predicates': new_pred,
            'rationale': str(parsed.get('rationale', '')),
            'updated_misuse': parsed.get('updated_misuse'),
        }


class SkepticAgent:
    """Context-isolated Red-Teamer: sees ONLY candidate card + active KB, never Distiller CoT."""

    def __init__(self, root, provider=None, offline=False):
        self.root = pathlib.Path(root)
        self.prompt = (self.root / 'agent_roles' / 'skeptic.md').read_text(encoding='utf-8')
        self.provider = OfflineSkepticProvider() if (offline or provider is None) else provider

    def review(self, candidate_card, active_cards=()):
        # Strict context isolation: only pass the card itself and compact active KB.
        pred_errors = validate_predicates(candidate_card.get('task_predicates', {}))
        payload = {
            'candidate_card': {
                k: candidate_card[k]
                for k in ('id', 'category', 'operations', 'roles', 'dimensions',
                          'task_predicates', 'mechanism', 'conditions', 'tradeoffs', 'misuse', 'dsl_template')
                if k in candidate_card
            },
            'active_cards': _compact_active_cards(active_cards),
        }
        parsed = None
        last_err = None
        for _attempt in range(2):
            raw = _invoke_provider(self.provider, self.prompt, payload)
            text = (raw or '').strip()
            if text.startswith('```'):
                text = text.strip('`')
                if text.startswith('json'):
                    text = text[4:].strip()
            try:
                parsed = strict_json(text)
                break
            except ValueError as exc:
                last_err = exc
        if parsed is None:
            raise last_err
        fallback_op = (candidate_card.get('operations') or ['allgather'])[0]
        adv_tasks = _sanitize_adversarial_cases(parsed.get('adversarial_cases', []), fallback_op=fallback_op)
        warnings = list(pred_errors) + list(parsed.get('static_warnings', []))
        return {
            'card_id': candidate_card.get('id'),
            'static_warnings': warnings,
            'predicate_errors': pred_errors,
            'conflict_card_ids': list(parsed.get('conflict_card_ids', [])),
            'memorization_risk': parsed.get('memorization_risk', 'medium'),
            'adversarial_tasks': adv_tasks,
        }


def _extract_candidate_structure(candidate, feedback):
    """Extract compact structural features from a candidate schedule + diagnostics."""
    struct = {}
    if isinstance(candidate, dict):
        struct['name'] = candidate.get('name')
        struct['channels'] = candidate.get('channels')
        struct['partition'] = candidate.get('partition')
        macros = candidate.get('macros')
        if isinstance(macros, list):
            struct['macro_ops'] = [m.get('op_macro') for m in macros if isinstance(m, dict) and m.get('op_macro')]
        struct['explicit_stage_count'] = len(candidate.get('stages', [])) if isinstance(candidate.get('stages'), list) else 0
        if isinstance(candidate.get('rationale'), str):
            struct['rationale'] = candidate['rationale'][:300]
    if isinstance(feedback, dict):
        struct['proposal_id'] = feedback.get('proposal_id')
        struct['duration_ns'] = feedback.get('duration_ns')
        diag = feedback.get('diagnostics') or {}
        for k in ('stage_count', 'channels', 'dependency_depth', 'qp_count',
                  'peak_concurrent_rank_qps', 'send_imbalance_ratio'):
            if k in diag:
                struct[k] = diag[k]
        hotspots = feedback.get('physical_edge_hotspots')
        if isinstance(hotspots, dict):
            for lk in ('top_edges', 'bottleneck_edges', 'edges'):
                if isinstance(hotspots.get(lk), list) and hotspots[lk]:
                    struct['top_bottleneck_edges'] = hotspots[lk][:3]
                    break
    return struct


def summarize_run_trajectory(run_dir):
    """Extract rich algorithmic/structural + error trajectory evidence from a multi_agent run dir."""
    run_dir = pathlib.Path(run_dir)
    task = json.loads((run_dir / 'task.json').read_text(encoding='utf-8'))
    summary = json.loads((run_dir / 'summary.json').read_text(encoding='utf-8'))
    history_path = run_dir / 'history.json'
    history = json.loads(history_path.read_text(encoding='utf-8')) if history_path.exists() else []
    rejected_errors = [
        h.get('feedback', {}).get('error', '')[:200]
        for h in history
        if h.get('feedback', {}).get('status') == 'rejected'
    ]
    valid_rounds = [
        h for h in history
        if h.get('feedback', {}).get('status') in ('completed', 'cached', 'semantic_valid')
    ]
    best_structure = None
    slow_structure = None
    if valid_rounds:
        ranked = sorted(
            valid_rounds,
            key=lambda h: (h.get('feedback', {}).get('duration_ns') is None, h.get('feedback', {}).get('duration_ns') or 0),
        )
        best_structure = _extract_candidate_structure(ranked[0].get('candidate'), ranked[0].get('feedback'))
        if len(ranked) > 1:
            slow_structure = _extract_candidate_structure(ranked[-1].get('candidate'), ranked[-1].get('feedback'))
    elif isinstance(summary.get('best'), dict):
        best_structure = _extract_candidate_structure(None, summary.get('best'))

    t_bounds = summary.get('theoretical_bounds') or {}
    return {
        'run_dir': str(run_dir),
        'task': {'op': task['op'], 'n': task['n'], 'topology': task['topology']['kind']},
        'task_features': task_features(task),
        'outcome': summary.get('outcome'),
        'rounds_completed': summary.get('rounds_completed'),
        'generated_valid_candidates': summary.get('generated_valid_candidates', 0),
        'rejected_count': len(rejected_errors),
        'rejected_errors': rejected_errors[:3],
        'speedup_vs_baseline': summary.get('speedup_vs_baseline'),
        'baseline_duration_ns': (summary.get('baseline') or {}).get('duration_ns'),
        'best_duration_ns': (summary.get('best') or {}).get('duration_ns'),
        'theoretical_lower_bound_ns': t_bounds.get('theoretical_lower_bound_ns'),
        'dominant_regime': t_bounds.get('dominant_regime'),
        'tightest_bound_source': t_bounds.get('tightest_bound_source'),
        'best_candidate_structure': best_structure,
        'slow_candidate_structure': slow_structure,
    }
