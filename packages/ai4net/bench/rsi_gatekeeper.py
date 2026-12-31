"""Deterministic Gatekeeper (A/B verifier) and outer-loop RSI-CCL evolution controller."""
import concurrent.futures
import copy
import hashlib
import inspect
import json
import pathlib
import threading

from .multi_agent import OfflineRoles, ROLES, search
from .rsi_distiller import DistillerAgent, SkepticAgent, summarize_run_trajectory
from .rsi_knowledge import match_predicate, task_features
from .rsi_store import RSIKnowledgeStore


def task_fingerprint(task):
    """Canonical fingerprint used to enforce strict Discovery/Val/Test split disjointness."""
    links = sorted(
        (e.get('a'), e.get('b'), e.get('bw_gbps'), e.get('role'))
        for e in task.get('topology', {}).get('links', [])
    )
    core = {
        'op': task['op'],
        'n': task['n'],
        'input_bytes_per_rank': task['input_bytes_per_rank'],
        'pieces': task['pieces'],
        'topology_kind': task['topology']['kind'],
        'links': links,
        'execution': task.get('execution', {}),
    }
    return hashlib.sha256(json.dumps(core, sort_keys=True).encode('utf-8')).hexdigest()[:16]


def assert_disjoint_splits(discovery_tasks, gate_val_tasks, heldout_test_tasks=()):
    """Hard guardrail: raise ValueError if Train/Val/Test splits share any task."""
    sets = {
        'discovery': {task_fingerprint(t) for t in discovery_tasks},
        'gate_val': {task_fingerprint(t) for t in gate_val_tasks},
        'heldout_test': {task_fingerprint(t) for t in (heldout_test_tasks or ())},
    }
    for a, b in (('discovery', 'gate_val'), ('discovery', 'heldout_test'), ('gate_val', 'heldout_test')):
        overlap = sets[a] & sets[b]
        if overlap:
            raise ValueError(f'Data leakage detected: {a} and {b} share {len(overlap)} task(s): {sorted(overlap)[:3]}')
    return {k: len(v) for k, v in sets.items()}


def card_matches_task(card, task):
    """Return True if all known task_predicates of card match task (no contradiction)."""
    if task['op'] not in card.get('operations', []):
        return False
    feats = task_features(task)
    for key, want in card.get('task_predicates', {}).items():
        actual = feats.get(key)
        if actual is None:
            continue
        if not match_predicate(actual, want):
            return False
    return True


def _compare_pair(ctrl_summary, treat_summary, min_gain=0.02, max_regression=0.02):
    """Deterministic paired metric verdict between Control (Active KB) and Treatment (Active + Candidate)."""
    ctrl_valid = int(ctrl_summary.get('generated_valid_candidates', 0))
    treat_valid = int(treat_summary.get('generated_valid_candidates', 0))
    valid_delta = treat_valid - ctrl_valid

    ctrl_ns = (ctrl_summary.get('best') or {}).get('duration_ns')
    treat_ns = (treat_summary.get('best') or {}).get('duration_ns')
    duration_gain = None
    if ctrl_ns and treat_ns and ctrl_ns > 0:
        duration_gain = (ctrl_ns - treat_ns) / float(ctrl_ns)

    ctrl_rounds = int(ctrl_summary.get('rounds_completed', 0))
    treat_rounds = int(treat_summary.get('rounds_completed', 0))
    rounds_saved = ctrl_rounds - treat_rounds

    if valid_delta < 0 or (treat_summary.get('error') and not ctrl_summary.get('error')):
        verdict = 'regress'
        score = -1.0
    elif duration_gain is not None:
        if duration_gain <= -max_regression:
            verdict = 'regress'
        elif duration_gain >= min_gain or (valid_delta > 0 and duration_gain >= 0.0):
            verdict = 'win'
        else:
            verdict = 'neutral'
        score = duration_gain
    else:
        # Semantic-only mode: judge by validity improvement or search-round reduction.
        if valid_delta > 0 or rounds_saved > 0:
            verdict = 'win'
            score = 0.05 * max(valid_delta, rounds_saved)
        else:
            verdict = 'neutral'
            score = 0.0

    return {
        'verdict': verdict,
        'score': round(float(score), 4),
        'valid_delta': valid_delta,
        'duration_gain': round(float(duration_gain), 4) if duration_gain is not None else None,
        'rounds_saved': rounds_saved,
        'ctrl_ns': ctrl_ns,
        'treat_ns': treat_ns,
    }


def make_default_runner(root, simai, providers, rounds=2, evaluation='semantic',
                        timeout=180, max_model_calls=12, max_simulations=2, max_replans=1,
                        allowed_statuses=('active',)):
    """Build a standard inner-loop runner backed by bench.multi_agent.search."""
    def _runner(task, kb_path, shadow_card, out_dir, allowed_statuses_override=None):
        statuses = allowed_statuses if allowed_statuses_override is None else tuple(allowed_statuses_override)
        return search(
            root=root,
            simai=simai,
            task=task,
            providers=providers,
            out=out_dir,
            rounds=rounds,
            evaluation=evaluation,
            timeout=timeout,
            max_model_calls=max_model_calls,
            max_simulations=max_simulations,
            max_replans=max_replans,
            rsi_kb_path=kb_path,
            rsi_allowed_statuses=statuses,
            rsi_shadow_card=shadow_card,
        )
    return _runner


class Gatekeeper:
    """Pure-code deterministic outer-loop examiner enforcing A/B gating and anti-overfitting rules."""

    def __init__(self, store, runner_fn, work_dir, min_support=2, min_gain=0.02,
                 max_regression=0.02, allow_replace=True, max_val_tasks=4,
                 min_win_rate=0.70, max_workers=2):
        self.store = store
        self.runner_fn = runner_fn
        self.work_dir = pathlib.Path(work_dir)
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.min_support = int(min_support)
        self.min_gain = float(min_gain)
        self.max_regression = float(max_regression)
        self.allow_replace = bool(allow_replace)
        self.max_val_tasks = int(max_val_tasks) if max_val_tasks else None
        self.min_win_rate = float(min_win_rate)
        self.max_workers = max(1, int(max_workers))
        self._control_cache = {}
        self._cache_lock = threading.Lock()

    def evaluate_candidate(self, card, gate_val_tasks, adversarial_tasks=(), tag='eval'):
        """Run controlled A/B replay on matched gate_val + Skeptic adversarial tasks."""
        eval_root = self.work_dir / f'{tag}-{card["id"]}'
        eval_root.mkdir(parents=True, exist_ok=True)
        kb_path = str(self.store.library_path)

        all_cases = [{'case_id': f'val-{i + 1}', 'task': t, 'source': 'gate_val'} for i, t in enumerate(gate_val_tasks)]
        for adv in (adversarial_tasks or ()):
            all_cases.append({
                'case_id': adv.get('case_id', 'skeptic-adv'),
                'task': adv['task'],
                'source': 'skeptic_adversarial',
                'rationale': adv.get('rationale', ''),
            })

        pair_results = []
        matched_items = []
        for idx, item in enumerate(all_cases):
            task = item['task']
            cid = item['case_id']
            if not card_matches_task(card, task):
                pair_results.append({
                    'case_id': cid,
                    'source': item['source'],
                    'in_predicate': False,
                    'task_features': task_features(task),
                    'verdict': 'skipped_out_of_predicate',
                    'score': 0.0,
                    'valid_delta': 0,
                    'duration_gain': None,
                    'rounds_saved': 0,
                    'ctrl_ns': None,
                    'treat_ns': None,
                })
            else:
                matched_items.append((idx, item))

        # Cap per-card validation tasks (e.g. generic dsl_repair cards) to bound outer-loop cost.
        if self.max_val_tasks is not None and len(matched_items) > self.max_val_tasks:
            matched_items = matched_items[:self.max_val_tasks]

        def _eval_one(pair):
            idx, item = pair
            task = item['task']
            cid = item['case_id']
            ctrl_key = (self.store.version, task_fingerprint(task))
            with self._cache_lock:
                ctrl_sum = self._control_cache.get(ctrl_key)
            if ctrl_sum is None:
                ctrl_dir = eval_root / f'{idx:02d}-{cid}-ctrl'
                ctrl_sum = self.runner_fn(task, kb_path, None, ctrl_dir)
                with self._cache_lock:
                    self._control_cache[ctrl_key] = ctrl_sum
            treat_dir = eval_root / f'{idx:02d}-{cid}-treat'
            treat_sum = self.runner_fn(task, kb_path, card, treat_dir)
            cmp = _compare_pair(ctrl_sum, treat_sum, min_gain=self.min_gain, max_regression=self.max_regression)
            return {
                'case_id': cid,
                'source': item['source'],
                'in_predicate': True,
                'task_features': task_features(task),
                **cmp,
            }

        evaluated_recs = []
        if self.max_workers > 1 and len(matched_items) > 1:
            with concurrent.futures.ThreadPoolExecutor(max_workers=self.max_workers) as pool:
                evaluated_recs = list(pool.map(_eval_one, matched_items))
        else:
            for pair in matched_items:
                evaluated_recs.append(_eval_one(pair))

        in_pred_wins = 0
        in_pred_scores = []
        regressions = []
        severe_regressions = []
        for rec in evaluated_recs:
            pair_results.append(rec)
            in_pred_scores.append(rec['score'])
            if rec['verdict'] == 'win':
                in_pred_wins += 1
            elif rec['verdict'] == 'regress':
                regressions.append(rec)
                if rec.get('valid_delta', 0) < 0:
                    severe_regressions.append(rec)

        total_matched = len(evaluated_recs)
        win_rate = (in_pred_wins / float(total_matched)) if total_matched > 0 else 0.0
        mean_gain = (sum(in_pred_scores) / len(in_pred_scores)) if in_pred_scores else 0.0

        # Net-win-rate promotion: tolerate at most minor non-severe sampling noise when win_rate >= min_win_rate.
        if (in_pred_wins >= self.min_support and mean_gain >= self.min_gain
                and win_rate >= self.min_win_rate and not severe_regressions):
            decision = 'promote'
            reason = (f'Passed A/B gate: {in_pred_wins}/{total_matched} wins (rate={win_rate:.2f} >= {self.min_win_rate}), '
                      f'mean_gain={mean_gain:.4f}, severe_regressions=0.')
        elif regressions and in_pred_wins >= 1:
            decision = 'refine_boundary'
            reason = f'Won {in_pred_wins}/{total_matched} case(s) but regressed on {len(regressions)} case(s).'
        elif regressions:
            decision = 'reject'
            reason = f'Regressed on {len(regressions)} case(s) with zero in-predicate wins.'
        else:
            decision = 'reject'
            reason = f'Insufficient support/gain: wins={in_pred_wins} (need {self.min_support}), mean_gain={mean_gain:.4f}.'

        report = {
            'card_id': card['id'],
            'decision': decision,
            'reason': reason,
            'in_predicate_wins': in_pred_wins,
            'total_matched': total_matched,
            'win_rate': round(win_rate, 4),
            'min_support': self.min_support,
            'mean_gain': round(mean_gain, 4),
            'regressions': regressions,
            'pairs': pair_results,
        }
        (eval_root / 'gate_report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        return report

    def run_loo_ablation(self, gate_val_tasks, tag='loo'):
        """Leave-One-Out ablation: demote active cards with zero/negative marginal contribution."""
        active = self.store.active_cards()
        if not active:
            return {'tested': 0, 'demoted': []}
        loo_root = self.work_dir / f'{tag}-v{self.store.version:04d}'
        loo_root.mkdir(parents=True, exist_ok=True)
        full_kb = str(self.store.library_path)
        full_runs = {}
        for i, task in enumerate(gate_val_tasks):
            full_runs[i] = self.runner_fn(task, full_kb, None, loo_root / f'full-val-{i:02d}')

        demoted = []
        for card in active:
            # Write temporary KB without this single card
            dropped_cards = [c for c in self.store.cards if c['id'] != card['id']]
            tmp_kb = loo_root / f'drop-{card["id"]}.json'
            tmp_kb.write_text(json.dumps({'cards': dropped_cards}, ensure_ascii=False), encoding='utf-8')
            helps = 0
            for i, task in enumerate(gate_val_tasks):
                if not card_matches_task(card, task):
                    continue
                drop_sum = self.runner_fn(task, str(tmp_kb), None, loo_root / f'drop-{card["id"]}-val-{i:02d}')
                # Compare drop_sum (ctrl) vs full_runs[i] (treat = with card)
                cmp = _compare_pair(drop_sum, full_runs[i], min_gain=self.min_gain, max_regression=self.max_regression)
                if cmp['verdict'] == 'win':
                    helps += 1
            if helps == 0:
                res = self.store.demote_by_loo(card['id'])
                demoted.append(res)
        return {'tested': len(active), 'demoted': demoted}


def run_rsi_evolution(
    root,
    store_dir,
    out_dir,
    discovery_tasks,
    gate_val_tasks,
    heldout_test_tasks=(),
    runner_fn=None,
    distiller=None,
    skeptic=None,
    enable_skeptic=True,
    max_iterations=3,
    max_cards_per_iter=2,
    max_refine_retries=1,
    min_support=2,
    min_gain=0.02,
    min_win_rate=0.70,
    max_regression=0.02,
    early_stop_patience=2,
    enable_loo_ablation=False,
    loo_every=3,
    capacity=None,
    simai='/home/wyx/kzy/SimAI',
    evaluation='semantic',
    rounds=2,
    max_simulations=2,
    max_replans=1,
    discovery_statuses=('active', 'probation'),
):
    """End-to-end outer-loop RSI-CCL controller with strict split isolation and Early Stopping."""
    split_counts = assert_disjoint_splits(discovery_tasks, gate_val_tasks, heldout_test_tasks)
    root = pathlib.Path(root).resolve()
    out_dir = pathlib.Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    store = RSIKnowledgeStore(store_dir, capacity=capacity, max_mutations_per_step=max_cards_per_iter)
    if runner_fn is None:
        providers = {r: OfflineRoles(r) for r in ROLES}
        runner_fn = make_default_runner(
            root, simai, providers, rounds=rounds, evaluation=evaluation,
            max_simulations=max_simulations, max_replans=max_replans,
        )
    if distiller is None:
        distiller = DistillerAgent(root, offline=True)
    if enable_skeptic and skeptic is None:
        skeptic = SkepticAgent(root, offline=True)

    gatekeeper = Gatekeeper(
        store=store,
        runner_fn=runner_fn,
        work_dir=out_dir / 'gatekeeper',
        min_support=min_support,
        min_gain=min_gain,
        min_win_rate=min_win_rate,
        max_regression=max_regression,
    )

    iterations_log = []
    consecutive_no_gain = 0
    total_promoted = 0
    stop_reason = 'max_iterations'

    for it in range(1, max_iterations + 1):
        it_dir = out_dir / f'iter-{it:02d}'
        it_dir.mkdir(parents=True, exist_ok=True)

        # 1. Run inner loop on Discovery Set with Active + Probation KB (allowing probation revival/decay)
        trajectories = []
        kb_path = str(store.library_path)
        accepts_status_override = False
        try:
            params = inspect.signature(runner_fn).parameters
            accepts_status_override = (
                'allowed_statuses_override' in params
                or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
            )
        except (TypeError, ValueError):
            accepts_status_override = False
        for idx, task in enumerate(discovery_tasks):
            run_dir = it_dir / f'discovery-{idx:02d}'
            if (run_dir / 'task.json').exists() and (run_dir / 'summary.json').exists():
                summary = json.loads((run_dir / 'summary.json').read_text(encoding='utf-8'))
            elif accepts_status_override and discovery_statuses is not None:
                summary = runner_fn(task, kb_path, None, run_dir, allowed_statuses_override=discovery_statuses)
            else:
                summary = runner_fn(task, kb_path, None, run_dir)
            used_ids = summary.get('rsi_knowledge_used') or []
            if used_ids:
                spd = summary.get('speedup_vs_baseline')
                if summary.get('error') or (spd is not None and spd < 0.98):
                    store.record_outcome(used_ids, 'regress')
                elif spd is not None and spd >= 1.02:
                    store.record_outcome(used_ids, 'win')
                else:
                    store.record_outcome(used_ids, 'neutral')
            if (run_dir / 'task.json').exists() and (run_dir / 'summary.json').exists():
                trajectories.append(summarize_run_trajectory(run_dir))
            else:
                trajectories.append({
                    'run_dir': str(run_dir),
                    'task': {'op': task['op'], 'n': task['n'], 'topology': task['topology']['kind']},
                    'task_features': task_features(task),
                    'outcome': summary.get('outcome', 'candidate_validated'),
                    'rounds_completed': summary.get('rounds_completed', 1),
                    'generated_valid_candidates': summary.get('generated_valid_candidates', 1),
                    'rejected_count': summary.get('rejected_count', 0),
                    'speedup_vs_baseline': summary.get('speedup_vs_baseline'),
                })

        # 2. Distiller proposes <= max_cards_per_iter candidate cards
        existing_ids = [c['id'] for c in store.cards]
        distill_out = distiller.distill(
            trajectories=trajectories,
            active_cards=store.active_cards(),
            existing_ids=existing_ids,
            max_cards=max_cards_per_iter,
        )
        (it_dir / 'distill_output.json').write_text(json.dumps(distill_out, ensure_ascii=False, indent=2), encoding='utf-8')

        iter_promoted = 0
        card_events = []

        for draft in distill_out['proposals']:
            try:
                added = store.add_candidate(draft, enforce_inductive_bias=True)
            except ValueError as exc:
                card_events.append({'card_id': draft.get('id'), 'status': 'invalid_draft', 'error': str(exc)})
                continue

            card = added['card']
            cid = card['id']
            skeptic_report = None
            adv_tasks = []
            if enable_skeptic and skeptic is not None:
                skeptic_report = skeptic.review(card, active_cards=store.active_cards())
                adv_tasks = skeptic_report.get('adversarial_tasks', [])
                (it_dir / f'skeptic-{cid}.json').write_text(
                    json.dumps({k: v for k, v in skeptic_report.items() if k != 'adversarial_tasks'}, ensure_ascii=False, indent=2),
                    encoding='utf-8',
                )

            # 3. Gatekeeper controlled A/B validation (+ Hard Negative refine loop)
            final_verdict = None
            for attempt in range(max_refine_retries + 1):
                store.set_shadow(cid)
                report = gatekeeper.evaluate_candidate(
                    card=card,
                    gate_val_tasks=gate_val_tasks,
                    adversarial_tasks=adv_tasks,
                    tag=f'iter{it:02d}-try{attempt}',
                )
                if report['decision'] == 'promote':
                    promo = store.promote(cid, gain_score=report['mean_gain'], evidence=report)
                    final_verdict = {'decision': 'promote', 'promote_result': promo, 'report': report}
                    if promo.get('promoted'):
                        iter_promoted += 1
                        total_promoted += 1
                    break
                if report['decision'] == 'refine_boundary' and attempt < max_refine_retries:
                    hard_neg = report['regressions'][0]
                    refined = distiller.refine_boundary(card, hard_neg, active_cards=store.active_cards())
                    # Static coverage check: skip futile try1 if refined predicates match < min_support val tasks.
                    probe_card = dict(card, task_predicates=refined['new_predicates'])
                    matched_cnt = sum(1 for t in gate_val_tasks if card_matches_task(probe_card, t))
                    if matched_cnt < min_support:
                        rej = store.reject(cid, reason=f'Refined predicates matched only {matched_cnt} (< {min_support}) gate_val tasks.', counterexample=hard_neg)
                        final_verdict = {'decision': 'reject', 'reject_result': rej, 'report': report}
                        break
                    updated = store.refine_candidate(
                        cid,
                        new_predicates=refined['new_predicates'],
                        counterexample=hard_neg,
                        updated_fields={'misuse': refined['updated_misuse']} if refined.get('updated_misuse') else None,
                    )
                    card = updated['card']
                    continue
                # Reject and archive
                ce = report['regressions'][0] if report['regressions'] else None
                rej = store.reject(cid, reason=report['reason'], counterexample=ce)
                final_verdict = {'decision': 'reject', 'reject_result': rej, 'report': report}
                break

            card_events.append({'card_id': cid, 'skeptic_warnings': (skeptic_report or {}).get('static_warnings', []), **(final_verdict or {})})

        loo_report = None
        if enable_loo_ablation and iter_promoted > 0 and total_promoted % max(1, loo_every) == 0:
            loo_report = gatekeeper.run_loo_ablation(gate_val_tasks, tag=f'iter{it:02d}-loo')

        iterations_log.append({
            'iteration': it,
            'store_version': store.version,
            'proposed': len(distill_out['proposals']),
            'promoted': iter_promoted,
            'events': card_events,
            'loo_ablation': loo_report,
        })

        if iter_promoted == 0:
            consecutive_no_gain += 1
            if consecutive_no_gain >= early_stop_patience:
                stop_reason = 'early_stopping_validation_plateau'
                break
        else:
            consecutive_no_gain = 0

    final_report = {
        'schema_version': 1,
        'stop_reason': stop_reason,
        'split_counts': split_counts,
        'iterations_completed': len(iterations_log),
        'total_promoted': total_promoted,
        'final_store_version': store.version,
        'active_card_ids': [c['id'] for c in store.active_cards()],
        'iterations': iterations_log,
    }
    (out_dir / 'rsi_evolution_report.json').write_text(json.dumps(final_report, ensure_ascii=False, indent=2), encoding='utf-8')
    return final_report


def run_outer_from_runs(
    root,
    store_dir,
    out_dir,
    source_run_dirs,
    gate_val_tasks,
    runner_fn=None,
    distiller=None,
    skeptic=None,
    enable_skeptic=False,
    max_cards=2,
    max_refine_retries=1,
    min_support=2,
    min_gain=0.02,
    min_win_rate=0.70,
    max_regression=0.02,
    capacity=None,
    simai='/home/wyx/kzy/SimAI',
    evaluation='semantic',
    rounds=2,
    max_simulations=2,
    max_replans=0,
):
    """Run outer-loop Distiller + Gatekeeper directly on existing completed inner-loop run directories."""
    root = pathlib.Path(root).resolve()
    out_dir = pathlib.Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    trajectories = []
    source_tasks = []
    for d in source_run_dirs:
        p = pathlib.Path(d).resolve()
        if not (p / 'task.json').exists() or not (p / 'summary.json').exists():
            raise FileNotFoundError(f'Completed run directory missing task.json or summary.json: {p}')
        source_tasks.append(json.loads((p / 'task.json').read_text(encoding='utf-8')))
        trajectories.append(summarize_run_trajectory(p))

    split_counts = assert_disjoint_splits(source_tasks, gate_val_tasks, ())
    store = RSIKnowledgeStore(store_dir, capacity=capacity, max_mutations_per_step=max_cards)
    if runner_fn is None:
        providers = {r: OfflineRoles(r) for r in ROLES}
        runner_fn = make_default_runner(
            root, simai, providers, rounds=rounds, evaluation=evaluation,
            max_simulations=max_simulations, max_replans=max_replans,
        )
    if distiller is None:
        distiller = DistillerAgent(root, offline=True)
    if enable_skeptic and skeptic is None:
        skeptic = SkepticAgent(root, offline=True)

    gatekeeper = Gatekeeper(
        store=store,
        runner_fn=runner_fn,
        work_dir=out_dir / 'gatekeeper',
        min_support=min_support,
        min_gain=min_gain,
        min_win_rate=min_win_rate,
        max_regression=max_regression,
    )

    existing_ids = [c['id'] for c in store.cards]
    distill_out = distiller.distill(
        trajectories=trajectories,
        active_cards=store.active_cards(),
        existing_ids=existing_ids,
        max_cards=max_cards,
    )
    (out_dir / 'distill_output.json').write_text(json.dumps(distill_out, ensure_ascii=False, indent=2), encoding='utf-8')

    promoted_count = 0
    card_events = []
    for draft in distill_out['proposals']:
        try:
            added = store.add_candidate(draft, enforce_inductive_bias=True)
        except ValueError as exc:
            card_events.append({'card_id': draft.get('id'), 'status': 'invalid_draft', 'error': str(exc)})
            continue
        card = added['card']
        cid = card['id']
        skeptic_report = None
        adv_tasks = []
        if enable_skeptic and skeptic is not None:
            skeptic_report = skeptic.review(card, active_cards=store.active_cards())
            adv_tasks = skeptic_report.get('adversarial_tasks', [])
            (out_dir / f'skeptic-{cid}.json').write_text(
                json.dumps({k: v for k, v in skeptic_report.items() if k != 'adversarial_tasks'}, ensure_ascii=False, indent=2),
                encoding='utf-8',
            )
        final_verdict = None
        for attempt in range(max_refine_retries + 1):
            store.set_shadow(cid)
            report = gatekeeper.evaluate_candidate(
                card=card,
                gate_val_tasks=gate_val_tasks,
                adversarial_tasks=adv_tasks,
                tag=f'fromruns-try{attempt}',
            )
            if report['decision'] == 'promote':
                promo = store.promote(cid, gain_score=report['mean_gain'], evidence=report)
                final_verdict = {'decision': 'promote', 'promote_result': promo, 'report': report}
                if promo.get('promoted'):
                    promoted_count += 1
                break
            if report['decision'] == 'refine_boundary' and attempt < max_refine_retries:
                hard_neg = report['regressions'][0]
                refined = distiller.refine_boundary(card, hard_neg, active_cards=store.active_cards())
                probe_card = dict(card, task_predicates=refined['new_predicates'])
                matched_cnt = sum(1 for t in gate_val_tasks if card_matches_task(probe_card, t))
                if matched_cnt < min_support:
                    rej = store.reject(cid, reason=f'Refined predicates matched only {matched_cnt} (< {min_support}) gate_val tasks.', counterexample=hard_neg)
                    final_verdict = {'decision': 'reject', 'reject_result': rej, 'report': report}
                    break
                updated = store.refine_candidate(
                    cid,
                    new_predicates=refined['new_predicates'],
                    counterexample=hard_neg,
                    updated_fields={'misuse': refined['updated_misuse']} if refined.get('updated_misuse') else None,
                )
                card = updated['card']
                continue
            ce = report['regressions'][0] if report['regressions'] else None
            rej = store.reject(cid, reason=report['reason'], counterexample=ce)
            final_verdict = {'decision': 'reject', 'reject_result': rej, 'report': report}
            break
        card_events.append({'card_id': cid, 'skeptic_warnings': (skeptic_report or {}).get('static_warnings', []), **(final_verdict or {})})

    final_report = {
        'schema_version': 1,
        'mode': 'outer_only',
        'source_run_dirs': [str(pathlib.Path(d).resolve()) for d in source_run_dirs],
        'split_counts': split_counts,
        'proposed': len(distill_out['proposals']),
        'total_promoted': promoted_count,
        'final_store_version': store.version,
        'active_card_ids': [c['id'] for c in store.active_cards()],
        'events': card_events,
    }
    (out_dir / 'rsi_outer_from_runs_report.json').write_text(json.dumps(final_report, ensure_ascii=False, indent=2), encoding='utf-8')
    return final_report
