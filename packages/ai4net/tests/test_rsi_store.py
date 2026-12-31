import tempfile
import unittest

from bench.rsi_knowledge import match_predicate, task_features, validate_predicates
from bench.rsi_store import RSIKnowledgeStore


def _make_card(cid, category='experimental_experience', roles=None, predicates=None):
    return {
        'id': cid,
        'category': category,
        'operations': ['allgather'],
        'roles': roles or ['planner', 'auditor'],
        'dimensions': ['heterogeneity'],
        'task_predicates': predicates if predicates is not None else {'heterogeneous_links': True, 'bandwidth_ratio': {'$gte': 2.0}},
        'mechanism': f'mechanism for {cid}',
        'conditions': ['test condition'],
        'tradeoffs': ['test tradeoff'],
        'misuse': ['test misuse'],
    }


class RSIStoreTests(unittest.TestCase):
    def test_dimensionless_predicates_and_inductive_bias(self):
        self.assertEqual(validate_predicates({'bandwidth_ratio': {'$gte': 2.0}, 'size_regime': 'bandwidth_dominated'}), [])
        errs = validate_predicates({'ranks': 8, 'input_bytes_per_rank': 65536})
        self.assertEqual(len(errs), 2)
        self.assertTrue(match_predicate(2.5, {'$gte': 2.0, '$lt': 4.0}))
        self.assertFalse(match_predicate(1.5, {'$gte': 2.0}))
        self.assertTrue(match_predicate('balanced', {'$in': ['balanced', 'bandwidth_dominated']}))
        self.assertFalse(match_predicate('latency_dominated', {'$not_in': ['latency_dominated']}))

    def test_l0_capacity_cap_and_mdl_replacement(self):
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(td, capacity={'strategy': 2, 'dsl_repair': 1})
            store.add_candidate(_make_card('c1'))
            store.add_candidate(_make_card('c2'))
            store.add_candidate(_make_card('c3'))

            r1 = store.promote('c1', gain_score=0.05)  # ema=0.55
            r2 = store.promote('c2', gain_score=0.20)  # ema=0.70
            self.assertTrue(r1['promoted'] and r2['promoted'])

            # Insufficient gain should not evict c1 (0.55)
            r3_fail = store.promote('c3', gain_score=0.02)  # ema=0.52 <= 0.55
            self.assertFalse(r3_fail['promoted'])
            self.assertEqual(r3_fail['reason'], 'mdl_net_gain_insufficient_for_replacement')

            # Higher gain should evict c1 and promote c3
            r3_ok = store.promote('c3', gain_score=0.30)  # ema=0.80 > 0.55
            self.assertTrue(r3_ok['promoted'])
            self.assertEqual(r3_ok['evicted_id'], 'c1')
            self.assertEqual(store.get('c1')['knowledge_status'], 'archived')
            self.assertEqual({c['id'] for c in store.active_cards()}, {'c2', 'c3'})

    def test_weight_decay_and_rollback(self):
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(td)
            store.add_candidate(_make_card('c1'))
            promo = store.promote('c1', gain_score=0.05)  # ema=0.55
            good_ver = promo['commit']['version']

            # Repeated regressions decay EMA below probation_threshold (0.30)
            for _ in range(3):
                store.record_outcome(['c1'], 'regress', decay=0.35, probation_threshold=0.30, archive_threshold=0.12)
            self.assertEqual(store.get('c1')['knowledge_status'], 'probation')

            # Further regressions archive it
            for _ in range(3):
                store.record_outcome(['c1'], 'regress', decay=0.35, probation_threshold=0.30, archive_threshold=0.12)
            self.assertEqual(store.get('c1')['knowledge_status'], 'archived')

            # Git-like rollback restores active state cleanly
            store.rollback(good_ver)
            self.assertEqual(store.get('c1')['knowledge_status'], 'active')

    def test_reject_memorization_card(self):
        with tempfile.TemporaryDirectory() as td:
            store = RSIKnowledgeStore(td)
            bad = _make_card('bad-mem', predicates={'ranks': 8})
            with self.assertRaises(ValueError):
                store.add_candidate(bad, enforce_inductive_bias=True)


if __name__ == '__main__':
    unittest.main()
