"""Theoretical communication time lower bounds (T_LB), static plan bounds, and topology profile.

Time convention (duration_ns, smaller is faster):
    T_LB (theoretical lower bound / performance ceiling)
        <= T_candidate
        <= T_UB = T_baseline (feasible fixed-rule baseline upper bound)

Bandwidth convention (Gbps, larger is faster):
    BW_baseline <= BW_candidate <= BW_UB (corresponding to T_LB)

All bounds in this module are strictly valid mathematical lower bounds on the
frozen symbolic collective contract (no in-network switch reduction/multicast;
ranks may copy/forward across stages; full-duplex directed physical links).
No NaN/Inf values are emitted so all reports remain JSON-strict (allow_nan=False).
"""
from collections import defaultdict
import itertools
import math
import time

import networkx as nx

from .topology import from_description


def _ranks_reachable(g, n):
    if n < 2 or any(r not in g for r in range(n)):
        return False
    comp = nx.node_connected_component(g, 0)
    return all(r in comp for r in range(n))


def _collective_volumes(op, n, input_bytes_per_rank):
    """Return byte conventions aligned with bench.dag and nccl-tests.

    In bench.dag:
      - allgather: each rank starts with input_bytes_per_rank (B_in) and ends
        with n * B_in total gathered output bytes.
      - allreduce: each rank starts with input_bytes_per_rank (B_in) and ends
        with B_in fully reduced output bytes.
    """
    b_in = int(input_bytes_per_rank)
    if op == 'allgather':
        alg_bytes = n * b_in
        bus_factor = (n - 1) / n
        min_rank_recv_bytes = (n - 1) * b_in
        min_total_rank_transfers_bytes = n * (n - 1) * b_in
    elif op == 'allreduce':
        alg_bytes = b_in
        bus_factor = 2.0 * (n - 1) / n
        min_rank_recv_bytes = b_in
        min_total_rank_transfers_bytes = 2 * (n - 1) * b_in
    else:
        raise ValueError(f'unsupported operation for bounds: {op}')
    return {
        'input_bytes_per_rank': b_in,
        'collective_alg_bytes': alg_bytes,
        'busbw_factor': bus_factor,
        'effective_bus_bytes': alg_bytes * bus_factor,
        'min_single_rank_recv_bytes': min_rank_recv_bytes,
        'min_total_rank_to_rank_bytes': min_total_rank_transfers_bytes,
    }


def topology_profile(task_or_topology):
    """Extract deterministic structural & bandwidth features from the topology."""
    if isinstance(task_or_topology, dict) and 'topology' in task_or_topology:
        topo = from_description(task_or_topology['topology'])
        n = task_or_topology['n']
    else:
        topo = from_description(task_or_topology)
        n = topo['n']
    g = topo['g']
    ranks = list(range(n))
    switches = sorted(u for u, d in g.nodes(data=True) if d.get('role') == 'switch')
    reachable = _ranks_reachable(g, n)

    access_switches_by_rank = {}
    for r in ranks:
        if r in g:
            acc = tuple(sorted(
                v for v in g.neighbors(r)
                if g.nodes[v].get('role') == 'switch' and g[r][v].get('role') == 'access'
            ))
            if acc:
                access_switches_by_rank[r] = acc

    groups_map = defaultdict(list)
    for r, acc in access_switches_by_rank.items():
        groups_map[acc].append(r)
    rank_groups = [sorted(v) for _, v in sorted(groups_map.items(), key=lambda kv: (kv[1][0], kv[0]))]

    speeds = sorted({float(d['bw_gbps']) for _, _, d in g.edges(data=True)})
    access_speeds = sorted({float(d['bw_gbps']) for _, _, d in g.edges(data=True) if d.get('role') == 'access'})
    fabric_speeds = sorted({float(d['bw_gbps']) for _, _, d in g.edges(data=True) if d.get('role') == 'fabric'})
    max_speed = max(speeds) if speeds else 0.0
    min_speed = min(speeds) if speeds else 0.0

    anomalous_links = []
    for u, v, d in sorted(g.edges(data=True), key=lambda x: (min(x[0], x[1]), max(x[0], x[1]))):
        bw = float(d['bw_gbps'])
        role = d.get('role', 'fabric')
        ref_max = max(access_speeds) if (role == 'access' and access_speeds) else (max(fabric_speeds) if fabric_speeds else max_speed)
        if bw < ref_max:
            anomalous_links.append({
                'a': min(u, v), 'b': max(u, v), 'role': role,
                'bw_gbps': bw, 'reference_bw_gbps': ref_max,
                'degradation_ratio': bw / ref_max if ref_max > 0 else None,
            })

    rank_bw = {}
    for r in ranks:
        rank_bw[r] = sum(float(g[r][nbr]['bw_gbps']) for nbr in g.neighbors(r)) if r in g else 0.0

    hop_min, hop_max, lat_min, lat_max = None, None, None, None
    if reachable:
        hops, lats = [], []
        hop_lengths = dict(nx.all_pairs_shortest_path_length(g))
        lat_lengths = dict(nx.all_pairs_dijkstra_path_length(g, weight='latency_ns'))
        for i in range(n):
            for j in range(i + 1, n):
                hops.append(int(hop_lengths[i][j]))
                lats.append(float(lat_lengths[i][j]))
        hop_min, hop_max = min(hops), max(hops)
        lat_min, lat_max = min(lats), max(lats)

    return {
        'kind': topo.get('kind'),
        'scenario': topo.get('scenario', 'base'),
        'ranks': n,
        'switch_count': len(switches),
        'link_count': g.number_of_edges(),
        'ranks_connected': reachable,
        'direct_rank_mesh': len(switches) == 0,
        'rank_groups': rank_groups,
        'group_count': len(rank_groups) if rank_groups else (1 if reachable else 0),
        'has_group_boundary': len(rank_groups) > 1,
        'link_speeds_gbps': speeds,
        'access_speeds_gbps': access_speeds,
        'fabric_speeds_gbps': fabric_speeds,
        'min_link_bw_gbps': min_speed if speeds else None,
        'max_link_bw_gbps': max_speed if speeds else None,
        'bandwidth_ratio': (max_speed / min_speed) if (speeds and min_speed > 0) else None,
        'heterogeneous_links': len(speeds) > 1,
        'rank_injection_bw_gbps': {'min': min(rank_bw.values()), 'max': max(rank_bw.values()),
                                   'sum': sum(rank_bw.values())},
        'degraded_links': anomalous_links,
        'events': topo.get('events', []),
        'rank_hop_diameter': {'min': hop_min, 'max': hop_max},
        'rank_propagation_latency_ns': {'min': lat_min, 'max': lat_max},
    }


def _candidate_rank_cuts(g, n, profile):
    """Generate canonical non-empty proper rank subsets S for exact physical min-cut evaluation."""
    all_ranks = set(range(n))
    seen = set()

    def add_subset(subset):
        s = set(subset) & all_ranks
        if not s or len(s) == n:
            return
        comp = all_ranks - s
        a, b = tuple(sorted(s)), tuple(sorted(comp))
        canon = a if (len(a), a) <= (len(b), b) else b
        seen.add(canon)

    # 1. Single-rank cuts
    for r in range(n):
        add_subset([r])

    # 2. Rack / access-switch group cuts and group combinations
    groups = profile.get('rank_groups') or []
    for grp in groups:
        add_subset(grp)
    for m in range(1, len(groups)):
        add_subset(r for grp in groups[:m] for r in grp)
    if 2 <= len(groups) <= 12:
        for i, j in itertools.combinations(range(len(groups)), 2):
            add_subset(groups[i] + groups[j])

    # 3. Contiguous prefix splits & parity split
    for m in range(1, n // 2 + 1):
        add_subset(range(m))
    add_subset(r for r in range(n) if r % 2 == 0)

    # 4. 2D grid / torus row & column splits (matching topology.create torus_routers)
    rows = math.isqrt(n)
    while rows > 1 and n % rows:
        rows -= 1
    cols = n // rows
    if rows > 1 and cols > 1:
        for r_cut in range(1, rows):
            add_subset(r * cols + c for r in range(r_cut) for c in range(cols))
        for c_cut in range(1, cols):
            add_subset(r * cols + c for r in range(rows) for c in range(c_cut))

    # 5. Gomory-Hu fundamental cuts of the physical capacity graph
    ug = nx.Graph()
    ug.add_nodes_from(g.nodes())
    for u, v, d in g.edges(data=True):
        bw = float(d['bw_gbps'])
        if bw > 0:
            ug.add_edge(u, v, capacity=bw)
    if ug.number_of_edges() > 0:
        gh = nx.gomory_hu_tree(ug, capacity='capacity')
        for u, v in list(gh.edges()):
            gh.remove_edge(u, v)
            comp_u = nx.node_connected_component(gh, u)
            gh.add_edge(u, v)
            add_subset(comp_u)

    return sorted(seen, key=lambda x: (len(x), x))


def _physical_cut_capacity(dg, n, subset):
    """Exact directed physical min-cut capacity separating rank subset S from R \\ S."""
    work = dg.copy()
    src_node, sink_node = '__super_src__', '__super_sink__'
    total_cap = sum(d['capacity'] for _, _, d in dg.edges(data=True)) + 1.0
    s_set = set(subset)
    for r in range(n):
        if r in s_set:
            work.add_edge(src_node, r, capacity=total_cap)
        else:
            work.add_edge(r, sink_node, capacity=total_cap)
    cap_val, (reach, non_reach) = nx.minimum_cut(work, src_node, sink_node, capacity='capacity')
    cut_edges = []
    for u in sorted(x for x in reach if isinstance(x, int)):
        for v in sorted(x for x in work.successors(u) if isinstance(x, int) and x in non_reach):
            cut_edges.append({'src': u, 'dst': v, 'bw_gbps': float(work[u][v]['capacity'])})
    return float(cap_val), cut_edges


def analytical_lower_bound(task, topology=None):
    """Compute closed-form endpoint, physical min-cut, and latency lower bounds."""
    topo = from_description(topology if topology is not None else task['topology'])
    g = topo['g']
    n = task['n']
    op = task['op']
    b_in = int(task['input_bytes_per_rank'])
    profile = topology_profile({'n': n, 'topology': topo})

    if not profile['ranks_connected']:
        return {
            'reachable': False,
            'endpoint_bound_ns': None,
            'cut_bound_ns': None,
            'latency_bound_ns': None,
            'analytical_lower_bound_ns': None,
            'reason': 'ranks are partitioned/disconnected in physical topology',
        }

    # 1. Endpoint bandwidth bound
    rank_bw = {r: sum(float(g[r][nbr]['bw_gbps']) for nbr in g.neighbors(r)) for r in range(n)}
    if any(bw <= 0 for bw in rank_bw.values()):
        return {
            'reachable': False,
            'endpoint_bound_ns': None,
            'cut_bound_ns': None,
            'latency_bound_ns': None,
            'analytical_lower_bound_ns': None,
            'reason': 'rank has zero incident bandwidth',
        }

    if op == 'allgather':
        per_rank_ep = {r: ((n - 1) * b_in * 8.0) / rank_bw[r] for r in range(n)}
        endpoint_ns = max(per_rank_ep.values())
        bottleneck_ranks = [r for r, val in per_rank_ep.items() if abs(val - endpoint_ns) <= 1e-9 * max(1.0, endpoint_ns)]
    elif op == 'allreduce':
        # Individual rank cut requires >= B_in egress/ingress; system-wide rank transfers >= 2(n-1) B_in.
        per_rank_ep = {r: (b_in * 8.0) / rank_bw[r] for r in range(n)}
        avg_ep_ns = (2.0 * (n - 1) * b_in * 8.0) / sum(rank_bw.values())
        endpoint_ns = max(max(per_rank_ep.values()), avg_ep_ns)
        bottleneck_ranks = (
            [r for r, val in per_rank_ep.items() if abs(val - endpoint_ns) <= 1e-9 * max(1.0, endpoint_ns)]
            if max(per_rank_ep.values()) >= avg_ep_ns - 1e-9 else list(range(n))
        )
    else:
        raise ValueError(f'unsupported operation: {op}')

    # 2. Physical cut bound across candidate partitions (using exact physical min-cut)
    dg = nx.DiGraph()
    dg.add_nodes_from(g.nodes())
    for a, b, d in g.edges(data=True):
        bw = float(d['bw_gbps'])
        if bw > 0:
            dg.add_edge(a, b, capacity=bw)
            dg.add_edge(b, a, capacity=bw)

    candidates = _candidate_rank_cuts(g, n, profile)
    cut_records = []
    for subset in candidates:
        cap_gbps, cut_edges = _physical_cut_capacity(dg, n, subset)
        if cap_gbps <= 0:
            return {
                'reachable': False,
                'endpoint_bound_ns': None,
                'cut_bound_ns': None,
                'latency_bound_ns': None,
                'analytical_lower_bound_ns': None,
                'reason': f'zero-capacity cut for subset {list(subset)}',
            }
        min_bytes = (max(len(subset), n - len(subset)) * b_in) if op == 'allgather' else b_in
        bound_ns = (min_bytes * 8.0) / cap_gbps
        cut_records.append({
            'subset_ranks': list(subset),
            'subset_size': len(subset),
            'complement_size': n - len(subset),
            'cut_capacity_gbps': cap_gbps,
            'min_directional_bytes': int(min_bytes),
            'bound_ns': bound_ns,
            'cut_edges': cut_edges,
        })
    cut_records.sort(key=lambda item: (-item['bound_ns'], item['subset_size'], item['subset_ranks']))
    cut_bound_ns = cut_records[0]['bound_ns'] if cut_records else endpoint_ns

    # 3. Latency bound respecting task concurrency contract and launch latency
    exec_cfg = task.get('execution', {})
    launch_ns = float(exec_cfg.get('launch_ns_per_stage', 6000))
    max_sends = int(task.get('max_sends', n - 1))
    max_recvs = int(task.get('max_recvs', n - 1))
    max_conc = task.get('execution', {}).get('max_concurrent_qps')
    degree_caps = [max_sends, max_recvs, n - 1]
    if isinstance(max_conc, int) and max_conc > 0:
        degree_caps.append(max_conc)
    peer_degree = max(1, min(degree_caps))
    min_stages = 1 if peer_degree >= n - 1 else math.ceil(math.log(n, peer_degree + 1))
    log2_stages = math.ceil(math.log2(n))

    min_pair_lat = float(profile['rank_propagation_latency_ns']['min'] or 0.0)
    max_pair_lat = float(profile['rank_propagation_latency_ns']['max'] or 0.0)
    diameter_stage_ns = launch_ns + max_pair_lat
    depth_stage_ns = min_stages * (launch_ns + min_pair_lat)
    latency_ns = max(diameter_stage_ns, depth_stage_ns)
    one_port_ref_ns = max(diameter_stage_ns, log2_stages * (launch_ns + min_pair_lat))

    bw_ns = max(endpoint_ns, cut_bound_ns)
    analytical_ns = max(bw_ns, latency_ns)

    return {
        'reachable': True,
        'endpoint_bound_ns': endpoint_ns,
        'bottleneck_ranks': bottleneck_ranks,
        'cut_bound_ns': cut_bound_ns,
        'evaluated_cuts_count': len(cut_records),
        'tightest_cuts': cut_records[:5],
        'latency_bound_ns': latency_ns,
        'latency_components': {
            'launch_ns_per_stage': launch_ns,
            'peer_degree_cap': peer_degree,
            'min_contract_stages': min_stages,
            'min_rank_pair_propagation_ns': min_pair_lat,
            'max_rank_pair_propagation_ns': max_pair_lat,
            'one_port_log2_stages': log2_stages,
            'one_port_log2_reference_ns': one_port_ref_ns,
        },
        'analytical_bandwidth_lb_ns': bw_ns,
        'analytical_lower_bound_ns': analytical_ns,
    }


def _solve_lp_matrices(c, rows_ub, rhs_ub, rows_eq, rhs_eq, n_vars, backend='auto'):
    """Solve min c^T x s.t. A_ub x <= b_ub, A_eq x == b_eq, x >= 0 and return (status, obj, x, ub_duals, used_backend)."""
    chosen = backend
    if chosen == 'auto':
        chosen = 'highs'

    if chosen == 'gurobi':
        try:
            import gurobipy as gp
            with gp.Env(empty=True) as env:
                env.setParam('OutputFlag', 0)
                env.start()
                with gp.Model(env=env) as m:
                    m.Params.Threads = 1
                    m.Params.Method = 1  # dual simplex for exact duals
                    v = m.addVars(n_vars, lb=0.0, obj=c, vtype=gp.GRB.CONTINUOUS)
                    ub_constrs = []
                    for row, b_val in zip(rows_ub, rhs_ub):
                        ub_constrs.append(m.addConstr(gp.quicksum(coef * v[idx] for idx, coef in row) <= float(b_val)))
                    for row, b_val in zip(rows_eq, rhs_eq):
                        m.addConstr(gp.quicksum(coef * v[idx] for idx, coef in row) == float(b_val))
                    m.optimize()
                    if m.Status == gp.GRB.OPTIMAL:
                        sol = [float(v[i].X) for i in range(n_vars)]
                        # For min problem and '<=' constraint, Gurobi Pi <= 0; shadow price mu = -Pi >= 0.
                        duals = [max(0.0, -float(con.Pi)) for con in ub_constrs]
                        return 'optimal', float(m.ObjVal), sol, duals, 'gurobi'
                    return f'status_{m.Status}', None, None, None, 'gurobi'
        except Exception as exc:
            if backend == 'gurobi':
                return f'unavailable: {exc}', None, None, None, 'gurobi'
            chosen = 'highs'

    if chosen == 'highs':
        import numpy as np
        from scipy.optimize import linprog
        from scipy.sparse import coo_matrix

        def build_sparse(rows, ncols):
            if not rows:
                return None
            rr, cc, vv = [], [], []
            for r_idx, row in enumerate(rows):
                for c_idx, coef in row:
                    rr.append(r_idx)
                    cc.append(c_idx)
                    vv.append(float(coef))
            return coo_matrix((vv, (rr, cc)), shape=(len(rows), ncols)).tocsc()

        a_ub = build_sparse(rows_ub, n_vars)
        b_ub = np.asarray(rhs_ub, dtype=float) if rows_ub else None
        a_eq = build_sparse(rows_eq, n_vars)
        b_eq = np.asarray(rhs_eq, dtype=float) if rows_eq else None
        res = linprog(
            np.asarray(c, dtype=float),
            A_ub=a_ub, b_ub=b_ub,
            A_eq=a_eq, b_eq=b_eq,
            bounds=(0.0, None),
            method='highs',
        )
        if res.success and res.x is not None:
            marginals = getattr(res.ineqlin, 'marginals', None)
            duals = [max(0.0, -float(m)) for m in marginals] if marginals is not None else [0.0] * len(rows_ub)
            return 'optimal', float(res.fun), res.x.tolist(), duals, 'highs'
        return f'failed: {res.message}', None, None, None, 'highs'

    raise ValueError(f'unsupported LP backend: {backend}')


def lp_relaxation_lower_bound(task, topology=None, backend='auto', max_variables=60000):
    """Continuous multi-commodity flow LP relaxation lower bound + bottleneck link shadow prices."""
    started = time.monotonic()
    topo = from_description(topology if topology is not None else task['topology'])
    g = topo['g']
    n = task['n']
    op = task['op']
    b_in = int(task['input_bytes_per_rank'])

    if not _ranks_reachable(g, n):
        return {
            'status': 'unreachable',
            'lp_bandwidth_lb_ns': None,
            'wall_s': time.monotonic() - started,
        }

    dir_edges = []
    for a, b, d in sorted(g.edges(data=True), key=lambda x: (min(x[0], x[1]), max(x[0], x[1]))):
        bw = float(d['bw_gbps'])
        if bw > 0:
            role = d.get('role', 'fabric')
            dir_edges.append((a, b, bw, role))
            dir_edges.append((b, a, bw, role))
    dir_edges.sort(key=lambda x: (x[0], x[1]))
    num_e = len(dir_edges)
    nodes = sorted(g.nodes())
    switches = [u for u in nodes if g.nodes[u].get('role') == 'switch']
    out_edges = defaultdict(list)
    in_edges = defaultdict(list)
    for e_idx, (u, v, _, _) in enumerate(dir_edges):
        out_edges[u].append(e_idx)
        in_edges[v].append(e_idx)

    rows_ub, rhs_ub = [], []
    rows_eq, rhs_eq = [], []

    if op == 'allgather':
        full_vars = 1 + n * num_e + n * (n - 1) * num_e
        if full_vars <= max_variables:
            formulation = 'steiner_multicommodity_exact_switch_conservation'
            n_vars = full_vars

            def w_idx(o, e):
                return 1 + o * num_e + e

            dests = {o: [t for t in range(n) if t != o] for o in range(n)}
            phi_base = 1 + n * num_e

            def phi_idx(o, t_pos, e):
                return phi_base + (o * (n - 1) + t_pos) * num_e + e

            # First num_e inequality rows: link capacity sum_o w[o,e] - bw_e * tau <= 0
            for e_idx, (_, _, bw, _) in enumerate(dir_edges):
                row = [(0, -bw)] + [(w_idx(o, e_idx), 1.0) for o in range(n)]
                rows_ub.append(row)
                rhs_ub.append(0.0)

            # Dominance: phi[o, t, e] - w[o, e] <= 0
            for o in range(n):
                for t_pos in range(n - 1):
                    for e_idx in range(num_e):
                        rows_ub.append([(phi_idx(o, t_pos, e_idx), 1.0), (w_idx(o, e_idx), -1.0)])
                        rhs_ub.append(0.0)

            # Flow conservation for each (o, t) on physical graph (omit redundant sink node v == t)
            for o in range(n):
                for t_pos, t in enumerate(dests[o]):
                    for v in nodes:
                        if v == t:
                            continue
                        row = ([(phi_idx(o, t_pos, e), 1.0) for e in out_edges[v]] +
                               [(phi_idx(o, t_pos, e), -1.0) for e in in_edges[v]])
                        rows_eq.append(row)
                        rhs_eq.append(1.0 if v == o else 0.0)

            # Switch packet conservation (switches cannot copy/multicast in unicast RDMA)
            for o in range(n):
                for s in switches:
                    row = ([(w_idx(o, e), 1.0) for e in out_edges[s]] +
                           [(w_idx(o, e), -1.0) for e in in_edges[s]])
                    rows_eq.append(row)
                    rhs_eq.append(0.0)
        else:
            formulation = 'aggregated_origin_flow_relaxation'
            n_vars = 1 + n * num_e

            def w_idx(o, e):
                return 1 + o * num_e + e

            for e_idx, (_, _, bw, _) in enumerate(dir_edges):
                rows_ub.append([(0, -bw)] + [(w_idx(o, e_idx), 1.0) for o in range(n)])
                rhs_ub.append(0.0)
            for o in range(n):
                # Origin o must inject at least 1 unit net outflow
                rows_ub.append([(w_idx(o, e), -1.0) for e in out_edges[o]] +
                               [(w_idx(o, e), 1.0) for e in in_edges[o]])
                rhs_ub.append(-1.0)
                # Every rank t != o must receive at least 1 unit of origin o's data on incoming links
                for t in range(n):
                    if t != o:
                        rows_ub.append([(w_idx(o, e), -1.0) for e in in_edges[t]])
                        rhs_ub.append(-1.0)
                for s in switches:
                    rows_eq.append([(w_idx(o, e), 1.0) for e in out_edges[s]] +
                                   [(w_idx(o, e), -1.0) for e in in_edges[s]])
                    rhs_eq.append(0.0)

    elif op == 'allreduce':
        pairs = [(i, j) for i in range(n) for j in range(n) if i != j]
        pair_pos = {pair: idx for idx, pair in enumerate(pairs)}
        num_pairs = len(pairs)
        full_vars = 1 + n * num_e + num_pairs + 2 * (n - 1) * num_pairs
        include_cut_flows = full_vars <= max_variables
        n_vars = full_vars if include_cut_flows else (1 + n * num_e + num_pairs)
        formulation = (
            'multicommodity_allreduce_volume_and_allcuts'
            if include_cut_flows else 'multicommodity_allreduce_volume_relaxation'
        )

        def f_idx(i, e):
            return 1 + i * num_e + e

        y_base = 1 + n * num_e

        def y_idx(i, j):
            return y_base + pair_pos[(i, j)]

        alpha_base = y_base + num_pairs
        beta_base = alpha_base + (n - 1) * num_pairs

        def alpha_idx(t_idx, p_idx):
            return alpha_base + t_idx * num_pairs + p_idx

        def beta_idx(s_idx, p_idx):
            return beta_base + s_idx * num_pairs + p_idx

        # First num_e inequality rows: physical link capacity sum_i F[i, e] - bw_e * tau <= 0
        for e_idx, (_, _, bw, _) in enumerate(dir_edges):
            rows_ub.append([(0, -bw)] + [(f_idx(i, e_idx), 1.0) for i in range(n)])
            rhs_ub.append(0.0)

        # Proven global rank-to-rank transfer volume: sum_{i != j} y[i, j] >= 2 * (n - 1)
        rows_ub.append([(y_base + p_idx, -1.0) for p_idx in range(num_pairs)])
        rhs_ub.append(-2.0 * (n - 1))

        # Per-rank minimum egress >= 1 and ingress >= 1
        for r in range(n):
            rows_ub.append([(y_idx(r, j), -1.0) for j in range(n) if j != r])
            rhs_ub.append(-1.0)
            rows_ub.append([(y_idx(i, r), -1.0) for i in range(n) if i != r])
            rhs_ub.append(-1.0)

        # Physical embedding of logical traffic y[i, j] for each source rank i
        for i in range(n):
            for v in nodes:
                if v == i:
                    # Omit redundant source balance row (implied by sum of all other nodes)
                    continue
                row = ([(f_idx(i, e), 1.0) for e in in_edges[v]] +
                       [(f_idx(i, e), -1.0) for e in out_edges[v]])
                if isinstance(v, int) and 0 <= v < n:
                    row.append((y_idx(i, v), -1.0))
                rows_eq.append(row)
                rhs_eq.append(0.0)

        if include_cut_flows:
            # Root-anchored logical flows enforcing directed cut >= 1 across all 2^n - 2 rank cuts
            for t_idx, t in enumerate(range(1, n)):
                for p_idx in range(num_pairs):
                    rows_ub.append([(alpha_idx(t_idx, p_idx), 1.0), (y_base + p_idx, -1.0)])
                    rhs_ub.append(0.0)
                for r in range(n):
                    if r == t:
                        continue
                    row = ([(alpha_idx(t_idx, pair_pos[(r, j)]), 1.0) for j in range(n) if j != r] +
                           [(alpha_idx(t_idx, pair_pos[(j, r)]), -1.0) for j in range(n) if j != r])
                    rows_eq.append(row)
                    rhs_eq.append(1.0 if r == 0 else 0.0)

            for s_idx, s in enumerate(range(1, n)):
                for p_idx in range(num_pairs):
                    rows_ub.append([(beta_idx(s_idx, p_idx), 1.0), (y_base + p_idx, -1.0)])
                    rhs_ub.append(0.0)
                for r in range(n):
                    if r == 0:
                        continue
                    row = ([(beta_idx(s_idx, pair_pos[(r, j)]), 1.0) for j in range(n) if j != r] +
                           [(beta_idx(s_idx, pair_pos[(j, r)]), -1.0) for j in range(n) if j != r])
                    rows_eq.append(row)
                    rhs_eq.append(1.0 if r == s else 0.0)
    else:
        raise ValueError(f'unsupported operation: {op}')

    c = [0.0] * n_vars
    c[0] = 1.0
    status, tau_opt, sol, ub_duals, used_backend = _solve_lp_matrices(
        c, rows_ub, rhs_ub, rows_eq, rhs_eq, n_vars, backend=backend
    )
    wall_s = time.monotonic() - started
    if status != 'optimal' or tau_opt is None:
        return {
            'status': status,
            'backend': used_backend,
            'formulation': formulation,
            'variables': n_vars,
            'inequality_rows': len(rows_ub),
            'equality_rows': len(rows_eq),
            'lp_bandwidth_lb_ns': None,
            'bottleneck_links': [],
            'wall_s': wall_s,
        }

    lp_ns = 8.0 * b_in * max(0.0, tau_opt)
    link_duals = ub_duals[:num_e]
    raw_shares = [mu * dir_edges[e_idx][2] for e_idx, mu in enumerate(link_duals)]
    share_sum = sum(raw_shares)
    bottleneck_links = []
    for e_idx, (u, v, bw, role) in enumerate(dir_edges):
        share = (raw_shares[e_idx] / share_sum) if share_sum > 1e-12 else 0.0
        if share > 1e-6:
            flow_units = sum(sol[1 + idx * num_e + e_idx] for idx in range(n))
            bottleneck_links.append({
                'src': u,
                'dst': v,
                'role': role,
                'bw_gbps': bw,
                'shadow_price': link_duals[e_idx],
                'sensitivity_share': round(share, 6),
                'lp_flow_bytes': round(flow_units * b_in, 2),
                'utilization_at_lb': round(flow_units / (bw * tau_opt), 6) if tau_opt > 0 else 1.0,
            })
    bottleneck_links.sort(key=lambda item: (-item['sensitivity_share'], item['src'], item['dst']))

    return {
        'status': 'optimal',
        'backend': used_backend,
        'formulation': formulation,
        'variables': n_vars,
        'inequality_rows': len(rows_ub),
        'equality_rows': len(rows_eq),
        'tau_per_gbps': tau_opt,
        'lp_bandwidth_lb_ns': lp_ns,
        'dual_sensitivity_sum': round(share_sum, 6),
        'bottleneck_links': bottleneck_links[:16],
        'wall_s': wall_s,
    }


def static_plan_bounds(plan, task, topology=None):
    """Compute ideal multi-path congestion lower bound and latency-aware static proxy for a compiled plan."""
    topo = from_description(topology if topology is not None else task['topology'])
    g = topo['g']
    n = plan['n']
    exec_cfg = task.get('execution', {})
    launch_ns = float(exec_cfg.get('launch_ns_per_stage', 6000))

    # 1. Stage-DAG critical path WITH link propagation latency + single-shortest-path serialization
    deps = plan['stage_dependencies']
    dag = nx.DiGraph()
    dag.add_nodes_from(range(len(plan['stages'])))
    for s_str, pred_list in deps.items():
        s_id = int(s_str)
        for p_id in pred_list:
            dag.add_edge(p_id, s_id)

    lat_dist = dict(nx.all_pairs_dijkstra_path_length(g, weight='latency_ns'))
    stage_weights_with_lat = {}
    stage_weights_no_lat = {}
    pair_totals = defaultdict(int)
    total_payload_bytes = 0

    for s_id, flows in enumerate(plan['stages']):
        local_loads = defaultdict(int)
        max_lat = 0.0
        for f in flows:
            b = int(f['bytes'])
            total_payload_bytes += b
            pair_totals[(f['src'], f['dst'])] += b
            max_lat = max(max_lat, float(lat_dist[f['src']][f['dst']]))
            path = nx.shortest_path(g, f['src'], f['dst'])
            for a, b_node in zip(path, path[1:]):
                local_loads[(a, b_node)] += b
        link_ns = max((val * 8.0 / float(g[a][b_node]['bw_gbps']) for (a, b_node), val in local_loads.items()), default=0.0)
        stage_weights_no_lat[s_id] = launch_ns + link_ns
        stage_weights_with_lat[s_id] = launch_ns + max_lat + link_ns

    finish_no_lat, finish_with_lat = {}, {}
    lat_only_finish = {}
    for s_id in nx.topological_sort(dag):
        preds = list(dag.predecessors(s_id))
        finish_no_lat[s_id] = stage_weights_no_lat[s_id] + max((finish_no_lat[p] for p in preds), default=0.0)
        finish_with_lat[s_id] = stage_weights_with_lat[s_id] + max((finish_with_lat[p] for p in preds), default=0.0)
        max_lat = stage_weights_with_lat[s_id] - stage_weights_no_lat[s_id]
        lat_only_finish[s_id] = (launch_ns + max_lat) + max((lat_only_finish[p] for p in preds), default=0.0)

    cp_proxy_ns = max(finish_no_lat.values(), default=0.0)
    cp_with_lat_ns = max(finish_with_lat.values(), default=0.0)
    plan_latency_lb_ns = max(lat_only_finish.values(), default=0.0)

    # 2. Ideal multi-path LP routing of THIS plan's exact rank-to-rank demand matrix pair_totals
    dir_edges = []
    for a, b, d in sorted(g.edges(data=True), key=lambda x: (min(x[0], x[1]), max(x[0], x[1]))):
        bw = float(d['bw_gbps'])
        if bw > 0:
            dir_edges.append((a, b, bw))
            dir_edges.append((b, a, bw))
    dir_edges.sort(key=lambda x: (x[0], x[1]))
    num_e = len(dir_edges)
    nodes = sorted(g.nodes())
    out_edges = defaultdict(list)
    in_edges = defaultdict(list)
    for e_idx, (u, v, _) in enumerate(dir_edges):
        out_edges[u].append(e_idx)
        in_edges[v].append(e_idx)

    active_sources = sorted({s for (s, _), val in pair_totals.items() if val > 0})
    n_vars = 1 + len(active_sources) * num_e
    rows_ub, rhs_ub, rows_eq, rhs_eq = [], [], [], []
    for e_idx, (_, _, bw) in enumerate(dir_edges):
        rows_ub.append([(0, -bw)] + [(1 + s_pos * num_e + e_idx, 1.0) for s_pos in range(len(active_sources))])
        rhs_ub.append(0.0)
    for s_pos, s_rank in enumerate(active_sources):
        for v in nodes:
            if v == s_rank:
                continue
            demand_bits = float(pair_totals.get((s_rank, v), 0)) * 8.0
            row = ([(1 + s_pos * num_e + e, 1.0) for e in in_edges[v]] +
                   [(1 + s_pos * num_e + e, -1.0) for e in out_edges[v]])
            rows_eq.append(row)
            rhs_eq.append(demand_bits)
    c = [0.0] * n_vars
    c[0] = 1.0
    status, t_flow_ns, _, _, _ = _solve_lp_matrices(c, rows_ub, rhs_ub, rows_eq, rhs_eq, n_vars, backend='highs')
    ideal_flow_ns = float(t_flow_ns) if (status == 'optimal' and t_flow_ns is not None) else None
    ideal_combined_ns = max(ideal_flow_ns, plan_latency_lb_ns) if ideal_flow_ns is not None else cp_with_lat_ns

    return {
        'total_payload_bytes': total_payload_bytes,
        'stage_count': len(plan['stages']),
        'dependency_depth': nx.dag_longest_path_length(dag) + 1,
        'critical_path_proxy_ns': cp_proxy_ns,
        'critical_path_with_latency_ns': cp_with_lat_ns,
        'plan_latency_floor_ns': plan_latency_lb_ns,
        'plan_ideal_multipath_serialization_ns': ideal_flow_ns,
        'plan_static_lower_bound_ns': ideal_combined_ns,
        'scope': 'static analytical/multipath bounds of plan; not measured ns-3 queue/ECMP timing',
    }


def compute_bounds(task, topology=None, lp_backend='auto', max_lp_variables=60000):
    """Compute complete theoretical lower bound report (analytical + LP + topology profile)."""
    topo = from_description(topology if topology is not None else task['topology'])
    profile = topology_profile({'n': task['n'], 'topology': topo})
    volumes = _collective_volumes(task['op'], task['n'], task['input_bytes_per_rank'])
    analytical = analytical_lower_bound(task, topo)
    lp = lp_relaxation_lower_bound(task, topo, backend=lp_backend, max_variables=max_lp_variables)

    if not analytical['reachable']:
        return {
            'schema_version': 1,
            'reachable': False,
            'op': task['op'],
            'n': task['n'],
            'pieces': task.get('pieces', 1),
            'volumes': volumes,
            'topology_profile': profile,
            'analytical': analytical,
            'lp_relaxation': lp,
            'pure_bandwidth_lb_ns': None,
            'pure_latency_lb_ns': None,
            'theoretical_lower_bound_ns': None,
            'dominant_regime': 'unreachable',
            'tightest_bound_source': 'unreachable',
            'theoretical_max_algbw_gbps': None,
            'theoretical_max_busbw_gbps': None,
            'bottleneck_links': [],
            'scope': 'exact physical/information-theoretic lower bound under frozen RDMA collective contract',
        }

    ep_ns = analytical['endpoint_bound_ns']
    cut_ns = analytical['cut_bound_ns']
    lat_ns = analytical['latency_bound_ns']
    lp_ns = lp.get('lp_bandwidth_lb_ns')

    bw_candidates = [('endpoint_bandwidth', ep_ns), ('physical_cut', cut_ns)]
    if lp_ns is not None:
        bw_candidates.append(('lp_relaxation', lp_ns))
    pure_bw_ns = max(val for _, val in bw_candidates)
    all_candidates = bw_candidates + [('latency', lat_ns)]
    t_lb = max(val for _, val in all_candidates)

    # Prefer the most informative source label on exact ties (cut / LP over endpoint when degraded)
    tol = 1e-7 * max(1.0, t_lb)
    priority = {'latency': 0, 'lp_relaxation': 1, 'physical_cut': 2, 'endpoint_bandwidth': 3}
    tied = [name for name, val in all_candidates if abs(val - t_lb) <= tol]
    # If cut and LP tie above endpoint, report physical_cut/lp_relaxation clearly; if all three bandwidth bounds tie on symmetric fabric, endpoint_bandwidth or lp_relaxation.
    if 'latency' in tied and lat_ns > pure_bw_ns + tol:
        tightest_source = 'latency'
    elif lp_ns is not None and lp_ns > max(ep_ns, cut_ns) + tol:
        tightest_source = 'lp_relaxation'
    elif cut_ns > ep_ns + tol:
        tightest_source = 'physical_cut'
    elif 'latency' in tied and pure_bw_ns < lat_ns - tol:
        tightest_source = 'latency'
    else:
        tightest_source = min(tied, key=lambda k: priority[k]) if lat_ns > pure_bw_ns else 'endpoint_bandwidth'

    regime = 'bandwidth_bound' if pure_bw_ns >= lat_ns else 'latency_bound'
    algbw_gbps = (volumes['collective_alg_bytes'] * 8.0 / t_lb) if t_lb > 0 else None
    busbw_gbps = (volumes['effective_bus_bytes'] * 8.0 / t_lb) if t_lb > 0 else None

    bottlenecks = lp.get('bottleneck_links') or []
    if not bottlenecks and analytical.get('tightest_cuts'):
        top_cut = analytical['tightest_cuts'][0]
        edges = top_cut.get('cut_edges', [])
        share = 1.0 / len(edges) if edges else 0.0
        bottlenecks = [{
            'src': e['src'], 'dst': e['dst'], 'role': 'cut_edge',
            'bw_gbps': e['bw_gbps'], 'sensitivity_share': round(share, 6),
        } for e in edges]

    return {
        'schema_version': 1,
        'reachable': True,
        'op': task['op'],
        'n': task['n'],
        'pieces': task.get('pieces', 1),
        'volumes': volumes,
        'topology_profile': profile,
        'analytical': analytical,
        'lp_relaxation': lp,
        'pure_bandwidth_lb_ns': pure_bw_ns,
        'pure_latency_lb_ns': lat_ns,
        'theoretical_lower_bound_ns': t_lb,
        'dominant_regime': regime,
        'tightest_bound_source': tightest_source,
        'theoretical_max_algbw_gbps': algbw_gbps,
        'theoretical_max_busbw_gbps': busbw_gbps,
        'bottleneck_links': bottlenecks,
        'scope': (
            'Mathematical time lower bound (T_LB, performance ceiling). '
            'Excludes RDMA packet headers, PFC/congestion queueing, and CPU jitter; '
            'measured ns-3 completion times satisfy T_ns3 >= T_LB.'
        ),
    }


def _extract_static_ns(entry):
    if not isinstance(entry, dict):
        return None
    sb = entry.get('static_bounds')
    if isinstance(sb, dict) and sb.get('critical_path_with_latency_ns') is not None:
        return float(sb['critical_path_with_latency_ns'])
    diag = entry.get('diagnostics')
    if isinstance(diag, dict) and diag.get('critical_path_proxy_ns') is not None:
        return float(diag['critical_path_proxy_ns'])
    return None


def _extract_ideal_flow_ns(entry):
    if not isinstance(entry, dict):
        return None
    sb = entry.get('static_bounds')
    if isinstance(sb, dict) and sb.get('plan_static_lower_bound_ns') is not None:
        return float(sb['plan_static_lower_bound_ns'])
    return None


def compare_with_bounds(bounds_report, baseline=None, candidate=None, baseline_candidates=None):
    """Compare measured/static baseline upper bound (T_UB) and candidate against T_LB."""
    t_lb = bounds_report.get('theoretical_lower_bound_ns') if isinstance(bounds_report, dict) else None
    volumes = (bounds_report or {}).get('volumes', {})
    alg_bytes = volumes.get('collective_alg_bytes')
    bus_bytes = volumes.get('effective_bus_bytes')

    t_ub_ns3 = baseline.get('duration_ns') if isinstance(baseline, dict) else None
    if t_ub_ns3 is not None:
        t_ub_ns3 = float(t_ub_ns3)

    static_pool = []
    for row in (baseline_candidates or []):
        val = _extract_static_ns(row)
        if val is not None:
            static_pool.append((val, row.get('name')))
    if not static_pool and baseline is not None:
        val = _extract_static_ns(baseline)
        if val is not None:
            static_pool.append((val, baseline.get('name')))
    static_best_ns, static_best_name = min(static_pool, key=lambda x: x[0]) if static_pool else (None, None)

    cand_ns3 = candidate.get('duration_ns') if isinstance(candidate, dict) else None
    if cand_ns3 is not None:
        cand_ns3 = float(cand_ns3)
    cand_static = _extract_static_ns(candidate)
    cand_ideal = _extract_ideal_flow_ns(candidate)

    def ratio(num, den):
        return (float(num) / float(den)) if (num is not None and den is not None and den > 0) else None

    def bw_metrics(dur_ns):
        if dur_ns is None or dur_ns <= 0 or alg_bytes is None or bus_bytes is None:
            return {'algbw_gbps': None, 'busbw_gbps': None}
        return {
            'algbw_gbps': (alg_bytes * 8.0) / dur_ns,
            'busbw_gbps': (bus_bytes * 8.0) / dur_ns,
        }

    tol_ns = 1e-3
    baseline_lb_ok = (t_ub_ns3 + tol_ns >= t_lb) if (t_ub_ns3 is not None and t_lb is not None) else None
    cand_lb_ok = (cand_ns3 + tol_ns >= t_lb) if (cand_ns3 is not None and t_lb is not None) else None

    return {
        'terminology': 'time_ns: T_LB (theoretical lower bound / ceiling) <= T_candidate <= T_UB (baseline upper bound)',
        'theoretical_lower_bound_ns': t_lb,
        'baseline_upper_bound_ns': t_ub_ns3,
        'baseline_selected_family': baseline.get('name') if isinstance(baseline, dict) else None,
        'baseline_static_proxy_upper_bound_ns': static_best_ns,
        'baseline_static_proxy_family': static_best_name,
        'baseline_headroom_ratio': ratio(t_ub_ns3, t_lb),
        'baseline_efficiency_vs_lb': ratio(t_lb, t_ub_ns3),
        'baseline_bandwidth': bw_metrics(t_ub_ns3),
        'candidate_duration_ns': cand_ns3,
        'candidate_static_model_ns': cand_static,
        'candidate_ideal_flow_ns': cand_ideal,
        'candidate_static_ratio_vs_lb': ratio(cand_static, t_lb),
        'candidate_ideal_flow_ratio_vs_lb': ratio(cand_ideal, t_lb),
        'candidate_ns3_ratio_vs_lb': ratio(cand_ns3, t_lb),
        'candidate_ns3_efficiency_vs_lb': ratio(t_lb, cand_ns3),
        'speedup_vs_baseline': ratio(t_ub_ns3, cand_ns3),
        'candidate_bandwidth': bw_metrics(cand_ns3),
        'bound_invariant_satisfied': (
            (baseline_lb_ok is not False) and (cand_lb_ok is not False)
            if (baseline_lb_ok is not None or cand_lb_ok is not None) else None
        ),
    }
