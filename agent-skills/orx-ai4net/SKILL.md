---
name: orx-ai4net
description: "Run deterministic AI for Network standard research workflows via `orx ai4net` on SimAI/ns-3 (WF-1: CCL verification & 5-panel bottleneck attribution with custom DSL v2/MSCCL XML/CSV import; WF-2: 11-protocol RDMA congestion control across DCQCN/HPCC/TIMELY/DCTCP/HPCC-PINT/Swift/Poseidon/Bolt/Aeolus/BFC/Custom-99 + BDP/Zero-PFC theory; WF-3: 7-strategy switch-side load balancing ECMP/WCMP/Flowlet/DRILL/Packet-Spray/Po2C/REPS + Balls-into-Bins/WCMP theory; WF-4: CCL x CC x LB cross-layer co-design ablation; RSI knowledge card distillation/gatekeeping with SHA-256 lock; and 300 DPI PNG/SVG publication figures)."
---

# AI for Network Research Workbench (`orx ai4net`)

You are operating inside MobileSci's deterministic AI for Network engine backed by `SimAI / ns-3`. Always obey these strict scientific integrity and execution rules:

## 1. Deterministic Tools Only — Never Fabricate Latency or Bypass Verification
- **NEVER** fabricate `duration_ns`, FCT percentiles, PFC pause counts, speedup ratios, or claim an algorithm is valid/faster without deterministic `audit_plan` + `SimAI / ns-3` execution evidence.
- **ALWAYS** invoke validated tools through `orx ai4net run <tool> --project <id> --args-file <path.json>` (or `--args '<json>'`).
- Start by inspecting current state:
  - `orx ai4net env` — verify `ai4net-sim` Sidecar (`BENCH_DAG_V1` + `AI4NET_FLOW_V2` + `LB_EXT_V2` + `CC_EXT_V2`), 11 CC modes, 7 LB modes, open-source solvers (`highs_milp`, `cp_sat`, `z3`, `official_sccl`, no Gurobi), LLM gateway, and RSI knowledge store.
  - `orx ai4net status --project <id>` — inspect the 8-stage standard pipeline progress, latest bottleneck diagnosis card, pending RSI reviews, and artifacts under `outputs/`.
  - `orx ai4net tools` — inspect all 19 strict Pydantic JSON schemas (`extra="forbid"`).

## 2. Asynchronous Job Governance
- Long-running simulation & evolution tools (`run_ccl_baselines`, `analyze_ccl_bottleneck`, `run_exact_solver`, `run_ccl_multi_agent_search`, `run_cc_protocol_benchmark`, `run_cc_parameter_sweep`, `diagnose_ecmp_polarization`, `run_lb_strategy_benchmark`, `run_cross_layer_codesign`, `distill_and_gate_rsi_cards`) automatically enqueue into the native `local_jobs` manager when invoked via `orx ai4net run <tool> --project <id>`.
- **NEVER** use shell `&` backgrounding for simulation jobs. Poll with `orx ai4net job <job_id> --project <id>` or `orx ai4net jobs --project <id>`, and cancel cleanly with `orx ai4net cancel <job_id> --project <id>`.

## 3. Four Standard Research Workflows (8-Stage Pipeline)
- **WF-1: Collective Communication Verification & 5-Panel Bottleneck Localization (CCL)**:
  1. Build physical topology/faults (`build_topology_scenario`) and anchor LP lower bound $T_{\text{LB}}$ + shadow-price bottlenecks (`compute_ccl_bounds`).
  2. Establish baseline upper bound $T_{\text{UB}}$ (`run_ccl_baselines`) or solve small instances ($n \le 8$) via open-source solvers (`run_exact_solver`).
  3. Run `analyze_ccl_bottleneck` with full high-order topology/CC/LB parameters (and optional custom DSL v2 JSON / MSCCL XML / Schedule CSV upload) to decompose $T_{\text{ns3}} = T_{\text{LB}} + \Delta T_{\text{algo}} + \Delta T_{\text{lb}} + \Delta T_{\text{cc}} + \Delta T_{\text{pfc}}$, highlight critical-path stragglers, and generate 5-panel figures + actionable root-cause prescriptions.
  4. Synthesize improved 2D-DAG schedules via `run_ccl_multi_agent_search` or verify custom schedules via `verify_and_replay_ccl_plan`.
- **WF-2: RDMA Congestion Control Theory & Zero-PFC Tuning (CC)**:
  1. Compute analytical BDP, Incast Zero-PFC critical fan-in $M^*$, DCQCN fluid equilibrium/stability, and Pareto envelope (`compute_cc_theory_bounds`).
  2. Benchmark up to 11 CC protocols (`dcqcn`, `hpcc`, `timely`, `dctcp`, `hpcc_pint`, `swift`, `poseidon`, `bolt`, `aeolus`, `bfc`, `custom_cc`) via `run_cc_protocol_benchmark` with 5-dim telemetry.
  3. Explore ECN (`KMIN_KMAX`), `U_TARGET`, `EWMA_GAIN`, or `BUFFER_SIZE` Pareto frontiers via `run_cc_parameter_sweep`.
- **WF-3: Asymmetric / Fault-Tolerant Load Balancing & Adaptive Routing (LB)**:
  1. Compute Balls-into-Bins collision bounds, asymmetric ECMP collapse vs optimal WCMP weights, Flowlet critical gap $\delta^*$, and Packet Spraying OOO/ROB bounds (`compute_lb_theory_bounds`).
  2. Diagnose multi-seed ECMP polarization & Multi-QP splitting (`diagnose_ecmp_polarization`) and benchmark all 7 switch-side LB strategies (`ecmp`, `wcmp`, `flowlet`, `drill`, `packet_spray`, `po2c`, `reps`) via `run_lb_strategy_benchmark`.
- **WF-4: CCL x CC x LB Cross-Layer Co-Design**:
  1. Run `run_cross_layer_codesign` to execute structured L0→L4 3-layer ablation quantifying single-layer ceilings vs full-stack synergy.

## 4. Human-in-the-Loop RSI Knowledge Card Approval Gate
- `distill_and_gate_rsi_cards` proposes scale-invariant cards and stress-tests them with Skeptic + Gatekeeper, staging new cards strictly as `candidate`.
- **NEVER** attempt to auto-approve or directly edit `outputs/rsi_store/library.json` to promote cards to `active`. Always direct the researcher to inspect Gatekeeper gains & Skeptic counterexamples via `orx ai4net reviews` and complete human review sign-off with the SHA-256 lock.

## 5. Canonical Output Hygiene
- Save all derived figures, reports, tables, and delivery bundles strictly inside the active project's `outputs/` directory (`outputs/figures/`, `outputs/report/`, `outputs/delivery/`), and reference them using project-relative `outputs/...` paths.
- Use `generate_ai4net_figures` for 300 DPI PNG + vector SVG charts and `export_research_bundle` for SHA-256 traceable ZIP archives.
