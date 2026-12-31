"""Experimental multidimensional knowledge retrieval; never auto-promotes cards."""
import hashlib
import json
import pathlib

# Inductive-bias guardrails: prevent scale/task memorization in task_predicates.
FORBIDDEN_PREDICATE_KEYS = frozenset({
    'ranks', 'n', 'input_bytes_per_rank', 'bytes_per_piece',
    'link_speeds_gbps', 'task_id', 'case_id',
})

ALLOWED_PREDICATE_KEYS = frozenset({
    'bandwidth_ratio', 'heterogeneous_links', 'has_group_boundary',
    'latency_bw_ratio', 'size_regime', 'topology_kind',
    'dependency_model', 'has_qp_cap', 'has_channel_cap',
    'has_multi_rail', 'intra_inter_bw_ratio', 'rail_asymmetry_ratio',
    'group_count', 'max_sends', 'max_recvs',
    'max_concurrent_qps', 'max_total_qps_per_rank',
    'launch_ns', 'min_chunk_bytes', 'max_channels',
})

_CMP_OPS = {
    'gt': lambda a, b: a > b,
    '$gt': lambda a, b: a > b,
    'gte': lambda a, b: a >= b,
    '$gte': lambda a, b: a >= b,
    'lt': lambda a, b: a < b,
    '$lt': lambda a, b: a < b,
    'lte': lambda a, b: a <= b,
    '$lte': lambda a, b: a <= b,
    'eq': lambda a, b: a == b,
    '$eq': lambda a, b: a == b,
    'ne': lambda a, b: a != b,
    '$ne': lambda a, b: a != b,
    'in': lambda a, b: a in b,
    '$in': lambda a, b: a in b,
    'not_in': lambda a, b: a not in b,
    '$not_in': lambda a, b: a not in b,
}


def validate_predicates(predicates):
    """Check that task_predicates obey scale-invariant inductive bias."""
    errors = []
    if not isinstance(predicates, dict):
        return ['task_predicates must be a dict']
    for key, spec in predicates.items():
        if key in FORBIDDEN_PREDICATE_KEYS:
            errors.append(f'forbidden scale/memorization predicate key: {key}')
        elif key not in ALLOWED_PREDICATE_KEYS:
            errors.append(f'unknown predicate key: {key}')
        if isinstance(spec, dict):
            if not spec:
                errors.append(f'empty operator dict for predicate: {key}')
            for op in spec:
                if op not in _CMP_OPS:
                    errors.append(f'unsupported predicate operator {op!r} on {key}')
    return errors


def match_predicate(actual, want):
    """Evaluate exact equality or structured comparison predicate."""
    if isinstance(want, dict):
        for op, target in want.items():
            fn = _CMP_OPS.get(op)
            if fn is None:
                raise ValueError(f'Unsupported predicate operator: {op}')
            try:
                if not fn(actual, target):
                    return False
            except TypeError:
                return False
        return True
    return actual == want


def task_features(task):
    links = task['topology'].get('links', [])
    speeds = sorted({e['bw_gbps'] for e in links})
    access = {}
    for e in links:
        if e.get('role') == 'access':
            if e['a'] < task['n']:
                access[e['a']] = e['b']
            if e['b'] < task['n']:
                access[e['b']] = e['a']
    atom_bytes = task['input_bytes_per_rank'] / (task['pieces'] * (task['n'] if task['op'] == 'allreduce' else 1))
    min_bw = min(speeds) if speeds and min(speeds) > 0 else None
    exec_cfg = task.get('execution', {})
    launch_ns = exec_cfg.get('launch_ns_per_stage')
    # 1 Gbps == 1 bit/ns => bytes * 8 / bw_gbps == transfer time in ns.
    tx_ns = (atom_bytes * 8.0 / min_bw) if (min_bw and atom_bytes > 0) else None
    latency_bw_ratio = (launch_ns / tx_ns) if (launch_ns is not None and tx_ns and tx_ns > 0) else None
    if latency_bw_ratio is not None:
        if latency_bw_ratio >= 0.5:
            size_regime = 'latency_dominated'
        elif latency_bw_ratio <= 0.05:
            size_regime = 'bandwidth_dominated'
        else:
            size_regime = 'balanced'
    else:
        if atom_bytes <= 4096:
            size_regime = 'latency_dominated'
        elif atom_bytes >= 262144:
            size_regime = 'bandwidth_dominated'
        else:
            size_regime = 'balanced'
    max_cqps = exec_cfg.get('max_concurrent_qps')
    max_tqps = exec_cfg.get('max_total_qps_per_rank')
    max_ch = exec_cfg.get('max_channels')
    nvlink_bws = [e['bw_gbps'] for e in links if e.get('role') == 'nvlink' and e.get('bw_gbps', 0) > 0]
    inter_bws = [e['bw_gbps'] for e in links if e.get('role') in ('access', 'fabric') and e.get('bw_gbps', 0) > 0]
    has_multi_rail = bool(task['topology'].get('kind') in ('dual_rail', 'rail_optimized') or nvlink_bws)
    intra_inter_bw_ratio = (max(nvlink_bws) / min(inter_bws)) if (nvlink_bws and inter_bws) else None
    rail_bws = {}
    for e in links:
        if e.get('role') == 'access' and 'rail_id' in e and e.get('bw_gbps', 0) > 0:
            rid = e['rail_id']
            rail_bws[rid] = min(rail_bws.get(rid, e['bw_gbps']), e['bw_gbps'])
    rail_asymmetry_ratio = (max(rail_bws.values()) / min(rail_bws.values())) if len(rail_bws) > 1 else None
    return {
        'op': task['op'],
        'ranks': task['n'],
        'input_bytes_per_rank': task['input_bytes_per_rank'],
        'pieces': task['pieces'],
        'bytes_per_piece': task['input_bytes_per_rank'] / task['pieces'],
        'atom_bytes': atom_bytes,
        'topology_kind': task['topology']['kind'],
        'link_speeds_gbps': speeds,
        'bandwidth_ratio': max(speeds) / min(speeds) if speeds and min(speeds) > 0 else None,
        'heterogeneous_links': len(speeds) > 1,
        'has_multi_rail': has_multi_rail,
        'intra_inter_bw_ratio': intra_inter_bw_ratio,
        'rail_asymmetry_ratio': rail_asymmetry_ratio,
        'group_count': len(set(access.values())) if len(access) == task['n'] else None,
        'has_group_boundary': len(set(access.values())) > 1 if len(access) == task['n'] else None,
        'latency_bw_ratio': latency_bw_ratio,
        'size_regime': size_regime,
        'has_qp_cap': bool(max_cqps is not None or max_tqps is not None),
        'has_channel_cap': bool(max_ch is not None and max_ch < 16),
        'max_sends': task.get('max_sends'),
        'max_recvs': task.get('max_recvs'),
        'max_concurrent_qps': max_cqps,
        'max_total_qps_per_rank': max_tqps,
        'launch_ns': launch_ns,
        'min_chunk_bytes': exec_cfg.get('min_chunk_bytes'),
        'max_channels': max_ch,
        'dependency_model': exec_cfg.get('mode'),
        'candidate_depth': None,
        'physical_congestion': None,
    }


def load_rsi_cards(kb_path):
    """Load RSI cards from a JSON file (supports list or {'cards': [...]})."""
    data = json.loads(pathlib.Path(kb_path).read_text(encoding='utf-8'))
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get('cards'), list):
        return data['cards']
    raise ValueError(f'Unsupported RSI knowledge library format in {kb_path}')


def retrieve(cards, task, role, route='conditions', limit=4, allowed_statuses=None, shadow_card=None):
    if route not in ('mechanism', 'conditions', 'retrieval'):
        raise ValueError('Unknown route')
    f = task_features(task)
    pool = list(cards)
    shadow_id = None
    if shadow_card is not None:
        shadow_id = shadow_card.get('id')
        pool = [c for c in pool if c.get('id') != shadow_id] + [shadow_card]

    candidates = []
    excluded = []
    for c in pool:
        cid = c.get('id', '<unknown>')
        status = c.get('knowledge_status', 'candidate')
        if allowed_statuses is not None and cid != shadow_id and status not in allowed_statuses:
            excluded.append({'id': cid, 'reason': 'status_not_allowed', 'status': status})
            continue
        if task['op'] not in c.get('operations', []) or role not in c.get('roles', []):
            excluded.append({'id': cid, 'reason': 'operation_or_role_mismatch'})
            continue
        matches = []
        unknown = []
        contradicted = []
        for key, want in c.get('task_predicates', {}).items():
            actual = f.get(key)
            if actual is None:
                unknown.append(key)
            elif match_predicate(actual, want):
                matches.append(key)
            else:
                contradicted.append(key)
        if contradicted:
            excluded.append({'id': cid, 'reason': 'conditions_contradicted', 'fields': contradicted})
            continue
        score = len(matches) * 2 - len(unknown)
        if route == 'retrieval':
            dims = c.get('dimensions', [])
            score += sum(tag in dims for tag in (['heterogeneity'] if f['heterogeneous_links'] else []))
            score += int('dependency' in dims)
        ema = float(c.get('utility_stats', {}).get('ema_score', 0.0))
        status_rank = 1 if (cid == shadow_id or status == 'active') else 0
        candidates.append((score, status_rank, ema, cid, c, matches, unknown))

    candidates.sort(key=lambda x: (-x[0], -x[1], -x[2], x[3]))
    top_candidates = list(candidates[:max(0, limit)])
    shadow_pinned = False
    if shadow_id is not None and limit > 0:
        if all(item[3] != shadow_id for item in top_candidates):
            shadow_entry = next((item for item in candidates if item[3] == shadow_id), None)
            if shadow_entry is not None:
                top_candidates = top_candidates[:max(0, limit - 1)] + [shadow_entry]
                shadow_pinned = True

    selected = []
    for score, _srank, _ema, ident, c, matches, unknown in top_candidates:
        view = {k: c[k] for k in ('id', 'category', 'mechanism', 'conditions', 'tradeoffs', 'misuse', 'knowledge_status') if k in c}
        if 'dsl_template' in c:
            view['dsl_template'] = c['dsl_template']
        if route == 'mechanism':
            view = {k: view[k] for k in ('id', 'category', 'mechanism', 'knowledge_status') if k in view}
        selected.append({'card': view, 'match_fields': matches, 'unknown_fields': unknown, 'score': score})

    return {
        'schema_version': 1,
        'route': route,
        'role': role,
        'task_features': f,
        'selected': selected,
        'excluded': excluded,
        'shadow_card_id': shadow_id,
        'shadow_pinned': shadow_pinned,
        'library_sha256': hashlib.sha256(json.dumps(pool, sort_keys=True, ensure_ascii=False).encode()).hexdigest(),
        'policy': 'Condition-gated RSI knowledge retrieval; only gatekeeper-promoted active cards are used in production.',
    }
