"""Separate dependency-DAG replay backend and independent observed-QP audit.

The legacy global-barrier executable is never used as a fallback. This module
models RDMA traffic only; reductions and payload values are checked symbolically.
"""
from collections import Counter
import csv
import json
import pathlib
import re
import subprocess
import time

from .backend import config
from .topology import export

CAPABILITY = 'BENCH_DAG_V1'


def _schedule(plan):
    if plan.get('execution') != 'dependency_dag':
        raise ValueError('DAG backend requires execution=dependency_dag')
    stages = plan['stages']
    deps = plan['stage_dependencies']
    n = plan['n']
    if type(n) is not int or n < 2 or not isinstance(stages, list) or not stages:
        raise ValueError('invalid rank count or empty stages')
    if not isinstance(deps, dict) or set(deps) != {str(i) for i in range(len(stages))}:
        raise ValueError('stage_dependencies must cover exactly every stage')
    pending = set(range(len(stages)))
    done = set()
    for i in pending:
        ds = deps[str(i)]
        if (not isinstance(ds, list) or any(type(d) is not int or not 0 <= d < len(stages) for d in ds)
                or len(set(ds)) != len(ds) or i in ds):
            raise ValueError('invalid stage dependency')
    while pending:
        ready = {i for i in pending if set(deps[str(i)]) <= done}
        if not ready:
            raise ValueError('cyclic stage dependencies')
        done.update(ready)
        pending -= ready
    result = []
    for i, flows in enumerate(stages):
        if not isinstance(flows, list) or not flows:
            raise ValueError('empty stage')
        pairs = Counter()
        for f in flows:
            s, d, b = f['src'], f['dst'], f['bytes']
            if (any(type(v) is not int for v in (s, d, b)) or not 0 <= s < n or
                    not 0 <= d < n or s == d or b <= 0 or b > 2**63-1):
                raise ValueError('invalid flow endpoint or size')
            pairs[s, d] += b
            if pairs[s, d] > 2**63-1:
                raise ValueError('coalesced payload exceeds signed 64-bit range')
        result.append(pairs)
    return result


def write_dag_schedule(plan, path):
    """Serialize checked metadata and coalesced QPs, preserving explicit edges."""
    stages = _schedule(plan)
    lines = ['# dag-v1']
    coords = plan.get('cell_coordinates')
    if isinstance(coords, list) and len(coords) == len(stages):
        lines.append(f"# dsl-v2 channels={plan.get('channels', 1)} cells={len(stages)}")
        for c in coords:
            dep_2d = ','.join(f"{d[0]}:{d[1]}" for d in c.get('dependon', [])) or '-'
            lines.append(f"# cell {c['exec_id']} stage={c['stage']} channel={c['channel']} dependon={dep_2d}")
    for i in range(len(stages)):
        deps = ','.join(map(str, sorted(plan['stage_dependencies'][str(i)]))) or '-'
        lines.append(f'stage {i} {deps}')
    for i, pairs in enumerate(stages):
        lines.extend(f'flow {i} {s} {d} {b}' for (s, d), b in sorted(pairs.items()))
    pathlib.Path(path).write_text('\n'.join(lines)+'\n', encoding='utf-8')
    return {'stages': len(stages), 'channels': plan.get('channels', 1),
            'qps': sum(map(len, stages)),
            'payload_bytes': sum(sum(p.values()) for p in stages)}


def _save(path, value):
    pathlib.Path(path).write_text(json.dumps(value, indent=2), encoding='utf-8')


def run_native_dag(root, simai, plan, topology, folder, timeout=180):
    """Run only a capability-checked DAG binary; errors never become timings."""
    root, folder = pathlib.Path(root).resolve(), pathlib.Path(folder).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    result = {'backend': 'SimAI_ns3_RDMA_dependency_DAG', 'status': 'failed',
              'execution': 'dependency_dag', 'launch_latency_ns': 6000,
              'scope': 'network simulation; no GPU kernel or numerical reduction execution'}
    started = time.monotonic()
    try:
        if timeout <= 0:
            raise ValueError('timeout must be positive')
        write_dag_schedule(plan, folder/'schedule_dag.txt')
        binary = root/'native/simai-replay-dag'
        probe = subprocess.run([str(binary), '--capabilities'], capture_output=True,
                               text=True, timeout=min(timeout, 10))
        if probe.returncode != 0 or probe.stdout.strip() != CAPABILITY:
            raise RuntimeError('DAG executable capability mismatch; rebuild native/simai-replay-dag')
        export(topology, folder/'topology.txt')
        config(simai, folder)
        command = [str(binary), str(folder/'topology.txt'), str(folder/'network.conf'),
                   str(folder/'schedule_dag.txt'), '6000']
        result['command'] = command
        r = subprocess.run(command, cwd=folder, capture_output=True, text=True, timeout=timeout)
        (folder/'stdout.log').write_text(r.stdout, encoding='utf-8')
        (folder/'stderr.log').write_text(r.stderr, encoding='utf-8')
        match = re.search(r'BENCH_DAG_RESULT completed=(\d+) expected=(\d+) duration_ns=(\d+)', r.stdout)
        result['returncode'] = r.returncode
        if r.returncode == 0 and match and int(match[1]) == int(match[2]) > 0:
            result.update(status='completed', completed=int(match[1]), expected=int(match[2]),
                          duration_ns=int(match[3]))
        else:
            result['error'] = 'DAG replay did not report all expected QPs completed'
    except subprocess.TimeoutExpired as exc:
        result.update(status='timeout', error='DAG executable timed out')
        for name, output in [('stdout.log', exc.stdout), ('stderr.log', exc.stderr)]:
            (folder/name).write_bytes(output.encode() if isinstance(output, str) else output or b'')
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as exc:
        result['error'] = str(exc)
    result['wall_s'] = time.monotonic()-started
    _save(folder/'native_result.json', result)
    return result


def _observed_qp_peaks(flows, n):
    """Exact sweep-line peak concurrent send/recv/total QPs and cumulative QPs per rank."""
    send_ev = {r: [] for r in range(n)}
    recv_ev = {r: [] for r in range(n)}
    total_ev = {r: [] for r in range(n)}
    cum = {r: 0 for r in range(n)}
    for s, d, _, _, start, end in flows:
        if not (0 <= s < n and 0 <= d < n and start >= 0 and end >= start):
            continue
        t_end = end if end > start else start + 1
        send_ev[s].append((start, 1))
        send_ev[s].append((t_end, -1))
        recv_ev[d].append((start, 1))
        recv_ev[d].append((t_end, -1))
        total_ev[s].append((start, 1))
        total_ev[s].append((t_end, -1))
        total_ev[d].append((start, 1))
        total_ev[d].append((t_end, -1))
        cum[s] += 1
        cum[d] += 1

    def peak(events):
        cur, best = 0, 0
        # Process completions (-1) before launches (+1) at identical timestamps
        for _, delta in sorted(events, key=lambda x: (x[0], x[1])):
            cur += delta
            if cur > best:
                best = cur
        return best

    per_rank_sends = [peak(send_ev[r]) for r in range(n)]
    per_rank_recvs = [peak(recv_ev[r]) for r in range(n)]
    per_rank_active = [peak(total_ev[r]) for r in range(n)]
    return {
        'max_sends': max(per_rank_sends, default=0),
        'max_recvs': max(per_rank_recvs, default=0),
        'max_active_qps': max(per_rank_active, default=0),
        'max_cumulative_qps': max(cum.values(), default=0),
    }


def audit_dag_replay(plan, folder, task=None):
    """Bind each actual QP to its stage and verify completion-gated launch.

    QP identity includes the source port; time windows cannot identify stages
    because independent stages may overlap. Missing, extra and duplicate records
    fail closed. The audit does not prove numerical payload correctness.
    """
    folder = pathlib.Path(folder)
    errors, observed_stages = [], []
    flows, mapping, events = [], [], []
    expected_bytes = 0
    try:
        expected = _schedule(plan)
        expected_bytes = sum(sum(p.values()) for p in expected)
        def rows(name, header=None):
            with (folder/name).open(newline='', encoding='utf-8') as stream:
                reader = csv.reader(stream)
                if header and next(reader) != header:
                    raise ValueError(f'invalid {name} header')
                return [tuple(map(int, r)) for r in reader if r]
        flows = rows('fct_output_file.txt')
        mapping = rows('qp_map.csv', ['stage', 'src', 'dst', 'sport', 'bytes'])
        # Event file has stage,event,time; event is 0=start, 1=complete.
        events = rows('dag_stage_events.csv', ['stage', 'event', 'time_ns'])
        if any(len(row) != 6 for row in flows) or any(len(row) != 5 for row in mapping):
            raise ValueError('malformed QP log row')
        if any(len(row) != 3 for row in events):
            raise ValueError('malformed stage event row')
        actual = {}
        for s, d, port, b, start, end in flows:
            key = (s, d, port)
            if key in actual:
                errors.append('duplicate completed QP identity')
            actual[key] = (b, start, end)
            if (not 0 <= s < plan['n'] or not 0 <= d < plan['n'] or s == d or
                    not 0 <= port <= 65535 or b <= 0 or start < 0 or end < start):
                errors.append('invalid QP byte count or timestamps')
        qmap = {}
        per_stage = {i: [] for i in range(len(expected))}
        for stage, s, d, port, b in mapping:
            key = (s, d, port)
            if key in qmap:
                errors.append('duplicate mapped QP identity')
            qmap[key] = stage
            if stage not in per_stage:
                errors.append('unexpected stage in QP mapping')
                continue
            if key not in actual:
                errors.append('mapped QP did not complete')
                continue
            size, start, end = actual[key]
            if size != b:
                errors.append('mapped versus completed QP payload mismatch')
            per_stage[stage].append((s, d, size, start, end))
        if set(qmap) != set(actual):
            errors.append('completed/mapped QP identities differ')
        times = {}
        for stage, event, timestamp in events:
            if stage not in per_stage or event not in (0, 1) or timestamp < 0:
                errors.append('invalid stage event')
                continue
            if (stage, event) in times:
                errors.append('duplicate stage event')
            times[stage, event] = timestamp
        if set(times) != {(i, e) for i in per_stage for e in (0, 1)}:
            errors.append('missing stage start/completion event')
        launch_ns = 6000
        native_path = folder/'native_result.json'
        if not native_path.is_file():
            raise ValueError('missing native result metadata')
        if native_path.exists():
            native = json.loads(native_path.read_text())
            if native.get('execution') != 'dependency_dag' or native.get('status') != 'completed':
                errors.append('native replay did not complete in DAG mode')
            launch_ns = native.get('launch_latency_ns')
            if type(launch_ns) is not int or launch_ns != 6000:
                raise ValueError('launch latency differs from fixed evaluator contract (6000 ns)')
        coords = plan.get('cell_coordinates') if isinstance(plan.get('cell_coordinates'), list) else None
        for i, pairs in enumerate(expected):
            observed = per_stage[i]
            actual_pairs = Counter((s, d, b) for s, d, b, _, _ in observed)
            wanted = Counter((s, d, b) for (s, d), b in pairs.items())
            if actual_pairs != wanted:
                errors.append(f'stage {i}: QP endpoints/bytes/count mismatch')
            start, end = times.get((i, 0)), times.get((i, 1))
            ds = plan['stage_dependencies'][str(i)]
            dep_ends = [times.get((dep, 1)) for dep in ds]
            ready = max(dep_ends, default=0) if all(v is not None for v in dep_ends) else None
            if start is not None and ready is not None and start != ready+launch_ns:
                errors.append(f'stage {i}: launch does not follow dependency completion plus delay')
            if start is not None and any(row[3] != start for row in observed):
                errors.append(f'stage {i}: QP start differs from stage launch')
            if end is not None and observed and end != max(row[4] for row in observed):
                errors.append(f'stage {i}: completion differs from last actual QP')
            if start is not None and end is not None and end < start:
                errors.append(f'stage {i}: completion before launch')
            entry = {'stage': i, 'dependonstage': ds, 'start_ns': start,
                     'completion_ns': end, 'qps': len(observed),
                     'payload_bytes': sum(r[2] for r in observed)}
            if coords and i < len(coords):
                entry['logical_stage'] = coords[i]['stage']
                entry['channel'] = coords[i]['channel']
                entry['dependon'] = coords[i]['dependon']
            observed_stages.append(entry)
        if native_path.exists():
            if native.get('duration_ns') != max((r[5] for r in flows), default=0):
                errors.append('native duration differs from actual last QP completion')
            if native.get('completed') != len(flows) or native.get('expected') != sum(map(len, expected)):
                errors.append('native QP count differs from expected and observed QPs')
    except (OSError, ValueError, KeyError, TypeError, StopIteration) as exc:
        errors.append(f'audit input error: {exc}')
    total = sum(r[3] for r in flows if len(r) == 6)
    if total != expected_bytes:
        errors.append('total payload differs from plan')
    valid_flows = [r for r in flows if len(r) == 6]
    qp_peaks = _observed_qp_peaks(valid_flows, plan['n']) if isinstance(plan.get('n'), int) and plan['n'] > 0 else {}
    if qp_peaks:
        lim_s = plan.get('max_sends') if isinstance(plan.get('max_sends'), int) else (task.get('max_sends') if isinstance(task, dict) else None)
        lim_r = plan.get('max_recvs') if isinstance(plan.get('max_recvs'), int) else (task.get('max_recvs') if isinstance(task, dict) else None)
        exec_cfg = task.get('execution', {}) if isinstance(task, dict) else {}
        lim_c = exec_cfg.get('max_concurrent_qps')
        if lim_c is None:
            lim_c = exec_cfg.get('shared_endpoint_injection_cap')
        lim_t = exec_cfg.get('max_total_qps_per_rank')
        if isinstance(lim_s, int) and qp_peaks['max_sends'] > lim_s:
            errors.append(f"observed peak rank sends {qp_peaks['max_sends']} exceeds max_sends={lim_s}")
        if isinstance(lim_r, int) and qp_peaks['max_recvs'] > lim_r:
            errors.append(f"observed peak rank recvs {qp_peaks['max_recvs']} exceeds max_recvs={lim_r}")
        if isinstance(lim_c, int) and qp_peaks['max_active_qps'] > lim_c:
            errors.append(f"observed peak rank active QPs {qp_peaks['max_active_qps']} exceeds max_concurrent_qps={lim_c}")
        if isinstance(lim_t, int) and qp_peaks['max_cumulative_qps'] > lim_t:
            errors.append(f"observed cumulative rank QPs {qp_peaks['max_cumulative_qps']} exceeds max_total_qps_per_rank={lim_t}")
    result = {'valid': not errors, 'errors': errors, 'qps': len(flows),
              'total_payload_bytes': total, 'expected_payload_bytes': expected_bytes,
              'observed_rank_qp_peaks': qp_peaks,
              'stages': observed_stages,
              'scope': 'observed QP identity/bytes, per-rank concurrency peaks and DAG dependency timing; symbolic payload values only'}
    if isinstance(plan.get('cell_coordinates'), list) and observed_stages:
        by_ch = {}
        for row in observed_stages:
            ch = row.get('channel', 0)
            info = by_ch.setdefault(ch, {'channel': ch, 'cells': 0, 'qps': 0, 'payload_bytes': 0,
                                         'first_start_ns': None, 'completion_ns': None})
            info['cells'] += 1
            info['qps'] += row['qps']
            info['payload_bytes'] += row['payload_bytes']
            if row['start_ns'] is not None:
                info['first_start_ns'] = row['start_ns'] if info['first_start_ns'] is None else min(info['first_start_ns'], row['start_ns'])
            if row['completion_ns'] is not None:
                info['completion_ns'] = row['completion_ns'] if info['completion_ns'] is None else max(info['completion_ns'], row['completion_ns'])
        result['channels'] = plan.get('channels', 1)
        result['channel_summary'] = [by_ch[ch] for ch in sorted(by_ch)]
    _save(folder/'replay_audit.json', result)
    return result
