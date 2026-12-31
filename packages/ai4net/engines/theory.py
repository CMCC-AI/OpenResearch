"""Mathematical & systems theory calculators for RDMA Congestion Control (CC) and Load Balancing (LB).

Every theoretical formula outputs deterministic quantitative predictions that can be directly
overlaid against SimAI/ns-3 packet-level measurements for publication-grade validation.
"""

from __future__ import annotations

from datetime import datetime, timezone
import math
from pathlib import Path
import random
import sys
from typing import Any

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from bench.topology import create as create_topology, describe as describe_topology, scenario as apply_scenario
from storage_paths import get_output_root, portable_path, write_json


def _out_dir(subdir: str, label: str) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    slug = f"{label}-{stamp}".replace("/", "_").replace(" ", "_")
    d = get_output_root() / subdir / slug
    d.mkdir(parents=True, exist_ok=True)
    return d


def compute_cc_theory_bounds(
    topology_kind: str = "leaf_spine",
    scenario_name: str = "base",
    n: int = 8,
    bw_gbps: int = 100,
    link_latency_ns: int = 500,
    message_bytes: int = 262_144,
    incast_fanin: int | None = None,
    buffer_size_mb: float = 16.0,
    kmin_kb: float = 100.0,
    kmax_kb: float = 400.0,
    pmax: float = 0.2,
    ewma_gain: float = 0.00390625,
    rate_ai_gbps: float = 0.05,
    rp_timer_us: float = 900.0,
    u_target: float = 0.95,
    mtu_bytes: int = 1000,
    label: str | None = None,
) -> dict[str, Any]:
    """Compute analytical BDP, Incast Zero-PFC threshold, DCQCN fluid equilibrium, and Pareto envelope."""
    topo = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    desc = describe_topology(topo)
    fanin = incast_fanin if (incast_fanin and incast_fanin >= 2) else max(2, n - 1)

    # Hop diameter & baseline RTT
    # Leaf-spine/fat-tree max rank-to-rank is 4 hops (host->leaf->spine->leaf->host)
    hops = 2 if topology_kind in ("fullmesh", "fullmesh_routers") else 4
    prop_rtt_ns = 2.0 * hops * float(link_latency_ns)
    pkt_ser_ns = (float(mtu_bytes + 64) * 8.0) / float(bw_gbps)  # 1 Gbps = 1 bit/ns
    base_rtt_ns = prop_rtt_ns + hops * pkt_ser_ns
    base_rtt_us = base_rtt_ns / 1000.0

    # Bandwidth-Delay Product
    bw_bytes_per_ns = float(bw_gbps) / 8.0  # bytes/ns
    bdp_bytes = bw_bytes_per_ns * base_rtt_ns
    bdp_kb = bdp_bytes / 1024.0
    bdp_pkts = max(1.0, bdp_bytes / float(mtu_bytes))

    # Ideal single-flow FCT (no congestion)
    ideal_fct_ns = base_rtt_ns + (float(message_bytes) / bw_bytes_per_ns)

    # Incast headroom & Zero-PFC critical fan-in M*
    port_buf_bytes = float(buffer_size_mb) * 1024.0 * 1024.0
    # Per-port fair buffer share (typical dynamic threshold alpha=1/8..1/2 under 4-8 active ports)
    eff_port_buf_bytes = port_buf_bytes / max(2.0, min(8.0, float(n) / 2.0))
    one_hop_rtt_ns = 2.0 * float(link_latency_ns) + 2.0 * pkt_ser_ns
    pfc_headroom_bytes = 2.0 * bw_bytes_per_ns * one_hop_rtt_ns + 4.0 * float(mtu_bytes + 64)
    kmin_bytes = float(kmin_kb) * 1024.0
    kmax_bytes = float(kmax_kb) * 1024.0
    safe_ecn_ceiling_bytes = max(0.0, eff_port_buf_bytes - pfc_headroom_bytes)
    ecn_inequality_ok = (0.0 < kmin_bytes < kmax_bytes < safe_ecn_ceiling_bytes)

    per_sender_burst = min(bdp_bytes, float(message_bytes))
    fanin_curve: list[dict[str, Any]] = []
    for m in sorted(set([2, 4, 8, 12, 16, 24, 32, 64, fanin])):
        q_peak_bytes = max(0.0, float(m - 1) * per_sender_burst)
        q_delay_us = (q_peak_bytes / bw_bytes_per_ns) / 1000.0
        pfc_triggered = q_peak_bytes >= safe_ecn_ceiling_bytes
        ecn_prob = 0.0
        if q_peak_bytes >= kmax_bytes:
            ecn_prob = 1.0
        elif q_peak_bytes > kmin_bytes:
            ecn_prob = float(pmax) * (q_peak_bytes - kmin_bytes) / max(1.0, kmax_bytes - kmin_bytes)
        fanin_curve.append({
            "fanin": m,
            "q_peak_kb": round(q_peak_bytes / 1024.0, 2),
            "q_delay_us": round(q_delay_us, 2),
            "ecn_mark_prob": round(min(1.0, max(0.0, ecn_prob)), 4),
            "pfc_risk": "high_pfc_trigger" if pfc_triggered else ("ecn_active" if q_peak_bytes > kmin_bytes else "zero_queue"),
        })

    critical_zero_pfc_fanin = 1 + int(safe_ecn_ceiling_bytes / max(1.0, per_sender_burst))

    # DCQCN fluid-model steady state & stability
    # Equilibrium marking probability p* where AI balances MD:
    # R_AI / T_RP ≈ (alpha/2) * p* * R_fair / RTT  => estimate equilibrium queue in [Kmin, Kmax]
    fair_rate_gbps = float(bw_gbps) / float(fanin)
    p_eq = min(float(pmax), max(0.005, (float(rate_ai_gbps) / max(1.0, fair_rate_gbps)) * (base_rtt_us / max(10.0, float(rp_timer_us) * 0.1))))
    q_eq_kb = float(kmin_kb) + (p_eq / max(1e-6, float(pmax))) * max(0.0, float(kmax_kb) - float(kmin_kb))
    q_eq_delay_us = ((q_eq_kb * 1024.0) / bw_bytes_per_ns) / 1000.0
    # Convergence time constants
    dcqcn_converge_rtts = max(4.0, math.log(max(2.0, float(fanin))) / max(0.02, float(ewma_gain) * 20.0))
    hpcc_converge_rtts = max(1.0, math.ceil(math.log(max(2.0, float(fanin))) / math.log(1.0 / max(0.1, 1.0 - float(u_target) * 0.5))))
    # Oscillation indicator: narrow ECN band relative to BDP increases limit-cycle oscillation
    ecn_band_to_bdp = max(0.0, (kmax_bytes - kmin_bytes)) / max(1.0, bdp_bytes)
    dcqcn_stability = "stable" if ecn_band_to_bdp >= 1.5 else ("mild_oscillation" if ecn_band_to_bdp >= 0.5 else "limit_cycle_risk")

    # Steady-state queue vs inflight window curve & Pareto envelope (Throughput vs Queueing Delay)
    pareto_envelope: list[dict[str, Any]] = []
    for mult in [0.5, 0.7, 0.85, 0.95, 1.0, 1.2, 1.5, 2.0, 3.0, 4.0]:
        w_bytes = mult * bdp_bytes
        util = min(1.0, mult)
        q_bytes = max(0.0, w_bytes - bdp_bytes)
        q_us = (q_bytes / bw_bytes_per_ns) / 1000.0
        fct_us = (ideal_fct_ns / max(0.1, util) + q_us * 1000.0) / 1000.0
        pareto_envelope.append({
            "window_to_bdp": mult,
            "goodput_gbps": round(util * float(bw_gbps), 2),
            "utilization": round(util, 3),
            "steady_queue_kb": round(q_bytes / 1024.0, 2),
            "queue_delay_us": round(q_us, 2),
            "predicted_fct_us": round(fct_us, 2),
        })

    # Swift target delay curve vs cwnd
    swift_target_curve = []
    for cwnd_pkts in [1, 2, 4, 8, 16, 32, 64]:
        fs_delta_us = min(base_rtt_us * 3.0, (base_rtt_us * 2.5) / math.sqrt(float(cwnd_pkts)))
        swift_target_curve.append({
            "cwnd_pkts": cwnd_pkts,
            "target_rtt_us": round(base_rtt_us + fs_delta_us, 2),
        })

    summary = {
        "kind": "cc_theory_bounds",
        "topology": {"kind": topology_kind, "scenario": scenario_name, "n": n, "bw_gbps": bw_gbps, "hops": hops, "link_latency_ns": link_latency_ns},
        "bdp": {
            "base_rtt_us": round(base_rtt_us, 3),
            "bdp_bytes": round(bdp_bytes, 1),
            "bdp_kb": round(bdp_kb, 2),
            "bdp_pkts": round(bdp_pkts, 2),
            "ideal_single_flow_fct_us": round(ideal_fct_ns / 1000.0, 2),
        },
        "incast_pfc_theory": {
            "evaluated_fanin": fanin,
            "effective_port_buffer_kb": round(eff_port_buf_bytes / 1024.0, 1),
            "pfc_headroom_kb": round(pfc_headroom_bytes / 1024.0, 2),
            "safe_ecn_ceiling_kb": round(safe_ecn_ceiling_bytes / 1024.0, 1),
            "kmin_kb": kmin_kb,
            "kmax_kb": kmax_kb,
            "ecn_safety_inequality_satisfied": ecn_inequality_ok,
            "critical_zero_pfc_fanin": critical_zero_pfc_fanin,
            "fanin_curve": fanin_curve,
        },
        "fluid_convergence": {
            "dcqcn_equilibrium_queue_kb": round(q_eq_kb, 2),
            "dcqcn_equilibrium_qdelay_us": round(q_eq_delay_us, 2),
            "dcqcn_converge_rtts": round(dcqcn_converge_rtts, 1),
            "dcqcn_ecn_band_to_bdp": round(ecn_band_to_bdp, 2),
            "dcqcn_stability": dcqcn_stability,
            "hpcc_converge_rtts": int(hpcc_converge_rtts),
            "hpcc_target_util": u_target,
            "swift_target_curve": swift_target_curve,
        },
        "pareto_envelope": pareto_envelope,
        "recommended_zero_pfc_ecn": {
            "kmin_kb": round(max(16.0, min(bdp_kb * 0.5, safe_ecn_ceiling_bytes / 1024.0 * 0.15)), 1),
            "kmax_kb": round(max(64.0, min(bdp_kb * 2.5, safe_ecn_ceiling_bytes / 1024.0 * 0.55)), 1),
            "pmax": 0.2,
        },
        "topology_profile_links": len(desc.get("links", [])),
    }

    out = _out_dir("theory", label or f"cc-theory-{topology_kind}-{scenario_name}-n{n}")
    jpath = write_json(out / "cc_theory.json", summary)
    return {
        "success": True,
        "tool_name": "compute_cc_theory_bounds",
        "status": "completed",
        "message": (
            f"已完成拥塞控制理论标定（{topology_kind}/{scenario_name} n={n} {bw_gbps}G）："
            f"BDP={bdp_kb:.1f} KB，RTT0={base_rtt_us:.2f} us，Zero-PFC 临界 Fan-in M*={critical_zero_pfc_fanin}，"
            f"DCQCN 稳定性={dcqcn_stability}。"
        ),
        "summary": summary,
        "artifacts": {"cc_theory_json": portable_path(jpath), "output_dir": portable_path(out)},
        "warnings": [] if ecn_inequality_ok else ["当前 Kmax 接近或超过安全缓存上限，Incast 下存在高 PFC 触发风险！"],
    }


def compute_lb_theory_bounds(
    topology_kind: str = "leaf_spine",
    scenario_name: str = "degraded",
    n: int = 8,
    bw_gbps: int = 100,
    num_flows: int | None = None,
    message_bytes: int = 262_144,
    link_latency_ns: int = 500,
    mtu_bytes: int = 1000,
    label: str | None = None,
) -> dict[str, Any]:
    """Compute Balls-into-Bins ECMP collision bounds, asymmetric WCMP optimal weights, Flowlet gap & ROB OOO bounds."""
    topo = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    desc = describe_topology(topo)
    switches = {
        int(nd["id"]) for nd in (desc.get("nodes") or []) if nd.get("role") != "rank"
    }
    g = topo.get("g")
    if g is not None:
        links = [
            {
                "a": int(u),
                "b": int(v),
                "bw_gbps": float(ed.get("bw_gbps") or ed.get("bw") or bw_gbps),
                "latency_ns": float(ed.get("latency_ns") or ed.get("lat") or link_latency_ns),
                "role": str(ed.get("role") or ("fabric" if (int(u) in switches and int(v) in switches) else "access")),
            }
            for u, v, ed in g.edges(data=True)
        ]
    else:
        links = desc.get("links") or desc.get("edges") or []

    # Identify fabric (switch-to-switch) links to analyze uplink paths & asymmetry
    fabric_links = [lk for lk in links if lk.get("role") == "fabric" or (lk["a"] in switches and lk["b"] in switches)]
    if not fabric_links:
        fabric_links = list(links)

    # Group uplinks per leaf switch (switches that connect to hosts)
    host_connected_sw = set()
    for lk in links:
        if lk["a"] in switches and lk["b"] not in switches:
            host_connected_sw.add(lk["a"])
        elif lk["b"] in switches and lk["a"] not in switches:
            host_connected_sw.add(lk["b"])

    leaf_uplinks: dict[int, list[dict[str, Any]]] = {}
    for lk in fabric_links:
        a, b = int(lk["a"]), int(lk["b"])
        if a in host_connected_sw and b not in host_connected_sw:
            leaf_uplinks.setdefault(a, []).append({"src": a, "dst": b, "bw_gbps": float(lk["bw_gbps"]), "latency_ns": float(lk.get("latency_ns", link_latency_ns))})
        elif b in host_connected_sw and a not in host_connected_sw:
            leaf_uplinks.setdefault(b, []).append({"src": b, "dst": a, "bw_gbps": float(lk["bw_gbps"]), "latency_ns": float(lk.get("latency_ns", link_latency_ns))})

    # If all fabric uplinks of a leaf are uniformly degraded while another leaf is full-speed,
    # also consider all fabric_links so cluster-wide spine asymmetry is captured cleanly.
    all_fabric_bws = [float(lk["bw_gbps"]) for lk in fabric_links]
    if leaf_uplinks:
        worst_leaf = min(
            leaf_uplinks.keys(),
            key=lambda sw: (min(x["bw_gbps"] for x in leaf_uplinks[sw]) / max(1e-6, max(x["bw_gbps"] for x in leaf_uplinks[sw])), min(x["bw_gbps"] for x in leaf_uplinks[sw]), sw),
        )
        rep_paths = leaf_uplinks[worst_leaf]
        # If worst_leaf's own uplinks are all degraded equally (e.g. both 25G vs other leaf 100G),
        # expose cluster-wide fabric asymmetry across spine uplinks!
        if rep_paths and min(x["bw_gbps"] for x in rep_paths) == max(x["bw_gbps"] for x in rep_paths) and all_fabric_bws and min(all_fabric_bws) < max(all_fabric_bws):
            rep_paths = [{"src": int(lk["a"]), "dst": int(lk["b"]), "bw_gbps": float(lk["bw_gbps"]), "latency_ns": float(lk.get("latency_ns", link_latency_ns))} for lk in fabric_links]
    else:
        worst_leaf = -1
        rep_paths = [{"src": int(lk["a"]), "dst": int(lk["b"]), "bw_gbps": float(lk["bw_gbps"]), "latency_ns": float(lk.get("latency_ns", link_latency_ns))} for lk in fabric_links[:max(2, min(8, len(fabric_links)))]]

    k_paths = max(1, len(rep_paths))
    bws = [p["bw_gbps"] for p in rep_paths]
    c_min = min(bws) if bws else float(bw_gbps)
    c_max = max(bws) if bws else float(bw_gbps)
    c_sum = sum(bws) if bws else float(bw_gbps)
    asymmetry_ratio = round(c_max / max(1e-6, c_min), 3)

    # Theorem 1: Asymmetric ECMP Collapse vs Optimal WCMP Weights
    ecmp_max_throughput_gbps = k_paths * c_min
    wcmp_optimal_throughput_gbps = c_sum
    ecmp_bw_loss_pct = round((1.0 - ecmp_max_throughput_gbps / max(1e-6, wcmp_optimal_throughput_gbps)) * 100.0, 2)
    wcmp_theoretical_speedup = round(wcmp_optimal_throughput_gbps / max(1e-6, ecmp_max_throughput_gbps), 3)
    optimal_wcmp_weights = [
        {
            "src": p["src"],
            "dst": p["dst"],
            "bw_gbps": p["bw_gbps"],
            "optimal_weight": round(p["bw_gbps"] / max(1e-6, c_sum), 4),
            "ecmp_uniform_weight": round(1.0 / float(k_paths), 4),
        }
        for p in rep_paths
    ]

    # Theorem 2: Balls-into-Bins Static ECMP Collision Bound (exact Monte Carlo over 2000 trials)
    m_eval = num_flows if (num_flows and num_flows >= 1) else max(k_paths * 2, n * (n - 1) // 2)
    rng = random.Random(2026)
    balls_into_bins_curve: list[dict[str, Any]] = []
    for mult_label, m in [("1x_paths", k_paths), ("2x_paths", k_paths * 2), ("4x_paths", k_paths * 4), ("8x_paths", k_paths * 8), ("evaluated_m", m_eval)]:
        if k_paths <= 1:
            balls_into_bins_curve.append({"label": mult_label, "flows_m": m, "paths_k": k_paths, "mean_max_load": float(m), "p95_max_load": float(m), "collision_inflation": 1.0, "expected_jain": 1.0})
            continue
        max_loads = []
        jains = []
        for _ in range(1500):
            bins = [0] * k_paths
            for _f in range(m):
                bins[rng.randrange(k_paths)] += 1
            max_loads.append(max(bins))
            s1 = float(sum(bins))
            s2 = float(sum(x * x for x in bins))
            jains.append((s1 * s1) / (k_paths * s2) if s2 > 0 else 1.0)
        max_loads.sort()
        ideal_avg = float(m) / float(k_paths)
        mean_max = sum(max_loads) / len(max_loads)
        p95_max = max_loads[int(0.95 * (len(max_loads) - 1))]
        balls_into_bins_curve.append({
            "label": mult_label,
            "flows_m": m,
            "paths_k": k_paths,
            "ideal_per_path": round(ideal_avg, 2),
            "mean_max_load": round(mean_max, 2),
            "p95_max_load": float(p95_max),
            "collision_inflation": round(mean_max / max(1e-6, ideal_avg), 3),
            "p95_collision_inflation": round(float(p95_max) / max(1e-6, ideal_avg), 3),
            "expected_jain": round(sum(jains) / len(jains), 4),
        })

    # Theorem 3 & 4: Flowlet Critical Gap & Packet Spraying Out-of-Order (OOO) ROB Sizing
    lats = [p["latency_ns"] for p in rep_paths]
    prop_skew_ns = (max(lats) - min(lats)) * 2.0 if lats else 0.0
    # Queue + serialization skew caused by asymmetric link speeds (c_min vs c_max)
    # One burst of ~16 KB queued on slow link vs fast link
    burst_bytes = min(float(message_bytes), 32768.0)
    ser_skew_ns = burst_bytes * 8.0 * (1.0 / max(1.0, c_min) - 1.0 / max(1.0, c_max))
    delta_rtt_max_ns = prop_skew_ns + ser_skew_ns + 2000.0  # +2 us switch processing jitter
    flowlet_critical_gap_us = round(delta_rtt_max_ns / 1000.0 * 1.25, 2)
    ooo_max_pkts = max(1, int(math.ceil((float(bw_gbps) / 8.0) * delta_rtt_max_ns / float(mtu_bytes))))
    rob_recommended_kb = round((ooo_max_pkts * float(mtu_bytes) * 1.5) / 1024.0, 1)

    eval_bib = balls_into_bins_curve[-1]
    summary = {
        "kind": "lb_theory_bounds",
        "topology": {"kind": topology_kind, "scenario": scenario_name, "n": n, "bw_gbps": bw_gbps, "representative_leaf": worst_leaf, "uplink_paths_k": k_paths},
        "asymmetric_collapse_theorem": {
            "asymmetry_ratio": asymmetry_ratio,
            "c_min_gbps": c_min,
            "c_max_gbps": c_max,
            "c_sum_gbps": c_sum,
            "ecmp_max_throughput_gbps": round(ecmp_max_throughput_gbps, 2),
            "wcmp_optimal_throughput_gbps": round(wcmp_optimal_throughput_gbps, 2),
            "ecmp_bandwidth_loss_pct": ecmp_bw_loss_pct,
            "wcmp_theoretical_speedup": wcmp_theoretical_speedup,
            "optimal_wcmp_weights": optimal_wcmp_weights,
        },
        "balls_into_bins_ecmp": {
            "evaluated_flows_m": m_eval,
            "paths_k": k_paths,
            "expected_collision_inflation": eval_bib["collision_inflation"],
            "p95_collision_inflation": eval_bib["p95_collision_inflation"],
            "expected_jain_fairness": eval_bib["expected_jain"],
            "scaling_curve": balls_into_bins_curve,
        },
        "flowlet_and_spraying_theory": {
            "max_path_rtt_skew_us": round(delta_rtt_max_ns / 1000.0, 2),
            "flowlet_zero_ooo_critical_gap_us": flowlet_critical_gap_us,
            "packet_spray_max_ooo_pkts": ooo_max_pkts,
            "uec_recommended_rob_kb": rob_recommended_kb,
            "gbn_risk_under_spraying": "high_retransmit_collapse" if ooo_max_pkts >= 4 else "moderate",
        },
    }

    out = _out_dir("theory", label or f"lb-theory-{topology_kind}-{scenario_name}-n{n}")
    jpath = write_json(out / "lb_theory.json", summary)
    return {
        "success": True,
        "tool_name": "compute_lb_theory_bounds",
        "status": "completed",
        "message": (
            f"已完成负载均衡理论标定（{topology_kind}/{scenario_name} k={k_paths} 路径）："
            f"非对称 ECMP 带宽坍塌损失={ecmp_bw_loss_pct}%（WCMP 理论加速={wcmp_theoretical_speedup}x），"
            f"Balls-into-Bins 碰撞膨胀={eval_bib['collision_inflation']}x，"
            f"Flowlet 零乱序临界间隙 δ*={flowlet_critical_gap_us} us，喷洒最大乱序={ooo_max_pkts} 包。"
        ),
        "summary": summary,
        "artifacts": {"lb_theory_json": portable_path(jpath), "output_dir": portable_path(out)},
        "warnings": [],
    }
