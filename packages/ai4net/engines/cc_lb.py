"""Deterministic Congestion Control (CC) & Load Balancing (LB) research engines on SimAI/ns-3."""

from __future__ import annotations

import csv
from datetime import datetime, timezone
import json
import math
from pathlib import Path
from typing import Any

import networkx as nx

from bench.topology import create as create_topology, describe as describe_topology, scenario as apply_scenario
from engines.workloads import generate_workload
from sim_client import replay_flow
from storage_paths import get_output_root, portable_path, write_json, write_progress

CC_MODES: dict[str, int] = {
    "dcqcn": 1,
    "hpcc": 3,
    "timely": 7,
    "dctcp": 8,
    "hpcc_pint": 10,
    "swift": 11,
    "poseidon": 12,
    "bolt": 13,
    "aeolus": 14,
    "bfc": 15,
    "custom_cc": 99,
}

LB_MODES: tuple[str, ...] = ("ecmp", "wcmp", "flowlet", "drill", "packet_spray", "po2c", "reps")

CC_DEFAULTS: dict[str, dict[str, Any]] = {
    "dcqcn": {"ENABLE_QCN": "1", "USE_DYNAMIC_PFC_THRESHOLD": "1", "EWMA_GAIN": "0.00390625", "RATE_AI": "50Mb/s", "RATE_HAI": "100Mb/s"},
    "hpcc": {"U_TARGET": "0.95", "FAST_REACT": "1", "INT_MULTI": "1", "HAS_WIN": "1", "VAR_WIN": "1", "GLOBAL_T": "1"},
    "timely": {"HAS_WIN": "1", "VAR_WIN": "1"},
    "dctcp": {"ENABLE_QCN": "1", "DCTCP_RATE_AI": "1000Mb/s", "EWMA_GAIN": "0.0625"},
    "hpcc_pint": {"U_TARGET": "0.95", "FAST_REACT": "1", "PINT_LOG_BASE": "1.005", "PINT_PROB": "1.0", "HAS_WIN": "1", "VAR_WIN": "1", "GLOBAL_T": "1"},
    "swift": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
    "poseidon": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
    "bolt": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
    "aeolus": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
    "bfc": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
    "custom_cc": {"ENABLE_QCN": "1", "HAS_WIN": "1", "VAR_WIN": "1"},
}


def _run_dir(category: str, label: str | None = None) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    slug = (label or stamp).strip().replace("/", "_").replace(" ", "_")
    d = get_output_root() / category / slug
    d.mkdir(parents=True, exist_ok=True)
    return d


def build_topo_desc(
    kind: str,
    n: int,
    bw_gbps: int = 100,
    scenario_name: str | None = None,
    gpus_per_node: int | None = None,
    intra_bw_gbps: int | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    t = create_topology(kind, n=n, bw=bw_gbps, gpus_per_node=gpus_per_node, intra_bw_gbps=intra_bw_gbps)
    if scenario_name and scenario_name != "base":
        t = apply_scenario(t, scenario_name)
    else:
        t = apply_scenario(t, "base")
    return t, describe_topology(t)


def run_cc_protocol_benchmark(
    topology_kind: str = "leaf_spine",
    n: int = 8,
    bw_gbps: int = 100,
    scenario_name: str = "base",
    workload_pattern: str = "incast",
    message_bytes: int = 262_144,
    num_flows: int | None = None,
    protocols: list[str] | None = None,
    network_overrides: dict[str, Any] | None = None,
    seed: int = 42,
    stop_ms: float = 1000.0,
    run_label: str | None = None,
) -> dict[str, Any]:
    """Compare up to 5 built-in RDMA CC protocols (DCQCN/HPCC/TIMELY/DCTCP/HPCC-PINT) with 5-dim telemetry."""
    protos = [p.lower().strip() for p in (protocols or ["dcqcn", "hpcc", "timely", "dctcp", "hpcc_pint"])]
    for p in protos:
        if p not in CC_MODES:
            raise ValueError(f"Unknown CC protocol '{p}'; allowed: {sorted(CC_MODES)}")

    out_dir = _run_dir("cc", run_label or f"bench-{topology_kind}-n{n}-{workload_pattern}")
    _t, topo_desc = build_topo_desc(topology_kind, n, bw_gbps, scenario_name)
    wl = generate_workload(workload_pattern, n=n, message_bytes=message_bytes, num_flows=num_flows, seed=seed, bw_gbps=bw_gbps)
    write_json(out_dir / "topology.json", topo_desc)
    write_json(out_dir / "workload.json", wl)

    rows: list[dict[str, Any]] = []
    details: dict[str, Any] = {}
    for idx, proto in enumerate(protos):
        pct = 10.0 + 80.0 * (idx / max(1, len(protos)))
        write_progress("cc_benchmark", proto, pct, f"正在 SimAI/ns-3 回放拥塞控制协议：{proto.upper()} ({idx + 1}/{len(protos)})")
        overrides = dict(CC_DEFAULTS.get(proto, {}))
        if network_overrides:
            overrides.update(network_overrides)
        res = replay_flow(
            topology_desc=topo_desc,
            flows=wl["flows"],
            cc_mode=CC_MODES[proto],
            network_overrides=overrides,
            stop_ms=stop_ms,
            enable_monitors=True,
        )
        details[proto] = res
        write_json(out_dir / f"protocol_{proto}.json", res)
        fct = res.get("fct_summary") or {}
        pfc = res.get("pfc") or {}
        tel = res.get("telemetry") or {}
        qlen = tel.get("qlen") or {}
        bw = tel.get("bw") or {}
        cnp = tel.get("cnp_rate") or {}
        rows.append({
            "protocol": proto,
            "cc_mode": CC_MODES[proto],
            "status": res.get("status"),
            "completed": res.get("completed", 0),
            "expected": res.get("expected", len(wl["flows"])),
            "makespan_ns": fct.get("makespan_ns"),
            "p50_fct_ns": fct.get("p50_fct_ns"),
            "p95_fct_ns": fct.get("p95_fct_ns"),
            "p99_fct_ns": fct.get("p99_fct_ns"),
            "max_fct_ns": fct.get("max_fct_ns"),
            "mean_slowdown": fct.get("mean_slowdown"),
            "aggregate_goodput_gbps": fct.get("aggregate_goodput_gbps"),
            "pfc_pause_frames": pfc.get("pause_frames", 0),
            "pfc_total_pause_ns": pfc.get("total_pause_ns", 0),
            "max_qlen_bytes": qlen.get("max_qlen_bytes", 0),
            "p99_qlen_bytes": qlen.get("p99_qlen_bytes", 0),
            "jain_fairness": bw.get("jain_fairness"),
            "total_cnp_packets": cnp.get("total_cnp_packets", 0),
        })

    # Rank completed protocols by p99 FCT
    completed_rows = [r for r in rows if r["status"] == "completed" and r.get("p99_fct_ns") is not None]
    best_p99 = min(completed_rows, key=lambda r: r["p99_fct_ns"]) if completed_rows else None
    best_goodput = max(completed_rows, key=lambda r: r.get("aggregate_goodput_gbps") or 0.0) if completed_rows else None

    csv_path = out_dir / "cc_benchmark_summary.csv"
    if rows:
        with csv_path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            writer.writeheader()
            writer.writerows(rows)

    summary_payload = {
        "kind": "cc_protocol_benchmark",
        "topology": {"kind": topology_kind, "n": n, "bw_gbps": bw_gbps, "scenario": scenario_name},
        "workload": {"pattern": workload_pattern, "flow_count": wl["flow_count"], "total_bytes": wl["total_bytes"]},
        "results": rows,
        "best_by_p99_fct": best_p99["protocol"] if best_p99 else None,
        "best_by_goodput": best_goodput["protocol"] if best_goodput else None,
    }
    json_path = write_json(out_dir / "cc_benchmark.json", summary_payload)
    write_progress("cc_benchmark", "done", 100.0, "拥塞控制协议对比评测完成")

    return {
        "success": True,
        "tool_name": "run_cc_protocol_benchmark",
        "status": "completed",
        "message": (
            f"已完成 {len(protos)} 种 RDMA 拥塞控制协议对比（{topology_kind} n={n} {workload_pattern}）；"
            f"p99 FCT 最优：{best_p99['protocol'].upper() if best_p99 else 'N/A'}"
        ),
        "summary": summary_payload,
        "artifacts": {
            "benchmark_json": portable_path(json_path),
            "summary_csv": portable_path(csv_path),
            "output_dir": portable_path(out_dir),
        },
        "warnings": [],
    }


def run_cc_parameter_sweep(
    protocol: str = "dcqcn",
    param_name: str = "KMIN_KMAX",
    param_values: list[Any] | None = None,
    topology_kind: str = "leaf_spine",
    n: int = 8,
    bw_gbps: int = 100,
    scenario_name: str = "base",
    workload_pattern: str = "incast",
    message_bytes: int = 262_144,
    seed: int = 42,
    stop_ms: float = 1000.0,
    run_label: str | None = None,
) -> dict[str, Any]:
    """Sweep ECN/CC/Buffer parameters and identify the p99 FCT vs Goodput vs PFC Pareto frontier."""
    proto = protocol.lower().strip()
    if proto not in CC_MODES:
        raise ValueError(f"Unknown protocol '{proto}'")
    if not param_values:
        if param_name.upper() == "KMIN_KMAX":
            param_values = [[20, 80], [50, 200], [100, 400], [200, 800]]
        elif param_name.upper() == "U_TARGET":
            param_values = [0.80, 0.88, 0.92, 0.95, 0.98]
        elif param_name.upper() == "BUFFER_SIZE":
            param_values = [8, 16, 32, 64]
        elif param_name.upper() == "EWMA_GAIN":
            param_values = [0.001953125, 0.00390625, 0.015625, 0.0625]
        else:
            raise ValueError("Please provide non-empty param_values for custom param_name")

    out_dir = _run_dir("cc", run_label or f"sweep-{proto}-{param_name.lower()}-{topology_kind}-n{n}")
    _t, topo_desc = build_topo_desc(topology_kind, n, bw_gbps, scenario_name)
    wl = generate_workload(workload_pattern, n=n, message_bytes=message_bytes, seed=seed, bw_gbps=bw_gbps)
    write_json(out_dir / "topology.json", topo_desc)
    write_json(out_dir / "workload.json", wl)

    points: list[dict[str, Any]] = []
    for idx, val in enumerate(param_values):
        pct = 10.0 + 80.0 * (idx / max(1, len(param_values)))
        write_progress("cc_sweep", f"{param_name}={val}", pct, f"扫描 {proto.upper()} 参数 {param_name}={val} ({idx + 1}/{len(param_values)})")
        overrides = dict(CC_DEFAULTS.get(proto, {}))
        key_up = param_name.upper()
        if key_up == "KMIN_KMAX" and isinstance(val, (list, tuple)) and len(val) == 2:
            kmin, kmax = int(val[0]), int(val[1])
            overrides["KMIN_MAP"] = f"2 100000000000 {kmin} 400000000000 {kmin * 4}"
            overrides["KMAX_MAP"] = f"2 100000000000 {kmax} 400000000000 {kmax * 4}"
        else:
            overrides[key_up] = str(val)

        res = replay_flow(
            topology_desc=topo_desc,
            flows=wl["flows"],
            cc_mode=CC_MODES[proto],
            network_overrides=overrides,
            stop_ms=stop_ms,
            enable_monitors=True,
        )
        fct = res.get("fct_summary") or {}
        pfc = res.get("pfc") or {}
        qlen = (res.get("telemetry") or {}).get("qlen") or {}
        points.append({
            "param_value": val,
            "param_label": str(val),
            "status": res.get("status"),
            "p50_fct_ns": fct.get("p50_fct_ns"),
            "p99_fct_ns": fct.get("p99_fct_ns"),
            "aggregate_goodput_gbps": fct.get("aggregate_goodput_gbps"),
            "pfc_pause_frames": pfc.get("pause_frames", 0),
            "pfc_total_pause_ns": pfc.get("total_pause_ns", 0),
            "max_qlen_bytes": qlen.get("max_qlen_bytes", 0),
        })

    # Compute Pareto-optimal points (minimize p99_fct_ns & pfc_pause_frames, maximize goodput)
    pareto_labels: list[str] = []
    valid_pts = [p for p in points if p["status"] == "completed" and p.get("p99_fct_ns") is not None]
    for a in valid_pts:
        dominated = False
        for b in valid_pts:
            if b is a:
                continue
            if (
                b["p99_fct_ns"] <= a["p99_fct_ns"]
                and b["pfc_pause_frames"] <= a["pfc_pause_frames"]
                and (b.get("aggregate_goodput_gbps") or 0.0) >= (a.get("aggregate_goodput_gbps") or 0.0)
                and (
                    b["p99_fct_ns"] < a["p99_fct_ns"]
                    or b["pfc_pause_frames"] < a["pfc_pause_frames"]
                    or (b.get("aggregate_goodput_gbps") or 0.0) > (a.get("aggregate_goodput_gbps") or 0.0)
                )
            ):
                dominated = True
                break
        a["pareto_optimal"] = not dominated
        if not dominated:
            pareto_labels.append(a["param_label"])

    payload = {
        "kind": "cc_parameter_sweep",
        "protocol": proto,
        "param_name": param_name,
        "topology": {"kind": topology_kind, "n": n, "bw_gbps": bw_gbps, "scenario": scenario_name},
        "workload": {"pattern": workload_pattern, "flow_count": wl["flow_count"]},
        "points": points,
        "pareto_frontier": pareto_labels,
    }
    json_path = write_json(out_dir / "cc_sweep.json", payload)
    write_progress("cc_sweep", "done", 100.0, "参数扫描与帕累托前沿分析完成")
    return {
        "success": True,
        "tool_name": "run_cc_parameter_sweep",
        "status": "completed",
        "message": f"完成 {proto.upper()} 参数 {param_name} 扫描（{len(points)} 组），帕累托最优：{pareto_labels}",
        "summary": payload,
        "artifacts": {"sweep_json": portable_path(json_path), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def diagnose_ecmp_polarization(
    topology_kind: str = "leaf_spine",
    n: int = 8,
    bw_gbps: int = 100,
    scenario_name: str = "degraded",
    workload_pattern: str = "permutation",
    message_bytes: int = 524_288,
    ecmp_seeds: list[int] | None = None,
    qps_per_flow_list: list[int] | None = None,
    cc_protocol: str = "dcqcn",
    run_native: bool = True,
    stop_ms: float = 1000.0,
    run_label: str | None = None,
) -> dict[str, Any]:
    """Analyze ECMP hash polarization, degraded-link mismatch, seed sensitivity, and multi-QP load splitting."""
    seeds = ecmp_seeds or [1, 17, 42, 99, 257]
    qp_modes = qps_per_flow_list or [1, 2, 4]
    proto = cc_protocol.lower().strip()
    if proto not in CC_MODES:
        raise ValueError(f"Unknown cc_protocol '{proto}'")

    out_dir = _run_dir("lb", run_label or f"ecmp-diag-{topology_kind}-{scenario_name}-n{n}")
    t_obj, topo_desc = build_topo_desc(topology_kind, n, bw_gbps, scenario_name)
    g: nx.Graph = t_obj["g"]
    base_wl = generate_workload(workload_pattern, n=n, message_bytes=message_bytes, seed=42, qps_per_flow=1, bw_gbps=bw_gbps)
    write_json(out_dir / "topology.json", topo_desc)

    # 1. Static ECMP shortest-path expected load vs link capacity analysis
    edge_expected_bytes: dict[tuple[int, int], float] = {}
    edge_max_collision_bytes: dict[tuple[int, int], float] = {}
    for fl in base_wl["flows"]:
        paths = list(nx.all_shortest_paths(g, fl["src"], fl["dst"]))
        k = len(paths)
        b = float(fl["bytes"])
        touched_edges: set[tuple[int, int]] = set()
        for p in paths:
            for u, v in zip(p[:-1], p[1:]):
                ek = (min(u, v), max(u, v))
                edge_expected_bytes[ek] = edge_expected_bytes.get(ek, 0.0) + b / k
                touched_edges.add(ek)
        for ek in touched_edges:
            edge_max_collision_bytes[ek] = edge_max_collision_bytes.get(ek, 0.0) + b

    hotspots: list[dict[str, Any]] = []
    drain_times: list[float] = []
    for u, v, d in g.edges(data=True):
        ek = (min(u, v), max(u, v))
        exp_b = edge_expected_bytes.get(ek, 0.0)
        if exp_b <= 0:
            continue
        link_bw = float(d.get("bw_gbps", bw_gbps))
        exp_drain_ns = (exp_b * 8.0) / max(1.0, link_bw)
        worst_drain_ns = (edge_max_collision_bytes.get(ek, 0.0) * 8.0) / max(1.0, link_bw)
        drain_times.append(exp_drain_ns)
        hotspots.append({
            "edge": [ek[0], ek[1]],
            "role": d.get("role", "fabric"),
            "bw_gbps": link_bw,
            "degraded": link_bw < float(bw_gbps),
            "expected_bytes": int(round(exp_b)),
            "expected_drain_ns": round(exp_drain_ns, 1),
            "worst_collision_drain_ns": round(worst_drain_ns, 1),
            "collision_amplification": round(worst_drain_ns / max(1.0, exp_drain_ns), 2),
        })
    hotspots.sort(key=lambda x: x["expected_drain_ns"], reverse=True)
    static_jain = None
    if drain_times:
        s1 = sum(drain_times)
        s2 = sum(x * x for x in drain_times)
        static_jain = round((s1 * s1) / (len(drain_times) * s2), 4) if s2 > 0 else 1.0

    # 2. Native ns-3 ECMP seed sensitivity & multi-QP splitting sweep
    seed_trials: list[dict[str, Any]] = []
    qp_trials: list[dict[str, Any]] = []
    if run_native:
        total_steps = len(seeds) + len(qp_modes)
        step_i = 0
        for sd in seeds:
            step_i += 1
            write_progress("lb_ecmp", f"seed={sd}", 10.0 + 80.0 * (step_i / total_steps), f"ECMP 哈希种子鲁棒性评测 seed={sd}")
            res = replay_flow(
                topology_desc=topo_desc,
                flows=base_wl["flows"],
                cc_mode=CC_MODES[proto],
                network_overrides=CC_DEFAULTS.get(proto),
                stop_ms=stop_ms,
                ecmp_seed=sd,
                enable_monitors=True,
            )
            fct = res.get("fct_summary") or {}
            bw = (res.get("telemetry") or {}).get("bw") or {}
            pfc = res.get("pfc") or {}
            seed_trials.append({
                "ecmp_seed": sd,
                "status": res.get("status"),
                "makespan_ns": fct.get("makespan_ns"),
                "p99_fct_ns": fct.get("p99_fct_ns"),
                "aggregate_goodput_gbps": fct.get("aggregate_goodput_gbps"),
                "jain_fairness": bw.get("jain_fairness"),
                "max_min_bw_ratio": bw.get("max_min_ratio"),
                "pfc_pause_frames": pfc.get("pause_frames", 0),
            })

        for qpf in qp_modes:
            step_i += 1
            write_progress("lb_multiqp", f"qps={qpf}", 10.0 + 80.0 * (step_i / total_steps), f"端点 Multi-QP 拆流负载均衡评测 qps_per_flow={qpf}")
            wl_q = generate_workload(workload_pattern, n=n, message_bytes=message_bytes, seed=42, qps_per_flow=qpf, bw_gbps=bw_gbps)
            res = replay_flow(
                topology_desc=topo_desc,
                flows=wl_q["flows"],
                cc_mode=CC_MODES[proto],
                network_overrides=CC_DEFAULTS.get(proto),
                stop_ms=stop_ms,
                ecmp_seed=seeds[0],
                enable_monitors=True,
            )
            fct = res.get("fct_summary") or {}
            bw = (res.get("telemetry") or {}).get("bw") or {}
            pfc = res.get("pfc") or {}
            qp_trials.append({
                "qps_per_flow": qpf,
                "total_qps": wl_q["flow_count"],
                "status": res.get("status"),
                "makespan_ns": fct.get("makespan_ns"),
                "p99_fct_ns": fct.get("p99_fct_ns"),
                "aggregate_goodput_gbps": fct.get("aggregate_goodput_gbps"),
                "jain_fairness": bw.get("jain_fairness"),
                "pfc_pause_frames": pfc.get("pause_frames", 0),
            })

    valid_makespans = [r["makespan_ns"] for r in seed_trials if r.get("makespan_ns")]
    seed_spread = round(max(valid_makespans) / min(valid_makespans), 3) if valid_makespans and min(valid_makespans) > 0 else None

    payload = {
        "kind": "lb_ecmp_diagnosis",
        "topology": {"kind": topology_kind, "n": n, "bw_gbps": bw_gbps, "scenario": scenario_name},
        "workload": {"pattern": workload_pattern, "flow_count": base_wl["flow_count"], "total_bytes": base_wl["total_bytes"]},
        "static_jain_fairness": static_jain,
        "top_link_hotspots": hotspots[:15],
        "ecmp_seed_trials": seed_trials,
        "ecmp_seed_makespan_ratio": seed_spread,
        "multi_qp_trials": qp_trials,
    }
    json_path = write_json(out_dir / "ecmp_diagnosis.json", payload)
    write_progress("lb_ecmp", "done", 100.0, "ECMP 极化诊断与 Multi-QP 评测完成")

    return {
        "success": True,
        "tool_name": "diagnose_ecmp_polarization",
        "status": "completed",
        "message": (
            f"已完成 ECMP 哈希极化诊断（{topology_kind}/{scenario_name} n={n} {workload_pattern}），"
            f"静态链路均衡度 Jain={static_jain}，多 Seed 耗时波动比={seed_spread}"
        ),
        "summary": payload,
        "artifacts": {"diagnosis_json": portable_path(json_path), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def run_lb_strategy_benchmark(
    topology_kind: str = "leaf_spine",
    n: int = 8,
    bw_gbps: int = 100,
    scenario_name: str = "degraded",
    workload_pattern: str = "alltoall",
    message_bytes: int = 262_144,
    strategies: list[str] | None = None,
    cc_protocol: str = "dcqcn",
    flowlet_gap_us: float = 25.0,
    ecmp_seed: int = 1,
    qps_per_flow: int = 1,
    link_down: list[int] | None = None,
    stop_ms: float = 1000.0,
    run_label: str | None = None,
) -> dict[str, Any]:
    """Compare all 7 switch-side LB strategies (ECMP/WCMP/Flowlet/DRILL/Packet-Spray/Po2C/REPS) on SimAI/ns-3."""
    from engines.theory import compute_lb_theory_bounds

    strats = [s.lower().strip() for s in (strategies or list(LB_MODES))]
    for s in strats:
        if s not in LB_MODES:
            raise ValueError(f"Unknown LB strategy '{s}'; allowed: {list(LB_MODES)}")
    proto = cc_protocol.lower().strip()
    if proto not in CC_MODES:
        raise ValueError(f"Unknown CC protocol '{proto}'; allowed: {sorted(CC_MODES)}")

    out_dir = _run_dir("lb", run_label or f"lb-bench-{topology_kind}-{scenario_name}-n{n}-{workload_pattern}")
    _t, topo_desc = build_topo_desc(topology_kind, n, bw_gbps, scenario_name)
    wl = generate_workload(workload_pattern, n=n, message_bytes=message_bytes, seed=42, qps_per_flow=qps_per_flow, bw_gbps=bw_gbps)
    theory = compute_lb_theory_bounds(
        topology_kind=topology_kind,
        scenario_name=scenario_name,
        n=n,
        bw_gbps=bw_gbps,
        num_flows=wl["flow_count"],
        message_bytes=message_bytes,
    )["summary"]
    write_json(out_dir / "topology.json", topo_desc)
    write_json(out_dir / "workload.json", wl)

    rows: list[dict[str, Any]] = []
    for idx, strat in enumerate(strats):
        write_progress("lb_benchmark", strat, 10.0 + 82.0 * (idx / max(1, len(strats))), f"正在 SimAI/ns-3 评测负载均衡策略：{strat.upper()} ({idx + 1}/{len(strats)})")
        res = replay_flow(
            topology_desc=topo_desc,
            flows=wl["flows"],
            cc_mode=CC_MODES[proto],
            network_overrides=CC_DEFAULTS.get(proto),
            stop_ms=stop_ms,
            ecmp_seed=ecmp_seed,
            lb_mode=strat,
            flowlet_gap_us=flowlet_gap_us,
            link_down=link_down,
            enable_monitors=True,
        )
        write_json(out_dir / f"strategy_{strat}.json", res)
        fct = res.get("fct_summary") or {}
        pfc = res.get("pfc") or {}
        bw = (res.get("telemetry") or {}).get("bw") or {}
        lbs = res.get("lb_stats") or {}
        sws = lbs.get("switches") or []
        port_bytes = [p.get("tx_bytes", 0) for sw in sws for p in (sw.get("ports") or []) if p.get("tx_bytes", 0) > 0]
        if port_bytes:
            s1 = sum(port_bytes)
            s2 = sum(x * x for x in port_bytes)
            port_jain = round((s1 * s1) / (len(port_bytes) * s2), 4) if s2 > 0 else 1.0
        else:
            port_jain = bw.get("jain_fairness") or 1.0

        rows.append({
            "strategy": strat,
            "status": res.get("status"),
            "makespan_ns": fct.get("makespan_ns"),
            "p50_fct_ns": fct.get("p50_fct_ns"),
            "p95_fct_ns": fct.get("p95_fct_ns"),
            "p99_fct_ns": fct.get("p99_fct_ns"),
            "aggregate_goodput_gbps": fct.get("aggregate_goodput_gbps"),
            "port_jain_fairness": port_jain,
            "pfc_pause_frames": pfc.get("pause_frames", 0),
            "total_nacks": int(lbs.get("total_nacks", 0)),
            "flowlet_switches": sum(int(s.get("flowlet_switches", 0)) for s in sws),
            "reps_evictions": sum(int(s.get("reps_evictions", 0)) for s in sws),
            "spray_packets": sum(int(s.get("spray_packets", 0)) for s in sws),
        })

    ok_rows = [r for r in rows if r["status"] == "completed" and r.get("p99_fct_ns")]
    best_p99 = min(ok_rows, key=lambda r: r["p99_fct_ns"]) if ok_rows else None
    best_makespan = min(ok_rows, key=lambda r: r["makespan_ns"]) if ok_rows else None
    ecmp_row = next((r for r in ok_rows if r["strategy"] == "ecmp"), None)
    speedup_vs_ecmp = (
        round(float(ecmp_row["makespan_ns"]) / float(best_makespan["makespan_ns"]), 3)
        if (ecmp_row and best_makespan and best_makespan["makespan_ns"] > 0)
        else None
    )

    payload = {
        "kind": "lb_strategy_benchmark",
        "topology": {"kind": topology_kind, "n": n, "bw_gbps": bw_gbps, "scenario": scenario_name},
        "workload": {"pattern": workload_pattern, "flow_count": wl["flow_count"], "total_bytes": wl["total_bytes"], "qps_per_flow": qps_per_flow},
        "cc_protocol": proto,
        "flowlet_gap_us": flowlet_gap_us,
        "theory": theory,
        "results": rows,
        "best_by_p99_fct": best_p99["strategy"] if best_p99 else None,
        "best_by_makespan": best_makespan["strategy"] if best_makespan else None,
        "best_speedup_vs_ecmp": speedup_vs_ecmp,
    }
    json_path = write_json(out_dir / "lb_benchmark.json", payload)
    write_progress("lb_benchmark", "done", 100.0, "多策略负载均衡对比评测完成")
    return {
        "success": True,
        "tool_name": "run_lb_strategy_benchmark",
        "status": "completed",
        "message": (
            f"已完成 {len(strats)} 种交换机负载均衡算法对比（{topology_kind}/{scenario_name} n={n} {workload_pattern}）："
            f"Makespan 最优={best_makespan['strategy'].upper() if best_makespan else 'N/A'}"
            f"{f'（较 ECMP 加速 {speedup_vs_ecmp}x）' if speedup_vs_ecmp else ''}，"
            f"p99 FCT 最优={best_p99['strategy'].upper() if best_p99 else 'N/A'}。"
        ),
        "summary": payload,
        "artifacts": {"lb_benchmark_json": portable_path(json_path), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def run_cross_layer_codesign(
    topology_kind: str = "leaf_spine",
    scenario_name: str = "degraded",
    n: int = 8,
    bw_gbps: int = 100,
    op: str = "allgather",
    input_bytes: int = 262_144,
    pieces: int = 1,
    baseline_cc: str = "dcqcn",
    candidate_ccs: list[str] | None = None,
    baseline_lb: str = "ecmp",
    candidate_lbs: list[str] | None = None,
    run_label: str | None = None,
) -> dict[str, Any]:
    """WF-4 Flagship: Execute CCL x CC x LB 3-layer ablation & co-design optimization on SimAI/ns-3."""
    from bench.baselines import select_baseline
    from bench.bounds import compute_bounds
    from bench.dag import audit_plan, decode as decode_candidate, from_legacy, make_task
    from sim_client import replay_dag

    out_dir = _run_dir("codesign", run_label or f"codesign-{op}-{topology_kind}-{scenario_name}-n{n}")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)
    topo, topo_desc = build_topo_desc(topology_kind, n, bw_gbps, scenario_name)

    write_progress("codesign", "bounds", 10.0, "正在计算理论物理下界 T_LB...")
    bounds = compute_bounds(task, topo, lp_backend="auto")
    t_lb_ns = float(bounds.get("theoretical_lower_bound_ns") or 0.0)

    # Evaluate baseline pool to obtain both default Ring (L0) and best static CCL (L1)
    ccl_plans: dict[str, dict[str, Any]] = {}
    def _static_eval(p_dag: dict[str, Any], cdir: Path) -> dict[str, Any]:
        ccl_plans[cdir.name] = p_dag
        au = audit_plan(p_dag, task, topo)
        if not au.get("valid"):
            return {"status": "invalid", "duration_ns": None}
        return {"status": "completed", "duration_ns": int((au.get("metrics") or {}).get("static_duration_ns") or 1e9)}

    best_row, best_ccl_plan, _all = select_baseline(
        task, out_dir / "ccl_pool", _static_eval, convert=lambda p: decode_candidate(json.dumps(from_legacy(p)), task)
    )
    best_ccl_name = str(best_row.get("name") or "best_ccl")
    ring_plan = ccl_plans.get("ring") or best_ccl_plan
    base_ccl_name = "ring" if "ring" in ccl_plans else best_ccl_name

    ccs = [c.lower() for c in (candidate_ccs or ["hpcc", "swift", "bolt"]) if c.lower() in CC_MODES]
    lbs = [l.lower() for l in (candidate_lbs or ["wcmp", "po2c", "reps"]) if l.lower() in LB_MODES]

    def _eval_triplet(tag: str, ccl_name: str, plan: dict[str, Any], cc_p: str, lb_m: str) -> dict[str, Any]:
        ov = dict(CC_DEFAULTS.get(cc_p, {}))
        ov["CC_MODE"] = str(CC_MODES[cc_p])
        rep = replay_dag(
            topo_desc,
            plan,
            launch_ns=6000,
            timeout=120,
            network_overrides=ov,
            enable_monitors=True,
            lb_mode=lb_m,
            cc_params={"target_rtt_us": 10.0, "ecn_md": 0.3, "ai_gbps": 2.0} if CC_MODES[cc_p] >= 11 else None,
        )
        dur = float(rep.get("duration_ns") or 0.0)
        return {
            "stage": tag,
            "ccl": ccl_name,
            "cc": cc_p,
            "lb": lb_m,
            "status": rep.get("status"),
            "duration_ns": round(dur, 1) if dur else None,
            "duration_us": round(dur / 1000.0, 2) if dur else None,
            "gap_to_lb": round(dur / max(1.0, t_lb_ns), 3) if (dur and t_lb_ns > 0) else None,
            "pfc_pause_frames": int((rep.get("pfc") or {}).get("pause_frames", 0)),
            "max_qlen_bytes": int(((rep.get("telemetry") or {}).get("qlen") or {}).get("max_qlen_bytes", 0)),
        }

    trials: list[dict[str, Any]] = []
    write_progress("codesign", "L0", 20.0, "评测 L0 基线组合 (Ring + DCQCN + ECMP)...")
    l0 = _eval_triplet("L0_baseline", "ring", ring_plan, baseline_cc, baseline_lb)
    trials.append(l0)

    write_progress("codesign", "L1", 35.0, f"评测 L1 仅优化 CCL ({best_ccl_name} + {baseline_cc} + {baseline_lb})...")
    l1 = _eval_triplet("L1_ccl_only", best_ccl_name, best_ccl_plan, baseline_cc, baseline_lb)
    trials.append(l1)

    write_progress("codesign", "L2", 52.0, "评测 L2 仅优化 CC 候选...")
    cc_cands = [_eval_triplet(f"L2_cc_{c}", "ring", ring_plan, c, baseline_lb) for c in ccs]
    best_cc_trial = min([r for r in cc_cands if r.get("duration_ns")], key=lambda r: r["duration_ns"], default=l0)
    best_cc = best_cc_trial["cc"]
    trials.append({**best_cc_trial, "stage": "L2_cc_only"})

    write_progress("codesign", "L3", 70.0, "评测 L3 仅优化 LB 候选...")
    lb_cands = [_eval_triplet(f"L3_lb_{l}", "ring", ring_plan, baseline_cc, l) for l in lbs]
    best_lb_trial = min([r for r in lb_cands if r.get("duration_ns")], key=lambda r: r["duration_ns"], default=l0)
    best_lb = best_lb_trial["lb"]
    trials.append({**best_lb_trial, "stage": "L3_lb_only"})

    write_progress("codesign", "L4", 88.0, f"评测 L4 全栈三层协同 ({best_ccl_name} + {best_cc} + {best_lb})...")
    l4 = _eval_triplet("L4_full_codesign", best_ccl_name, best_ccl_plan, best_cc, best_lb)
    trials.append(l4)

    base_ns = l0.get("duration_ns") or 0.0
    for tr in trials:
        d = tr.get("duration_ns")
        tr["speedup_vs_l0"] = round(base_ns / d, 3) if (base_ns > 0 and d and d > 0) else None

    payload = {
        "kind": "cross_layer_codesign",
        "topology": {"kind": topology_kind, "scenario": scenario_name, "n": n, "bw_gbps": bw_gbps},
        "collective": {"op": op, "input_bytes": input_bytes, "pieces": pieces},
        "theoretical_lower_bound_ns": t_lb_ns,
        "ablation": trials,
        "all_cc_trials": cc_cands,
        "all_lb_trials": lb_cands,
        "recommended_triplet": {"ccl": best_ccl_name, "cc": best_cc, "lb": best_lb},
        "full_codesign_speedup": l4.get("speedup_vs_l0"),
    }
    jpath = write_json(out_dir / "codesign_ablation.json", payload)
    write_progress("codesign", "done", 100.0, "CCL x CC x LB 跨层协同消融完成")
    return {
        "success": True,
        "tool_name": "run_cross_layer_codesign",
        "status": "completed",
        "message": (
            f"已完成 CCL×CC×LB 三层跨层协同消融（{op} {topology_kind}/{scenario_name} n={n}）："
            f"最优组合 ({best_ccl_name} + {best_cc.upper()} + {best_lb.upper()})，"
            f"实测 {l4.get('duration_us')} us（较基线 L0 加速 {l4.get('speedup_vs_l0')}x，Gap-to-LB={l4.get('gap_to_lb')}x）。"
        ),
        "summary": payload,
        "artifacts": {"codesign_json": portable_path(jpath), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }
