import json
import pathlib
import tempfile
import unittest

from bench.dag import make_task
from bench.multi_agent import OfflineRoles, ROLES, search
from bench.rsi_gatekeeper import Gatekeeper, assert_disjoint_splits, card_matches_task, run_rsi_evolution
from bench.rsi_knowledge import task_features
from bench.rsi_store import RSIKnowledgeStore

ROOT = pathlib.Path(__file__).resolve().parents[1]


class RSIGatekeeperTests(unittest.TestCase):
    def _splits(self):
        disc = [make_task('allgather', 8, 65536, 'leaf_spine', 2, scenario_name='degraded')]
        val = [
            make_task('allgather', 8, 262144, 'leaf_spine', 2, scenario_name='degraded'),
            make_task('allgather', 8, 524288, 'leaf_spine', 2, scenario_name='degraded'),
            make_task('allgather', 4, 4096, 'leaf_spine', 1, scenario_name='base'),
        ]
        test = [make_task('allgather', 16, 262144, 'leaf_spine', 2, scenario_name='degraded')]
        return disc, val, test

    def test_disjoint_splits_blocks_data_leakage(self):
        disc, val, test = self._splits()
        counts = assert_disjoint_splits(disc, val, test)
        self.assertEqual(counts, {'discovery': 1, 'gate_val': 3, 'heldout_test': 1})
        with self.assertRaises(ValueError):
            assert_disjoint_splits(disc, val + disc, test)

    def test_gatekeeper_promote_and_anti_single_win_overfit(self):
        _disc, val, _test = self._splits()
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(pathlib.Path(td) / 'store')
            card = {
                'id': 'c-good',
                'category': 'experimental_experience',
                'operations': ['allgather'],
                'roles': ['planner'],
                'task_predicates': {'heterogeneous_links': True},
                'mechanism': 'help heterogeneous',
            }
            store.add_candidate(card)

            # Runner where card gives 15% speedup on heterogeneous tasks and 0 regression elsewhere
            def good_runner(task, _kb, shadow_card, _out):
                f = task_features(task)
                base_ns = 10000
                if shadow_card and card_matches_task(shadow_card, task) and f['heterogeneous_links']:
                    return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': 8500}}
                return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': base_ns}}

            gk = Gatekeeper(store, good_runner, pathlib.Path(td) / 'gk', min_support=2, min_gain=0.02)
            rep = gk.evaluate_candidate(card, val)
            self.assertEqual(rep['decision'], 'promote')
            self.assertEqual(rep['in_predicate_wins'], 2)

            # Require min_support=3 -> 2 wins is NOT enough -> rejected
            gk_strict = Gatekeeper(store, good_runner, pathlib.Path(td) / 'gk2', min_support=3, min_gain=0.02)
            rep2 = gk_strict.evaluate_candidate(card, val)
            self.assertEqual(rep2['decision'], 'reject')

    def test_hard_negative_refine_boundary_then_promote(self):
        disc, val, test = self._splits()
        with tempfile.TemporaryDirectory() as td:
            # Runner: card wins on bandwidth_dominated (262KB, 524KB), but REGRESSES on latency_dominated (4KB)!
            def boundary_runner(task, _kb, shadow_card, _out):
                f = task_features(task)
                if shadow_card and card_matches_task(shadow_card, task):
                    if f['size_regime'] == 'latency_dominated':
                        return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': 12500}}
                    return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': 8500}}
                return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': 10000}}

            # Use a card that initially matches ALL allgather tasks (including 4KB latency_dominated)
            class _BroadDistiller:
                def __init__(self):
                    from bench.rsi_distiller import DistillerAgent
                    self._real = DistillerAgent(ROOT, offline=True)

                def distill(self, trajectories, active_cards=(), existing_ids=(), max_cards=2):
                    if 'broad-1' in existing_ids:
                        return {'proposals': [], 'rejected_drafts': []}
                    return {
                        'proposals': [{
                            'id': 'broad-1',
                            'category': 'experimental_experience',
                            'operations': ['allgather'],
                            'roles': ['planner'],
                            'task_predicates': {},
                            'mechanism': 'broad rule that hurts small msgs',
                        }],
                        'rejected_drafts': [],
                    }

                def refine_boundary(self, card, counterexample, active_cards=()):
                    return self._real.refine_boundary(card, counterexample, active_cards=active_cards)

            report = run_rsi_evolution(
                root=ROOT,
                store_dir=pathlib.Path(td) / 'store',
                out_dir=pathlib.Path(td) / 'evo',
                discovery_tasks=disc,
                gate_val_tasks=val,
                heldout_test_tasks=test,
                runner_fn=boundary_runner,
                distiller=_BroadDistiller(),
                enable_skeptic=True,
                max_iterations=3,
                max_refine_retries=1,
                min_support=2,
                early_stop_patience=2,
            )
            self.assertIn('broad-1', report['active_card_ids'])
            # After promoting in iter 1, iter 2 & 3 produce no new promotions -> Early Stopping!
            self.assertEqual(report['stop_reason'], 'early_stopping_validation_plateau')

    def test_loo_ablation_demotes_useless_card(self):
        _disc, val, _test = self._splits()
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(pathlib.Path(td) / 'store')
            card = {
                'id': 'c-stale',
                'category': 'experimental_experience',
                'operations': ['allgather'],
                'roles': ['planner'],
                'task_predicates': {'heterogeneous_links': True},
                'mechanism': 'no longer helps',
            }
            store.add_candidate(card)
            store.promote('c-stale', gain_score=0.1)

            def flat_runner(_task, _kb, _shadow, _out):
                return {'generated_valid_candidates': 1, 'rounds_completed': 1, 'best': {'duration_ns': 10000}}

            gk = Gatekeeper(store, flat_runner, pathlib.Path(td) / 'gk')
            loo = gk.run_loo_ablation(val)
            self.assertEqual(loo['tested'], 1)
            self.assertEqual(len(loo['demoted']), 1)
            self.assertEqual(store.get('c-stale')['knowledge_status'], 'probation')

    def test_inner_loop_wiring_writes_rsi_knowledge_trace(self):
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(pathlib.Path(td) / 'store')
            card = {
                'id': 'c-active-wired',
                'category': 'experimental_experience',
                'operations': ['allgather'],
                'roles': ['planner', 'generator', 'auditor'],
                'task_predicates': {'heterogeneous_links': True},
                'mechanism': 'wired active card',
            }
            store.add_candidate(card)
            store.promote('c-active-wired', gain_score=0.1)

            task = make_task('allgather', 4, 65536, 'leaf_spine', 2, scenario_name='degraded')
            providers = {r: OfflineRoles(r) for r in ROLES}
            out = pathlib.Path(td) / 'run'
            summary = search(
                ROOT, '/home/wyx/kzy/SimAI', task, providers, out,
                rounds=1, evaluation='semantic',
                rsi_kb_path=str(store.library_path), rsi_allowed_statuses=('active',)
            )
            self.assertIn('c-active-wired', summary.get('rsi_knowledge_used', []))
            trace = json.loads((out / 'rsi_knowledge_trace.json').read_text(encoding='utf-8'))
            self.assertIn('c-active-wired', trace['used_card_ids'])

    def test_probation_card_revives_during_discovery_while_isolated_from_eval(self):
        from bench.rsi_gatekeeper import make_default_runner
        disc, val, test = self._splits()
        with tempfile.TemporaryDirectory() as td:
            store_dir = pathlib.Path(td) / 'store'
            store = RSIKnowledgeStore(store_dir)
            card = {
                'id': 'c-prob-revive',
                'category': 'experimental_experience',
                'operations': ['allgather'],
                'roles': ['planner'],
                'task_predicates': {'heterogeneous_links': True},
                'mechanism': 'probation card that proves useful again',
            }
            store.add_candidate(card)
            store.promote('c-prob-revive', gain_score=0.1)
            store.demote_by_loo('c-prob-revive')
            self.assertEqual(store.get('c-prob-revive')['knowledge_status'], 'probation')

            seen_statuses = []
            def tracking_runner(task, kb_path, shadow_card, out_dir, allowed_statuses_override=None):
                from bench.rsi_knowledge import load_rsi_cards, retrieve
                statuses = ('active',) if allowed_statuses_override is None else tuple(allowed_statuses_override)
                seen_statuses.append(statuses)
                ret = retrieve(load_rsi_cards(kb_path), task, 'planner', allowed_statuses=statuses, shadow_card=shadow_card)
                used = [item['card']['id'] for item in ret['selected']]
                return {
                    'outcome': 'candidate_validated',
                    'generated_valid_candidates': 1,
                    'rounds_completed': 1,
                    'speedup_vs_baseline': 1.25 if 'c-prob-revive' in used else 1.0,
                    'rsi_knowledge_used': used,
                    'best': {'duration_ns': 8000},
                }

            class _NoopDistiller:
                def distill(self, trajectories, active_cards=(), existing_ids=(), max_cards=2):
                    return {'proposals': [], 'rejected_drafts': []}

            run_rsi_evolution(
                root=ROOT, store_dir=store_dir, out_dir=pathlib.Path(td) / 'evo',
                discovery_tasks=disc, gate_val_tasks=val, heldout_test_tasks=test,
                runner_fn=tracking_runner, distiller=_NoopDistiller(),
                enable_skeptic=False, max_iterations=1, early_stop_patience=1,
            )
            self.assertIn(('active', 'probation'), seen_statuses)
            reloaded = RSIKnowledgeStore(store_dir)
            self.assertEqual(reloaded.get('c-prob-revive')['knowledge_status'], 'active')


if __name__ == '__main__':
    unittest.main()
