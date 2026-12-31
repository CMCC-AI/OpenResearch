"""Deterministic Pydantic-validated tool catalog for AI4Network Workbench (CCL + CC + LB + RSI)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from typing import Any, Callable, Literal
import zipfile

from pydantic import BaseModel, Field

_PYDANTIC_V2 = hasattr(BaseModel, "model_validate")

from engines.bottleneck import analyze_ccl_bottleneck
from engines.cc_lb import (
    diagnose_ecmp_polarization,
    run_cc_parameter_sweep,
    run_cc_protocol_benchmark,
    run_cross_layer_codesign,
    run_lb_strategy_benchmark,
)
from engines.ccl_runner import (
    build_and_compare_evidence_tool,
    build_topology_scenario_tool,
    compute_ccl_bounds_tool,
    distill_and_gate_rsi_cards_tool,
    run_ccl_baselines_tool,
    run_ccl_multi_agent_search_tool,
    run_exact_solver_tool,
    verify_and_replay_ccl_plan_tool,
)
from engines.plotting import generate_figures
from engines.theory import compute_cc_theory_bounds, compute_lb_theory_bounds
from engines.workloads import generate_workload
from storage_paths import get_output_root, portable_path, write_json

TOPOLOGY_KINDS = Literal[
    "leaf_spine",
    "fat_tree",
    "dual_rail",
    "rail_optimized",
    "fullmesh",
    "fullmesh_routers",
    "torus_routers",
]
SCENARIO_KINDS = Literal["base", "degraded", "failed", "recovered", "partitioned"]
CC_PROTO_KINDS = Literal[
    "dcqcn", "hpcc", "timely", "dctcp", "hpcc_pint",
    "swift", "poseidon", "bolt", "aeolus", "bfc", "custom_cc",
]
LB_MODE_KINDS = Literal["ecmp", "wcmp", "flowlet", "drill", "packet_spray", "po2c", "reps"]
WORKLOAD_KINDS = Literal["incast", "alltoall", "moe_skewed", "permutation", "websearch_mix", "ccl_plus_background"]


if _PYDANTIC_V2:
    from pydantic import ConfigDict

    class StrictModel(BaseModel):
        model_config = ConfigDict(extra="forbid")

        @classmethod
        def json_schema_compat(cls) -> dict[str, Any]:
            return cls.model_json_schema()

        @classmethod
        def validate_compat(cls, data: dict[str, Any]):
            return cls.model_validate(data)

        def dump_compat(self) -> dict[str, Any]:
            return self.model_dump()
else:
    class StrictModel(BaseModel):
        class Config:
            extra = "forbid"

        @classmethod
        def json_schema_compat(cls) -> dict[str, Any]:
            return cls.schema()

        @classmethod
        def validate_compat(cls, data: dict[str, Any]):
            return cls.parse_obj(data)

        def dump_compat(self) -> dict[str, Any]:
            return self.dict()


class BuildTopologyArgs(StrictModel):
    kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=8, ge=2, le=256)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    scenario_name: SCENARIO_KINDS = "base"
    gpus_per_node: int | None = Field(default=None, ge=2, le=64)
    intra_bw_gbps: int | None = Field(default=None, ge=10, le=7200)
    label: str | None = None


class GenerateWorkloadArgs(StrictModel):
    pattern: WORKLOAD_KINDS = "incast"
    n: int = Field(default=8, ge=2, le=256)
    message_bytes: int = Field(default=262_144, ge=1000, le=1_073_741_824)
    num_flows: int | None = Field(default=None, ge=1, le=10000)
    seed: int = 42
    stagger_ns: int = Field(default=0, ge=0)
    qps_per_flow: int = Field(default=1, ge=1, le=16)
    skew_alpha: float = Field(default=1.2, ge=0.1, le=4.0)
    load_factor: float = Field(default=0.6, ge=0.05, le=0.95)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    label: str | None = None


class ComputeCclBoundsArgs(StrictModel):
    op: Literal["allgather", "allreduce"] = "allreduce"
    n: int = Field(default=8, ge=2, le=128)
    input_bytes: int = Field(default=262_144, ge=64)
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "base"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    pieces: int = Field(default=1, ge=1, le=16)
    include_lp: bool = True
    label: str | None = None


class RunCclBaselinesArgs(StrictModel):
    op: Literal["allgather", "allreduce"] = "allreduce"
    n: int = Field(default=8, ge=2, le=128)
    input_bytes: int = Field(default=262_144, ge=64)
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "base"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    pieces: int = Field(default=1, ge=1, le=16)
    evaluation: Literal["native", "semantic"] = "native"
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    network_overrides: dict[str, Any] | None = None
    label: str | None = None


class RunExactSolverArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=4, ge=2, le=8)
    input_bytes: int = Field(default=65_536, ge=64)
    scenario_name: SCENARIO_KINDS = "base"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    backend: Literal["highs_milp", "cp_sat", "z3", "official_sccl"] = "cp_sat"
    budget_s: float = Field(default=15.0, ge=1.0, le=180.0)
    replay_native: bool = True
    label: str | None = None


class VerifyReplayCclArgs(StrictModel):
    op: Literal["allgather", "allreduce"] = "allreduce"
    n: int = Field(default=8, ge=2, le=128)
    input_bytes: int = Field(default=262_144, ge=64)
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "base"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    pieces: int = Field(default=1, ge=1, le=16)
    candidate_json: dict[str, Any] | None = None
    candidate_path: str | None = None
    evaluation: Literal["native", "semantic"] = "native"
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    network_overrides: dict[str, Any] | None = None
    label: str | None = None


class RunCclMultiAgentArgs(StrictModel):
    op: Literal["allgather", "allreduce"] = "allreduce"
    n: int = Field(default=8, ge=2, le=64)
    input_bytes: int = Field(default=262_144, ge=64)
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "degraded"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    pieces: int = Field(default=2, ge=1, le=8)
    rounds: int = Field(default=2, ge=1, le=6)
    max_simulations: int = Field(default=2, ge=1, le=10)
    max_replans: int = Field(default=1, ge=0, le=3)
    max_model_calls: int = Field(default=16, ge=2, le=60)
    max_wall_seconds: float = Field(default=900.0, ge=30.0, le=3600.0)
    provider: Literal["chat", "offline"] = "chat"
    evaluation: Literal["native", "semantic"] = "native"
    use_rsi_kb: bool = True
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    label: str | None = None


class RunCcBenchmarkArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=8, ge=2, le=128)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    scenario_name: SCENARIO_KINDS = "base"
    workload_pattern: WORKLOAD_KINDS = "incast"
    message_bytes: int = Field(default=262_144, ge=1000)
    num_flows: int | None = Field(default=None, ge=1, le=5000)
    protocols: list[CC_PROTO_KINDS] = Field(default_factory=lambda: ["dcqcn", "hpcc", "timely", "dctcp", "hpcc_pint"])
    network_overrides: dict[str, Any] | None = None
    seed: int = 42
    stop_ms: float = Field(default=1000.0, ge=10.0, le=30000.0)
    run_label: str | None = None


class RunCcSweepArgs(StrictModel):
    protocol: CC_PROTO_KINDS = "dcqcn"
    param_name: str = "KMIN_KMAX"
    param_values: list[Any] | None = None
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=8, ge=2, le=128)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    scenario_name: SCENARIO_KINDS = "base"
    workload_pattern: WORKLOAD_KINDS = "incast"
    message_bytes: int = Field(default=262_144, ge=1000)
    seed: int = 42
    stop_ms: float = Field(default=1000.0, ge=10.0, le=30000.0)
    run_label: str | None = None


class DiagnoseEcmpArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=8, ge=2, le=128)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    scenario_name: SCENARIO_KINDS = "degraded"
    workload_pattern: WORKLOAD_KINDS = "permutation"
    message_bytes: int = Field(default=524_288, ge=1000)
    ecmp_seeds: list[int] | None = None
    qps_per_flow_list: list[int] | None = None
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    run_native: bool = True
    stop_ms: float = Field(default=1000.0, ge=10.0, le=30000.0)
    run_label: str | None = None


class DistillGateRsiArgs(StrictModel):
    source_run_dirs: list[str]
    provider: Literal["chat", "offline"] = "chat"
    evaluation: Literal["native", "semantic"] = "native"
    max_cards: int = Field(default=2, ge=1, le=5)
    enable_skeptic: bool = True
    rounds: int = Field(default=1, ge=1, le=3)
    max_simulations: int = Field(default=1, ge=1, le=4)
    label: str | None = None


class BuildEvidenceArgs(StrictModel):
    source_dir: str
    compare_after_dir: str | None = None
    label: str | None = None


class GenerateFiguresArgs(StrictModel):
    source_json_path: str | None = None
    title: str | None = None


class ExportBundleArgs(StrictModel):
    bundle_name: str | None = None
    include_subdirs: list[str] = Field(
        default_factory=lambda: ["bounds", "theory", "baselines", "bottleneck", "solvers", "search", "cc", "lb", "codesign", "figures", "report", "rsi_reviews", "rsi_store"]
    )


class AnalyzeCclBottleneckArgs(StrictModel):
    op: Literal["allgather", "allreduce"] = "allgather"
    n: int = Field(default=8, ge=2, le=128)
    input_bytes: int = Field(default=262_144, ge=64)
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "degraded"
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    pieces: int = Field(default=1, ge=1, le=16)
    launch_ns: int = Field(default=6000, ge=0, le=1_000_000)
    algorithm_source: Literal["baseline", "exact_solver", "custom"] = "baseline"
    baseline_name: str = "auto"
    solver_backend: Literal["highs_milp", "cp_sat", "z3", "official_sccl"] = "cp_sat"
    custom_algorithm_text: str | None = None
    custom_algorithm_path: str | None = None
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    lb_mode: LB_MODE_KINDS = "ecmp"
    ecmp_seed: int | None = None
    flowlet_gap_us: float = Field(default=50.0, gt=0.0, le=50000.0)
    buffer_size_mb: float | None = Field(default=16.0, ge=1.0, le=512.0)
    enable_pfc: bool = True
    kmin_kb: float | None = Field(default=None, ge=1.0, le=10000.0)
    kmax_kb: float | None = Field(default=None, ge=2.0, le=20000.0)
    pmax: float | None = Field(default=None, ge=0.01, le=1.0)
    u_target: float | None = Field(default=None, ge=0.1, le=1.0)
    ewma_gain: float | None = Field(default=None, ge=0.0001, le=1.0)
    rate_ai_gbps: float | None = Field(default=None, ge=0.001, le=200.0)
    error_rate: float | None = Field(default=None, ge=0.0, le=0.1)
    cc_params: dict[str, Any] | None = None
    link_down: list[int] | None = None
    network_overrides: dict[str, Any] | None = None
    generate_figures_now: bool = True
    label: str | None = None


class ComputeCcTheoryArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "base"
    n: int = Field(default=8, ge=2, le=256)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    link_latency_ns: int = Field(default=500, ge=50, le=100_000)
    message_bytes: int = Field(default=262_144, ge=1000)
    incast_fanin: int | None = Field(default=None, ge=2, le=256)
    buffer_size_mb: float = Field(default=16.0, ge=1.0, le=512.0)
    kmin_kb: float = Field(default=100.0, ge=1.0, le=10000.0)
    kmax_kb: float = Field(default=400.0, ge=2.0, le=20000.0)
    pmax: float = Field(default=0.2, ge=0.01, le=1.0)
    ewma_gain: float = Field(default=0.00390625, ge=0.0001, le=1.0)
    rate_ai_gbps: float = Field(default=0.05, ge=0.001, le=100.0)
    rp_timer_us: float = Field(default=900.0, ge=10.0, le=50000.0)
    u_target: float = Field(default=0.95, ge=0.1, le=1.0)
    mtu_bytes: int = Field(default=1000, ge=256, le=9000)
    label: str | None = None


class ComputeLbTheoryArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "degraded"
    n: int = Field(default=8, ge=2, le=256)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    num_flows: int | None = Field(default=None, ge=1, le=10000)
    message_bytes: int = Field(default=262_144, ge=1000)
    link_latency_ns: int = Field(default=500, ge=50, le=100_000)
    mtu_bytes: int = Field(default=1000, ge=256, le=9000)
    label: str | None = None


class RunLbStrategyBenchmarkArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    n: int = Field(default=8, ge=2, le=128)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    scenario_name: SCENARIO_KINDS = "degraded"
    workload_pattern: WORKLOAD_KINDS = "alltoall"
    message_bytes: int = Field(default=262_144, ge=1000)
    strategies: list[LB_MODE_KINDS] = Field(default_factory=lambda: ["ecmp", "wcmp", "flowlet", "drill", "packet_spray", "po2c", "reps"])
    cc_protocol: CC_PROTO_KINDS = "dcqcn"
    flowlet_gap_us: float = Field(default=25.0, gt=0.0, le=50000.0)
    ecmp_seed: int = 1
    qps_per_flow: int = Field(default=1, ge=1, le=16)
    link_down: list[int] | None = None
    stop_ms: float = Field(default=1000.0, ge=10.0, le=30000.0)
    run_label: str | None = None


class RunCrossLayerCodesignArgs(StrictModel):
    topology_kind: TOPOLOGY_KINDS = "leaf_spine"
    scenario_name: SCENARIO_KINDS = "degraded"
    n: int = Field(default=8, ge=2, le=64)
    bw_gbps: int = Field(default=100, ge=1, le=1600)
    op: Literal["allgather", "allreduce"] = "allgather"
    input_bytes: int = Field(default=262_144, ge=64)
    pieces: int = Field(default=1, ge=1, le=16)
    baseline_cc: CC_PROTO_KINDS = "dcqcn"
    candidate_ccs: list[CC_PROTO_KINDS] = Field(default_factory=lambda: ["hpcc", "swift", "bolt"])
    baseline_lb: LB_MODE_KINDS = "ecmp"
    candidate_lbs: list[LB_MODE_KINDS] = Field(default_factory=lambda: ["wcmp", "po2c", "reps"])
    run_label: str | None = None


def _run_generate_workload(args: GenerateWorkloadArgs) -> dict[str, Any]:
    wl = generate_workload(
        pattern=args.pattern,
        n=args.n,
        message_bytes=args.message_bytes,
        num_flows=args.num_flows,
        seed=args.seed,
        stagger_ns=args.stagger_ns,
        qps_per_flow=args.qps_per_flow,
        skew_alpha=args.skew_alpha,
        load_factor=args.load_factor,
        bw_gbps=args.bw_gbps,
    )
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    slug = (args.label or f"{args.pattern}-n{args.n}-{stamp}").replace("/", "_")
    out_dir = get_output_root() / "workloads" / slug
    out_dir.mkdir(parents=True, exist_ok=True)
    wpath = write_json(out_dir / "workload.json", wl)
    return {
        "success": True,
        "tool_name": "generate_traffic_workload",
        "status": "completed",
        "message": f"已生成 {args.pattern} 流量负载（{wl['flow_count']} 条流，总载荷 {wl['total_bytes'] / 1048576.0:.2f} MiB，变异系数 CV={wl['flow_size_cv']}）",
        "summary": {k: v for k, v in wl.items() if k != "flows"},
        "artifacts": {"workload_json": portable_path(wpath), "output_dir": portable_path(out_dir)},
        "warnings": [],
    }


def _run_export_bundle(args: ExportBundleArgs) -> dict[str, Any]:
    out_root = get_output_root()
    delivery_dir = out_root / "delivery"
    delivery_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    name = (args.bundle_name or f"ai4net-research-bundle-{stamp}").replace("/", "_")
    zip_path = delivery_dir / f"{name}.zip"
    manifest_entries: list[dict[str, Any]] = []

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for sub in args.include_subdirs:
            sub_dir = out_root / sub
            if not sub_dir.is_dir():
                continue
            for p in sorted(sub_dir.rglob("*")):
                if not p.is_file() or p.stat().st_size > 50 * 1024 * 1024:
                    continue
                rel = p.relative_to(out_root).as_posix()
                sha = hashlib.sha256(p.read_bytes()).hexdigest()
                zf.write(p, arcname=f"outputs/{rel}")
                manifest_entries.append({"path": f"outputs/{rel}", "bytes": p.stat().st_size, "sha256": sha})
        manifest = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "bundle_name": name,
            "file_count": len(manifest_entries),
            "files": manifest_entries,
        }
        zf.writestr("MANIFEST.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")

    zip_sha = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    return {
        "success": True,
        "tool_name": "export_research_bundle",
        "status": "completed",
        "message": f"已打包可追溯科研交付包（含 {len(manifest_entries)} 个产物文件与 SHA-256 MANIFEST.json）",
        "summary": {"zip_path": portable_path(zip_path), "file_count": len(manifest_entries), "sha256": zip_sha},
        "artifacts": {"delivery_zip": portable_path(zip_path)},
        "warnings": [],
    }


@dataclass(frozen=True)
class ToolSpec:
    name: str
    domain: str
    description: str
    schema_model: type[BaseModel]
    handler: Callable[[Any], dict[str, Any]]
    long_running: bool = False


def _run_generate_figures(args: GenerateFiguresArgs) -> dict[str, Any]:
    if args.source_json_path:
        return generate_figures(source_json_path=args.source_json_path, title=args.title)
    out_root = get_output_root()
    candidates: list[Path] = []
    for pat in (
        "bottleneck/*/bottleneck_diagnosis.json",
        "codesign/*/codesign_ablation.json",
        "cc/*/cc_benchmark.json",
        "cc/*/cc_sweep.json",
        "lb/*/lb_benchmark.json",
        "lb/*/ecmp_diagnosis.json",
        "theory/*/cc_theory.json",
        "theory/*/lb_theory.json",
        "baselines/*/baselines_summary.json",
        "bounds/*/bounds.json",
    ):
        found = sorted(out_root.glob(pat), key=lambda p: p.stat().st_mtime, reverse=True)
        if found:
            candidates.append(found[0])
    if not candidates:
        raise FileNotFoundError("outputs/ 下尚未发现可绘图的 CCL/CC/LB 实验 JSON，请先运行至少一项仿真实验。")
    all_figs: list[str] = []
    for cand in candidates:
        res = generate_figures(source_json_path=portable_path(cand), title=args.title)
        arts = res.get("artifacts") or {}
        for k, v in arts.items():
            if isinstance(v, list):
                all_figs.extend(v)
            elif isinstance(v, str) and (v.endswith(".png") or v.endswith(".svg")):
                all_figs.append(v)
    return {
        "success": True,
        "tool_name": "generate_ai4net_figures",
        "status": "completed",
        "message": f"已为 {len(candidates)} 组最新实验自动生成 {len(all_figs)} 个发表级图表文件（300 DPI PNG + 矢量 SVG）。",
        "summary": {"sources": [portable_path(c) for c in candidates], "figures": all_figs},
        "artifacts": {"figures": all_figs, "output_dir": "outputs/figures"},
        "warnings": [],
    }


TOOL_SPECS: list[ToolSpec] = [
    ToolSpec("build_topology_scenario", "common", "构建 7 类物理网络拓扑与 5 类动态故障场景，导出拓扑 JSON 与 ns-3 拓扑文件。", BuildTopologyArgs, lambda a: build_topology_scenario_tool(**a.dump_compat()), False),
    ToolSpec("generate_traffic_workload", "common", "生成确定性传输层流量矩阵（Incast / AlltoAll / MoE 热点偏斜 / Permutation / WebSearch 重尾 / CCL+背景流）。", GenerateWorkloadArgs, _run_generate_workload, False),
    ToolSpec("compute_ccl_bounds", "ccl", "计算任意拓扑与故障场景的解析割集 + SciPy HiGHS 连续流 LP 理论最优时间下界 T_LB 及对偶影子价格瓶颈边。", ComputeCclBoundsArgs, lambda a: compute_ccl_bounds_tool(**a.dump_compat()), False),
    ToolSpec("analyze_ccl_bottleneck", "ccl", "全高阶参数（拓扑/故障/11种CC/7种LB/ECN/Buffer）CCL 算法验证与五联瓶颈可视化定位（耗时瀑布、LP vs 实测热力、临界路径甘特、微观遥测、根因处方），支持上传 DSL v2/MSCCL XML/CSV。", AnalyzeCclBottleneckArgs, lambda a: analyze_ccl_bottleneck(**a.dump_compat()), True),
    ToolSpec("run_ccl_baselines", "ccl", "在冻结任务契约下运行固定规则集合通信基线池并经 SimAI/ns-3 回放审计，确立 T_UB 与加速空间。", RunCclBaselinesArgs, lambda a: run_ccl_baselines_tool(**a.dump_compat()), True),
    ToolSpec("run_exact_solver", "ccl", "运行小规模（n<=8）开源精确合成器（HiGHS MILP / OR-Tools CP-SAT / Z3 / 官方 MSCCL-SCCL）并可选 ns-3 回放。", RunExactSolverArgs, lambda a: run_exact_solver_tool(**a.dump_compat()), True),
    ToolSpec("verify_and_replay_ccl_plan", "ccl", "对外部或 Agent 编写的 DSL v1/v2 集合通信调度执行确定性符号验证（反链无竞争/QP 上限/贡献守恒）与 ns-3 回放。", VerifyReplayCclArgs, lambda a: verify_and_replay_ccl_plan_tool(**a.dump_compat()), False),
    ToolSpec("run_ccl_multi_agent_search", "ccl", "启动 RSICCL 四角色多智能体（Chief/Planner/Generator/Auditor）闭环算法发现，支持挂载活跃 RSI 知识库。", RunCclMultiAgentArgs, lambda a: run_ccl_multi_agent_search_tool(**a.dump_compat()), True),
    ToolSpec("compute_cc_theory_bounds", "cc", "计算 RDMA 拥塞控制解析理论界：BDP、Incast Zero-PFC 临界 Fan-in M*、DCQCN 流体稳态与稳定性、吞吐-排队延迟帕累托包络。", ComputeCcTheoryArgs, lambda a: compute_cc_theory_bounds(**a.dump_compat()), False),
    ToolSpec("run_cc_protocol_benchmark", "cc", "在 SimAI/ns-3 上同台对比多达 11 种 RDMA 拥塞控制协议（DCQCN/HPCC/TIMELY/DCTCP/HPCC-PINT + Swift/Poseidon/Bolt/Aeolus/BFC/Custom-99）并采集 5 维遥测。", RunCcBenchmarkArgs, lambda a: run_cc_protocol_benchmark(**a.dump_compat()), True),
    ToolSpec("run_cc_parameter_sweep", "cc", "扫描 ECN 阈值 / DCQCN / HPCC / 交换机缓存参数并识别吞吐–尾延迟–PFC 帕累托前沿。", RunCcSweepArgs, lambda a: run_cc_parameter_sweep(**a.dump_compat()), True),
    ToolSpec("compute_lb_theory_bounds", "lb", "计算负载均衡解析理论界：Balls-into-Bins ECMP 碰撞膨胀、非对称降速 ECMP 坍塌与 WCMP 最优权重定理、Flowlet 临界间隙 δ* 与喷洒乱序 ROB 上界。", ComputeLbTheoryArgs, lambda a: compute_lb_theory_bounds(**a.dump_compat()), False),
    ToolSpec("diagnose_ecmp_polarization", "lb", "诊断静态 ECMP 哈希极化与降速链路错配，评测多 Seed 耗时波动与端点 Multi-QP 拆流负载均衡收益。", DiagnoseEcmpArgs, lambda a: diagnose_ecmp_polarization(**a.dump_compat()), True),
    ToolSpec("run_lb_strategy_benchmark", "lb", "在 SimAI/ns-3 上同台对比 7 种交换机侧负载均衡算法（ECMP / WCMP / Flowlet / DRILL / Packet-Spray / Po2C / REPS）并叠加理论割集参照。", RunLbStrategyBenchmarkArgs, lambda a: run_lb_strategy_benchmark(**a.dump_compat()), True),
    ToolSpec("run_cross_layer_codesign", "codesign", "执行 WF-4 旗舰三层跨层协同消融（L0 基线 → L1 CCL → L2 CC → L3 LB → L4 CCL×CC×LB 联合优化），量化系统级协同增益。", RunCrossLayerCodesignArgs, lambda a: run_cross_layer_codesign(**a.dump_compat()), True),
    ToolSpec("distill_and_gate_rsi_cards", "rsi", "从已完成轨迹蒸馏无量纲候选策略卡，经 Skeptic 红队对抗与 Gatekeeper A/B 验收后提交人工 SHA-256 审核。", DistillGateRsiArgs, lambda a: distill_and_gate_rsi_cards_tool(**a.dump_compat()), True),
    ToolSpec("build_and_compare_evidence", "rsi", "构建实验目录的 SHA-256 证据索引，可选执行双版本受控指标对比。", BuildEvidenceArgs, lambda a: build_and_compare_evidence_tool(**a.dump_compat()), False),
    ToolSpec("generate_ai4net_figures", "reporting", "基于 CCL / CC / LB 实验 JSON 导出 300 DPI PNG 与矢量 SVG 发表级图表至 outputs/figures/（留空 source_json_path 则自动汇总最新实验绘图）。", GenerateFiguresArgs, _run_generate_figures, False),
    ToolSpec("export_research_bundle", "reporting", "汇总实验数据、图表、报告、知识卡审核日志与 SHA-256 MANIFEST.json 打包可复现交付 ZIP。", ExportBundleArgs, _run_export_bundle, False),
]

TOOL_REGISTRY: dict[str, ToolSpec] = {spec.name: spec for spec in TOOL_SPECS}


def list_tool_schemas() -> list[dict[str, Any]]:
    return [
        {
            "name": spec.name,
            "domain": spec.domain,
            "description": spec.description,
            "longRunning": spec.long_running,
            "inputSchema": spec.schema_model.json_schema_compat(),
        }
        for spec in TOOL_SPECS
    ]


def run_tool(name: str, raw_args: dict[str, Any] | None = None) -> dict[str, Any]:
    spec = TOOL_REGISTRY.get(name)
    if spec is None:
        raise ValueError(f"未知的智算网络确定性工具：{name}；可用工具：{sorted(TOOL_REGISTRY)}")
    parsed = spec.schema_model.validate_compat(raw_args or {})
    return spec.handler(parsed)
