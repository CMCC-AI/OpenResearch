import copy
import json
import unittest
import networkx as nx
from bench.algorithms import generate
from bench.dag import (make_task, decode, audit_plan, from_legacy,
                       static_diagnostics, _maximum_concurrent_weight)
from bench.topology import create


class DependencyContractTests(unittest.TestCase):
    def task(self, op='allgather', n=4):
        return make_task(op, n, 1024, 'fullmesh')

    def candidate(self, op='allgather', algorithm='ring', n=4):
        return from_legacy(generate(op, algorithm, n, 1024))

    def compile(self, candidate, task=None):
        return decode(json.dumps(candidate), task or self.task())

    def test_legacy_allgather_and_allreduce_roundtrip(self):
        for op, algorithms in [('allgather', ['ring', 'recursive_doubling', 'bruck', 'direct']),
                               ('allreduce', ['ring', 'recursive_doubling', 'tree', 'rabenseifner'])]:
            for algorithm in algorithms:
                with self.subTest(op=op, algorithm=algorithm):
                    task = self.task(op)
                    plan = self.compile(self.candidate(op, algorithm), task)
                    self.assertTrue(audit_plan(plan, task)['valid'])
                    self.assertEqual(plan['atom_bytes'], 256 if op == 'allreduce' else 1024)

    def test_hierarchical_avoids_redundancy_and_forged_reception_is_rejected(self):
        candidate = self.candidate(algorithm='hierarchical')
        self.assertTrue(audit_plan(self.compile(candidate), self.task())['valid'])
        # Reintroduce the old redundant leader-to-local broadcast explicitly.
        candidate['stages'].append({'stage': len(candidate['stages']),
            'dependonstage': [len(candidate['stages'])-1],
            'transfers': [{'src': 0, 'dst': 1, 'data': {'0:0': [0]}, 'merge': False}]})
        with self.assertRaisesRegex(ValueError, 'redundant'):
            self.compile(candidate)

    def test_independent_stages_have_no_implicit_id_barrier(self):
        candidate = self.candidate(algorithm='direct')
        for stage in candidate['stages']:
            stage['dependonstage'] = []
        plan = self.compile(candidate)
        self.assertEqual(set(tuple(d) for d in plan['stage_dependencies'].values()), {()})
        diagnostics = static_diagnostics(plan, create('fullmesh', 4))
        self.assertEqual(diagnostics['dependency_depth'], 1)
        self.assertEqual(diagnostics['payload_bytes'], 4 * 3 * 1024)

    def test_forward_reference_ids_are_labels(self):
        candidate = self.candidate()
        total = len(candidate['stages'])
        for stage in candidate['stages']:
            old = stage['stage']
            stage['stage'] = total - 1 - old
            stage['dependonstage'] = [total - old] if old else []
        plan = self.compile(candidate)
        self.assertEqual(plan['stage_dependencies']['0'], [1])
        self.assertTrue(audit_plan(plan, self.task())['valid'])

    def test_missing_dependency_rejected_as_race(self):
        candidate = self.candidate()
        candidate['stages'][1]['dependonstage'] = []
        with self.assertRaisesRegex(ValueError, 'race'):
            self.compile(candidate)

    def test_cycle_and_self_dependency(self):
        for deps in ([0], [2]):
            candidate = self.candidate()
            candidate['stages'][0]['dependonstage'] = deps
            with self.assertRaisesRegex(ValueError, 'self|cyclic'):
                self.compile(candidate)

    def test_same_stage_forwarding_rejected(self):
        candidate = self.candidate()
        candidate['stages'][0]['transfers'].extend(candidate['stages'][1]['transfers'])
        del candidate['stages'][1]
        candidate['stages'][1]['stage'] = 1
        candidate['stages'][1]['dependonstage'] = [0]
        with self.assertRaisesRegex(ValueError, 'source provenance'):
            self.compile(candidate)

    def test_boolean_ranks_dependencies_and_extra_fields(self):
        for field in ('src', 'dst'):
            candidate = self.candidate()
            candidate['stages'][0]['transfers'][0][field] = True
            with self.assertRaises(ValueError): self.compile(candidate)
        candidate = self.candidate()
        candidate['stages'][1]['dependonstage'] = [False]
        with self.assertRaises(ValueError): self.compile(candidate)
        candidate = self.candidate()
        candidate['stages'][0]['transfers'][0]['timestamp'] = 0
        with self.assertRaises(ValueError): self.compile(candidate)

    def test_duplicate_json_fields_and_missing_output(self):
        with self.assertRaisesRegex(ValueError, 'duplicate JSON'):
            decode('{"name":"a","name":"b","rationale":"","stages":[]}', self.task())
        candidate = self.candidate()
        candidate['stages'][-1]['transfers'].pop()
        with self.assertRaisesRegex(ValueError, 'incomplete'): self.compile(candidate)

    def test_allreduce_duplicate_contribution_and_lost_contribution(self):
        candidate = self.candidate('allreduce')
        candidate['stages'][0]['transfers'][0]['data']['2'] = [0, 0]
        with self.assertRaisesRegex(ValueError, 'duplicate contribution'):
            self.compile(candidate, self.task('allreduce'))
        candidate = self.candidate('allreduce', 'recursive_doubling')
        candidate['stages'][0]['transfers'][0]['merge'] = False
        with self.assertRaisesRegex(ValueError, 'discard'):
            self.compile(candidate, self.task('allreduce'))
        candidate = self.candidate('allreduce', 'recursive_doubling')
        candidate['stages'].append(copy.deepcopy(candidate['stages'][0]))
        candidate['stages'][-1]['stage'] = 2
        candidate['stages'][-1]['dependonstage'] = [1]
        with self.assertRaisesRegex(ValueError, 'provenance|double reduction'):
            self.compile(candidate, self.task('allreduce'))

    def test_compiled_plan_audit_does_not_trust_bytes_or_contract(self):
        task = self.task()
        plan = self.compile(self.candidate())
        for key, value in [('atom_bytes', 1), ('n', True), ('execution', 'bulk_synchronous')]:
            bad = copy.deepcopy(plan); bad[key] = value
            self.assertFalse(audit_plan(bad, task)['valid'])
        bad = copy.deepcopy(plan); bad['stages'][0][0]['bytes'] += 1
        self.assertFalse(audit_plan(bad, task)['valid'])
        bad = copy.deepcopy(plan); bad['stage_dependencies']['1'] = []
        self.assertFalse(audit_plan(bad, task)['valid'])

    def test_weighted_antichain_counts_overlapping_concurrency(self):
        graph = nx.DiGraph([(0, 1), (0, 2)])
        self.assertEqual(_maximum_concurrent_weight(graph, {0: 9, 1: 6, 2: 6}), 12)
        self.assertEqual(_maximum_concurrent_weight(graph, {0: 20, 1: 6, 2: 6}), 20)
        graph.add_edge(1, 2)
        self.assertEqual(_maximum_concurrent_weight(graph, {0: 9, 1: 6, 2: 6}), 9)

    def chunk_parallel_candidate(self, groups):
        legacy = self.candidate('allreduce', 'recursive_doubling')
        stages = []
        for group in groups:
            offset = len(stages)
            for index, old in enumerate(legacy['stages']):
                flows = []
                for f in old['transfers']:
                    item = copy.deepcopy(f)
                    item['data'] = {k: v for k, v in item['data'].items() if k in group}
                    flows.append(item)
                stages.append({'stage': len(stages), 'dependonstage': [offset + index - 1] if index else [], 'transfers': flows})
        return {'name': 'parallel-chunks', 'rationale': 'Independent chunk DAG branches', 'stages': stages}

    def test_allreduce_independent_chunk_branches_can_overlap(self):
        task = self.task('allreduce')
        candidate = self.chunk_parallel_candidate([['0', '1'], ['2', '3']])
        plan = self.compile(candidate, task)
        self.assertTrue(audit_plan(plan, task)['valid'])
        self.assertEqual(static_diagnostics(plan, create('fullmesh', 4))['dependency_depth'], 2)

    def test_cross_stage_concurrency_is_checked(self):
        candidate = self.chunk_parallel_candidate([['0'], ['1'], ['2'], ['3']])
        with self.assertRaisesRegex(ValueError, 'potential concurrent'):
            self.compile(candidate, self.task('allreduce'))

    def test_task_size_and_reduction_contract(self):
        for op, n, size in [('allreduce', 4, 1001), ('broadcast', 4, 1024), ('allgather', True, 1024)]:
            with self.assertRaises(ValueError): make_task(op, n, size, 'fullmesh')

    def test_topology_is_bound_to_task(self):
        plan = self.compile(self.candidate())
        topo = create('fullmesh', 4); topo['g'][0][1]['bw_gbps'] = 1
        self.assertFalse(audit_plan(plan, self.task(), topo)['valid'])


if __name__ == '__main__': unittest.main()
