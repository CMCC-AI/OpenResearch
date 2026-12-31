import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BarChart3,
  BookOpen,
  Cpu,
  GitBranch,
  Layers,
  Package,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Workflow,
  Zap,
} from "lucide-react";

export type Ai4NetDrawerTab = "experiment" | "reviews" | "artifacts" | "env";

export interface Ai4NetCapabilityChip {
  id: string;
  label: string;
  description: string;
  prompt: string;
  icon: LucideIcon;
}

export interface Ai4NetCapabilityCategory {
  id: string;
  label: string;
  chips: Ai4NetCapabilityChip[];
}

export const AI4NET_CATEGORIES: Ai4NetCapabilityCategory[] = [
  {
    id: "all",
    label: "全栈总览",
    chips: [
      {
        id: "env-check",
        label: "仿真引擎与知识库体检",
        description: "检查 SimAI/ns-3 双二进制、开源求解器（HiGHS/CP-SAT/Z3/MSCCL）与 RSI 知识库状态",
        prompt:
          "请先调用 `orx ai4net env` 和 `orx ai4net status` 检查当前 SimAI/ns-3 仿真侧车、开源求解器（HiGHS / CP-SAT / Z3 / MSCCL）及 RSI 知识库状态，并向我汇报可执行的研究实验清单。",
        icon: Cpu,
      },
      {
        id: "ccl-bottleneck-diag",
        label: "五联瓶颈可视化定位 (CCL×CC×LB)",
        description: "冻结拓扑/CC/LB 高阶参数契约，拆解耗时瀑布、LP vs 实测热力、临界路径甘特与自动根因处方",
        prompt:
          "请调用 `analyze_ccl_bottleneck`，在 8-GPU leaf_spine/degraded（100G）拓扑上对 262144B AllGather 执行全参数瓶颈可视化定位（支持指定 CC 协议与 LB 路由），输出五段耗时拆解、临界路径与优化处方。",
        icon: BarChart3,
      },
      {
        id: "cc-11proto",
        label: "11 种拥塞控制协议与理论界",
        description: "先算 BDP/Zero-PFC 理论界，再同台对比 DCQCN/HPCC/Swift/Poseidon/Bolt/BFC 等协议",
        prompt:
          "请先调用 `compute_cc_theory_bounds` 计算 8-GPU leaf_spine 100G 的 BDP 与 Incast Zero-PFC 临界 Fan-in，再调用 `run_cc_protocol_benchmark` 对比 DCQCN、HPCC、TIMELY、Swift、Poseidon、Bolt、BFC 的 5 维遥测并生成对比图。",
        icon: Activity,
      },
      {
        id: "lb-7strat",
        label: "7 种交换机负载均衡对比评测",
        description: "对比 ECMP / WCMP / Flowlet / DRILL / Packet-Spray / Po2C / REPS 与非对称坍塌理论",
        prompt:
          "请先调用 `compute_lb_theory_bounds` 计算 leaf_spine/degraded 的非对称 ECMP 坍塌与 WCMP 理论最优权重，再调用 `run_lb_strategy_benchmark` 同台对比全部 7 种交换机侧负载均衡算法（ECMP/WCMP/Flowlet/DRILL/Packet-Spray/Po2C/REPS）并出图。",
        icon: Scale,
      },
      {
        id: "codesign-wf4",
        label: "CCL×CC×LB 跨层联合协同优化",
        description: "执行 L0 基线 → L1 CCL → L2 CC → L3 LB → L4 三层协同消融，量化系统级收益",
        prompt:
          "请调用 `run_cross_layer_codesign` 在 8-GPU leaf_spine/degraded（256KB AllGather）上执行 CCL×CC×LB 三层跨层协同消融，并调用 `generate_ai4net_figures` 输出三层消融图。",
        icon: Layers,
      },
      {
        id: "paper-pack",
        label: "发表级图表与溯源交付包",
        description: "汇总当前实验产物生成 300 DPI PNG/SVG 图表并导出 SHA-256 科研交付 ZIP",
        prompt:
          "请基于当前项目 outputs/ 中已完成的仿真实验，调用 generate_ai4net_figures 生成 300 DPI PNG 与矢量 SVG 发表级图表，并调用 export_research_bundle 导出带 SHA-256 清单的可复现交付归档包。",
        icon: Package,
      },
    ],
  },
  {
    id: "ccl",
    label: "集合通信 (CCL)",
    chips: [
      {
        id: "ccl-bounds",
        label: "LP 理论下界与瓶颈定位",
        description: "精确计算通信理论下界 T_LB、影子价格与物理瓶颈边",
        prompt:
          "请构建 8 节点 asymmetric_cluster（100Gbps）拓扑并运行 compute_ccl_bounds，分析 AllGather 与 AllReduce 在 65536B~1MB 下的理论下界与瓶颈链路。",
        icon: BarChart3,
      },
      {
        id: "ccl-exact-solver",
        label: "开源精确求解器 (HiGHS/CP-SAT)",
        description: "使用免商业许可的 OR-Tools CP-SAT / HiGHS MILP / Z3 求解小规模最优调度",
        prompt:
          "请在 4 节点 asymmetric_cluster 上使用开源求解器（先试 cp_sat 与 highs_milp）求解 65536B AllGather 最优多阶段调度，并在 SimAI/ns-3 中执行真值回放验证其与理论下界的差距。",
        icon: Sparkles,
      },
      {
        id: "ccl-multi-agent",
        label: "RSICCL 多智能体 2D-DAG 合成",
        description: "Architect / Critic / Optimizer 多轮协同合成非均匀 DSL v2 调度并通过 ns-3 审计",
        prompt:
          "请先激活相关拓扑先验，对 8 节点 degraded_spine（262144B AllGather）执行 run_ccl_multi_agent_search 多智能体 DSL v2 调度合成，输出相对于最优基线的真实 SimAI/ns-3 加速比。",
        icon: Workflow,
      },
    ],
  },
  {
    id: "cc",
    label: "拥塞控制 (CC)",
    chips: [
      {
        id: "cc-incast",
        label: "Incast 5 协议 5 维遥测",
        description: "对比 DCQCN / HPCC / TIMELY / DCTCP / HPCC-PINT 在多打一拥塞下的队列与 PFC",
        prompt:
          "请在 8 节点 leaf_spine（100Gbps）上运行 run_cc_protocol_benchmark，工作负载选 incast（8x 256KB），对比全部 5 种 RDMA 拥塞控制协议的 FCT p99、PFC 暂停帧与队列峰值。",
        icon: Zap,
      },
      {
        id: "cc-moe",
        label: "MoE 偏斜流量拥塞分析",
        description: "模拟专家路由热点的非均匀 AllToAll 流量，对比显式拥塞控制与无损反压表现",
        prompt:
          "请先用 generate_network_workload 生成 moe_skewed 偏斜流量矩阵，再运行 run_cc_protocol_benchmark 对比 DCQCN、HPCC、HPCC-PINT 的长尾 FCT 差异与链路利用率。",
        icon: Layers,
      },
      {
        id: "cc-sweep",
        label: "ECN / U_TARGET 参数帕累托扫描",
        description: "扫描 DCQCN ECN 阈值或 HPCC U_TARGET，定位 p99 FCT 与 PFC 零停顿帕累托前沿",
        prompt:
          "请调用 run_cc_parameter_sweep 针对 DCQCN 的 ECN KMIN/KMAX 阈值（或 HPCC 的 U_TARGET）执行参数扫描，绘制 p99 FCT vs PFC 帕累托曲线并给出最优调参建议。",
        icon: SlidersHorizontal,
      },
    ],
  },
  {
    id: "lb",
    label: "负载均衡 (LB)",
    chips: [
      {
        id: "lb-polarization",
        label: "ECMP 哈希极化多核诊断",
        description: "多随机种子运行 ECMP 哈希并量化最差与最佳种子间的 makespan 抖动",
        prompt:
          "请在 8 节点 leaf_spine 拓扑的 alltoall 负载下运行 diagnose_ecmp_polarization（5 个 ECMP 种子），分析流冲突热点与长尾放大比例。",
        icon: GitBranch,
      },
      {
        id: "lb-degraded-multiqp",
        label: "降速链路上 Multi-QP 拆流增益",
        description: "评测 1/2/4/8 QP 拆流在非对称/降速 Clos 网络中缓解哈希碰撞的真实收益",
        prompt:
          "请在 8 节点 degraded_spine 拓扑上运行 diagnose_ecmp_polarization，对比 multi_qp=[1,2,4] 在 alltoall 与 ccl_plus_background 负载下的 FCT p99 与队列深度变化。",
        icon: Scale,
      },
    ],
  },
  {
    id: "rsi",
    label: "RSI 知识进化",
    chips: [
      {
        id: "rsi-distill",
        label: "原理蒸馏与 Gatekeeper 门禁",
        description: "从仿真证据提炼规模不变原理卡片，经 Skeptic 反例检验后暂存为 candidate 等待人工签审",
        prompt:
          "请基于当前项目已完成的 SimAI 仿真产物调用 distill_and_gate_rsi_cards，生成候选 RSI 知识卡并经 Skeptic + Gatekeeper 验证，完成后提醒我在「知识卡审核」抽屉中使用 SHA-256 锁复核晋升。",
        icon: ShieldCheck,
      },
      {
        id: "rsi-inspect",
        label: "审阅当前 RSI 知识库卡片",
        description: "列举已激活与待审核知识卡，核对每条先验的实验加速证据与适用边界",
        prompt:
          "请调用 `orx ai4net reviews` 汇总当前项目 RSI 知识库中所有 active 与 candidate 知识卡的核心原理、适用拓扑和验证证据。",
        icon: BookOpen,
      },
    ],
  },
];

export interface Ai4NetStandardWorkflowStep {
  stageId: string;
  stepNo: number;
  title: string;
  subtitle: string;
  tool?: string;
  longRunning?: boolean;
  args?: Record<string, unknown>;
  reviewTab?: boolean;
}

export interface Ai4NetStandardWorkflow {
  id: "wf1-ccl" | "wf2-cc" | "wf3-lb" | "wf4-codesign";
  badge: string;
  title: string;
  summary: string;
  steps: Ai4NetStandardWorkflowStep[];
}

export const AI4NET_STANDARD_WORKFLOWS: Ai4NetStandardWorkflow[] = [
  {
    id: "wf1-ccl",
    badge: "WF-1 旗舰",
    title: "集合通信验证与五联瓶颈定位",
    summary: "高阶拓扑/CC/LB 契约冻结 → LP 下界 → 基线仿真 → 五联瓶颈定位 → 求解/合成 → 审签交付",
    steps: [
      { stageId: "contract", stepNo: 1, title: "构建物理拓扑与故障契约", subtitle: "导出拓扑与故障注入配置", tool: "build_topology_scenario", longRunning: false, args: { kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100 } },
      { stageId: "theory", stepNo: 2, title: "标定 LP 理论下界 T_LB", subtitle: "解析割集 + HiGHS 连续流对偶影子价格", tool: "compute_ccl_bounds", longRunning: false, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144 } },
      { stageId: "simulation", stepNo: 3, title: "SimAI/ns-3 基线池真值回放", subtitle: "确立固定规则基线 T_UB 与加速空间", tool: "run_ccl_baselines", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144, evaluation: "native", cc_protocol: "dcqcn" } },
      { stageId: "bottleneck", stepNo: 4, title: "五联瓶颈可视化定位", subtitle: "耗时瀑布 · LP vs 实测热力 · 临界路径甘特 · 自动根因处方", tool: "analyze_ccl_bottleneck", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144, cc_protocol: "dcqcn", lb_mode: "ecmp", generate_figures_now: true } },
      { stageId: "optimize", stepNo: 5, title: "开源精确求解 (CP-SAT) / 合成", subtitle: "免 Gurobi 精确求解与 SimAI 回放验证", tool: "run_exact_solver", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 4, bw_gbps: 100, input_bytes: 65536, backend: "cp_sat", budget_s: 15, replay_native: true } },
      { stageId: "review", stepNo: 7, title: "RSI 知识卡人工 SHA-256 审核", subtitle: "审阅实验证据并决定策略卡晋升或回滚", reviewTab: true },
      { stageId: "delivery", stepNo: 8, title: "发表级出图与 SHA-256 交付包", subtitle: "300 DPI PNG + 矢量 SVG + MANIFEST ZIP", tool: "export_research_bundle", longRunning: false, args: {} },
    ],
  },
  {
    id: "wf2-cc",
    badge: "WF-2 拥塞",
    title: "RDMA 拥塞控制理论与零 PFC 调优",
    summary: "BDP/Zero-PFC 理论临界标定 → 11 协议同台 5 维遥测 → ECN 帕累托扫描 → 发表级出图",
    steps: [
      { stageId: "contract", stepNo: 1, title: "生成传输层压力流量矩阵", subtitle: "Incast / MoE 偏斜 / 重尾混跑流量", tool: "generate_traffic_workload", longRunning: false, args: { pattern: "incast", n: 8, message_bytes: 262144, bw_gbps: 100 } },
      { stageId: "theory", stepNo: 2, title: "计算 BDP / Zero-PFC / 流体理论界", subtitle: "预测临界 Fan-in M* 与 DCQCN 稳态稳定性", tool: "compute_cc_theory_bounds", longRunning: false, args: { topology_kind: "leaf_spine", scenario_name: "base", n: 8, bw_gbps: 100, message_bytes: 262144 } },
      { stageId: "simulation", stepNo: 3, title: "多协议同台基准 (11 种 CC)", subtitle: "DCQCN/HPCC/TIMELY/DCTCP/PINT + Swift/Poseidon/Bolt/Aeolus/BFC", tool: "run_cc_protocol_benchmark", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "base", n: 8, bw_gbps: 100, workload_pattern: "incast", protocols: ["dcqcn", "hpcc", "timely", "swift", "poseidon", "bolt", "bfc"], message_bytes: 262144 } },
      { stageId: "optimize", stepNo: 5, title: "ECN / U_TARGET 帕累托前沿扫描", subtitle: "搜索吞吐–p99 尾延迟–零 PFC 非支配前沿", tool: "run_cc_parameter_sweep", longRunning: true, args: { protocol: "dcqcn", param_name: "KMIN_KMAX", topology_kind: "leaf_spine", scenario_name: "base", n: 8, bw_gbps: 100, workload_pattern: "incast", message_bytes: 262144 } },
      { stageId: "delivery", stepNo: 8, title: "生成理论叠合与帕累托发表级图表", subtitle: "导出 300 DPI PNG + 矢量 SVG", tool: "generate_ai4net_figures", longRunning: false, args: {} },
    ],
  },
  {
    id: "wf3-lb",
    badge: "WF-3 均衡",
    title: "异构/故障集群负载均衡与路由评测",
    summary: "Balls-into-Bins 与 WCMP 最优权重理论 → ECMP 极化诊断 → 7 种交换机 LB 对比 → 交付",
    steps: [
      { stageId: "contract", stepNo: 1, title: "构建非对称降速/故障拓扑", subtitle: "模拟上联降速 25G 或链路中断场景", tool: "build_topology_scenario", longRunning: false, args: { kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100 } },
      { stageId: "theory", stepNo: 2, title: "计算 ECMP 坍塌与 WCMP/ROB 理论界", subtitle: "Balls-into-Bins 膨胀 · WCMP 最优权 · Flowlet δ* · OOO 包数", tool: "compute_lb_theory_bounds", longRunning: false, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, message_bytes: 262144 } },
      { stageId: "simulation", stepNo: 3, title: "ECMP 多 Seed 极化与 Multi-QP 诊断", subtitle: "量化哈希碰撞抖动与端点拆流收益", tool: "diagnose_ecmp_polarization", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, workload_pattern: "alltoall", ecmp_seeds: [1, 7, 19, 42], qps_per_flow_list: [1, 2, 4], message_bytes: 131072, run_native: true } },
      { stageId: "optimize", stepNo: 5, title: "7 种交换机侧 LB 算法同台评测", subtitle: "ECMP / WCMP / Flowlet / DRILL / Packet-Spray / Po2C / REPS", tool: "run_lb_strategy_benchmark", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, workload_pattern: "alltoall", strategies: ["ecmp", "wcmp", "flowlet", "drill", "packet_spray", "po2c", "reps"], cc_protocol: "dcqcn", message_bytes: 131072 } },
      { stageId: "delivery", stepNo: 8, title: "导出 LB 对比图表与复现包", subtitle: "300 DPI PNG + SVG + SHA-256 ZIP", tool: "generate_ai4net_figures", longRunning: false, args: {} },
    ],
  },
  {
    id: "wf4-codesign",
    badge: "WF-4 跨层",
    title: "CCL × CC × LB 三层联合协同优化",
    summary: "定位单层优化天花板 → 执行 L0→L4 三层消融实验 → 验证全栈协同增益 → 审签交付",
    steps: [
      { stageId: "theory", stepNo: 2, title: "标定端到端物理割集理论下界", subtitle: "确立全栈系统不可逾越的物理天花板 T_LB", tool: "compute_ccl_bounds", longRunning: false, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144 } },
      { stageId: "bottleneck", stepNo: 4, title: "基线全栈瓶颈分解定位", subtitle: "量化算法/路由/拥塞/PFC 四层耦合损失占比", tool: "analyze_ccl_bottleneck", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144, cc_protocol: "dcqcn", lb_mode: "ecmp", generate_figures_now: true } },
      { stageId: "optimize", stepNo: 5, title: "CCL × CC × LB 三层消融协同", subtitle: "L0 基线 vs L1 CCL vs L2 CC vs L3 LB vs L4 全栈协同", tool: "run_cross_layer_codesign", longRunning: true, args: { topology_kind: "leaf_spine", scenario_name: "degraded", n: 8, bw_gbps: 100, op: "allgather", input_bytes: 262144, baseline_cc: "dcqcn", candidate_ccs: ["hpcc", "swift", "bolt"], baseline_lb: "ecmp", candidate_lbs: ["wcmp", "po2c", "reps"] } },
      { stageId: "delivery", stepNo: 8, title: "生成三层消融图与 SHA-256 交付包", subtitle: "导出论文级图表与可复现归档", tool: "generate_ai4net_figures", longRunning: false, args: {} },
    ],
  },
];

export const AI4NET_QUICK_EXPERIMENTS = [
  {
    id: "quick-ccl-bottleneck",
    layer: "WF-1",
    title: "1. CCL 五联瓶颈可视化定位",
    subtitle: "耗时瀑布 · LP vs 实测热力 · 临界路径甘特 · 根因处方",
    tool: "analyze_ccl_bottleneck",
    longRunning: true,
    args: {
      topology_kind: "leaf_spine",
      scenario_name: "degraded",
      n: 8,
      bw_gbps: 100,
      op: "allgather",
      input_bytes: 262144,
      cc_protocol: "dcqcn",
      lb_mode: "ecmp",
      generate_figures_now: true,
    },
  },
  {
    id: "quick-cc-theory-bench",
    layer: "WF-2",
    title: "2. 11 种 RDMA 拥塞控制对比",
    subtitle: "DCQCN/HPCC/TIMELY + Swift/Poseidon/Bolt/Aeolus/BFC",
    tool: "run_cc_protocol_benchmark",
    longRunning: true,
    args: {
      topology_kind: "leaf_spine",
      scenario_name: "base",
      n: 8,
      bw_gbps: 100,
      workload_pattern: "incast",
      protocols: ["dcqcn", "hpcc", "timely", "swift", "poseidon", "bolt", "bfc"],
      message_bytes: 262144,
    },
  },
  {
    id: "quick-lb-7strat",
    layer: "WF-3",
    title: "3. 7 种交换机负载均衡算法评测",
    subtitle: "ECMP / WCMP / Flowlet / DRILL / Packet-Spray / Po2C / REPS",
    tool: "run_lb_strategy_benchmark",
    longRunning: true,
    args: {
      topology_kind: "leaf_spine",
      scenario_name: "degraded",
      n: 8,
      bw_gbps: 100,
      workload_pattern: "alltoall",
      strategies: ["ecmp", "wcmp", "flowlet", "drill", "packet_spray", "po2c", "reps"],
      cc_protocol: "dcqcn",
      message_bytes: 131072,
    },
  },
  {
    id: "quick-codesign",
    layer: "WF-4",
    title: "4. CCL × CC × LB 三层跨层协同",
    subtitle: "L0 基线 → L1/L2/L3 单层 → L4 全栈联合消融",
    tool: "run_cross_layer_codesign",
    longRunning: true,
    args: {
      topology_kind: "leaf_spine",
      scenario_name: "degraded",
      n: 8,
      bw_gbps: 100,
      op: "allgather",
      input_bytes: 262144,
      baseline_cc: "dcqcn",
      candidate_ccs: ["hpcc", "swift", "bolt"],
      baseline_lb: "ecmp",
      candidate_lbs: ["wcmp", "po2c", "reps"],
    },
  },
  {
    id: "quick-cc-theory",
    layer: "THY",
    title: "5. 拥塞控制与负载均衡解析理论界",
    subtitle: "BDP / Zero-PFC M* / DCQCN 流体稳态",
    tool: "compute_cc_theory_bounds",
    longRunning: false,
    args: {
      topology_kind: "leaf_spine",
      scenario_name: "base",
      n: 8,
      bw_gbps: 100,
      message_bytes: 262144,
    },
  },
  {
    id: "quick-figures",
    layer: "FIG",
    title: "6. 生成全套发表级图表 (300 DPI + SVG)",
    subtitle: "自动汇总最新瓶颈/CC/LB/跨层/理论实验绘图",
    tool: "generate_ai4net_figures",
    longRunning: false,
    args: {},
  },
] as const;
