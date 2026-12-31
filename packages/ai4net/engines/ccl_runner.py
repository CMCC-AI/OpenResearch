"""CCL (RSICCL) engine wrapper bridging bench/* with ai4net-sim Sidecar & MobileSci outputs."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

import bench.dag_backend as dag_backend
from bench.baselines import select_baseline
from bench.bounds import compute_bounds
from bench.dag import audit_plan, decode as decode_candidate, from_legacy, make_task
from bench.multi_agent import OfflineRoles, ROLES, RoleChatProvider, search as multi_agent_search
from bench.rsi_distiller import DistillerAgent, SkepticAgent
from bench.rsi_evidence import build as build_evidence, compare as compare_records
from bench.rsi_gatekeeper import make_default_runner, run_outer_from_runs
from bench.rsi_store import RSIKnowledgeStore
from bench.topology import create as create_topology, describe as describe_topology, scenario as apply_scenario
from llm_adapter import inject_env_for_provider, resolve_llm_config
from sim_client import probe_sidecar, replay_dag, solve_exact
from storage_paths import PACKAGE_ROOT, get_output_root, get_rsi_store_dir, portable_path, resolve_output_path, write_json, write_progress

_ORIGINAL_RUN_NATIVE_DAG = dag_backend.run_native_dag


def _sidecar_run_native_dag(root, simai, plan, topology, folder, timeout=180, network_overrides=None):
    """Drop-in replacement for bench.dag_backend.run_native_dag that routes to ai4net-sim Sidecar."""
    folder = Path(folder).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    topo_desc = describe_topology(topology) if "g" in topology else topology
    dag_backend.write_dag_schedule(plan, folder / "schedule_dag.txt")
    res = replay_dag(
        topology_desc=topo_desc,
        plan=plan,
        launch_ns=6000,
        timeout=int(timeout),
        network_overrides=network_overrides,
        enable_monitors=False,
    )
    # Materialize exact CSV files expected by bench.dag_backend.audit_dag_replay()
    if res.get("fct_output_txt") is not None:
        (folder / "fct_output_file.txt").write_text(str(res.get("fct_output_txt") or ""), encoding="utf-8")
    if res.get("qp_map_csv"):
        (folder / "qp_map.csv").write_text(str(res["qp_map_csv"]), encoding="utf-8")
    if res.get("dag_stage_events_csv"):
        (folder / "dag_stage_events.csv").write_text(str(res["dag_stage_events_csv"]), encoding="utf-8")
    (folder / "stdout.log").write_text(str(res.get("stdout_tail") or ""), encoding="utf-8")
    (folder / "stderr.log").write_text(str(res.get("stderr_tail") or ""), encoding="utf-8")

    clean = {k: v for k, v in res.items() if k not in ("fct_output_txt", "qp_map_csv", "dag_stage_events_csv", "fct_rows")}
    write_json(folder / "native_result.json", clean)
    return clean


def install_sidecar_dag_hook(network_overrides: dict[str, Any] | None = None) -> bool:
    """Enable transparent Sidecar routing for RSICCL's native DAG replay; returns True if reachable."""
    health = probe_sidecar(timeout=2.5)
    if health.get("reachable") and health.get("binaries", {}).get("simai-replay-dag", {}).get("available"):
        def _wrapped(root, simai, plan, topology, folder, timeout=180):
            return _sidecar_run_native_dag(root, simai, plan, topology, folder, timeout=timeout, network_overrides=network_overrides)

        dag_backend.run_native_dag = _wrapped
        import bench.multi_agent as ma_mod
        if hasattr(ma_mod, "run_native_dag"):
            ma_mod.run_native_dag = _wrapped
        return True
    return False


def _run_dir(category: str, label: str | None = None) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    slug = (label or stamp).strip().replace("/", "_").replace(" ", "_")
    d = get_output_root() / category / slug
    d.mkdir(parents=True, exist_ok=True)
    return d


def build_topology_scenario_tool(
    kind: str = "leaf_spine",
    n: int = 8,
    bw_gbps: int = 100,
    scenario_name: str = "base",
    gpus_per_node: int | None = None,
    intra_bw_gbps: int | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    out_dir = _run_dir("topologies", label or f"{kind}-{scenario_name}-n{n}")
    t = create_topology(kind, n=n, bw=bw_gbps, gpus_per_node=gpus_per_node, intra_bw_gbps=intra_bw_gbps)
    t = apply_scenario(t, scenario_name)
    desc = describe_topology(t)
    from bench.topology import export as export_topology
    export_topology(t, out_dir / "topology.txt")
    topo_json = write_json(out_dir / "topology.json", desc)
    links = desc.get("links", [])
    degraded = [e for e in links if e.get("bw_gbps", bw_gbps) < bw_gbps]
    return {
        "success": True,
        "tool_name": "build_topology_scenario",
        "status": "completed",
        "message": f"已构建物理拓扑 {kind}/{scenario_name}（n={n} ranks，{len(links)} 条链路，降速链路 {len(degraded)} 条）",
        "summary": {
            "kind": kind,
            "scenario": scenario_name,
            "n": n,
            "bw_gbps": bw_gbps,
            "link_count": len(links),
            "degraded_link_count": len(degraded),
            "events": desc.get("events", []),
        },
        "artifacts": {
            "topology_json": portable_path(topo_json),
            "topology_txt": portable_path(out_dir / "topology.txt"),
            "output_dir": portable_path(out_dir),
        },
        "warnings": [],
    }


def compute_ccl_bounds_tool(
    op: str = "allreduce",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "base",
    bw_gbps: int = 100,
    pieces: int = 1,
    include_lp: bool = True,
    label: str | None = None,
) -> dict[str, Any]:
    out_dir = _run_dir("bounds", label or f"{op}-{topology_kind}-{scenario_name}-n{n}")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)
    t = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    bounds = compute_bounds(task, t, lp_backend="auto" if include_lp else "none")
    bounds["kind"] = "ccl_bounds"
    write_json(out_dir / "task.json", task)
    bpath = write_json(out_dir / "bounds.json", bounds)
    lb_ns = bounds.get("theoretical_lower_bound_ns")
    return {
        "success": True,
        "tool_name": "compute_ccl_bounds",
        "status": "completed",
        "message": (
            f"已标定 {op} ({topology_kind}/{scenario_name} n={n} {input_bytes}B) 理论最优下界："
            f"T_LB = {lb_ns / 1000.0:.2f} us（主导瓶颈：{bounds.get('tightest_bound_source')}）"
            if lb_ns else "已完成理论下界标定"
        ),
        "summary": bounds,
        "artifacts": {"bounds_json": portable_path(bpath), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def run_ccl_baselines_tool(
    op: str = "allreduce",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "base",
    bw_gbps: int = 100,
    pieces: int = 1,
    evaluation: str = "native",
    cc_protocol: str = "dcqcn",
    network_overrides: dict[str, Any] | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    from engines.cc_lb import CC_DEFAULTS, CC_MODES
    out_dir = _run_dir("baselines", label or f"{op}-{topology_kind}-{scenario_name}-n{n}")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)
    t = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    write_progress("ccl_baselines", "bounds", 15.0, "正在计算理论最优下界 T_LB...")
    bounds = compute_bounds(task, t, lp_backend="auto")

    ov = dict(CC_DEFAULTS.get(cc_protocol.lower(), {}))
    if cc_protocol.lower() in CC_MODES:
        ov["CC_MODE"] = str(CC_MODES[cc_protocol.lower()])
    if network_overrides:
        ov.update(network_overrides)

    eff_eval = evaluation
    warnings: list[str] = []
    if eff_eval == "native":
        if not install_sidecar_dag_hook(network_overrides=ov):
            eff_eval = "semantic"
            warnings.append("ai4net-sim Sidecar 不可达，已自动降级为 semantic 模式（仅输出静态代理与符号校验，不冒充实测延迟）。")

    def _assess_baseline(dag_plan: dict[str, Any], case_dir: Path) -> dict[str, Any]:
        audit = audit_plan(dag_plan, task, t)
        if not audit.get("valid"):
            return {"status": "invalid", "duration_ns": None, "errors": audit.get("errors", [])}
        static_ns = (audit.get("metrics") or {}).get("static_duration_ns")
        if eff_eval == "native":
            rep = dag_backend.run_native_dag(PACKAGE_ROOT, "/opt/SimAI", dag_plan, t, case_dir, timeout=120)
            if rep.get("status") == "completed" and rep.get("duration_ns"):
                return {
                    "status": "completed",
                    "duration_ns": int(rep["duration_ns"]),
                    "static_proxy_ns": static_ns,
                    "stages": len(dag_plan.get("stages", [])),
                    "pfc": rep.get("pfc"),
                }
            return {
                "status": "evaluation_error",
                "duration_ns": None,
                "static_proxy_ns": static_ns,
                "error": rep.get("error") or "native replay failed",
            }
        return {
            "status": "semantic_valid",
            "duration_ns": None,
            "static_proxy_ns": static_ns,
            "stages": len(dag_plan.get("stages", [])),
        }

    write_progress("ccl_baselines", "evaluate", 45.0, f"正在评估 {op} 固定规则基线池（mode={eff_eval}）...")
    selected_row, _selected_plan, cand_rows = select_baseline(
        task,
        out_dir / "baseline",
        _assess_baseline,
        convert=lambda plan: decode_candidate(json.dumps(from_legacy(plan)), task),
    )
    lb_ns = bounds.get("theoretical_lower_bound_ns")
    ub_ns = selected_row.get("duration_ns")
    headroom = round(float(ub_ns) / float(lb_ns), 3) if (ub_ns and lb_ns and lb_ns > 0) else None

    rows = []
    for cand in cand_rows:
        rows.append({
            "algorithm": cand.get("name"),
            "valid": cand.get("status") in ("completed", "semantic_valid"),
            "status": cand.get("status"),
            "duration_ns": cand.get("duration_ns"),
            "static_proxy_ns": cand.get("static_proxy_ns"),
            "stages": cand.get("stages"),
        })
    summary = {
        "kind": "ccl_baselines",
        "op": op,
        "n": n,
        "input_bytes": input_bytes,
        "topology": {"kind": topology_kind, "scenario": scenario_name, "bw_gbps": bw_gbps},
        "evaluation": eff_eval,
        "cc_protocol": cc_protocol,
        "theoretical_lower_bound_ns": lb_ns,
        "baseline_upper_bound_ns": ub_ns,
        "baseline_headroom_ratio": headroom,
        "selected_baseline": selected_row.get("name"),
        "baselines": rows,
        "bounds": bounds,
    }
    res_path = write_json(out_dir / "baselines_summary.json", summary)
    write_progress("ccl_baselines", "done", 100.0, "基线评测完成")
    return {
        "success": True,
        "tool_name": "run_ccl_baselines",
        "status": "completed",
        "message": (
            f"基线评测完成（{eff_eval}）：最优基线={summary['selected_baseline']}，"
            f"T_UB={ub_ns / 1000.0:.2f} us，T_LB={lb_ns / 1000.0:.2f} us，理论加速空间={headroom}x"
            if (ub_ns and lb_ns) else f"基线评测完成（{eff_eval}，共 {len(rows)} 个基线候选）"
        ),
        "summary": summary,
        "artifacts": {"baselines_json": portable_path(res_path), "output_dir": portable_path(out_dir)},
        "warnings": warnings,
    }


def run_exact_solver_tool(
    topology_kind: str = "leaf_spine",
    n: int = 4,
    input_bytes: int = 65_536,
    scenario_name: str = "base",
    bw_gbps: int = 100,
    backend: str = "cp_sat",
    budget_s: float = 15.0,
    replay_native: bool = True,
    label: str | None = None,
) -> dict[str, Any]:
    if n > 8:
        raise ValueError("精确求解器仅支持 n <= 8 ranks 的小规模实例。")
    if backend == "gurobi":
        raise ValueError("本环境未启用商业 Gurobi；请选择 highs_milp / cp_sat / z3 / official_sccl。")
    out_dir = _run_dir("solvers", label or f"{backend}-{topology_kind}-{scenario_name}-n{n}")
    t = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)
    topo_desc = describe_topology(t)
    write_progress("ccl_solver", backend, 25.0, f"正在调用精确求解器 {backend}（budget={budget_s}s）...")
    solved = solve_exact(topo_desc, input_bytes=input_bytes, backend=backend, budget_s=budget_s)
    plan = solved.get("plan")
    solver_rec = solved.get("solver") or {}
    write_json(out_dir / "solver.json", solver_rec)

    native_res = None
    if plan:
        write_json(out_dir / "plan.json", plan)
        if replay_native:
            write_progress("ccl_solver", "replay", 75.0, "正在使用 SimAI/ns-3 回放求解器输出调度...")
            plan_dag = dict(plan)
            if plan_dag.get("execution") != "dependency_dag":
                task = make_task("allgather", n, input_bytes, topology_kind, 1, scenario_name=scenario_name, bw=bw_gbps)
                plan_dag = decode_candidate(json.dumps(from_legacy(plan_dag)), task)
            native_res = replay_dag(topo_desc, plan_dag, launch_ns=6000, timeout=120)
            write_json(out_dir / "native_result.json", {k: v for k, v in native_res.items() if k not in ("fct_output_txt", "qp_map_csv", "dag_stage_events_csv")})

    summary = {
        "kind": "ccl_exact_solver",
        "backend": backend,
        "topology": {"kind": topology_kind, "n": n, "scenario": scenario_name, "bw_gbps": bw_gbps},
        "input_bytes": input_bytes,
        "solver": solver_rec,
        "duration_ns": (native_res or {}).get("duration_ns"),
        "native_status": (native_res or {}).get("status"),
    }
    res_path = write_json(out_dir / "solver_summary.json", summary)
    write_progress("ccl_solver", "done", 100.0, "精确求解器运行完成")
    return {
        "success": plan is not None,
        "tool_name": "run_exact_solver",
        "status": "completed" if plan is not None else "no_candidate",
        "message": (
            f"求解器 {backend} 状态={solver_rec.get('status')}，时隙={solver_rec.get('horizon')}，"
            f"ns-3 实测耗时={summary['duration_ns'] / 1000.0:.2f} us"
            if summary.get("duration_ns") else f"求解器 {backend} 状态={solver_rec.get('status')}"
        ),
        "summary": summary,
        "artifacts": {"solver_summary_json": portable_path(res_path), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def verify_and_replay_ccl_plan_tool(
    op: str = "allreduce",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "base",
    bw_gbps: int = 100,
    pieces: int = 1,
    candidate_json: dict[str, Any] | None = None,
    candidate_path: str | None = None,
    evaluation: str = "native",
    cc_protocol: str = "dcqcn",
    network_overrides: dict[str, Any] | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    from engines.cc_lb import CC_DEFAULTS, CC_MODES
    if candidate_json is None and candidate_path:
        candidate_json = json.loads(resolve_output_path(candidate_path).read_text(encoding="utf-8"))
    if not isinstance(candidate_json, dict):
        raise ValueError("必须提供 candidate_json 对象或 outputs/ 下的 candidate_path 文件路径。")

    out_dir = _run_dir("verify", label or f"verify-{op}-{topology_kind}-n{n}")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)
    t = apply_scenario(create_topology(topology_kind, n=n, bw=bw_gbps), scenario_name)

    try:
        plan = decode_candidate(json.dumps(candidate_json), task)
        decode_errors: list[str] = []
    except Exception as exc:
        plan = None
        decode_errors = [str(exc)]
    audit = audit_plan(plan, task, t) if (plan and not decode_errors) else {"valid": False, "errors": decode_errors}
    write_json(out_dir / "candidate.json", candidate_json)
    write_json(out_dir / "audit.json", audit)
    if plan:
        write_json(out_dir / "plan.json", plan)

    replay_res = None
    replay_audit = None
    warnings: list[str] = []
    if audit.get("valid") and evaluation == "native":
        ov = dict(CC_DEFAULTS.get(cc_protocol.lower(), {}))
        if cc_protocol.lower() in CC_MODES:
            ov["CC_MODE"] = str(CC_MODES[cc_protocol.lower()])
        if network_overrides:
            ov.update(network_overrides)
        if install_sidecar_dag_hook(network_overrides=ov):
            replay_res = dag_backend.run_native_dag(PACKAGE_ROOT, "/opt/SimAI", plan, t, out_dir, timeout=120)
            if replay_res.get("status") == "completed":
                replay_audit = dag_backend.audit_dag_replay(plan, out_dir, task=task)
        else:
            warnings.append("ai4net-sim Sidecar 不可达，仅完成确定性符号验证（semantic）。")

    summary = {
        "kind": "ccl_verify_replay",
        "valid": bool(audit.get("valid")),
        "errors": audit.get("errors", []),
        "static_metrics": audit.get("metrics"),
        "duration_ns": (replay_res or {}).get("duration_ns"),
        "replay_audit_valid": (replay_audit or {}).get("valid"),
        "channel_summary": (replay_audit or {}).get("channel_summary"),
    }
    res_path = write_json(out_dir / "verify_summary.json", summary)
    return {
        "success": bool(audit.get("valid")),
        "tool_name": "verify_and_replay_ccl_plan",
        "status": "completed" if audit.get("valid") else "rejected",
        "message": (
            f"DSL 验证通过！ns-3 实测耗时={summary['duration_ns'] / 1000.0:.2f} us，QP 审计={summary['replay_audit_valid']}"
            if summary.get("duration_ns")
            else ("DSL 确定性符号验证通过（无原生回放）" if audit.get("valid") else f"DSL 验证拒绝：{audit.get('errors', [])[:3]}")
        ),
        "summary": summary,
        "artifacts": {"verify_json": portable_path(res_path), "output_dir": portable_path(out_dir)},
        "warnings": warnings,
    }


def run_ccl_multi_agent_search_tool(
    op: str = "allreduce",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "degraded",
    bw_gbps: int = 100,
    pieces: int = 2,
    rounds: int = 2,
    max_simulations: int = 2,
    max_replans: int = 1,
    max_model_calls: int = 16,
    max_wall_seconds: float = 900.0,
    provider: str = "chat",
    evaluation: str = "native",
    use_rsi_kb: bool = True,
    cc_protocol: str = "dcqcn",
    label: str | None = None,
) -> dict[str, Any]:
    from engines.cc_lb import CC_DEFAULTS, CC_MODES
    out_dir = _run_dir("search", label or f"ma-{op}-{topology_kind}-{scenario_name}-n{n}")
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)

    ov = dict(CC_DEFAULTS.get(cc_protocol.lower(), {}))
    if cc_protocol.lower() in CC_MODES:
        ov["CC_MODE"] = str(CC_MODES[cc_protocol.lower()])

    eff_eval = evaluation
    warnings: list[str] = []
    if eff_eval == "native":
        if not install_sidecar_dag_hook(network_overrides=ov):
            eff_eval = "semantic"
            warnings.append("ai4net-sim Sidecar 不可达，多智能体搜索自动降级为 semantic 模式。")

    if provider == "offline":
        providers = {r: OfflineRoles(r) for r in ROLES}
    else:
        llm_cfg = resolve_llm_config()
        key_env = inject_env_for_provider(llm_cfg)
        providers = {
            r: RoleChatProvider(
                llm_cfg["base_url"],
                llm_cfg["model"],
                key_env,
                timeout=300.0,
                max_completion_tokens=16384,
            )
            for r in ROLES
        }

    rsi_kb_path = str(get_rsi_store_dir() / "library.json") if use_rsi_kb else None
    write_progress("ccl_multi_agent", f"{op}-n{n}", 15.0, f"正在运行 RSICCL 四角色闭环合成（{provider}/{eff_eval}，rounds={rounds}）...")
    result = multi_agent_search(
        PACKAGE_ROOT,
        "/opt/SimAI",
        task,
        providers,
        str(out_dir),
        rounds=rounds,
        evaluation=eff_eval,
        timeout=120,
        max_model_calls=max_model_calls,
        max_wall_seconds=max_wall_seconds,
        max_simulations=max_simulations,
        max_replans=max_replans,
        rsi_kb_path=rsi_kb_path,
        rsi_route="conditions",
        rsi_allowed_statuses=("active",),
    )
    result["kind"] = "ccl_multi_agent"
    write_json(out_dir / "workbench_summary.json", result)
    write_progress("ccl_multi_agent", "done", 100.0, "多智能体集合通信合成完成")

    best = result.get("best") or {}
    speedup = result.get("speedup_vs_baseline") or best.get("speedup_vs_baseline")
    dur = best.get("duration_ns")
    return {
        "success": bool(result.get("generated_valid_candidates", 0) > 0 and not result.get("error")),
        "tool_name": "run_ccl_multi_agent_search",
        "status": "completed" if not result.get("error") else "failed",
        "message": (
            f"RSI-CCL 搜索完成：合法候选={result.get('generated_valid_candidates', 0)}，"
            f"最佳实测={dur / 1000.0:.2f} us（相对最优基线加速={speedup}x）"
            if dur else f"RSI-CCL 搜索完成（{eff_eval}）：合法候选={result.get('generated_valid_candidates', 0)}"
        ),
        "summary": result,
        "artifacts": {
            "summary_json": portable_path(out_dir / "summary.json"),
            "best_plan_json": portable_path(out_dir / "best_plan.json") if (out_dir / "best_plan.json").is_file() else "",
            "output_dir": portable_path(out_dir),
        },
        "warnings": warnings,
    }


def distill_and_gate_rsi_cards_tool(
    source_run_dirs: list[str],
    provider: str = "chat",
    evaluation: str = "native",
    max_cards: int = 2,
    enable_skeptic: bool = True,
    rounds: int = 1,
    max_simulations: int = 1,
    label: str | None = None,
) -> dict[str, Any]:
    """Run outer-loop Distiller + Skeptic + Gatekeeper from completed inner runs; stage cards for human review."""
    resolved_runs = [str(resolve_output_path(p)) for p in source_run_dirs]
    if not resolved_runs:
        raise ValueError("必须至少传入一个已完成的搜索目录（outputs/search/...）。")
    out_dir = _run_dir("rsi_evolution", label or "outer-distill")
    store_dir = get_rsi_store_dir()

    eff_eval = evaluation
    warnings: list[str] = []
    if eff_eval == "native" and not install_sidecar_dag_hook():
        eff_eval = "semantic"
        warnings.append("ai4net-sim Sidecar 不可达，Gatekeeper 验证自动降级为 semantic 模式。")

    if provider == "offline":
        providers = {r: OfflineRoles(r) for r in ROLES}
        distiller = DistillerAgent(PACKAGE_ROOT, offline=True)
        skeptic = SkepticAgent(PACKAGE_ROOT, offline=True) if enable_skeptic else None
    else:
        llm_cfg = resolve_llm_config()
        key_env = inject_env_for_provider(llm_cfg)
        providers = {
            r: RoleChatProvider(llm_cfg["base_url"], llm_cfg["model"], key_env, timeout=300.0, max_completion_tokens=16384)
            for r in ROLES
        }
        distiller = DistillerAgent(
            PACKAGE_ROOT,
            provider=RoleChatProvider(llm_cfg["base_url"], llm_cfg["model"], key_env, timeout=300.0, max_completion_tokens=16384),
        )
        skeptic = (
            SkepticAgent(
                PACKAGE_ROOT,
                provider=RoleChatProvider(llm_cfg["base_url"], llm_cfg["model"], key_env, timeout=300.0, max_completion_tokens=16384),
            )
            if enable_skeptic
            else None
        )

    write_progress("rsi_outer", "distill", 20.0, "正在从历史轨迹蒸馏无量纲候选策略卡并执行 Gatekeeper 验收...")
    gate_val = [
        make_task("allgather", 8, 65536, "leaf_spine", 2, scenario_name="degraded"),
        make_task("allreduce", 8, 131072, "leaf_spine", 2, scenario_name="degraded"),
    ]
    runner = make_default_runner(
        PACKAGE_ROOT,
        "/opt/SimAI",
        providers,
        rounds=rounds,
        evaluation=eff_eval,
        max_simulations=max_simulations,
        max_replans=0,
    )
    # Use a staging copy of the store so AI NEVER mutates active cards without human approval!
    staging_store = out_dir / "staging_store"
    staging_store.mkdir(parents=True, exist_ok=True)
    (staging_store / "library.json").write_text((store_dir / "library.json").read_text(encoding="utf-8"), encoding="utf-8")

    report = run_outer_from_runs(
        PACKAGE_ROOT,
        run_dirs=resolved_runs,
        gate_val_tasks=gate_val,
        store_dir=str(staging_store),
        out_dir=str(out_dir),
        runner=runner,
        distiller=distiller,
        skeptic=skeptic,
        max_cards=max_cards,
    )

    # Merge newly proposed cards into project's rsi_store strictly as `candidate` (never auto-active!)
    store = RSIKnowledgeStore(store_dir)
    staged_store = RSIKnowledgeStore(staging_store)
    existing_ids = {c.get("id") for c in store.cards}
    added_ids: list[str] = []
    for c in staged_store.cards:
        cid = c.get("id")
        if cid and cid not in existing_ids:
            card_copy = dict(c)
            card_copy["knowledge_status"] = "candidate"
            card_copy["gatekeeper_staging_status"] = c.get("knowledge_status")
            store.propose_card(card_copy, enforce_inductive_bias=False)
            added_ids.append(cid)

    rev_dir = get_output_root() / "rsi_reviews"
    rev_dir.mkdir(parents=True, exist_ok=True)
    verdict_path = write_json(
        rev_dir / f"gatekeeper_{out_dir.name}.json",
        {
            "kind": "gatekeeper_report",
            "title": f"RSI 外环蒸馏与门禁报告 ({out_dir.name})",
            "status": "pending_review",
            "pending_cards": added_ids,
            "report": report,
        },
    )
    write_progress("rsi_outer", "done", 100.0, "RSI 蒸馏与门禁验证完成，已提交「知识卡审核」抽屉等待人工签字")
    return {
        "success": True,
        "tool_name": "distill_and_gate_rsi_cards",
        "status": "pending_human_review",
        "message": f"外环蒸馏完成，新增 {len(added_ids)} 张候选策略卡（已置为 candidate 待人工审核，严禁自动晋升）。请在右侧「知识卡审核」核验后签字批准。",
        "summary": {"added_candidate_ids": added_ids, "report": report},
        "artifacts": {"verdict_json": portable_path(verdict_path), "output_dir": portable_path(out_dir)},
        "warnings": warnings,
    }


def build_and_compare_evidence_tool(
    source_dir: str,
    compare_after_dir: str | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    out_dir = _run_dir("evidence", label or "rsi-evidence")
    src_a = resolve_output_path(source_dir)
    ev_a = build_evidence(str(src_a), str(out_dir / "before"))
    artifacts = {"evidence_before_dir": portable_path(out_dir / "before")}
    comp = None
    if compare_after_dir:
        src_b = resolve_output_path(compare_after_dir)
        build_evidence(str(src_b), str(out_dir / "after"))
        comp = compare_records(
            str(out_dir / "before/records.json"),
            str(out_dir / "after/records.json"),
            str(out_dir / "comparison"),
        )
        artifacts["comparison_dir"] = portable_path(out_dir / "comparison")
    return {
        "success": True,
        "tool_name": "build_and_compare_evidence",
        "status": "completed",
        "message": "已完成 SHA-256 实验证据索引构建" + ("及双版本配对对比" if comp else ""),
        "summary": {"overview": ev_a, "comparison": comp},
        "artifacts": artifacts,
        "warnings": [],
    }
