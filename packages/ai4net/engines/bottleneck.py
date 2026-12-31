"""CCL 5-Panel Bottleneck Attribution & Microscope Engine (WF-1 Stage 4).

Fuses LP theoretical lower bounds (T_LB & dual shadow prices) + DSL static proxy +
SimAI/ns-3 per-QP FCT + DAG stage events + 5-dim switch telemetry + switch LB stats
into an exact 5-component latency decomposition, critical-path Gantt data, dual-layer
topology bottleneck heatmap, and actionable root-cause diagnosis card.
"""

from __future__ import annotations

import csv
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import sys
from typing import Any

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from bench.baselines import select_baseline
from bench.bounds import compute_bounds
from bench.dag import audit_plan, decode as decode_candidate, from_legacy, make_task
from bench.topology import create as create_topology, describe as describe_topology, scenario as apply_scenario
from engines.custom_parser import parse_custom_ccl_algorithm
from sim_client import probe_sidecar, replay_dag, solve_exact
from storage_paths import get_output_root, portable_path, write_json, write_progress


ALL_CC_MODES: dict[str, int] = {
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


def _run_dir(category: str, label: str) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    slug = f"{label}-{stamp}".replace("/", "_").replace(" ", "_")
    d = get_output_root() / category / slug
    d.mkdir(parents=True, exist_ok=True)
    return d


def _parse_stage_events(csv_text: str) -> dict[int, dict[str, int]]:
    events: dict[int, dict[str, int]] = {}
    if not csv_text.strip():
        return events
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    for row in reader:
        try:
            st = int(row["stage"])
            ev = int(row["event"])
            t = int(row["time_ns"])
            rec = events.setdefault(st, {"start_ns": 0, "end_ns": 0})
            if ev == 0:
                rec["start_ns"] = t
            else:
                rec["end_ns"] = t
        except Exception:
            continue
    return events


def _parse_qp_map(csv_text: str) -> dict[tuple[int, int, int], dict[str, Any]]:
    mapping: dict[tuple[int, int, int], dict[str, Any]] = {}
    if not csv_text.strip():
        return mapping
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    for row in reader:
        try:
            key = (int(row["src"]), int(row["dst"]), int(row["sport"]))
            mapping[key] = {
                "stage": int(row["stage"]),
                "src": int(row["src"]),
                "dst": int(row["dst"]),
                "sport": int(row["sport"]),
                "bytes": int(row["bytes"]),
            }
        except Exception:
            continue
    return mapping


def _build_network_overrides(
    cc_protocol: str,
    buffer_size_mb: float | None,
    enable_pfc: bool,
    kmin_kb: float | None,
    kmax_kb: float | None,
    pmax: float | None,
    u_target: float | None,
    ewma_gain: float | None,
    rate_ai_gbps: float | None,
    error_rate: float | None,
    extra_overrides: dict[str, Any] | None,
    bw_gbps: int,
) -> dict[str, Any]:
    ov: dict[str, Any] = {}
    cc_num = ALL_CC_MODES.get(cc_protocol.lower(), 1)
    ov["CC_MODE"] = str(cc_num)
    if cc_num in (3, 10):
        ov.update({
            "HAS_WIN": "1",
            "VAR_WIN": "1",
            "GLOBAL_T": "1",
            "FAST_REACT": "1",
            "U_TARGET": str(u_target if u_target is not None else 0.95),
            "INT_MULTI": "1",
            "MI_THRESH": "5",
        })
    if cc_num == 10:
        ov["PINT_LOG_BASE"] = "1.005"
    if buffer_size_mb is not None:
        ov["BUFFER_SIZE"] = str(int(round(buffer_size_mb)))
    if not enable_pfc:
        ov["PAUSE_TIME"] = "0"
    if kmin_kb is not None:
        ov["KMIN_MAP"] = f"1 {bw_gbps} {int(round(kmin_kb))}"
    if kmax_kb is not None:
        ov["KMAX_MAP"] = f"1 {bw_gbps} {int(round(kmax_kb))}"
    if pmax is not None:
        ov["PMAX_MAP"] = f"1 {bw_gbps} {pmax}"
    if ewma_gain is not None:
        ov["EWMA_GAIN"] = str(ewma_gain)
    if rate_ai_gbps is not None:
        ov["RATE_AI"] = f"{int(round(rate_ai_gbps * 1000))}Mb/s"
    if error_rate is not None and error_rate > 0:
        ov["ERROR_RATE_PER_LINK"] = str(error_rate)
    if extra_overrides:
        ov.update({str(k): str(v) for k, v in extra_overrides.items() if v is not None})
    return ov


def analyze_ccl_bottleneck(
    op: str = "allgather",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "degraded",
    bw_gbps: int = 100,
    pieces: int = 1,
    launch_ns: int = 6000,
    algorithm_source: str = "baseline",  # baseline | exact_solver | custom
    baseline_name: str = "auto",
    solver_backend: str = "cp_sat",
    custom_algorithm_text: str | None = None,
    custom_algorithm_path: str | None = None,
    cc_protocol: str = "dcqcn",
    lb_mode: str = "ecmp",
    ecmp_seed: int | None = None,
    flowlet_gap_us: float = 50.0,
    buffer_size_mb: float | None = 16.0,
    enable_pfc: bool = True,
    kmin_kb: float | None = None,
    kmax_kb: float | None = None,
    pmax: float | None = None,
    u_target: float | None = None,
    ewma_gain: float | None = None,
    rate_ai_gbps: float | None = None,
    error_rate: float | None = None,
    cc_params: dict[str, Any] | None = None,
    link_down: list[int] | None = None,
    network_overrides: dict[str, Any] | None = None,
    generate_figures_now: bool = True,
    label: str | None = None,
) -> dict[str, Any]:
    """Execute full-parameter CCL verification & 5-panel bottleneck attribution microscope."""
    out_dir = _run_dir("bottleneck", label or f"diag-{op}-{topology_kind}-{scenario_name}-n{n}-{cc_protocol}-{lb_mode}")

    # 1. Freeze experiment contract with SHA-256
    contract = {
        "schema_version": 2,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "topology": {"kind": topology_kind, "scenario": scenario_name, "n": n, "bw_gbps": bw_gbps, "link_down": link_down},
        "collective": {"op": op, "input_bytes": input_bytes, "pieces": pieces, "launch_ns": launch_ns, "algorithm_source": algorithm_source, "baseline_name": baseline_name, "solver_backend": solver_backend},
        "cc": {"protocol": cc_protocol, "buffer_size_mb": buffer_size_mb, "enable_pfc": enable_pfc, "kmin_kb": kmin_kb, "kmax_kb": kmax_kb, "pmax": pmax, "u_target": u_target, "ewma_gain": ewma_gain, "rate_ai_gbps": rate_ai_gbps, "error_rate": error_rate, "cc_params": cc_params},
        "lb": {"mode": lb_mode, "ecmp_seed": ecmp_seed, "flowlet_gap_us": flowlet_gap_us},
    }
    contract_bytes = json.dumps(contract, sort_keys=True, ensure_ascii=False).encode("utf-8")
    contract["contract_sha256"] = hashlib.sha256(contract_bytes).hexdigest()
    contract_path = write_json(out_dir / "experiment_contract.json", contract)

    # 2. Build topology & compute theoretical LP lower bound T_LB + dual shadow prices
    write_progress("ccl_bottleneck", "bounds", 15.0, "正在计算 LP 理论下界 T_LB 与对偶影子价格瓶颈边...")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)
    topo = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    topo_desc = describe_topology(topo)
    bounds = compute_bounds(task, topo, lp_backend="auto")
    t_lb_ns = float(bounds.get("theoretical_lower_bound_ns") or 0.0)

    # 3. Resolve target CCL DAG plan
    write_progress("ccl_bottleneck", "plan", 30.0, f"正在构建被测算法调度（source={algorithm_source}）...")
    algo_label = baseline_name
    custom_meta = None
    if algorithm_source == "custom":
        parsed = parse_custom_ccl_algorithm(
            raw_text=custom_algorithm_text,
            file_path=custom_algorithm_path,
            op=op,
            n=n,
            input_bytes=input_bytes,
            topology_kind=topology_kind,
            scenario_name=scenario_name,
            bw_gbps=bw_gbps,
            pieces=pieces,
        )
        dag_plan = parsed["plan"]
        custom_meta = parsed["summary"]
        algo_label = f"custom({parsed['format']})"
    elif algorithm_source == "exact_solver":
        if n > 8:
            raise ValueError("exact_solver 仅支持 n <= 8，请改用 baseline 或 custom。")
        solved = solve_exact(topo_desc, input_bytes=input_bytes, backend=solver_backend, budget_s=15.0)
        raw_plan = solved.get("plan")
        if not raw_plan:
            raise RuntimeError(f"求解器 {solver_backend} 未找到可行解: {solved.get('solver')}")
        dag_plan = decode_candidate(json.dumps(from_legacy(raw_plan)), task) if raw_plan.get("execution") != "dependency_dag" else raw_plan
        algo_label = f"solver({solver_backend})"
    else:
        # Select best or named baseline via static audit
        def _static_eval(p_dag: dict[str, Any], _cdir: Path) -> dict[str, Any]:
            au = audit_plan(p_dag, task, topo)
            if not au.get("valid"):
                return {"status": "invalid", "duration_ns": None}
            st_ns = (au.get("metrics") or {}).get("static_duration_ns") or 1e9
            return {"status": "completed", "duration_ns": int(st_ns)}

        sel_row, sel_plan, all_rows = select_baseline(
            task,
            out_dir / "baseline_candidates",
            _static_eval,
            convert=lambda p: decode_candidate(json.dumps(from_legacy(p)), task),
        )
        dag_plan = sel_plan
        algo_label = str(sel_row.get("name") or "baseline")
        if baseline_name and baseline_name != "auto":
            # Try to find named baseline
            for row in all_rows:
                if str(row.get("name", "")).lower() == baseline_name.lower() and row.get("plan"):
                    dag_plan = row["plan"]
                    algo_label = str(row["name"])
                    break

    audit = audit_plan(dag_plan, task, topo)
    static_proxy_ns = float((audit.get("metrics") or {}).get("static_duration_ns") or 0.0)
    write_json(out_dir / "target_plan.json", dag_plan)

    # 4. Run native SimAI/ns-3 replay with FULL 5-dim monitors + high-order CC/LB params
    write_progress("ccl_bottleneck", "replay", 55.0, f"正在 SimAI/ns-3 执行真值回放（CC={cc_protocol}, LB={lb_mode}）与 5 维遥测采集...")
    side = probe_sidecar()
    if not side.get("reachable"):
        raise RuntimeError("ai4net-sim Sidecar 不可达，无法执行瓶颈可视化真值回放。")

    ov = _build_network_overrides(
        cc_protocol=cc_protocol,
        buffer_size_mb=buffer_size_mb,
        enable_pfc=enable_pfc,
        kmin_kb=kmin_kb,
        kmax_kb=kmax_kb,
        pmax=pmax,
        u_target=u_target,
        ewma_gain=ewma_gain,
        rate_ai_gbps=rate_ai_gbps,
        error_rate=error_rate,
        extra_overrides=network_overrides,
        bw_gbps=bw_gbps,
    )
    rep = replay_dag(
        topo_desc,
        dag_plan,
        launch_ns=launch_ns,
        timeout=180,
        network_overrides=ov,
        enable_monitors=True,
        lb_mode=lb_mode,
        flowlet_gap_us=flowlet_gap_us,
        ecmp_seed=ecmp_seed,
        cc_params=cc_params,
        link_down=link_down,
    )
    if rep.get("status") != "completed":
        raise RuntimeError(f"SimAI DAG 回放未完成：{rep.get('error') or rep.get('stderr_tail', '')[:400]}")

    t_ns3 = float(rep.get("duration_ns") or 0.0)
    fct_rows = rep.get("fct_rows") or []
    pfc = rep.get("pfc") or {}
    telemetry = rep.get("telemetry") or {}
    lb_stats = rep.get("lb_stats") or {}

    # 5. Build Critical Path & Stage Gantt from dag_stage_events + qp_map + fct_rows
    stage_events = _parse_stage_events(rep.get("dag_stage_events_csv") or "")
    qp_map = _parse_qp_map(rep.get("qp_map_csv") or "")
    gantt_bars: list[dict[str, Any]] = []
    stage_fcts: dict[int, list[float]] = {}

    for row in fct_rows:
        src = int(row["src"])
        dst = int(row["dst"])
        sport = int(row["sport"])
        start_ns = float(row["start_ns"])
        end_ns = float(row["end_ns"])
        fct_ns = float(row["fct_ns"])
        qinfo = qp_map.get((src, dst, sport), {})
        st_id = int(qinfo.get("stage", 0))
        stage_fcts.setdefault(st_id, []).append(fct_ns)
        gantt_bars.append({
            "stage": st_id,
            "src": src,
            "dst": dst,
            "sport": sport,
            "bytes": int(row["bytes"]),
            "start_ns": start_ns,
            "end_ns": end_ns,
            "fct_ns": fct_ns,
            "is_critical": False,
        })

    # Identify critical straggler bar in each stage (max end_ns in that stage)
    critical_path_stages: list[dict[str, Any]] = []
    straggler_spread_sum_ns = 0.0
    for st_id in sorted(stage_fcts.keys()):
        bars = [b for b in gantt_bars if b["stage"] == st_id]
        if not bars:
            continue
        slowest = max(bars, key=lambda b: b["end_ns"])
        slowest["is_critical"] = True
        fcts = sorted(b["fct_ns"] for b in bars)
        med = fcts[len(fcts) // 2]
        spread = max(0.0, slowest["fct_ns"] - med)
        straggler_spread_sum_ns += spread
        ev = stage_events.get(st_id, {})
        critical_path_stages.append({
            "stage": st_id,
            "start_ns": ev.get("start_ns", min(b["start_ns"] for b in bars)),
            "end_ns": ev.get("end_ns", slowest["end_ns"]),
            "straggler_flow": f"r{slowest['src']}->r{slowest['dst']}",
            "max_fct_ns": round(slowest["fct_ns"], 1),
            "median_fct_ns": round(med, 1),
            "straggler_gap_ns": round(spread, 1),
            "qp_count": len(bars),
        })

    # 6. Exact 5-Component Latency Attribution Decomposition
    t_eff_static = static_proxy_ns if static_proxy_ns > t_lb_ns else t_lb_ns
    delta_algo_ns = max(0.0, min(t_ns3 - t_lb_ns, t_eff_static - t_lb_ns))
    remaining_ns = max(0.0, t_ns3 - t_lb_ns - delta_algo_ns)

    # PFC pause overhead estimate (each pause event blocks ~pause_time/2..full duration on bottleneck)
    pfc_events = int(pfc.get("pause_events") or pfc.get("total_events") or 0)
    delta_pfc_ns = min(remaining_ns * 0.65, float(pfc_events) * 3500.0) if pfc_events > 0 else 0.0
    rem_after_pfc = max(0.0, remaining_ns - delta_pfc_ns)

    # LB polarization / straggler overhead estimate
    delta_lb_ns = min(rem_after_pfc * 0.75, straggler_spread_sum_ns)
    delta_cc_ns = max(0.0, rem_after_pfc - delta_lb_ns)

    def _pct(val: float) -> float:
        return round((val / max(1.0, t_ns3)) * 100.0, 2)

    waterfall = [
        {"id": "t_lb", "label": "理论物理下界 T_LB", "ns": round(t_lb_ns, 1), "us": round(t_lb_ns / 1000.0, 2), "pct": _pct(t_lb_ns)},
        {"id": "delta_algo", "label": "算法/调度开销 ΔT_algo", "ns": round(delta_algo_ns, 1), "us": round(delta_algo_ns / 1000.0, 2), "pct": _pct(delta_algo_ns)},
        {"id": "delta_lb", "label": "路由极化/尾流 ΔT_lb", "ns": round(delta_lb_ns, 1), "us": round(delta_lb_ns / 1000.0, 2), "pct": _pct(delta_lb_ns)},
        {"id": "delta_cc", "label": "排队/拥塞/启动 ΔT_cc", "ns": round(delta_cc_ns, 1), "us": round(delta_cc_ns / 1000.0, 2), "pct": _pct(delta_cc_ns)},
        {"id": "delta_pfc", "label": "PFC 反压停顿 ΔT_pfc", "ns": round(delta_pfc_ns, 1), "us": round(delta_pfc_ns / 1000.0, 2), "pct": _pct(delta_pfc_ns)},
    ]

    # 7. Dual-Layer Topology Bottleneck Heatmap (LP Shadow Price vs Measured Switch Port Load)
    lp_links = {
        (int(lk["src"]), int(lk["dst"])): float(lk.get("sensitivity_share") or lk.get("shadow_price") or 0.0)
        for lk in (bounds.get("bottleneck_links") or [])
    }
    sw_port_stats: list[dict[str, Any]] = []
    for sw in (lb_stats.get("switches") or []):
        sw_id = int(sw.get("switch_id", -1))
        for pt in (sw.get("ports") or []):
            tx_b = float(pt.get("tx_bytes", 0))
            bw_g = float(pt.get("bw_gbps", bw_gbps) or bw_gbps)
            util_pct = round(min(100.0, (tx_b * 8.0 / max(1.0, t_ns3)) / bw_g * 100.0), 2)
            sw_port_stats.append({
                "switch_id": sw_id,
                "port": int(pt.get("port", 0)),
                "bw_gbps": bw_g,
                "tx_bytes": int(tx_b),
                "tx_pkts": int(pt.get("tx_pkts", 0)),
                "ecn_marks": int(pt.get("ecn_marks", 0)),
                "measured_util_pct": util_pct,
            })

    sw_port_stats.sort(key=lambda x: x["measured_util_pct"], reverse=True)
    port_bytes_vals = [p["tx_bytes"] for p in sw_port_stats if p["tx_bytes"] > 0]
    if port_bytes_vals:
        s1 = sum(port_bytes_vals)
        s2 = sum(x * x for x in port_bytes_vals)
        port_jain = round((s1 * s1) / (len(port_bytes_vals) * s2), 4) if s2 > 0 else 1.0
    else:
        port_jain = 1.0

    # 8. Automated Root-Cause Diagnosis Card & Actionable Prescriptions
    overhead_items = [
        ("algo", delta_algo_ns, "算法与拓扑映射次优（逻辑分片/阶段数超出物理最优）"),
        ("lb", delta_lb_ns, "负载均衡极化 / 阶段内尾流拖尾（ECMP 哈希碰撞或降速边错配）"),
        ("cc", delta_cc_ns, "传输层排队、拥塞降速与 Kernel 启动开销"),
        ("pfc", delta_pfc_ns, "无损反压 PFC Pause 阻塞与队头阻塞（HoL）"),
    ]
    overhead_items.sort(key=lambda x: x[1], reverse=True)
    primary_id, primary_ns, primary_desc = overhead_items[0]
    gap_to_lb = round(t_ns3 / max(1.0, t_lb_ns), 3) if t_lb_ns > 0 else None

    prescriptions: list[dict[str, Any]] = []
    if delta_algo_ns / max(1.0, t_ns3) >= 0.12:
        prescriptions.append({
            "priority": "high",
            "title": "启动 RSICCL 多智能体 2D-DAG 非均匀调度合成",
            "reason": f"算法逻辑开销占总耗时 {_pct(delta_algo_ns)}%，存在显著拓扑感知分片与通道解耦优化空间。",
            "recommended_tool": "run_ccl_multi_agent_search",
            "recommended_args": {"op": op, "n": n, "input_bytes": input_bytes, "topology_kind": topology_kind, "scenario_name": scenario_name, "bw_gbps": bw_gbps, "cc_protocol": cc_protocol},
        })
    if delta_lb_ns / max(1.0, t_ns3) >= 0.08 or port_jain < 0.85:
        prescriptions.append({
            "priority": "high",
            "title": "开展多算法负载均衡对比（WCMP / Flowlet / Po2C / REPS）",
            "reason": f"阶段尾流拖尾占 {_pct(delta_lb_ns)}%，交换机端口均衡度 Jain={port_jain}，建议绕开静态 ECMP 碰撞与降速边。",
            "recommended_tool": "run_lb_strategy_benchmark",
            "recommended_args": {"topology_kind": topology_kind, "scenario_name": scenario_name, "n": n, "bw_gbps": bw_gbps, "cc_protocol": cc_protocol},
        })
    if delta_pfc_ns > 0 or (telemetry.get("qlen", {}).get("max_qlen_bytes", 0) > 50_000):
        prescriptions.append({
            "priority": "medium",
            "title": "扫描 ECN 门限或切换 HPCC / Swift / Bolt 拥塞控制",
            "reason": f"观测到 PFC 事件={pfc_events}、峰值队列={telemetry.get('qlen', {}).get('max_qlen_bytes', 0)} B，建议收紧 ECN 门限消除反压停顿。",
            "recommended_tool": "run_cc_parameter_sweep",
            "recommended_args": {"protocol": cc_protocol, "topology_kind": topology_kind, "scenario_name": scenario_name, "n": n, "bw_gbps": bw_gbps},
        })
    if not prescriptions:
        prescriptions.append({
            "priority": "info",
            "title": "执行 CCL × CC × LB 跨层联合协同优化",
            "reason": "单层已接近较优状态，建议探索三层联合协同以进一步压缩 Gap-to-LB。",
            "recommended_tool": "run_cross_layer_codesign",
            "recommended_args": {"topology_kind": topology_kind, "scenario_name": scenario_name, "n": n, "bw_gbps": bw_gbps, "op": op, "input_bytes": input_bytes},
        })

    diagnosis = {
        "kind": "ccl_bottleneck_diagnosis",
        "contract_sha256": contract["contract_sha256"],
        "contract": contract,
        "algorithm": {"source": algorithm_source, "label": algo_label, "custom_meta": custom_meta, "valid": audit.get("valid", True)},
        "headline": {
            "measured_ns": round(t_ns3, 1),
            "measured_us": round(t_ns3 / 1000.0, 2),
            "t_lb_ns": round(t_lb_ns, 1),
            "t_lb_us": round(t_lb_ns / 1000.0, 2),
            "static_proxy_us": round(static_proxy_ns / 1000.0, 2),
            "gap_to_lb": gap_to_lb,
            "tightest_physical_bound": bounds.get("tightest_bound_source"),
            "port_jain_fairness": port_jain,
            "pfc_pause_events": pfc_events,
            "total_nacks": int(lb_stats.get("total_nacks", 0)),
        },
        "waterfall": waterfall,
        "root_cause_card": {
            "primary_bottleneck": primary_id,
            "primary_description": primary_desc,
            "primary_share_pct": _pct(primary_ns),
            "prescriptions": prescriptions,
        },
        "critical_path_stages": critical_path_stages,
        "gantt_bars": gantt_bars[:240],
        "topology_heatmap": {
            "lp_bottleneck_links": bounds.get("bottleneck_links") or [],
            "lp_shadow_map_count": len(lp_links),
            "switch_port_utilization": sw_port_stats[:64],
            "lb_stats": lb_stats,
        },
        "telemetry": telemetry,
        "fct_summary": rep.get("fct_summary") or {},
        "pfc": pfc,
    }

    diag_path = write_json(out_dir / "bottleneck_diagnosis.json", diagnosis)
    figures: list[str] = []
    if generate_figures_now:
        write_progress("ccl_bottleneck", "figures", 85.0, "正在生成五联瓶颈可视化定位发表级图表（300 DPI PNG + SVG）...")
        try:
            from engines.plotting import generate_figures
            fres = generate_figures(source_json_path=portable_path(diag_path))
            figures = list((fres.get("artifacts") or {}).get("figures") or [])
        except Exception:
            figures = []

    write_progress("ccl_bottleneck", "done", 100.0, "瓶颈可视化定位完成")
    return {
        "success": True,
        "tool_name": "analyze_ccl_bottleneck",
        "status": "completed",
        "message": (
            f"已完成 {algo_label}（{op} {topology_kind}/{scenario_name} n={n}, CC={cc_protocol}, LB={lb_mode}）五联瓶颈定位："
            f"实测 {t_ns3 / 1000.0:.2f} us vs T_LB {t_lb_ns / 1000.0:.2f} us（Gap={gap_to_lb}x），"
            f"首要瓶颈：{primary_desc}（占比 {_pct(primary_ns)}%），已生成 {len(figures)} 个诊断图表。"
        ),
        "summary": {
            "headline": diagnosis["headline"],
            "waterfall": waterfall,
            "root_cause_card": diagnosis["root_cause_card"],
            "critical_path_stages": critical_path_stages,
            "contract_sha256": contract["contract_sha256"],
        },
        "artifacts": {
            "bottleneck_json": portable_path(diag_path),
            "contract_json": portable_path(contract_path),
            "figures": figures,
            "output_dir": portable_path(out_dir),
        },
        "warnings": [],
    }
