import copy
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

from bench.bounds import compute_bounds, static_plan_bounds
from bench.dag import (
    audit_plan,
    chunk_layout,
    decode,
    make_task,
    quantize_sizes,
    resolve_partition,
    static_diagnostics,
)
from bench.dag_backend import audit_dag_replay, write_dag_schedule
from bench.multi_agent import ROLES, OfflineRoles, schedule_hash, search
from bench.rsi_evidence import features
from bench.topology import from_description


def build_2ch_weighted_allgather(n=4, weights=(4, 1)):
    """Channel 0: CW ring for slice 0; Channel 1: CCW ring for slice 1 (decoupled 2D deps)."""
    cells = []
    for step in range(n - 1):
        # Channel 0: clockwise r -> (r + 1) % n, sends origin (r - step) % n : 0
        t_cw = []
        t_ccw = []
        for r in range(n):
            orig_cw = (r - step) % n
            t_cw.append({'src': r, 'dst': (r + 1) % n, 'data': {f'{orig_cw}:0': [orig_cw]}, 'merge': False})
            orig_ccw = (r + step) % n
            t_ccw.append({'src': r, 'dst': (r - 1) % n, 'data': {f'{orig_ccw}:1': [orig_ccw]}, 'merge': False})
        cells.append({
            'stage': step,
            'channel': 0,
            'dependon': [[step - 1, 0]] if step else [],
            'transfers': t_cw,
        })
        cells.append({
            'stage': step,
            'channel': 1,
            'dependon': [[step - 1, 1]] if step else [],
            'transfers': t_ccw,
        })
    return {
        'name': 'weighted-2ch-bidir-ring-ag',
        'rationale': '条件：异构带宽测试；预期：4:1离散分片与双通道独立依赖解耦；代价：双倍QP；知识：无',
        'channels': 2,
        'partition': {'piece_weights': list(weights)},
        'stages': cells,
    }


def build_2ch_asymmetric_allreduce(n=4, chunk_weights=(1, 1, 3, 3), piece_weights=(3, 1)):
    """2-channel Ring AllReduce with both non-uniform logical chunks and non-uniform channel slices."""
    cells = []
    # Reduce-Scatter: steps 0 .. n-2
    for step in range(n - 1):
        for ch, direction in ((0, 1), (1, -1)):
            transfers = []
            for r in range(n):
                dst = (r + direction) % n
                if direction == 1:
                    c_idx = (r - step) % n
                    contribs = sorted((r - k) % n for k in range(step + 1))
                else:
                    c_idx = (r + step) % n
                    contribs = sorted((r + k) % n for k in range(step + 1))
                transfers.append({
                    'src': r,
                    'dst': dst,
                    'data': {f'{c_idx}:{ch}': contribs},
                    'merge': True,
                })
            cells.append({
                'stage': step,
                'channel': ch,
                'dependon': [[step - 1, ch]] if step else [],
                'transfers': transfers,
            })
    # AllGather: steps n-1 .. 2n-3
    all_ranks = list(range(n))
    for step in range(n - 1):
        st = (n - 1) + step
        for ch, direction in ((0, 1), (1, -1)):
            transfers = []
            for r in range(n):
                dst = (r + direction) % n
                if direction == 1:
                    c_idx = (r + 1 - step) % n
                else:
                    c_idx = (r - 1 + step) % n
                transfers.append({
                    'src': r,
                    'dst': dst,
                    'data': {f'{c_idx}:{ch}': all_ranks},
                    'merge': False,
                })
            cells.append({
                'stage': st,
                'channel': ch,
                'dependon': [[st - 1, ch]],
                'transfers': transfers,
            })
    return {
        'name': 'hetero-2ch-ring-ar',
        'rationale': '条件：异构机架降速；预期：非均匀归约块+双通道非均匀切片独立流水；代价：QP增加；知识：无',
        'channels': 2,
        'partition': {
            'chunk_weights': list(chunk_weights),
            'piece_weights': list(piece_weights),
        },
        'stages': cells,
    }


class DslV2Tests(unittest.TestCase):
    def test_discrete_quantization_conservation_alignment_and_min_chunk_floor(self):
        # Irregular ratio 73:27 on 1 MiB with 64B alignment and 4096B minimum chunk
        sizes = quantize_sizes(1048576, [73, 27], min_chunk_bytes=4096, align_bytes=64)
        self.assertEqual(sum(sizes), 1048576)
        self.assertTrue(all(isinstance(s, int) and s >= 4096 and s % 64 == 0 for s in sizes))
        self.assertGreater(sizes[0], sizes[1])

        # Extreme ratio clamps minor slice to min_chunk_bytes instead of producing tiny/zero slice
        clamped = quantize_sizes(16384, [1000, 1], min_chunk_bytes=4096, align_bytes=64)
        self.assertEqual(clamped, [12288, 4096])

        # Infinite splitting / exceeding min_chunk_bytes capacity is strictly rejected
        with self.assertRaisesRegex(ValueError, 'min_chunk_bytes'):
            quantize_sizes(8192, [1, 1, 1], min_chunk_bytes=4096, align_bytes=64)

        # Floats and booleans are forbidden
        for bad in ([0.5, 0.5], [True, 1], [0, 4]):
            with self.assertRaises(ValueError):
                quantize_sizes(8192, bad, min_chunk_bytes=64, align_bytes=64)

    def test_explicit_piece_bytes_validation(self):
        task = make_task('allgather', 4, 16384, 'leaf_spine', min_chunk_bytes=4096)
        part = resolve_partition({'piece_bytes': [12288, 4096]}, task)
        self.assertEqual(part['chunk_bytes']['0:0'], 12288)
        self.assertEqual(part['chunk_bytes']['3:1'], 4096)
        layout = chunk_layout(task, part)
        self.assertEqual(layout['byte_intervals']['0:0'], [0, 12288])
        self.assertEqual(layout['byte_intervals']['0:1'], [12288, 16384])

        # Below min_chunk_bytes, unaligned, or wrong sum must fail
        for bad in ([14336, 2048], [12280, 4104], [8192, 4096]):
            with self.assertRaises(ValueError):
                resolve_partition({'piece_bytes': bad}, task)

    def test_2d_nonuniform_allgather_compiles_audits_and_respects_bounds(self):
        task = make_task('allgather', 4, 65536, 'leaf_spine', pieces=1, scenario_name='degraded', min_chunk_bytes=4096)
        cand = build_2ch_weighted_allgather(4, weights=(4, 1))
        plan = decode(json.dumps(cand), task)
        self.assertEqual(plan['dsl_version'], 2)
        self.assertEqual(plan['channels'], 2)
        self.assertIsNone(plan['atom_bytes'])
        self.assertTrue(audit_plan(plan, task)['valid'])

        # Total bytes across all flows still equals n*(n-1)*B_in
        total_payload = sum(f['bytes'] for cell in plan['stages'] for f in cell)
        self.assertEqual(total_payload, 4 * 3 * 65536)

        topo = from_description(task['topology'])
        diag = static_diagnostics(plan, topo)
        self.assertEqual(diag['channels'], 2)
        self.assertEqual(diag['dependency_depth'], 3)
        self.assertEqual(len(diag['channel_metrics']), 2)
        self.assertGreater(diag['channel_metrics'][0]['payload_bytes'], diag['channel_metrics'][1]['payload_bytes'])

        s_bounds = static_plan_bounds(plan, task, topo)
        t_bounds = compute_bounds(task, topo)
        self.assertGreaterEqual(s_bounds['plan_static_lower_bound_ns'] + 1e-6, t_bounds['theoretical_lower_bound_ns'])

        # Tampering with flow bytes or partition metadata fails audit_plan
        bad = copy.deepcopy(plan)
        bad['stages'][0][0]['bytes'] += 64
        self.assertFalse(audit_plan(bad, task)['valid'])
        bad2 = copy.deepcopy(plan)
        bad2['partition']['piece_bytes'][0] += 64
        self.assertFalse(audit_plan(bad2, task)['valid'])

    def test_2d_nonuniform_allreduce_global_alignment_and_reduction_safety(self):
        task = make_task('allreduce', 4, 65536, 'leaf_spine', pieces=1, scenario_name='degraded', min_chunk_bytes=1024)
        cand = build_2ch_asymmetric_allreduce(4, chunk_weights=(1, 1, 3, 3), piece_weights=(3, 1))
        plan = decode(json.dumps(cand), task)
        self.assertTrue(audit_plan(plan, task)['valid'])

        # Verify contiguous global byte intervals summing strictly to 65536
        intervals = list(plan['partition']['global_byte_intervals'].values())
        self.assertEqual(intervals[0][0], 0)
        for prev, cur in zip(intervals, intervals[1:]):
            self.assertEqual(prev[1], cur[0])
            self.assertGreaterEqual(cur[1] - cur[0], 1024)
        self.assertEqual(intervals[-1][1], 65536)

        # Total rank-to-rank bytes for ring AllReduce = 2*(n-1)*B_in regardless of non-uniform weights
        total_payload = sum(f['bytes'] for cell in plan['stages'] for f in cell)
        self.assertEqual(total_payload, 2 * 3 * 65536)

    def test_sparse_channels_and_cross_channel_join_and_race_detection(self):
        # Channel 0: 1-stage Direct for slice 0; Channel 1: 3-stage Ring for slice 1
        task = make_task('allgather', 4, 16384, 'fullmesh', min_chunk_bytes=1024)
        cand = build_2ch_weighted_allgather(4, weights=(3, 1))
        # Replace channel 0's 3-stage ring with a single stage-0 direct broadcast!
        ch1_cells = [c for c in cand['stages'] if c['channel'] == 1]
        direct_ch0 = {
            'stage': 0,
            'channel': 0,
            'dependon': [],
            'transfers': [
                {'src': o, 'dst': d, 'data': {f'{o}:0': [o]}, 'merge': False}
                for o in range(4) for d in range(4) if o != d
            ],
        }
        # Note: rank concurrency = 3 on ch0 + 1 on ch1 = 4 > max_sends(3) unless ch1 waits for [0, 0]!
        with self.assertRaisesRegex(ValueError, 'potential concurrent'):
            decode(json.dumps({**cand, 'stages': [direct_ch0] + ch1_cells}), task)

        # Adding cross-channel dependency [[0, 0]] on (stage=0, channel=1) serializes peak QP <= 3!
        ch1_joined = copy.deepcopy(ch1_cells)
        ch1_joined[0]['dependon'] = [[0, 0]]
        joined_cand = {**cand, 'stages': [direct_ch0] + ch1_joined}
        plan = decode(json.dumps(joined_cand), task)
        self.assertTrue(audit_plan(plan, task)['valid'])

        # Removing intra-channel dependency triggers 2D race error naming exact (stage, channel)
        racy = copy.deepcopy(cand)
        for c in racy['stages']:
            if c['stage'] == 1 and c['channel'] == 0:
                c['dependon'] = [[0, 1]]  # wrong channel!
        with self.assertRaisesRegex(ValueError, r'unordered 2D \(stage, channel\) race'):
            decode(json.dumps(racy), task)

    def test_replay_backend_tracks_decoupled_channels_on_same_peer_pair(self):
        # Two channels sending 0->1 concurrently in stage 0, then 1->2 in stage 1 independently!
        # Channel 0 finishes stage 0 at 10us and launches stage 1 at 16us BEFORE Channel 1 finishes stage 0 at 40us!
        task = make_task('allgather', 3, 12288, 'fullmesh', min_chunk_bytes=1024)
        cand = {
            'name': 'decoupled-same-pair',
            'rationale': 'test',
            'channels': 2,
            'partition': {'piece_bytes': [9216, 3072]},
            'stages': [
                {'stage': 0, 'channel': 0, 'dependon': [], 'transfers': [
                    {'src': 0, 'dst': 1, 'data': {'0:0': [0]}, 'merge': False},
                    {'src': 1, 'dst': 2, 'data': {'1:0': [1]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'2:0': [2]}, 'merge': False},
                ]},
                {'stage': 0, 'channel': 1, 'dependon': [], 'transfers': [
                    {'src': 0, 'dst': 1, 'data': {'0:1': [0]}, 'merge': False},
                    {'src': 1, 'dst': 2, 'data': {'1:1': [1]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'2:1': [2]}, 'merge': False},
                ]},
                {'stage': 1, 'channel': 0, 'dependon': [[0, 0]], 'transfers': [
                    {'src': 1, 'dst': 2, 'data': {'0:0': [0]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'1:0': [1]}, 'merge': False},
                    {'src': 0, 'dst': 1, 'data': {'2:0': [2]}, 'merge': False},
                ]},
                {'stage': 1, 'channel': 1, 'dependon': [[0, 1]], 'transfers': [
                    {'src': 1, 'dst': 2, 'data': {'0:1': [0]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'1:1': [1]}, 'merge': False},
                    {'src': 0, 'dst': 1, 'data': {'2:1': [2]}, 'merge': False},
                ]},
            ],
        }
        plan = decode(json.dumps(cand), task)
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            sched_info = write_dag_schedule(plan, folder / 'schedule_dag.txt')
            self.assertEqual(sched_info['qps'], 12)
            sched_txt = (folder / 'schedule_dag.txt').read_text(encoding='utf-8')
            self.assertIn('# dsl-v2 channels=2 cells=4', sched_txt)
            self.assertIn('stage 2 0\nstage 3 1', sched_txt)

            # Simulate fast ch0 (10000ns) advancing to exec_id=2 at 16000ns while slow ch1 finishes exec_id=1 at 40000ns
            qp_rows = ['stage,src,dst,sport,bytes']
            fct_rows = []
            # exec 0: (stage 0, ch 0), start 6000, end 10000, sport 100
            for s, d in ((0, 1), (1, 2), (2, 0)):
                qp_rows.append(f'0,{s},{d},100,9216')
                fct_rows.append(f'{s},{d},100,9216,6000,10000')
            # exec 1: (stage 0, ch 1), start 6000, end 40000, sport 101 (same peer pairs, distinct sport!)
            for s, d in ((0, 1), (1, 2), (2, 0)):
                qp_rows.append(f'1,{s},{d},101,3072')
                fct_rows.append(f'{s},{d},101,3072,6000,40000')
            # exec 2: (stage 1, ch 0), launches at 10000 + 6000 = 16000 (did NOT wait for 40000!), ends 20000
            for s, d in ((1, 2), (2, 0), (0, 1)):
                qp_rows.append(f'2,{s},{d},102,9216')
                fct_rows.append(f'{s},{d},102,9216,16000,20000')
            # exec 3: (stage 1, ch 1), launches at 40000 + 6000 = 46000, ends 50000
            for s, d in ((1, 2), (2, 0), (0, 1)):
                qp_rows.append(f'3,{s},{d},103,3072')
                fct_rows.append(f'{s},{d},103,3072,46000,50000')

            (folder / 'qp_map.csv').write_text('\n'.join(qp_rows) + '\n', encoding='utf-8')
            (folder / 'fct_output_file.txt').write_text('\n'.join(fct_rows) + '\n', encoding='utf-8')
            (folder / 'dag_stage_events.csv').write_text(
                'stage,event,time_ns\n'
                '0,0,6000\n0,1,10000\n'
                '1,0,6000\n1,1,40000\n'
                '2,0,16000\n2,1,20000\n'
                '3,0,46000\n3,1,50000\n',
                encoding='utf-8',
            )
            (folder / 'native_result.json').write_text(json.dumps({
                'status': 'completed',
                'execution': 'dependency_dag',
                'launch_latency_ns': 6000,
                'completed': 12,
                'expected': 12,
                'duration_ns': 50000,
            }), encoding='utf-8')

            audit = audit_dag_replay(plan, folder)
            self.assertTrue(audit['valid'], audit['errors'])
            self.assertEqual(audit['channels'], 2)
            self.assertEqual(audit['channel_summary'][0]['completion_ns'], 20000)
            self.assertEqual(audit['channel_summary'][1]['completion_ns'], 50000)

            ev_rows = [
                {'stage': '0', 'event': '0', 'time_ns': '6000'}, {'stage': '0', 'event': '1', 'time_ns': '10000'},
                {'stage': '1', 'event': '0', 'time_ns': '6000'}, {'stage': '1', 'event': '1', 'time_ns': '40000'},
                {'stage': '2', 'event': '0', 'time_ns': '16000'}, {'stage': '2', 'event': '1', 'time_ns': '20000'},
                {'stage': '3', 'event': '0', 'time_ns': '46000'}, {'stage': '3', 'event': '1', 'time_ns': '50000'},
            ]
            feat = features(plan, task, ev_rows)
            self.assertEqual(feat['channels'], 2)
            self.assertEqual(feat['partition_mode'], 'nonuniform')

    def test_multi_agent_accepts_dsl_v2_candidate(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        task = make_task('allgather', 4, 16384, 'leaf_spine', scenario_name='degraded', min_chunk_bytes=1024)
        cand = build_2ch_weighted_allgather(4, weights=(4, 1))

        class V2Generator(OfflineRoles):
            def propose(self, messages):
                raw = json.dumps(cand, ensure_ascii=False)
                return raw, {'provider': 'offline_fixture', 'role': 'generator', 'content': raw}

        providers = {r: OfflineRoles(r) for r in ROLES}
        providers['generator'] = V2Generator('generator')
        with tempfile.TemporaryDirectory() as tmp:
            out = pathlib.Path(tmp) / 'run'
            summary = search(root, 'unused', task, providers, out, rounds=1, evaluation='semantic')
            self.assertEqual(summary['generated_valid_candidates'], 1)
            saved_plan = json.loads((out / 'round-000' / 'plan.json').read_text(encoding='utf-8'))
            self.assertEqual(saved_plan['dsl_version'], 2)
            self.assertEqual(saved_plan['channels'], 2)
            self.assertTrue(schedule_hash(saved_plan))

    def test_per_rank_qp_caps_static_antichain_bounds_and_replay_audit(self):
        # 1. Tight directional cap (max_sends=1, max_recvs=1) rejects 2-channel parallel ring,
        #    while allowing 1-channel ring or staggered 2-channel ring!
        cand_2ch = build_2ch_weighted_allgather(4, weights=(3, 1))
        t_tight = make_task('allgather', 4, 16384, 'fullmesh', min_chunk_bytes=1024, max_sends=1, max_recvs=1)
        with self.assertRaisesRegex(ValueError, 'potential concurrent src peers 2 exceeds 1'):
            decode(json.dumps(cand_2ch), t_tight)

        # 2. Combined active QP cap (sends + recvs <= max_concurrent_qps):
        #    2-channel parallel ring has 2 sends + 2 recvs = 4 active QPs per rank.
        t_conc3 = make_task('allgather', 4, 16384, 'fullmesh', min_chunk_bytes=1024, max_concurrent_qps=3)
        with self.assertRaisesRegex(ValueError, 'max_concurrent_qps=3'):
            decode(json.dumps(cand_2ch), t_conc3)

        t_conc4 = make_task('allgather', 4, 16384, 'fullmesh', min_chunk_bytes=1024, max_concurrent_qps=4)
        plan_ok = decode(json.dumps(cand_2ch), t_conc4)
        self.assertTrue(audit_plan(plan_ok, t_conc4)['valid'])
        diag = static_diagnostics(plan_ok, from_description(t_conc4['topology']))
        self.assertEqual(diag['peak_concurrent_rank_sends'], 2)
        self.assertEqual(diag['peak_concurrent_rank_recvs'], 2)
        self.assertEqual(diag['peak_concurrent_rank_qps'], 4)
        self.assertEqual(diag['max_cumulative_rank_qps'], 12)  # 3 stages * 2 channels * (1 send + 1 recv)

        # 3. Cumulative per-rank QP cap (max_total_qps_per_rank)
        t_tot10 = make_task('allgather', 4, 16384, 'fullmesh', min_chunk_bytes=1024, max_total_qps_per_rank=10)
        with self.assertRaisesRegex(ValueError, 'max_total_qps_per_rank=10'):
            decode(json.dumps(cand_2ch), t_tot10)

        # 4. Bounds tighten latency depth when max_sends/max_recvs is restricted
        b_open = compute_bounds(make_task('allgather', 8, 4096, 'fullmesh'))
        b_cap1 = compute_bounds(make_task('allgather', 8, 4096, 'fullmesh', max_sends=1, max_recvs=1))
        self.assertGreater(b_cap1['pure_latency_lb_ns'], b_open['pure_latency_lb_ns'])

        # 5. Replay audit computes exact sweep-line peaks and fails closed if runtime exceeds task cap
        t_replay = make_task('allgather', 3, 12288, 'fullmesh', min_chunk_bytes=1024, max_concurrent_qps=4)
        cand_r = {
            'name': 'qp-cap-replay',
            'rationale': 'test',
            'channels': 2,
            'partition': {'piece_bytes': [9216, 3072]},
            'stages': [
                {'stage': 0, 'channel': 0, 'dependon': [], 'transfers': [
                    {'src': 0, 'dst': 1, 'data': {'0:0': [0]}, 'merge': False},
                    {'src': 1, 'dst': 2, 'data': {'1:0': [1]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'2:0': [2]}, 'merge': False},
                ]},
                {'stage': 0, 'channel': 1, 'dependon': [], 'transfers': [
                    {'src': 0, 'dst': 1, 'data': {'0:1': [0]}, 'merge': False},
                    {'src': 1, 'dst': 2, 'data': {'1:1': [1]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'2:1': [2]}, 'merge': False},
                ]},
                {'stage': 1, 'channel': 0, 'dependon': [[0, 0]], 'transfers': [
                    {'src': 1, 'dst': 2, 'data': {'0:0': [0]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'1:0': [1]}, 'merge': False},
                    {'src': 0, 'dst': 1, 'data': {'2:0': [2]}, 'merge': False},
                ]},
                {'stage': 1, 'channel': 1, 'dependon': [[0, 1]], 'transfers': [
                    {'src': 1, 'dst': 2, 'data': {'0:1': [0]}, 'merge': False},
                    {'src': 2, 'dst': 0, 'data': {'1:1': [1]}, 'merge': False},
                    {'src': 0, 'dst': 1, 'data': {'2:1': [2]}, 'merge': False},
                ]},
            ],
        }
        plan_r = decode(json.dumps(cand_r), t_replay)
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            qp_rows = ['stage,src,dst,sport,bytes']
            fct_rows = []
            for s, d in ((0, 1), (1, 2), (2, 0)):
                qp_rows.append(f'0,{s},{d},100,9216')
                fct_rows.append(f'{s},{d},100,9216,6000,10000')
                qp_rows.append(f'1,{s},{d},101,3072')
                fct_rows.append(f'{s},{d},101,3072,6000,20000')
            for s, d in ((1, 2), (2, 0), (0, 1)):
                qp_rows.append(f'2,{s},{d},102,9216')
                fct_rows.append(f'{s},{d},102,9216,16000,19000')
                qp_rows.append(f'3,{s},{d},103,3072')
                fct_rows.append(f'{s},{d},103,3072,26000,30000')
            (folder / 'qp_map.csv').write_text('\n'.join(qp_rows) + '\n', encoding='utf-8')
            (folder / 'fct_output_file.txt').write_text('\n'.join(fct_rows) + '\n', encoding='utf-8')
            (folder / 'dag_stage_events.csv').write_text(
                'stage,event,time_ns\n0,0,6000\n0,1,10000\n1,0,6000\n1,1,20000\n2,0,16000\n2,1,19000\n3,0,26000\n3,1,30000\n',
                encoding='utf-8',
            )
            (folder / 'native_result.json').write_text(json.dumps({
                'status': 'completed', 'execution': 'dependency_dag', 'launch_latency_ns': 6000,
                'completed': 12, 'expected': 12, 'duration_ns': 30000,
            }), encoding='utf-8')
            aud_ok = audit_dag_replay(plan_r, folder, task=t_replay)
            self.assertTrue(aud_ok['valid'], aud_ok['errors'])
            self.assertEqual(aud_ok['observed_rank_qp_peaks']['max_active_qps'], 4)
            # Tighter task cap fails closed in replay audit
            t_stricter = make_task('allgather', 3, 12288, 'fullmesh', min_chunk_bytes=1024, max_concurrent_qps=2)
            aud_fail = audit_dag_replay(plan_r, folder, task=t_stricter)
            self.assertFalse(aud_fail['valid'])
            self.assertTrue(any('max_concurrent_qps=2' in e for e in aud_fail['errors']))

    def test_topology_aware_default_qp_caps(self):
        # leaf_spine (d_up=2): cap_dir = min(n-1, 4), max_concurrent_qps = 2*cap_dir
        t_ls16 = make_task('allgather', 16, 65536, 'leaf_spine')
        self.assertEqual((t_ls16['max_sends'], t_ls16['max_recvs'], t_ls16['execution']['max_concurrent_qps']), (4, 4, 8))
        self.assertEqual(t_ls16['execution']['qp_cap_policy'], 'topology_auto')
        self.assertIsNone(t_ls16['execution']['max_total_qps_per_rank'])

        # torus_routers (n=8, 2x4 grid -> d_up=3): cap_dir = 6, max_concurrent_qps = 12
        t_torus8 = make_task('allgather', 8, 65536, 'torus_routers')
        self.assertEqual((t_torus8['max_sends'], t_torus8['max_recvs'], t_torus8['execution']['max_concurrent_qps']), (6, 6, 12))

        # fullmesh_routers (n=8 -> d_up=7 -> capped at 8 -> min(7, 8)=7; n=16 -> capped at 8)
        t_fmr8 = make_task('allgather', 8, 65536, 'fullmesh_routers')
        self.assertEqual((t_fmr8['max_sends'], t_fmr8['max_recvs'], t_fmr8['execution']['max_concurrent_qps']), (7, 7, 14))
        t_fmr16 = make_task('allgather', 16, 65536, 'fullmesh_routers')
        self.assertEqual((t_fmr16['max_sends'], t_fmr16['max_recvs'], t_fmr16['execution']['max_concurrent_qps']), (8, 8, 16))

        # fullmesh direct multi-port (n=16): preserves n-1 = 15, max_concurrent_qps = 30
        t_fm16 = make_task('allgather', 16, 65536, 'fullmesh')
        self.assertEqual((t_fm16['max_sends'], t_fm16['max_recvs'], t_fm16['execution']['max_concurrent_qps']), (15, 15, 30))

        # Explicit overrides take precedence and mark policy='explicit'
        t_exp = make_task('allgather', 16, 65536, 'leaf_spine', max_sends=2, max_recvs=2)
        self.assertEqual((t_exp['max_sends'], t_exp['max_recvs'], t_exp['execution']['max_concurrent_qps']), (2, 2, 4))
        self.assertEqual(t_exp['execution']['qp_cap_policy'], 'explicit')


if __name__ == '__main__':
    unittest.main()
