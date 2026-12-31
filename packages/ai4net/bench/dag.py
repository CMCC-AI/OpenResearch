"""Strict dependency-stage / 2D (stage, channel) contract and symbolic provenance audit.

Supports both:
  - v1 1D stage schedules: fixed uniform task pieces + stage-level `dependonstage`
  - v2 2D schedules: discrete non-uniform `partition` (bounded by `min_chunk_bytes`
    with globally aligned byte ranges for valid reduction) + 2D `(stage, channel)`
    cells with `dependon: [[stage, channel], ...]`

Only explicit dependencies create ordering. Unordered cells may overlap, so
conflicting state accesses are rejected; same-cell sends read the pre-cell
snapshot. No numeric GPU execution or physical multi-rail pinning.
"""
import copy
import json
import math
from collections import defaultdict

import networkx as nx

from .algorithms import generate
from .topology import create, describe, from_description, scenario


def _integer(value, low, high, label):
    if type(value) is not int or not low <= value < high:
        raise ValueError(label + ' must be a bounded integer (booleans forbidden)')


def _fields(value, expected, label):
    if not isinstance(value, dict) or set(value) != set(expected):
        raise ValueError(label + ' fields must be exactly ' + ', '.join(expected))


def default_qp_caps(topology):
    """Compute topology-aware default per-rank QP concurrency caps.

    - Direct multi-port rank mesh (`fullmesh`, no switches): cap_dir = n - 1.
    - Switch-attached single-NIC topologies: cap_dir = min(n - 1, max(4, min(8, 2 * d_up))),
      where d_up is the access switch fabric uplink degree (ECMP path width).
    - Default combined active QPs per rank: 2 * cap_dir (full-duplex symmetric).
    """
    n = topology['n']
    g = topology['g']
    switches = [u for u, d in g.nodes(data=True) if d.get('role') == 'switch']
    if not switches:
        cap_dir = n - 1
    else:
        access_switches = {
            v for r in range(n) if r in g
            for v in g.neighbors(r)
            if g.nodes[v].get('role') == 'switch' and g[r][v].get('role') == 'access'
        }
        uplink_degrees = [
            sum(1 for nbr in g.neighbors(sw) if g[sw][nbr].get('role') == 'fabric')
            for sw in access_switches
        ]
        d_up = max(uplink_degrees, default=1)
        cap_dir = min(n - 1, max(4, min(8, 2 * d_up)))
    return cap_dir, cap_dir, 2 * cap_dir


def make_task(op, n, size, kind, pieces=1, scenario_name=None, bw=100,
              min_chunk_bytes=None, max_channels=16, max_slices=16,
              max_sends=None, max_recvs=None,
              max_concurrent_qps=None, max_total_qps_per_rank=None):
    if op not in ('allgather', 'allreduce'):
        raise ValueError('supported operations: allgather, allreduce')
    if type(n) is not int or not 2 <= n <= 256 or type(size) is not int or size <= 0:
        raise ValueError('require 2..64 ranks and positive integer input bytes')
    if type(pieces) is not int or not 1 <= pieces <= 64:
        raise ValueError('pieces must be an integer in 1..64')
    if type(bw) is not int or bw <= 0:
        raise ValueError('bw must be a positive integer Gbps')
    chunks = pieces * (n if op == 'allreduce' else 1)
    if size % chunks:
        raise ValueError('input bytes must be divisible by the fixed chunk count')
    default_atom = size // chunks
    if min_chunk_bytes is None:
        min_chunk_bytes = min(64, default_atom)
    else:
        _integer(min_chunk_bytes, 1, default_atom + 1, 'min_chunk_bytes')
    _integer(max_channels, 1, 65, 'max_channels')
    _integer(max_slices, 1, 65, 'max_slices')
    align_bytes = math.gcd(default_atom, min(64, min_chunk_bytes))
    topo = create(kind, n, bw=bw)
    if scenario_name is not None:
        topo = scenario(topo, scenario_name)
    def_sends, def_recvs, _ = default_qp_caps(topo)
    explicit_cap = any(v is not None for v in (max_sends, max_recvs, max_concurrent_qps))
    max_sends = def_sends if max_sends is None else max_sends
    max_recvs = def_recvs if max_recvs is None else max_recvs
    _integer(max_sends, 1, 65536, 'max_sends')
    _integer(max_recvs, 1, 65536, 'max_recvs')
    if max_concurrent_qps is None:
        max_concurrent_qps = max_sends + max_recvs
    else:
        _integer(max_concurrent_qps, 1, 131072, 'max_concurrent_qps')
    if max_total_qps_per_rank is not None:
        _integer(max_total_qps_per_rank, 1, 65536, 'max_total_qps_per_rank')
    return {'op': op, 'n': n, 'input_bytes_per_rank': size, 'pieces': pieces,
            'max_sends': max_sends, 'max_recvs': max_recvs,
            'topology': describe(topo),
            'execution': {'mode': 'dependency_dag', 'dsl_version': 2,
                          'max_stages': 256,
                          'max_channels': max_channels,
                          'max_cells': min(4096, 256 * max_channels),
                          'min_chunk_bytes': min_chunk_bytes,
                          'chunk_align_bytes': align_bytes,
                          'max_slices': max_slices,
                          'qp_cap_policy': 'explicit' if explicit_cap else 'topology_auto',
                          'max_concurrent_qps': max_concurrent_qps,
                          'max_total_qps_per_rank': max_total_qps_per_rank,
                          'allow_nonuniform_partition': True,
                          'multi_rail_pinning': False,
                          'launch_ns_per_stage': 6000,
                          'stage_semantics': 'IDs are labels; 1D dependonstage or 2D [stage, channel] dependon orders execution',
                          'shared_endpoint_injection_cap': max_concurrent_qps,
                          'gpu_compute': False, 'payload_values': 'symbolic',
                          'concurrency': 'maximum weighted antichain of dependency DAG'}}


def atom_bytes(task):
    return task['input_bytes_per_rank'] // (task['pieces'] * (task['n'] if task['op'] == 'allreduce' else 1))


def quantize_sizes(total_bytes, weights, min_chunk_bytes, align_bytes=1):
    """Deterministically map positive integer weights to discrete aligned byte sizes.

    Guarantees:
      1. Every output size is a positive int multiple of `align_bytes`
      2. Every output size >= `min_chunk_bytes` (discrete minimum chunk floor)
      3. Sum of output sizes == `total_bytes` (exact conservation)
      4. Monotone in weights (larger weight never receives fewer bytes)
    """
    if type(total_bytes) is not int or total_bytes <= 0:
        raise ValueError('total_bytes must be a positive integer')
    if type(min_chunk_bytes) is not int or min_chunk_bytes <= 0:
        raise ValueError('min_chunk_bytes must be a positive integer')
    if type(align_bytes) is not int or align_bytes <= 0 or total_bytes % align_bytes != 0:
        raise ValueError('total_bytes must be divisible by align_bytes')
    if not isinstance(weights, list) or not weights:
        raise ValueError('weights must be a nonempty list of positive integers')
    for w in weights:
        _integer(w, 1, 10**9 + 1, 'partition weight')
    k = len(weights)
    total_quanta = total_bytes // align_bytes
    min_quanta = (min_chunk_bytes + align_bytes - 1) // align_bytes
    if k * min_quanta > total_quanta:
        raise ValueError(
            f'cannot split {total_bytes} bytes into {k} slices under min_chunk_bytes={min_chunk_bytes}'
        )
    quanta = [0] * k
    active = set(range(k))
    rem_quanta = total_quanta
    while active:
        w_sum = sum(weights[i] for i in active)
        targets = {i: rem_quanta * weights[i] / w_sum for i in active}
        clamped = [i for i in active if targets[i] < min_quanta]
        if not clamped:
            floors = {i: max(min_quanta, int(math.floor(targets[i]))) for i in active}
            leftover = rem_quanta - sum(floors.values())
            if leftover < 0:
                # Guard floating rounding edge cases
                order = sorted(active, key=lambda i: (targets[i] - floors[i], weights[i], -i))
                for i in order[: -leftover]:
                    floors[i] -= 1
                leftover = 0
            order = sorted(active, key=lambda i: (targets[i] - floors[i], weights[i], -i), reverse=True)
            for i in order[:leftover]:
                floors[i] += 1
            for i, q in floors.items():
                quanta[i] = q
            break
        for i in clamped:
            quanta[i] = min_quanta
            active.remove(i)
            rem_quanta -= min_quanta
    sizes = [q * align_bytes for q in quanta]
    if sum(sizes) != total_bytes or any(s < min_chunk_bytes or s % align_bytes != 0 for s in sizes):
        raise ValueError('discrete quantization failed conservation or min_chunk_bytes check')
    return sizes


def _validate_explicit_sizes(sizes, total_bytes, min_chunk_bytes, align_bytes, max_len, label):
    if not isinstance(sizes, list) or not 1 <= len(sizes) <= max_len:
        raise ValueError(f'{label} must be a list of 1..{max_len} integers')
    for b in sizes:
        _integer(b, 1, total_bytes + 1, label)
        if b < min_chunk_bytes:
            raise ValueError(f'{label} entry {b} violates min_chunk_bytes={min_chunk_bytes}')
        if b % align_bytes != 0:
            raise ValueError(f'{label} entry {b} is not aligned to {align_bytes} bytes')
    if sum(sizes) != total_bytes:
        raise ValueError(f'{label} sum {sum(sizes)} does not equal required {total_bytes} bytes')
    return list(sizes)


def _task_min_and_align(task):
    exec_cfg = task.get('execution', {})
    default_atom = atom_bytes(task)
    min_cb = exec_cfg.get('min_chunk_bytes', min(64, default_atom))
    align_cb = exec_cfg.get('chunk_align_bytes', math.gcd(default_atom, min(64, min_cb)))
    max_slices = exec_cfg.get('max_slices', 64)
    return min_cb, align_cb, max_slices


def resolve_partition(raw_partition, task):
    """Resolve uniform or non-uniform discrete partition and global byte ranges."""
    op, n, size = task['op'], task['n'], task['input_bytes_per_rank']
    min_cb, align_cb, max_slices = _task_min_and_align(task)
    if raw_partition is None:
        pieces = task['pieces']
        atom = atom_bytes(task)
        if op == 'allgather':
            chunk_bytes = {f'{r}:{p}': atom for r in range(n) for p in range(pieces)}
            intervals = {f'{r}:{p}': [p * atom, (p + 1) * atom] for r in range(n) for p in range(pieces)}
            return {
                'is_custom': False,
                'chunk_bytes': chunk_bytes,
                'intervals': intervals,
                'atom_bytes': atom,
                'pieces_per_unit': pieces,
                'logical_chunks': n,
                'spec': {
                    'mode': 'task_uniform',
                    'declared': None,
                    'min_chunk_bytes': min_cb,
                    'chunk_align_bytes': align_cb,
                    'piece_bytes': [atom] * pieces,
                    'chunk_bytes': chunk_bytes,
                },
            }
        keys = [str(c) if pieces == 1 else f'{c}:{p}' for c in range(n) for p in range(pieces)]
        chunk_bytes = {k: atom for k in keys}
        intervals = {}
        offset = 0
        for k in keys:
            intervals[k] = [offset, offset + atom]
            offset += atom
        return {
            'is_custom': False,
            'chunk_bytes': chunk_bytes,
            'intervals': intervals,
            'atom_bytes': atom,
            'pieces_per_unit': pieces,
            'logical_chunks': n,
            'spec': {
                'mode': 'task_uniform',
                'declared': None,
                'min_chunk_bytes': min_cb,
                'chunk_align_bytes': align_cb,
                'logical_chunk_bytes': [size // n] * n,
                'chunk_bytes': chunk_bytes,
                'global_byte_intervals': intervals,
            },
        }

    if not task.get('execution', {}).get('allow_nonuniform_partition', True):
        raise ValueError('task contract forbids custom/non-uniform partition')
    if not isinstance(raw_partition, dict) or not raw_partition:
        raise ValueError('partition must be a nonempty JSON object')

    if op == 'allgather':
        allowed_keys = {'piece_bytes', 'piece_weights'}
        if not set(raw_partition) <= allowed_keys or len(raw_partition) != 1:
            raise ValueError('AllGather partition must specify exactly piece_bytes or piece_weights')
        if 'piece_bytes' in raw_partition:
            p_sizes = _validate_explicit_sizes(
                raw_partition['piece_bytes'], size, min_cb, align_cb, max_slices, 'piece_bytes'
            )
            declared = {'piece_bytes': list(p_sizes)}
        else:
            weights = raw_partition['piece_weights']
            if not isinstance(weights, list) or not 1 <= len(weights) <= max_slices:
                raise ValueError(f'piece_weights must be a list of 1..{max_slices} positive integers')
            p_sizes = quantize_sizes(size, weights, min_cb, align_cb)
            declared = {'piece_weights': [int(w) for w in weights]}
        k_pieces = len(p_sizes)
        chunk_bytes = {}
        intervals = {}
        for r in range(n):
            offset = 0
            for p, b in enumerate(p_sizes):
                key = f'{r}:{p}'
                chunk_bytes[key] = b
                intervals[key] = [offset, offset + b]
                offset += b
            if offset != size:
                raise ValueError('origin slice byte conservation failed')
        unique_sizes = set(p_sizes)
        atom = next(iter(unique_sizes)) if len(unique_sizes) == 1 else None
        return {
            'is_custom': True,
            'chunk_bytes': chunk_bytes,
            'intervals': intervals,
            'atom_bytes': atom,
            'pieces_per_unit': k_pieces,
            'logical_chunks': n,
            'spec': {
                'mode': 'nonuniform' if len(unique_sizes) > 1 else 'custom_uniform',
                'declared': declared,
                'min_chunk_bytes': min_cb,
                'chunk_align_bytes': align_cb,
                'piece_bytes': p_sizes,
                'chunk_bytes': chunk_bytes,
            },
        }

    # AllReduce: global byte-range alignment across all N ranks is mandatory for reduction
    allowed_keys = {'chunk_bytes', 'chunk_weights', 'piece_bytes', 'piece_weights'}
    if not set(raw_partition) <= allowed_keys:
        raise ValueError('AllReduce partition allows only chunk_bytes, chunk_weights, piece_bytes, piece_weights')
    if 'chunk_bytes' in raw_partition and 'chunk_weights' in raw_partition:
        raise ValueError('cannot specify both chunk_bytes and chunk_weights')
    if 'piece_bytes' in raw_partition and 'piece_weights' in raw_partition:
        raise ValueError('cannot specify both piece_bytes and piece_weights')

    max_chunks = max(n, max_slices)
    declared = {}
    if 'chunk_bytes' in raw_partition:
        c_sizes = _validate_explicit_sizes(
            raw_partition['chunk_bytes'], size, min_cb, align_cb, max_chunks, 'chunk_bytes'
        )
        declared['chunk_bytes'] = list(c_sizes)
    elif 'chunk_weights' in raw_partition:
        c_weights = raw_partition['chunk_weights']
        if not isinstance(c_weights, list) or not 1 <= len(c_weights) <= max_chunks:
            raise ValueError(f'chunk_weights must be a list of 1..{max_chunks} positive integers')
        c_sizes = quantize_sizes(size, c_weights, min_cb, align_cb)
        declared['chunk_weights'] = [int(w) for w in c_weights]
    else:
        if size % n != 0:
            raise ValueError('input_bytes_per_rank must be divisible by n when chunk_bytes/chunk_weights omitted')
        c_sizes = _validate_explicit_sizes([size // n] * n, size, min_cb, align_cb, max_chunks, 'default_chunks')

    if 'piece_bytes' in raw_partition:
        if len(set(c_sizes)) != 1:
            raise ValueError('piece_bytes requires uniform logical chunk sizes; use piece_weights for heterogeneous chunks')
        sub = _validate_explicit_sizes(
            raw_partition['piece_bytes'], c_sizes[0], min_cb, align_cb, max_slices, 'piece_bytes'
        )
        per_chunk_pieces = [list(sub) for _ in c_sizes]
        declared['piece_bytes'] = list(sub)
        has_subpieces = True
    elif 'piece_weights' in raw_partition:
        p_weights = raw_partition['piece_weights']
        if not isinstance(p_weights, list) or not 1 <= len(p_weights) <= max_slices:
            raise ValueError(f'piece_weights must be a list of 1..{max_slices} positive integers')
        per_chunk_pieces = [quantize_sizes(c_b, p_weights, min_cb, align_cb) for c_b in c_sizes]
        declared['piece_weights'] = [int(w) for w in p_weights]
        has_subpieces = True
    else:
        per_chunk_pieces = [[c_b] for c_b in c_sizes]
        has_subpieces = False

    k_pieces = len(per_chunk_pieces[0])
    use_compound_key = has_subpieces and k_pieces > 1
    chunk_bytes = {}
    intervals = {}
    offset = 0
    for c_idx, p_list in enumerate(per_chunk_pieces):
        for p_idx, b in enumerate(p_list):
            key = f'{c_idx}:{p_idx}' if use_compound_key else str(c_idx)
            chunk_bytes[key] = b
            intervals[key] = [offset, offset + b]
            offset += b
    if offset != size:
        raise ValueError('AllReduce global byte interval conservation failed')
    unique_sizes = set(chunk_bytes.values())
    atom = next(iter(unique_sizes)) if len(unique_sizes) == 1 else None
    return {
        'is_custom': True,
        'chunk_bytes': chunk_bytes,
        'intervals': intervals,
        'atom_bytes': atom,
        'pieces_per_unit': k_pieces,
        'logical_chunks': len(c_sizes),
        'spec': {
            'mode': 'nonuniform' if len(unique_sizes) > 1 else 'custom_uniform',
            'declared': declared,
            'min_chunk_bytes': min_cb,
            'chunk_align_bytes': align_cb,
            'logical_chunk_bytes': c_sizes,
            'chunk_bytes': chunk_bytes,
            'global_byte_intervals': intervals,
        },
    }


def chunk_state(task, partition=None):
    """Each key is a disjoint byte range shared identically across ranks for reduction."""
    n = task['n']
    if partition is None:
        pieces = task['pieces']
        if task['op'] == 'allgather':
            return [{f'{r}:{p}': {r} for p in range(pieces)} for r in range(n)]
        keys = [str(c) if pieces == 1 else f'{c}:{p}' for c in range(n) for p in range(pieces)]
        return [{key: {r} for key in keys} for r in range(n)]
    keys = list(partition['chunk_bytes'])
    if task['op'] == 'allgather':
        return [{k: {r} for k in keys if int(k.split(':')[0]) == r} for r in range(n)]
    return [{key: {r} for key in keys} for r in range(n)]


def chunk_layout(task, partition=None):
    """Byte offsets are rank-local input offsets, not message addresses."""
    min_cb, align_cb, max_slices = _task_min_and_align(task)
    if partition is None:
        atom = atom_bytes(task)
        if task['op'] == 'allgather':
            return {'key_format': 'origin:piece', 'pieces_per_origin': task['pieces'],
                    'atom_bytes': atom, 'min_chunk_bytes': min_cb,
                    'chunk_align_bytes': align_cb, 'max_slices': max_slices,
                    'offset_formula': 'piece * atom_bytes',
                    'input_bytes_per_rank': task['input_bytes_per_rank']}
        return {'key_format': 'chunk' if task['pieces'] == 1 else 'chunk:piece',
                'logical_chunks': task['n'], 'pieces_per_chunk': task['pieces'],
                'atom_bytes': atom, 'min_chunk_bytes': min_cb,
                'chunk_align_bytes': align_cb, 'max_slices': max_slices,
                'offset_formula': '(chunk * pieces + piece) * atom_bytes',
                'input_bytes_per_rank': task['input_bytes_per_rank']}
    return {
        'key_format': 'origin:piece' if task['op'] == 'allgather' else (
            'chunk:piece' if any(':' in k for k in partition['chunk_bytes']) else 'chunk'
        ),
        'logical_chunks': partition['logical_chunks'],
        'pieces_per_unit': partition['pieces_per_unit'],
        'atom_bytes': partition['atom_bytes'],
        'min_chunk_bytes': min_cb,
        'chunk_align_bytes': align_cb,
        'chunk_bytes': copy.deepcopy(partition['chunk_bytes']),
        'byte_intervals': copy.deepcopy(partition['intervals']),
        'input_bytes_per_rank': task['input_bytes_per_rank'],
    }


def ring_candidate(task, parallel=False):
    """Deterministic fixture/baseline; lifting replicates data, never searches."""
    old = generate(task['op'], 'ring', task['n'], task['input_bytes_per_rank'])
    pieces = task['pieces']
    if pieces == 1:
        return from_legacy(old)
    count = len(old['stages'])
    if parallel and count * pieces > task['execution']['max_stages']:
        raise ValueError('parallel ring fixture exceeds max_stages; use fewer pieces')
    stages = []
    for piece in range(pieces):
        for level, flows in enumerate(old['stages']):
            ident = piece * count + level if parallel else level
            transfers = []
            for flow in flows:
                data = {(key.split(':')[0] + ':' + str(piece)): copy.deepcopy(v) for key, v in flow['data'].items()}
                transfers.append(dict(src=flow['src'], dst=flow['dst'], data=data, merge=flow['merge']))
            if not parallel and piece:
                stages[level]['transfers'].extend(transfers)
            else:
                stages.append({'stage': ident, 'dependonstage': [ident - 1] if level else [], 'transfers': transfers})
    return {'name': 'parallel-piece-ring' if parallel else 'chunked-ring',
            'rationale': 'Fixed-size disjoint pieces; deterministic baseline/fixture, not model discovery.',
            'stages': stages}


def _graph(stages):
    count = len(stages)
    graph = nx.DiGraph()
    graph.add_nodes_from(range(count))
    for stage in stages:
        ident = stage['stage']
        deps = stage['dependonstage']
        if not isinstance(deps, list) or len(deps) != len(set(deps)):
            raise ValueError('dependonstage must be a list of unique stage IDs')
        for dep in deps:
            _integer(dep, 0, count, 'dependency')
            if dep == ident:
                raise ValueError('stage cannot depend on itself')
            graph.add_edge(dep, ident)
    if not nx.is_directed_acyclic_graph(graph):
        raise ValueError('cyclic stage dependencies')
    return graph


def _maximum_concurrent_weight(graph, weights):
    """Weighted Dilworth: maximum antichain weight via capacitated matching.

    A transfer cell stays active until its last QP completes. Concurrent cells
    form an antichain, so this bounds all possible runtime interleavings.
    """
    total = sum(weights.values())
    if not total:
        return 0
    flow = nx.DiGraph()
    source, sink = 'source', 'sink'
    flow.add_nodes_from((source, sink))
    for u, weight in weights.items():
        if not weight:
            continue
        flow.add_edge(source, ('left', u), capacity=weight)
        flow.add_edge(('right', u), sink, capacity=weight)
        for v in nx.descendants(graph, u):
            if weights.get(v, 0):
                flow.add_edge(('left', u), ('right', v), capacity=total + 1)
    return total - int(nx.maximum_flow_value(flow, source, sink))


def _validate_transfers(transfers, n, op, allowed_keys):
    if not isinstance(transfers, list) or not transfers:
        raise ValueError('stage must contain nonempty transfers')
    if len(transfers) > n * n * max(n, len(allowed_keys)):
        raise ValueError('too many transfers')
    for transfer in transfers:
        if not isinstance(transfer, dict):
            raise ValueError('transfer must be a JSON object')
        keys_set = set(transfer)
        if keys_set == {'src', 'dst', 'data', 'merge'}:
            compact = False
        elif keys_set == {'src', 'dst', 'chunks', 'merge'}:
            compact = True
        else:
            raise ValueError('transfer fields must be exactly src, dst, data (or chunks), merge')
        for endpoint in ('src', 'dst'):
            _integer(transfer[endpoint], 0, n, endpoint)
        if transfer['src'] == transfer['dst']:
            raise ValueError('self transfer is forbidden')
        if type(transfer['merge']) is not bool:
            raise ValueError('merge must be boolean')
        if op == 'allgather' and transfer['merge']:
            raise ValueError('AllGather cannot reduce')
        if compact:
            chunks = transfer['chunks']
            if not isinstance(chunks, list) or not chunks:
                raise ValueError('chunks must be a nonempty list of chunk keys')
            if any(not isinstance(k, str) for k in chunks) or len(chunks) != len(set(chunks)):
                raise ValueError('chunks must contain unique string chunk keys')
            if not set(chunks) <= allowed_keys:
                raise ValueError('invalid chunk keys')
        else:
            data = transfer['data']
            if not isinstance(data, dict) or not data or not set(data) <= allowed_keys:
                raise ValueError('invalid chunk keys')
            for contributors in data.values():
                if not isinstance(contributors, list) or not contributors:
                    raise ValueError('contributors must be a nonempty list')
                for rank in contributors:
                    _integer(rank, 0, n, 'contributor')
                if len(contributors) != len(set(contributors)):
                    raise ValueError('duplicate contribution')


def _resolve_macro_keys(part, op, chunks=None, slices=None, keys=None):
    allowed = set(part['chunk_bytes'])
    has_colon = any(':' in k for k in allowed)
    if keys is not None:
        if not isinstance(keys, list) or not keys or any(not isinstance(k, str) for k in keys):
            raise ValueError('macro keys must be a nonempty list of strings')
        if len(keys) != len(set(keys)) or not set(keys) <= allowed:
            raise ValueError('macro keys contain invalid or duplicate chunk keys')
        return list(keys)
    n_slices = part['pieces_per_unit']
    if slices is None:
        use_slices = list(range(n_slices))
    else:
        if not isinstance(slices, list) or not slices:
            raise ValueError('macro slices must be a nonempty list')
        for s in slices:
            _integer(s, 0, n_slices, 'macro slice')
        if len(slices) != len(set(slices)):
            raise ValueError('duplicate macro slice')
        use_slices = list(slices)
    n_chunks = part['logical_chunks']
    if chunks is None:
        use_chunks = list(range(n_chunks))
    else:
        if not isinstance(chunks, list) or not chunks:
            raise ValueError('macro chunks must be a nonempty list')
        for c in chunks:
            _integer(c, 0, n_chunks, 'macro chunk')
        if len(chunks) != len(set(chunks)):
            raise ValueError('duplicate macro chunk')
        use_chunks = list(chunks)
    if op == 'allgather' or has_colon:
        out = [f'{c}:{s}' for c in use_chunks for s in use_slices]
    else:
        out = [str(c) for c in use_chunks]
    if not out or not set(out) <= allowed:
        raise ValueError('macro resolved invalid chunk keys')
    return out


def _expand_macros(raw_macros, task, part, has_2d, channels):
    """Deterministically expand compact collective macros into standard stage/cell dicts."""
    if not isinstance(raw_macros, list) or not raw_macros:
        raise ValueError('macros must be a nonempty list when provided')
    op, n = task['op'], task['n']
    exec_cfg = task.get('execution', {})
    max_stages = exec_cfg.get('max_stages', 256)
    allowed = set(part['chunk_bytes'])
    has_colon = any(':' in k for k in allowed)
    n_slices = part['pieces_per_unit']
    n_chunks = part['logical_chunks']
    if len(raw_macros) > 256:
        raise ValueError('too many macros')

    def fmt_unit_keys(unit_ids, use_slices):
        if op == 'allgather' or has_colon:
            ks = [f'{u}:{s}' for u in unit_ids for s in use_slices]
        else:
            ks = [str(u) for u in unit_ids]
        if not ks or not set(ks) <= allowed:
            raise ValueError('macro generated invalid chunk keys')
        return ks

    def parse_slices(val):
        if val is None:
            return list(range(n_slices))
        if not isinstance(val, list) or not val:
            raise ValueError('macro slices must be a nonempty list')
        for s in val:
            _integer(s, 0, n_slices, 'macro slice')
        if len(val) != len(set(val)):
            raise ValueError('duplicate macro slice')
        return list(val)

    def parse_ranks(val, label):
        if not isinstance(val, list) or len(val) < 2:
            raise ValueError(f'{label} must be a list of at least 2 distinct ranks')
        for r in val:
            _integer(r, 0, n, label)
        if len(val) != len(set(val)):
            raise ValueError(f'duplicate rank in {label}')
        return list(val)

    def make_cell(st, ch, deps, transfers):
        if has_2d:
            return {'stage': st, 'channel': ch, 'dependon': deps, 'transfers': transfers}
        return {'stage': st, 'dependonstage': deps, 'transfers': transfers}

    expanded = []
    for macro in raw_macros:
        if not isinstance(macro, dict) or 'op_macro' not in macro:
            raise ValueError('each macro must be an object with op_macro')
        kind = macro['op_macro']
        ch = macro.get('channel', 0)
        if has_2d:
            _integer(ch, 0, channels, 'macro channel')
        else:
            if 'channel' in macro and ch != 0:
                raise ValueError('macro channel requires top-level channels declaration')
            ch = 0
        start_stage = macro.get('start_stage', 0)
        _integer(start_stage, 0, max_stages, 'macro start_stage')
        if has_2d:
            init_deps = copy.deepcopy(macro.get('dependon', []))
            if 'dependonstage' in macro:
                raise ValueError('use dependon (not dependonstage) in 2D channel mode')
        else:
            init_deps = copy.deepcopy(macro.get('dependonstage', macro.get('dependon', [])))

        step_transfers = []
        if kind == 'ring_pipeline':
            allowed_fields = {'op_macro', 'order', 'phase', 'channel', 'start_stage',
                              'dependon', 'dependonstage', 'slices', 'chunks', 'origin_groups'}
            if not set(macro) <= allowed_fields:
                raise ValueError('unexpected fields in ring_pipeline macro')
            order = parse_ranks(macro.get('order'), 'ring_pipeline order')
            phase = macro.get('phase')
            if phase not in ('allgather', 'reduce_scatter', 'allreduce'):
                raise ValueError('ring_pipeline phase must be allgather, reduce_scatter, or allreduce')
            use_slices = parse_slices(macro.get('slices'))
            m = len(order)
            if phase == 'allgather':
                if 'origin_groups' in macro:
                    og = macro['origin_groups']
                    if not isinstance(og, list) or len(og) != m:
                        raise ValueError('origin_groups must have the same length as order')
                    groups = []
                    for g in og:
                        if not isinstance(g, list) or not g:
                            raise ValueError('each origin_groups entry must be a nonempty list')
                        for r in g:
                            _integer(r, 0, n_chunks, 'origin_groups entry')
                        groups.append(list(g))
                elif 'chunks' in macro:
                    ch_list = macro['chunks']
                    if not isinstance(ch_list, list) or len(ch_list) != m:
                        raise ValueError('ring_pipeline chunks must have the same length as order')
                    groups = []
                    for item in ch_list:
                        if isinstance(item, list):
                            if not item:
                                raise ValueError('empty chunk group in ring_pipeline')
                            for c in item:
                                _integer(c, 0, n_chunks, 'ring_pipeline chunk')
                            groups.append(list(item))
                        else:
                            _integer(item, 0, n_chunks, 'ring_pipeline chunk')
                            groups.append([item])
                else:
                    if op == 'allreduce' and m != n_chunks:
                        raise ValueError('ring_pipeline allgather on allreduce requires chunks when len(order) != logical_chunks')
                    groups = [[r] for r in order]
                for step in range(m - 1):
                    transfers = []
                    for i, src in enumerate(order):
                        dst = order[(i + 1) % m]
                        ks = fmt_unit_keys(groups[(i - step) % m], use_slices)
                        transfers.append({'src': src, 'dst': dst, 'chunks': ks, 'merge': False})
                    step_transfers.append(transfers)
            else:
                if op != 'allreduce':
                    raise ValueError('ring_pipeline reduce_scatter/allreduce requires allreduce task')
                if 'chunks' in macro:
                    ch_list = macro['chunks']
                    if not isinstance(ch_list, list) or len(ch_list) != m:
                        raise ValueError('ring_pipeline chunks must have the same length as order')
                    groups = []
                    for item in ch_list:
                        if isinstance(item, list):
                            if not item:
                                raise ValueError('empty chunk group in ring_pipeline')
                            for c in item:
                                _integer(c, 0, n_chunks, 'ring_pipeline chunk')
                            groups.append(list(item))
                        else:
                            _integer(item, 0, n_chunks, 'ring_pipeline chunk')
                            groups.append([item])
                else:
                    if m != n_chunks:
                        raise ValueError('ring_pipeline requires explicit chunks when len(order) != logical_chunks')
                    groups = [[r] for r in order]
                for step in range(m - 1):
                    transfers = []
                    for i, src in enumerate(order):
                        dst = order[(i + 1) % m]
                        ks = fmt_unit_keys(groups[(i - step - 1) % m], use_slices)
                        transfers.append({'src': src, 'dst': dst, 'chunks': ks, 'merge': True})
                    step_transfers.append(transfers)
                if phase == 'allreduce':
                    for step in range(m - 1):
                        transfers = []
                        for i, src in enumerate(order):
                            dst = order[(i + 1) % m]
                            ks = fmt_unit_keys(groups[(i - step) % m], use_slices)
                            transfers.append({'src': src, 'dst': dst, 'chunks': ks, 'merge': False})
                        step_transfers.append(transfers)

        elif kind in ('tree_reduce', 'tree_broadcast'):
            allowed_fields = {'op_macro', 'edges', 'keys', 'chunks', 'slices',
                              'channel', 'start_stage', 'dependon', 'dependonstage'}
            if not set(macro) <= allowed_fields:
                raise ValueError(f'unexpected fields in {kind} macro')
            if kind == 'tree_reduce' and op != 'allreduce':
                raise ValueError('tree_reduce macro requires allreduce task')
            raw_edges = macro.get('edges')
            if not isinstance(raw_edges, list) or not raw_edges:
                raise ValueError(f'{kind} edges must be a nonempty list of [parent, child] pairs')
            tree = nx.DiGraph()
            edge_pairs = []
            for edge in raw_edges:
                if not isinstance(edge, list) or len(edge) != 2:
                    raise ValueError(f'{kind} edge must be [parent, child]')
                p, c = edge[0], edge[1]
                _integer(p, 0, n, 'tree parent')
                _integer(c, 0, n, 'tree child')
                if p == c:
                    raise ValueError('tree self edge is forbidden')
                if tree.has_edge(p, c):
                    raise ValueError('duplicate tree edge')
                tree.add_edge(p, c)
                edge_pairs.append((p, c))
            if not nx.is_arborescence(tree):
                raise ValueError(f'{kind} edges must form a valid rooted directed tree')
            root_node = next(u for u in tree.nodes if tree.in_degree(u) == 0)
            depths = nx.single_source_shortest_path_length(tree, root_node)
            max_depth = max(depths.values())
            ks = _resolve_macro_keys(part, op, chunks=macro.get('chunks'),
                                     slices=macro.get('slices'), keys=macro.get('keys'))
            if kind == 'tree_reduce':
                for d in range(max_depth, 0, -1):
                    transfers = [
                        {'src': c, 'dst': p, 'chunks': list(ks), 'merge': True}
                        for p, c in edge_pairs if depths[c] == d
                    ]
                    if transfers:
                        step_transfers.append(transfers)
            else:
                for d in range(1, max_depth + 1):
                    transfers = [
                        {'src': p, 'dst': c, 'chunks': list(ks), 'merge': False}
                        for p, c in edge_pairs if depths[c] == d
                    ]
                    if transfers:
                        step_transfers.append(transfers)

        elif kind == 'direct_exchange':
            allowed_fields = {'op_macro', 'ranks', 'keys_by_src', 'slices', 'chunks', 'keys',
                              'merge', 'staggered', 'channel', 'start_stage', 'dependon', 'dependonstage'}
            if not set(macro) <= allowed_fields:
                raise ValueError('unexpected fields in direct_exchange macro')
            ranks = parse_ranks(macro.get('ranks'), 'direct_exchange ranks')
            merge = macro.get('merge', False)
            if type(merge) is not bool:
                raise ValueError('direct_exchange merge must be boolean')
            if op == 'allgather' and merge:
                raise ValueError('AllGather cannot reduce')
            staggered = macro.get('staggered', True)
            if type(staggered) is not bool:
                raise ValueError('direct_exchange staggered must be boolean')
            m = len(ranks)
            keys_by_src = macro.get('keys_by_src')
            if keys_by_src is not None:
                if not isinstance(keys_by_src, dict):
                    raise ValueError('keys_by_src must be a JSON object mapping str(rank) -> chunk keys')
                src_keys = {}
                for r in ranks:
                    rk = keys_by_src.get(str(r))
                    if not isinstance(rk, list) or not rk or not set(rk) <= allowed:
                        raise ValueError(f'keys_by_src missing or invalid keys for rank {r}')
                    src_keys[r] = list(rk)
            elif op == 'allgather':
                use_slices = parse_slices(macro.get('slices'))
                src_keys = {r: fmt_unit_keys([r], use_slices) for r in ranks}
            else:
                ks = _resolve_macro_keys(part, op, chunks=macro.get('chunks'),
                                         slices=macro.get('slices'), keys=macro.get('keys'))
                src_keys = {r: list(ks) for r in ranks}
            if staggered:
                for step in range(1, m):
                    transfers = [
                        {'src': ranks[i], 'dst': ranks[(i + step) % m],
                         'chunks': list(src_keys[ranks[i]]), 'merge': merge}
                        for i in range(m)
                    ]
                    step_transfers.append(transfers)
            else:
                transfers = [
                    {'src': src, 'dst': dst, 'chunks': list(src_keys[src]), 'merge': merge}
                    for src in ranks for dst in ranks if src != dst
                ]
                step_transfers.append(transfers)

        elif kind == 'recursive_doubling':
            allowed_fields = {'op_macro', 'ranks', 'phase', 'slices', 'chunks', 'keys',
                              'origin_groups', 'channel', 'start_stage', 'dependon', 'dependonstage'}
            if not set(macro) <= allowed_fields:
                raise ValueError('unexpected fields in recursive_doubling macro')
            ranks = parse_ranks(macro.get('ranks'), 'recursive_doubling ranks')
            m = len(ranks)
            if m & (m - 1) != 0:
                raise ValueError('recursive_doubling requires power-of-two ranks count')
            phase = macro.get('phase')
            if phase not in ('allgather', 'allreduce'):
                raise ValueError('recursive_doubling phase must be allgather or allreduce')
            steps = int(math.log2(m))
            if phase == 'allgather':
                use_slices = parse_slices(macro.get('slices'))
                if 'origin_groups' in macro:
                    og = macro['origin_groups']
                    if not isinstance(og, list) or len(og) != m:
                        raise ValueError('origin_groups must have the same length as ranks')
                    groups = [list(g) for g in og]
                elif 'chunks' in macro:
                    ch_list = macro['chunks']
                    if not isinstance(ch_list, list) or len(ch_list) != m:
                        raise ValueError('recursive_doubling chunks must have the same length as ranks')
                    groups = [list(x) if isinstance(x, list) else [x] for x in ch_list]
                else:
                    groups = [[r] for r in ranks]
                held_idx = [{i} for i in range(m)]
                for k in range(steps):
                    transfers = []
                    for i in range(m):
                        peer = i ^ (1 << k)
                        unit_ids = [u for idx in sorted(held_idx[i]) for u in groups[idx]]
                        ks = fmt_unit_keys(unit_ids, use_slices)
                        transfers.append({'src': ranks[i], 'dst': ranks[peer], 'chunks': ks, 'merge': False})
                    step_transfers.append(transfers)
                    held_idx = [held_idx[i] | held_idx[i ^ (1 << k)] for i in range(m)]
            else:
                if op != 'allreduce':
                    raise ValueError('recursive_doubling allreduce requires allreduce task')
                ks = _resolve_macro_keys(part, op, chunks=macro.get('chunks'),
                                         slices=macro.get('slices'), keys=macro.get('keys'))
                for k in range(steps):
                    transfers = [
                        {'src': ranks[i], 'dst': ranks[i ^ (1 << k)], 'chunks': list(ks), 'merge': True}
                        for i in range(m)
                    ]
                    step_transfers.append(transfers)
        else:
            raise ValueError('unsupported op_macro: ' + str(kind))

        for offset, transfers in enumerate(step_transfers):
            st = start_stage + offset
            if st >= max_stages:
                raise ValueError('macro expansion exceeds max_stages')
            if offset == 0:
                deps = init_deps
            else:
                deps = [[st - 1, ch]] if has_2d else [st - 1]
            expanded.append(make_cell(st, ch, deps, transfers))
    return expanded


def _schema(candidate, task):
    if not isinstance(candidate, dict):
        raise ValueError('candidate must be a JSON object')
    required = {'name', 'rationale'}
    optional = {'stages', 'macros', 'channels', 'partition'}
    if not required <= set(candidate) or not set(candidate) <= (required | optional):
        raise ValueError('candidate fields must be name, rationale, stages and/or macros (with optional channels, partition)')
    if 'stages' not in candidate and 'macros' not in candidate:
        raise ValueError('candidate must specify stages or macros')
    if not isinstance(candidate['name'], str) or not 1 <= len(candidate['name']) <= 128:
        raise ValueError('invalid candidate name')
    if not isinstance(candidate['rationale'], str) or len(candidate['rationale']) > 4000:
        raise ValueError('invalid rationale')

    part = resolve_partition(candidate.get('partition'), task)
    allowed_keys = set(part['chunk_bytes'])
    n = task['n']
    exec_cfg = task.get('execution', {})
    max_stages = exec_cfg.get('max_stages', 256)
    has_2d = 'channels' in candidate

    if not has_2d:
        explicit_stages = candidate.get('stages', [])
        if 'stages' in candidate and not isinstance(explicit_stages, list):
            raise ValueError('stages must be a list')
        expanded = []
        if 'macros' in candidate:
            expanded = _expand_macros(candidate['macros'], task, part, False, 1)
        stages = list(explicit_stages) + expanded
        if not 1 <= len(stages) <= max_stages:
            raise ValueError('invalid stage count')
        for stage in stages:
            _fields(stage, ('stage', 'dependonstage', 'transfers'), 'stage')
            _integer(stage['stage'], 0, len(stages), 'stage')
            if not isinstance(stage['dependonstage'], list):
                raise ValueError('dependonstage must be a list')
            for dep in stage['dependonstage']:
                _integer(dep, 0, len(stages), 'dependency')
            _validate_transfers(stage['transfers'], n, task['op'], allowed_keys)
        ids = [stage['stage'] for stage in stages]
        if sorted(ids) != list(range(len(stages))):
            raise ValueError('stage IDs must be unique and contiguous from 0')
        ordered = sorted(stages, key=lambda s: s['stage'])
        graph = _graph(ordered)
        cells = [
            {
                'exec_id': s['stage'],
                'stage': s['stage'],
                'channel': 0,
                'dependon': [[d, 0] for d in sorted(s['dependonstage'])],
                'dep_exec_ids': sorted(s['dependonstage']),
                'transfers': copy.deepcopy(s['transfers']),
            }
            for s in ordered
        ]
        return cells, graph, part, 1, False

    max_channels = exec_cfg.get('max_channels', 16)
    channels = candidate['channels']
    _integer(channels, 1, max_channels + 1, 'channels')
    max_cells = exec_cfg.get('max_cells', min(4096, max_stages * max_channels))
    explicit_cells = candidate.get('stages', [])
    if 'stages' in candidate and not isinstance(explicit_cells, list):
        raise ValueError('stages must be a list')
    expanded_cells = []
    if 'macros' in candidate:
        expanded_cells = _expand_macros(candidate['macros'], task, part, True, channels)
    raw_cells = list(explicit_cells) + expanded_cells
    if not 1 <= len(raw_cells) <= max_cells:
        raise ValueError('invalid 2D stage-channel cell count')

    seen_coords = set()
    for cell in raw_cells:
        _fields(cell, ('stage', 'channel', 'dependon', 'transfers'), '2D stage-channel cell')
        _integer(cell['stage'], 0, max_stages, 'stage')
        _integer(cell['channel'], 0, channels, 'channel')
        coord = (cell['stage'], cell['channel'])
        if coord in seen_coords:
            raise ValueError(f'duplicate 2D (stage={coord[0]}, channel={coord[1]}) cell')
        seen_coords.add(coord)
        _validate_transfers(cell['transfers'], n, task['op'], allowed_keys)

    used_stages = sorted({s for s, _ in seen_coords})
    if used_stages != list(range(len(used_stages))):
        raise ValueError('2D stage indices must be contiguous from 0')
    used_channels = {c for _, c in seen_coords}
    if used_channels != set(range(channels)):
        raise ValueError('every declared channel 0..channels-1 must contain at least one transfer cell')

    sorted_raw = sorted(raw_cells, key=lambda c: (c['stage'], c['channel']))
    coord_to_id = {(c['stage'], c['channel']): idx for idx, c in enumerate(sorted_raw)}

    graph = nx.DiGraph()
    graph.add_nodes_from(range(len(sorted_raw)))
    cells = []
    for idx, cell in enumerate(sorted_raw):
        s_cur, c_cur = cell['stage'], cell['channel']
        deps_raw = cell['dependon']
        if not isinstance(deps_raw, list):
            raise ValueError('dependon must be a list of [stage, channel] pairs')
        seen_deps = set()
        dep_coords = []
        dep_ids = []
        for dep in deps_raw:
            if not isinstance(dep, list) or len(dep) != 2:
                raise ValueError('each dependon entry must be a 2-element [stage, channel] list')
            ds, dc = dep[0], dep[1]
            _integer(ds, 0, max_stages, 'dependon stage')
            _integer(dc, 0, channels, 'dependon channel')
            target = (ds, dc)
            if target == (s_cur, c_cur):
                raise ValueError('stage/channel cell cannot depend on itself')
            if target not in coord_to_id:
                raise ValueError(f'dependon references undeclared (stage={ds}, channel={dc}) cell')
            if target in seen_deps:
                raise ValueError('duplicate [stage, channel] dependency')
            seen_deps.add(target)
            dep_coords.append([ds, dc])
            dep_id = coord_to_id[target]
            dep_ids.append(dep_id)
            graph.add_edge(dep_id, idx)
        dep_coords.sort()
        dep_ids.sort()
        cells.append({
            'exec_id': idx,
            'stage': s_cur,
            'channel': c_cur,
            'dependon': dep_coords,
            'dep_exec_ids': dep_ids,
            'transfers': copy.deepcopy(cell['transfers']),
        })

    if not nx.is_directed_acyclic_graph(graph):
        raise ValueError('cyclic stage dependencies')
    return cells, graph, part, channels, True


def _cell_label(cell, has_2d):
    if has_2d:
        return f"stage {cell['stage']} channel {cell['channel']}"
    return f"stage {cell['stage']}"


def _apply(state, cell, op, has_2d=False, check_sources=True):
    updated = copy.deepcopy(state)
    writes = {}
    label = _cell_label(cell, has_2d)
    for transfer in cell['transfers']:
        src, dst = transfer['src'], transfer['dst']
        for key, contributors in transfer['data'].items():
            value = set(contributors)
            if check_sources and state[src].get(key) != value:
                raise ValueError(
                    f"{label}: source provenance mismatch at rank {src} chunk {key}; "
                    f"missing dependency or same-stage forwarding"
                )
            position = dst, key
            previous = updated[dst].get(key, set())
            if transfer['merge']:
                if position in writes and writes[position] != 'merge':
                    raise ValueError('same-stage copy/reduction write conflict')
                if previous & value:
                    raise ValueError(f"{label}: double reduction at rank {dst} chunk {key}")
                updated[dst][key] = previous | value
                writes[position] = 'merge'
            else:
                if position in writes:
                    raise ValueError('duplicate/conflicting same-stage write')
                if op == 'allgather' and previous:
                    raise ValueError('duplicate/redundant AllGather reception')
                if op == 'allreduce' and not previous <= value:
                    raise ValueError('copy would discard existing reduction contributions')
                updated[dst][key] = value
                writes[position] = 'copy'
    return updated


def _verify(candidate, task, topology=None):
    cells, graph, part, channels, has_2d = _schema(candidate, task)
    order = list(nx.lexicographical_topological_sort(graph))
    ancestors = {u: nx.ancestors(graph, u) for u in graph}
    accesses = []
    for cell in cells:
        reads, writes = set(), set()
        for f in cell['transfers']:
            keys = f['data'] if 'data' in f else f['chunks']
            reads.update((f['src'], k) for k in keys)
            writes.update((f['dst'], k) for k in keys)
        accesses.append((reads, writes))
    for a in graph:
        for b in range(a + 1, len(cells)):
            if a in ancestors[b] or b in ancestors[a]:
                continue
            ra, wa = accesses[a]
            rb, wb = accesses[b]
            if wa & (rb | wb) or wb & ra:
                if has_2d:
                    ca, cb = cells[a], cells[b]
                    raise ValueError(
                        f"unordered 2D (stage, channel) race between "
                        f"({ca['stage']}, {ca['channel']}) and ({cb['stage']}, {cb['channel']}); "
                        f"add [{ca['stage']}, {ca['channel']}] to dependon"
                    )
                raise ValueError(f'unordered stage race between stages {a} and {b}; add dependonstage')
    # Deterministic contributor inference for compact `chunks` transfers:
    # Race-freedom above guarantees every cell's pre-state on accessed chunks is
    # invariant to topological order, so inferred contributors are 100% unique.
    if any('chunks' in f for cell in cells for f in cell['transfers']):
        inferred_state = chunk_state(task, part)
        for ident in order:
            cell = cells[ident]
            if any('chunks' in f for f in cell['transfers']):
                label = _cell_label(cell, has_2d)
                resolved = []
                for f in cell['transfers']:
                    if 'chunks' in f:
                        src = f['src']
                        data = {}
                        for k in f['chunks']:
                            held = inferred_state[src].get(k)
                            if not held:
                                raise ValueError(
                                    f"{label}: cannot infer contributors for rank {src} chunk {k}; "
                                    f"not held before cell (missing dependency or wrong source)"
                                )
                            data[k] = sorted(held)
                        resolved.append({'src': src, 'dst': f['dst'], 'data': data, 'merge': f['merge']})
                    else:
                        resolved.append(f)
                cell['transfers'] = resolved
            inferred_state = _apply(inferred_state, cell, task['op'], has_2d, True)
    topology = topology or from_description(task['topology'])
    if describe(topology) != task['topology']:
        raise ValueError('topology differs from fixed task')
    n = task['n']
    for cell in cells:
        state = chunk_state(task, part)
        for ident in order:
            if ident in ancestors[cell['exec_id']]:
                state = _apply(state, cells[ident], task['op'], has_2d, False)
        _apply(state, cell, task['op'], has_2d, True)
        for f in cell['transfers']:
            if not nx.has_path(topology['g'], f['src'], f['dst']):
                raise ValueError('unreachable destination')
    final = chunk_state(task, part)
    for ident in order:
        final = _apply(final, cells[ident], task['op'], has_2d, True)
    all_keys = list(part['chunk_bytes'])
    expected = (
        {k: {int(k.split(':')[0])} for k in all_keys}
        if task['op'] == 'allgather'
        else {k: set(range(n)) for k in all_keys}
    )
    for rank, values in enumerate(final):
        if values != expected:
            raise ValueError(f'rank {rank}: incomplete collective output')
    exec_cfg = task.get('execution', {})
    max_concurrent_qps = exec_cfg.get('max_concurrent_qps')
    if max_concurrent_qps is None:
        max_concurrent_qps = exec_cfg.get('shared_endpoint_injection_cap')
    max_total_qps = exec_cfg.get('max_total_qps_per_rank')
    if max_concurrent_qps is not None:
        _integer(max_concurrent_qps, 1, 131072, 'max_concurrent_qps')
    if max_total_qps is not None:
        _integer(max_total_qps, 1, 65536, 'max_total_qps_per_rank')

    for rank in range(n):
        send_weights = {}
        recv_weights = {}
        total_weights = {}
        cumulative_qps = 0
        for cell in cells:
            cid = cell['exec_id']
            s_cnt = len({(f['src'], f['dst']) for f in cell['transfers'] if f['src'] == rank})
            r_cnt = len({(f['src'], f['dst']) for f in cell['transfers'] if f['dst'] == rank})
            send_weights[cid] = s_cnt
            recv_weights[cid] = r_cnt
            total_weights[cid] = s_cnt + r_cnt
            cumulative_qps += s_cnt + r_cnt
        for endpoint, weights, limit in (
            ('src', send_weights, task['max_sends']),
            ('dst', recv_weights, task['max_recvs']),
        ):
            peak = _maximum_concurrent_weight(graph, weights)
            if peak > limit:
                raise ValueError(f'rank {rank}: potential concurrent {endpoint} peers {peak} exceeds {limit}')
        if max_concurrent_qps is not None:
            peak_total = _maximum_concurrent_weight(graph, total_weights)
            if peak_total > max_concurrent_qps:
                raise ValueError(
                    f'rank {rank}: potential concurrent active QPs {peak_total} exceeds max_concurrent_qps={max_concurrent_qps}'
                )
        if max_total_qps is not None and cumulative_qps > max_total_qps:
            raise ValueError(
                f'rank {rank}: cumulative QPs {cumulative_qps} exceeds max_total_qps_per_rank={max_total_qps}'
            )
    return cells, graph, part, channels, has_2d


def decode(raw, task):
    if not isinstance(raw, str) or len(raw.encode('utf-8')) > 8_000_000:
        raise ValueError('candidate must be text under 8 MB')

    def unique(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError('duplicate JSON field: ' + key)
            value[key] = item
        return value

    candidate = json.loads(raw, object_pairs_hook=unique)
    cells, _, part, channels, has_2d = _verify(candidate, task)
    chunk_bytes = part['chunk_bytes']
    flows = []
    for cell in cells:
        pairs = {}
        for item in cell['transfers']:
            key = item['src'], item['dst'], item['merge']
            if key not in pairs:
                pairs[key] = copy.deepcopy(item)
                pairs[key]['data'] = {}
            for chunk, contributors in item['data'].items():
                if chunk in pairs[key]['data']:
                    raise ValueError('same peer pair repeats a chunk')
                pairs[key]['data'][chunk] = sorted(contributors)
        current = list(pairs.values())
        for item in current:
            item['bytes'] = sum(chunk_bytes[ch] for ch in item['data'])
        flows.append(current)

    deps_map = {str(cell['exec_id']): cell['dep_exec_ids'] for cell in cells}
    if not has_2d and not part['is_custom']:
        return {
            'op': task['op'],
            'n': task['n'],
            'input_bytes': task['input_bytes_per_rank'],
            'atom_bytes': part['atom_bytes'],
            'pieces': task['pieces'],
            'max_sends': task['max_sends'],
            'max_recvs': task['max_recvs'],
            'algorithm': candidate['name'],
            'stages': flows,
            'stage_dependencies': deps_map,
            'execution': 'dependency_dag',
        }

    return {
        'dsl_version': 2,
        'op': task['op'],
        'n': task['n'],
        'input_bytes': task['input_bytes_per_rank'],
        'atom_bytes': part['atom_bytes'],
        'pieces': part['pieces_per_unit'],
        'channels': channels,
        'has_2d_dependencies': has_2d,
        'partition': part['spec'],
        'cell_coordinates': [
            {
                'exec_id': cell['exec_id'],
                'stage': cell['stage'],
                'channel': cell['channel'],
                'dependon': cell['dependon'],
            }
            for cell in cells
        ],
        'max_sends': task['max_sends'],
        'max_recvs': task['max_recvs'],
        'algorithm': candidate['name'],
        'stages': flows,
        'stage_dependencies': deps_map,
        'execution': 'dependency_dag',
    }


def from_legacy(plan):
    return {
        'name': plan['algorithm'],
        'rationale': 'Converted existing bulk-synchronous plan; explicit chained dependencies.',
        'stages': [
            {
                'stage': s,
                'dependonstage': [s - 1] if s else [],
                'transfers': [{k: copy.deepcopy(f[k]) for k in ('src', 'dst', 'data', 'merge')} for f in flows],
            }
            for s, flows in enumerate(plan['stages'])
        ],
    }


def audit_plan(plan, task, topology=None):
    """Reconstruct and revalidate bytes/contract/partition/2D-dependencies independently."""
    try:
        if not isinstance(plan, dict):
            raise ValueError('compiled plan must be a dict')
        if 'dsl_version' not in plan:
            _fields(
                plan,
                ('op', 'n', 'input_bytes', 'atom_bytes', 'pieces', 'max_sends', 'max_recvs',
                 'algorithm', 'stages', 'stage_dependencies', 'execution'),
                'compiled plan',
            )
            expected = {
                'op': task['op'],
                'n': task['n'],
                'input_bytes': task['input_bytes_per_rank'],
                'atom_bytes': atom_bytes(task),
                'pieces': task['pieces'],
                'max_sends': task['max_sends'],
                'max_recvs': task['max_recvs'],
                'execution': 'dependency_dag',
            }
            if any(plan.get(key) != value or type(plan.get(key)) is not type(value) for key, value in expected.items()):
                raise ValueError('plan violates fixed task contract')
            deps = plan['stage_dependencies']
            if not isinstance(deps, dict) or set(deps) != set(map(str, range(len(plan['stages'])))):
                raise ValueError('invalid dependency mapping')
            candidate = from_legacy(plan)
            for stage in candidate['stages']:
                stage['dependonstage'] = deps[str(stage['stage'])]
            for flows in plan['stages']:
                for f in flows:
                    _fields(f, ('src', 'dst', 'data', 'merge', 'bytes'), 'compiled flow')
                    if type(f['bytes']) is not int or f['bytes'] != len(f['data']) * expected['atom_bytes']:
                        raise ValueError('compiled byte size mismatch')
            _verify(candidate, task, topology)
            return {
                'valid': True,
                'errors': [],
                'scope': 'exact symbolic contributor provenance; DAG race safety; fixed task; reachability; concurrency; no numerical GPU execution',
            }

        _fields(
            plan,
            ('dsl_version', 'op', 'n', 'input_bytes', 'atom_bytes', 'pieces', 'channels',
             'has_2d_dependencies', 'partition', 'cell_coordinates', 'max_sends', 'max_recvs',
             'algorithm', 'stages', 'stage_dependencies', 'execution'),
            'compiled v2 plan',
        )
        if plan['dsl_version'] != 2 or type(plan['dsl_version']) is not int:
            raise ValueError('unsupported dsl_version')
        if type(plan['has_2d_dependencies']) is not bool:
            raise ValueError('has_2d_dependencies must be boolean')
        fixed_expected = {
            'op': task['op'],
            'n': task['n'],
            'input_bytes': task['input_bytes_per_rank'],
            'max_sends': task['max_sends'],
            'max_recvs': task['max_recvs'],
            'execution': 'dependency_dag',
        }
        if any(plan.get(key) != value or type(plan.get(key)) is not type(value) for key, value in fixed_expected.items()):
            raise ValueError('v2 plan violates fixed task contract')

        part_meta = plan['partition']
        if not isinstance(part_meta, dict) or 'declared' not in part_meta:
            raise ValueError('invalid v2 partition metadata')
        recomputed_part = resolve_partition(part_meta['declared'], task)
        if (part_meta != recomputed_part['spec']
                or plan['atom_bytes'] != recomputed_part['atom_bytes']
                or type(plan['pieces']) is not int
                or plan['pieces'] != recomputed_part['pieces_per_unit']):
            raise ValueError('v2 partition metadata or atom_bytes tampered')

        coords = plan['cell_coordinates']
        stages_flows = plan['stages']
        deps = plan['stage_dependencies']
        if (not isinstance(coords, list) or not isinstance(stages_flows, list)
                or len(coords) != len(stages_flows) or not coords):
            raise ValueError('invalid v2 cell_coordinates or stages length')
        if not isinstance(deps, dict) or set(deps) != set(map(str, range(len(stages_flows)))):
            raise ValueError('invalid v2 dependency mapping')

        chunk_bytes = recomputed_part['chunk_bytes']
        for flows in stages_flows:
            if not isinstance(flows, list) or not flows:
                raise ValueError('empty compiled cell flows')
            for f in flows:
                _fields(f, ('src', 'dst', 'data', 'merge', 'bytes'), 'compiled flow')
                if not isinstance(f['data'], dict) or not set(f['data']) <= set(chunk_bytes):
                    raise ValueError('invalid chunk key in compiled flow')
                expected_b = sum(chunk_bytes[k] for k in f['data'])
                if type(f['bytes']) is not int or f['bytes'] != expected_b:
                    raise ValueError('compiled byte size mismatch')

        coord_to_exec = {}
        for i, c in enumerate(coords):
            _fields(c, ('exec_id', 'stage', 'channel', 'dependon'), 'cell_coordinate')
            if type(c['exec_id']) is not int or c['exec_id'] != i:
                raise ValueError('non-contiguous cell exec_id')
            key = (c['stage'], c['channel'])
            if key in coord_to_exec:
                raise ValueError('duplicate coordinate in cell_coordinates')
            coord_to_exec[key] = i

        rebuilt_cells = []
        for i, (c, flows) in enumerate(zip(coords, stages_flows)):
            transfers = [{k: copy.deepcopy(f[k]) for k in ('src', 'dst', 'data', 'merge')} for f in flows]
            if not isinstance(c['dependon'], list):
                raise ValueError('invalid cell dependon')
            expected_dep_ids = sorted(
                coord_to_exec[(d[0], d[1])]
                for d in c['dependon']
                if isinstance(d, list) and len(d) == 2 and (d[0], d[1]) in coord_to_exec
            )
            if len(expected_dep_ids) != len(c['dependon']) or deps[str(i)] != expected_dep_ids:
                raise ValueError('stage_dependencies inconsistent with 2D cell_coordinates')
            if plan['has_2d_dependencies']:
                rebuilt_cells.append({
                    'stage': c['stage'],
                    'channel': c['channel'],
                    'dependon': copy.deepcopy(c['dependon']),
                    'transfers': transfers,
                })
            else:
                if c['channel'] != 0 or c['stage'] != i:
                    raise ValueError('1D plan coordinate mismatch')
                rebuilt_cells.append({
                    'stage': c['stage'],
                    'dependonstage': expected_dep_ids,
                    'transfers': transfers,
                })

        candidate = {
            'name': plan['algorithm'],
            'rationale': 'Reconstructed by independent audit_plan.',
            'stages': rebuilt_cells,
        }
        if plan['has_2d_dependencies']:
            candidate['channels'] = plan['channels']
        if part_meta['declared'] is not None:
            candidate['partition'] = copy.deepcopy(part_meta['declared'])

        _verify(candidate, task, topology)
        return {
            'valid': True,
            'errors': [],
            'scope': (
                'exact symbolic contributor provenance; discrete min_chunk_bytes & global alignment; '
                '2D (stage, channel) DAG race safety; fixed task; reachability; concurrency; no numerical GPU execution'
            ),
        }
    except (ValueError, KeyError, TypeError, IndexError, nx.NetworkXException) as exc:
        return {'valid': False, 'errors': [str(exc)], 'scope': 'dependency-stage / 2D-channel symbolic validation'}


def physical_edge_load_projection(plan, topology, measured_duration_ns=None, top_k=10):
    """Project DAG transfers onto topology graph shortest paths (ECMP expected & worst-case).

    Works purely in Python from topology['g'] without modifying ns-3.
    Separates directional full-duplex edges (u -> v) and tracks contending logical channels.
    """
    g = topology['g']
    nominal_bw = topology.get('bw_gbps')
    coords = plan.get('cell_coordinates')
    path_cache = {}
    edge_expected = defaultdict(float)
    edge_worst = defaultdict(int)
    edge_det = defaultdict(int)
    edge_flows = defaultdict(int)
    edge_channels = defaultdict(set)
    edge_stages = defaultdict(set)

    for stage_idx, flows in enumerate(plan['stages']):
        ch = coords[stage_idx]['channel'] if (coords and stage_idx < len(coords)) else 0
        for f in flows:
            pair = (f['src'], f['dst'])
            if pair not in path_cache:
                path_cache[pair] = list(nx.all_shortest_paths(g, f['src'], f['dst']))
            paths = path_cache[pair]
            k = len(paths)
            edge_hits = defaultdict(int)
            for path in paths:
                for u, v in zip(path, path[1:]):
                    edge_hits[(u, v)] += 1
            b = f['bytes']
            for edge, hits in edge_hits.items():
                edge_expected[edge] += b * (hits / k)
                edge_worst[edge] += b
                if hits == k:
                    edge_det[edge] += b
                edge_flows[edge] += 1
                edge_channels[edge].add(ch)
                edge_stages[edge].add(stage_idx)

    rows = []
    for (u, v), exp_b in edge_expected.items():
        attrs = g[u][v]
        bw = attrs['bw_gbps']
        worst_b = edge_worst[(u, v)]
        det_b = edge_det[(u, v)]
        exp_ns = exp_b * 8.0 / bw
        worst_ns = worst_b * 8.0 / bw
        det_ns = det_b * 8.0 / bw
        chs = sorted(edge_channels[(u, v)])
        row = {
            'src': u,
            'dst': v,
            'src_role': g.nodes[u].get('role', 'unknown'),
            'dst_role': g.nodes[v].get('role', 'unknown'),
            'link_role': attrs.get('role', 'fabric'),
            'bw_gbps': bw,
            'degraded': bool(nominal_bw is not None and bw < nominal_bw),
            'expected_bytes': round(exp_b, 2),
            'worst_case_bytes': worst_b,
            'deterministic_bytes': det_b,
            'expected_drain_ns': round(exp_ns, 2),
            'worst_case_drain_ns': round(worst_ns, 2),
            'deterministic_drain_ns': round(det_ns, 2),
            'flow_count': edge_flows[(u, v)],
            'stage_count': len(edge_stages[(u, v)]),
            'contending_channels': chs,
            'multi_channel_contention': len(chs) > 1,
        }
        if measured_duration_ns is not None and measured_duration_ns > 0:
            row['expected_share_of_measured'] = round(exp_ns / measured_duration_ns, 4)
            row['worst_case_share_of_measured'] = round(worst_ns / measured_duration_ns, 4)
        rows.append(row)

    rows.sort(key=lambda r: (r['expected_drain_ns'], r['worst_case_drain_ns'], r['expected_bytes']), reverse=True)
    top_edges = rows[:top_k]
    summary = []
    for r in top_edges[:5]:
        tag = ' [DEGRADED]' if r['degraded'] else ''
        share_txt = (
            f", {r['expected_share_of_measured'] * 100:.1f}% of measured"
            if 'expected_share_of_measured' in r else ''
        )
        ch_txt = f"channels={r['contending_channels']}"
        summary.append(
            f"({r['src_role']}_{r['src']}->{r['dst_role']}_{r['dst']}, {r['bw_gbps']}Gbps{tag}): "
            f"expected={r['expected_bytes'] / 1e6:.2f}MB ({r['expected_drain_ns']:.0f}ns{share_txt}), "
            f"worst={r['worst_case_bytes'] / 1e6:.2f}MB ({r['worst_case_drain_ns']:.0f}ns), {ch_txt}"
        )
    return {
        'total_active_directed_edges': len(rows),
        'max_edge_expected_drain_ns': top_edges[0]['expected_drain_ns'] if top_edges else 0.0,
        'max_edge_worst_case_drain_ns': max((r['worst_case_drain_ns'] for r in rows), default=0.0),
        'top_edges': top_edges,
        'hotspot_summary': summary,
        'scope': (
            'static shortest-path ECMP projection (expected 1/k split and worst-case hash collision) '
            'over topology graph; does not replace ns-3 queueing/congestion measurement'
        ),
    }


def static_diagnostics(plan, topology):
    """Heuristics use one shortest path; ECMP/queue behavior needs simulation."""
    stages = [{'stage': s, 'dependonstage': plan['stage_dependencies'][str(s)]} for s in range(len(plan['stages']))]
    graph = _graph(stages)
    payload = sum(f['bytes'] for flows in plan['stages'] for f in flows)
    loads = defaultdict(int)
    stage_metrics = []
    channel_payload = defaultdict(int)
    channel_qps = defaultdict(int)
    coords = plan.get('cell_coordinates')
    endpoint = defaultdict(int)
    weighted = {}
    for stage, flows in enumerate(plan['stages']):
        local = defaultdict(int)
        for f in flows:
            endpoint[f['src']] += f['bytes']
            path = nx.shortest_path(topology['g'], f['src'], f['dst'])
            for a, b in zip(path, path[1:]):
                local[a, b] += f['bytes']
                loads[a, b] += f['bytes']
        link_ns = max((value * 8 / topology['g'][a][b]['bw_gbps'] for (a, b), value in local.items()), default=0)
        weighted[stage] = 6000 + link_ns
        cell_bytes = sum(f['bytes'] for f in flows)
        cell_qps = len({(f['src'], f['dst']) for f in flows})
        row = {
            'stage': stage,
            'transfers': len(flows),
            'payload_bytes': cell_bytes,
            'shortest_path_link_service_ns': link_ns,
        }
        if coords and stage < len(coords):
            ch = coords[stage]['channel']
            row['logical_stage'] = coords[stage]['stage']
            row['channel'] = ch
            channel_payload[ch] += cell_bytes
            channel_qps[ch] += cell_qps
        stage_metrics.append(row)
    finish = {}
    for stage in nx.topological_sort(graph):
        finish[stage] = weighted[stage] + max((finish[p] for p in graph.predecessors(stage)), default=0)
    depth = nx.dag_longest_path_length(graph) + 1
    max_send = max(endpoint.values(), default=0)
    mean_send = payload / plan['n']
    bottlenecks = sorted(loads.items(), key=lambda item: item[1], reverse=True)[:8]
    peak_sends, peak_recvs, peak_active_qps, max_cum_qps = 0, 0, 0, 0
    for rank in range(plan['n']):
        sw, rw, tw = {}, {}, {}
        cum = 0
        for idx, flows in enumerate(plan['stages']):
            sc = len({(f['src'], f['dst']) for f in flows if f['src'] == rank})
            rc = len({(f['src'], f['dst']) for f in flows if f['dst'] == rank})
            sw[idx], rw[idx], tw[idx] = sc, rc, sc + rc
            cum += sc + rc
        peak_sends = max(peak_sends, _maximum_concurrent_weight(graph, sw))
        peak_recvs = max(peak_recvs, _maximum_concurrent_weight(graph, rw))
        peak_active_qps = max(peak_active_qps, _maximum_concurrent_weight(graph, tw))
        max_cum_qps = max(max_cum_qps, cum)
    out = {
        'stage_count': len(stages),
        'channels': plan.get('channels', 1),
        'dependency_depth': depth,
        'payload_bytes': payload,
        'qp_count': sum(len({(f['src'], f['dst']) for f in flows}) for flows in plan['stages']),
        'peak_concurrent_rank_sends': peak_sends,
        'peak_concurrent_rank_recvs': peak_recvs,
        'peak_concurrent_rank_qps': peak_active_qps,
        'max_cumulative_rank_qps': max_cum_qps,
        'max_rank_send_bytes': max_send,
        'send_imbalance_ratio': max_send / mean_send if mean_send else 0,
        'stage_metrics': stage_metrics,
        'critical_path_proxy_ns': max(finish.values(), default=0),
        'heaviest_shortest_path_links': [{'src': a, 'dst': b, 'bytes': value} for (a, b), value in bottlenecks],
        'physical_edge_projection': physical_edge_load_projection(plan, topology),
        'scope': 'structural heuristics with shortest-path ECMP projection; not measured congestion, queueing, performance proof or GPU timing',
    }
    if coords:
        channel_finish = defaultdict(float)
        for idx, c in enumerate(coords):
            channel_finish[c['channel']] = max(channel_finish[c['channel']], finish.get(idx, 0.0))
        out['channel_metrics'] = [
            {
                'channel': ch,
                'payload_bytes': channel_payload[ch],
                'qps': channel_qps[ch],
                'proxy_completion_ns': channel_finish[ch],
            }
            for ch in range(plan.get('channels', 1))
        ]
    return out
