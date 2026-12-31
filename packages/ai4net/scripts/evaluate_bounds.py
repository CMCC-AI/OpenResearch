"""Evaluate Theoretical Lower Bound (T_LB) and Baseline Upper Bound (T_UB) for tasks & topologies.

Supports:
  - --evaluation semantic : exact T_LB (analytical + LP) + audited baseline pool + static proxy upper bound (runs locally on Windows or Linux without SimAI)
  - --evaluation native   : exact T_LB + audited SimAI/ns-3 replay across all applicable baselines to measure exact T_UB (requires SimAI + native/simai-replay-dag)
  - --sweep standard      : evaluates a representative matrix of homogeneous & heterogeneous topologies and tasks
"""
import argparse
import csv
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from bench.baselines import BaselineEvaluationError, select_baseline
from bench.bounds import compare_with_bounds, compute_bounds, static_plan_bounds
from bench.dag import audit_plan, decode, from_legacy, make_task, static_diagnostics
from bench.topology import KINDS, from_description

STANDARD_SWEEP = [
    ("ag8-leaf-base-1m", "allgather", 8, 1048576, 2, "leaf_spine", "base"),
    ("ag8-leaf-degraded-1m", "allgather", 8, 1048576, 2, "leaf_spine", "degraded"),
    ("ag8-torus-base-1m", "allgather", 8, 1048576, 2, "torus_routers", "base"),
    ("ag8-dualrail-degraded-1m", "allgather", 8, 1048576, 2, "dual_rail", "degraded"),
    ("ag8-fullmesh-small-4k", "allgather", 8, 4096, 1, "fullmesh", "base"),
    ("ar8-leaf-base-1m", "allreduce", 8, 1048576, 2, "leaf_spine", "base"),
    ("ar8-leaf-degraded-1m", "allreduce", 8, 1048576, 2, "leaf_spine", "degraded"),
    ("ar8-torus-base-1m", "allreduce", 8, 1048576, 2, "torus_routers", "base"),
    ("ar8-fattree-base-1m", "allreduce", 8, 1048576, 2, "fat_tree", "base"),
]


def _save_json(path, obj):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")


def evaluate_case(root, simai, task, folder, evaluation="semantic", lp_backend="auto", timeout=180):
    folder = pathlib.Path(folder).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    topology = from_description(task["topology"])
    _save_json(folder / "task.json", task)

    bounds = compute_bounds(task, topology, lp_backend=lp_backend)
    _save_json(folder / "bounds.json", bounds)
    if not bounds["reachable"]:
        result = {
            "status": "unreachable",
            "evaluation": evaluation,
            "bounds": bounds,
            "baseline_selected": None,
            "baseline_candidates": [],
            "bracket": compare_with_bounds(bounds),
        }
        _save_json(folder / "bracket_summary.json", result)
        return result

    def assess_baseline(plan, case_dir):
        case_dir.mkdir(parents=True, exist_ok=True)
        checked = audit_plan(plan, task, topology)
        _save_json(case_dir / "validation.json", checked)
        if not checked["valid"]:
            raise ValueError("independent validation failed: " + str(checked["errors"][:12]))
        diag = static_diagnostics(plan, topology)
        s_bounds = static_plan_bounds(plan, task, topology)
        _save_json(case_dir / "diagnostics.json", diag)
        _save_json(case_dir / "static_bounds.json", s_bounds)
        _save_json(case_dir / "plan.json", plan)
        if evaluation == "semantic":
            return {
                "status": "semantic_valid",
                "duration_ns": None,
                "diagnostics": diag,
                "static_bounds": s_bounds,
            }
        from bench.dag_backend import audit_dag_replay, run_native_dag
        native = run_native_dag(root, simai, plan, topology, case_dir, timeout=timeout)
        if native["status"] != "completed":
            raise BaselineEvaluationError("native evaluation failed: " + native["status"] + "; " + native.get("error", ""))
        audit = audit_dag_replay(plan, case_dir)
        _save_json(case_dir / "replay_audit.json", audit)
        if not audit["valid"]:
            raise BaselineEvaluationError("completed-QP dependency audit failed: " + str(audit["errors"][:8]))
        return {
            "status": "completed",
            "duration_ns": native["duration_ns"],
            "audit_valid": True,
            "diagnostics": diag,
            "static_bounds": s_bounds,
            "native": native,
        }

    selected, _, rows = select_baseline(
        task, folder / "baseline", assess_baseline,
        convert=lambda p: decode(json.dumps(from_legacy(p)), task),
    )
    bracket = compare_with_bounds(bounds, baseline=selected, candidate=selected, baseline_candidates=rows)
    summary = {
        "status": "completed" if evaluation == "native" else "semantic_evaluated",
        "evaluation": evaluation,
        "op": task["op"],
        "n": task["n"],
        "input_bytes_per_rank": task["input_bytes_per_rank"],
        "pieces": task["pieces"],
        "topology_kind": task["topology"]["kind"],
        "scenario": task["topology"].get("scenario", "base"),
        "bounds": {
            "theoretical_lower_bound_ns": bounds["theoretical_lower_bound_ns"],
            "pure_bandwidth_lb_ns": bounds["pure_bandwidth_lb_ns"],
            "pure_latency_lb_ns": bounds["pure_latency_lb_ns"],
            "endpoint_bound_ns": bounds["analytical"]["endpoint_bound_ns"],
            "cut_bound_ns": bounds["analytical"]["cut_bound_ns"],
            "lp_bandwidth_lb_ns": bounds["lp_relaxation"].get("lp_bandwidth_lb_ns"),
            "dominant_regime": bounds["dominant_regime"],
            "tightest_bound_source": bounds["tightest_bound_source"],
            "theoretical_max_algbw_gbps": bounds["theoretical_max_algbw_gbps"],
            "theoretical_max_busbw_gbps": bounds["theoretical_max_busbw_gbps"],
            "bottleneck_links": bounds["bottleneck_links"][:6],
        },
        "baseline_upper_bound": {
            "measurement_mode": "ns3_audited" if evaluation == "native" else "static_proxy_only",
            "selected_family": selected["name"],
            "ns3_upper_bound_ns": selected["duration_ns"],
            "static_proxy_upper_bound_ns": bracket["baseline_static_proxy_upper_bound_ns"],
            "static_proxy_family": bracket["baseline_static_proxy_family"],
            "family_timings_ns": {r["name"]: r.get("duration_ns") for r in rows},
            "family_static_with_latency_ns": {
                r["name"]: (r.get("static_bounds") or {}).get("critical_path_with_latency_ns")
                for r in rows
            },
            "family_statuses": {r["name"]: r["status"] for r in rows},
        },
        "bracket": bracket,
    }
    _save_json(folder / "bracket_summary.json", summary)
    return summary


def _write_markdown(rows, path, evaluation):
    lines = [
        "# 理论最优下界 ($T_{\\text{LB}}$) 与基线上界 ($T_{\\text{UB}}$) 评估汇总",
        "",
        f"- 评估模式：`{evaluation}`（{'含 SimAI/ns-3 实测与独立 QP 审计' if evaluation == 'native' else '仅解析/LP 下界与基线静态代理，不含 ns-3 实测'}）",
        "- 时间口径：$T_{\\text{LB}} \\le T_{\\text{candidate}} \\le T_{\\text{UB}}$（单位：`ns`，越小越快）",
        "",
        "| Case | Op | Topo (Scenario) | Ranks | Input/Rank | $T_{\\text{LB}}$ (ns) | 主导机制 / 紧来源 | 最优基线族 | $T_{\\text{UB, static}}$ (ns) | $T_{\\text{UB, ns3}}$ (ns) | Headroom ($T_{\\text{UB}}/T_{\\text{LB}}$) | $T_{\\text{LB}} \\le T_{\\text{UB}}$ |",
        "|---|---|---|---:|---:|---:|---|---|---:|---:|---:|---|",
    ]
    for r in rows:
        b = r["bounds"]
        u = r["baseline_upper_bound"]
        br = r["bracket"]
        ub_static = f"{u['static_proxy_upper_bound_ns']:.1f}" if u["static_proxy_upper_bound_ns"] is not None else "-"
        ub_ns3 = f"{u['ns3_upper_bound_ns']:.0f}" if u["ns3_upper_bound_ns"] is not None else "-"
        headroom = f"{br['baseline_headroom_ratio']:.3f}x" if br["baseline_headroom_ratio"] is not None else "-"
        ok = str(br["bound_invariant_satisfied"]) if br["bound_invariant_satisfied"] is not None else "static_only"
        fam = u["selected_family"] if evaluation == "native" else f"{u['static_proxy_family']} (static)"
        lines.append(
            f"| `{r['case']}` | `{r['op']}` | `{r['topology_kind']} ({r['scenario']})` | {r['n']} | "
            f"{r['input_bytes_per_rank']} B | {b['theoretical_lower_bound_ns']:.1f} | "
            f"`{b['dominant_regime']}` / `{b['tightest_bound_source']}` | `{fam}` | "
            f"{ub_static} | {ub_ns3} | {headroom} | `{ok}` |"
        )
    pathlib.Path(path).write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--evaluation", choices=("semantic", "native"), default="semantic")
    p.add_argument("--sweep", choices=("none", "standard"), default="none")
    p.add_argument("--op", choices=("allgather", "allreduce"), default="allgather")
    p.add_argument("--n", type=int, default=8)
    p.add_argument("--bytes", type=int, dest="size", default=1048576)
    p.add_argument("--pieces", type=int, default=2)
    p.add_argument("--topology", choices=tuple(KINDS), default="leaf_spine")
    p.add_argument("--scenario", choices=("base", "degraded", "failed", "recovered", "partitioned"), default="base")
    p.add_argument("--bw-gbps", type=int, default=100)
    p.add_argument("--lp-backend", choices=("auto", "highs", "gurobi"), default="auto")
    p.add_argument("--simai", default="/home/wyx/kzy/SimAI")
    p.add_argument("--timeout", type=float, default=180)
    p.add_argument("--out", required=True)
    args = p.parse_args()

    out = pathlib.Path(args.out).resolve()
    if out.exists() and any(out.iterdir()):
        p.error("--out must be a new or empty directory")
    out.mkdir(parents=True, exist_ok=True)

    if args.sweep == "standard":
        results = []
        for label, op, n, size, pieces, kind, scen in STANDARD_SWEEP:
            task = make_task(op, n, size, kind, pieces, scenario_name=scen, bw=args.bw_gbps)
            row = evaluate_case(ROOT, args.simai, task, out / label,
                                evaluation=args.evaluation, lp_backend=args.lp_backend, timeout=args.timeout)
            row = dict(case=label, **row)
            results.append(row)
            print(json.dumps({
                "case": label,
                "T_LB_ns": row["bounds"]["theoretical_lower_bound_ns"],
                "regime": row["bounds"]["dominant_regime"],
                "source": row["bounds"]["tightest_bound_source"],
                "T_UB_static_ns": row["baseline_upper_bound"]["static_proxy_upper_bound_ns"],
                "T_UB_ns3_ns": row["baseline_upper_bound"]["ns3_upper_bound_ns"],
                "selected_baseline": row["baseline_upper_bound"]["selected_family"],
                "headroom": row["bracket"]["baseline_headroom_ratio"],
            }), flush=True)
        _save_json(out / "sweep_summary.json", results)
        _write_markdown(results, out / "SWEEP_REPORT.md", args.evaluation)
        with (out / "sweep_summary.csv").open("w", newline="", encoding="utf-8") as stream:
            cols = ["case", "op", "topology_kind", "scenario", "n", "input_bytes_per_rank", "pieces",
                    "theoretical_lower_bound_ns", "dominant_regime", "tightest_bound_source",
                    "selected_baseline", "static_upper_bound_ns", "ns3_upper_bound_ns",
                    "headroom_ratio", "bound_invariant_satisfied"]
            writer = csv.DictWriter(stream, fieldnames=cols)
            writer.writeheader()
            for r in results:
                writer.writerow({
                    "case": r["case"], "op": r["op"], "topology_kind": r["topology_kind"],
                    "scenario": r["scenario"], "n": r["n"],
                    "input_bytes_per_rank": r["input_bytes_per_rank"], "pieces": r["pieces"],
                    "theoretical_lower_bound_ns": r["bounds"]["theoretical_lower_bound_ns"],
                    "dominant_regime": r["bounds"]["dominant_regime"],
                    "tightest_bound_source": r["bounds"]["tightest_bound_source"],
                    "selected_baseline": r["baseline_upper_bound"]["selected_family"],
                    "static_upper_bound_ns": r["baseline_upper_bound"]["static_proxy_upper_bound_ns"],
                    "ns3_upper_bound_ns": r["baseline_upper_bound"]["ns3_upper_bound_ns"],
                    "headroom_ratio": r["bracket"]["baseline_headroom_ratio"],
                    "bound_invariant_satisfied": r["bracket"]["bound_invariant_satisfied"],
                })
        return 0

    task = make_task(args.op, args.n, args.size, args.topology, args.pieces,
                     scenario_name=args.scenario, bw=args.bw_gbps)
    res = evaluate_case(ROOT, args.simai, task, out, evaluation=args.evaluation,
                        lp_backend=args.lp_backend, timeout=args.timeout)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
