import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  FileText,
  History,
  Image as ImageIcon,
  Layers,
  Package,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Table2,
  Upload,
  Workflow,
  X,
  XCircle,
} from "lucide-react";
import {
  ai4NetArtifactFileUrl,
  listAi4NetReviews,
  mutateAi4NetCard,
  previewAi4NetArtifact,
  rollbackAi4NetKb,
  type Ai4NetArtifactItem,
  type Ai4NetEnvironment,
  type Ai4NetJobRecord,
  type Ai4NetRsiCard,
  type Ai4NetWorkspace,
} from "../api/ai4net";
import { Md } from "../components/Md";
import { Button, Spinner, showAlert } from "../components/ui";
import { workspaceKey } from "../queries/client";
import {
  AI4NET_QUICK_EXPERIMENTS,
  AI4NET_STANDARD_WORKFLOWS,
  type Ai4NetDrawerTab,
  type Ai4NetStandardWorkflow,
} from "./ai4netCatalog";

interface Ai4NetDrawerProps {
  tab: Ai4NetDrawerTab;
  onChangeTab: (tab: Ai4NetDrawerTab) => void;
  onClose: () => void;
  projectId: string;
  workspace?: Ai4NetWorkspace;
  env?: Ai4NetEnvironment;
  jobs: Ai4NetJobRecord[];
  selectedArtifact: Ai4NetArtifactItem | null;
  onSelectArtifact: (artifact: Ai4NetArtifactItem | null) => void;
  onRunQuickExperiment: (tool: string, args: Record<string, unknown>, longRunning: boolean) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  runningToolName: string | null;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusPillClass(status: string): string {
  switch (status) {
    case "completed":
    case "active":
      return "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
    case "running":
    case "queued":
      return "bg-sky-500/15 text-sky-400 border-sky-500/30";
    case "candidate":
      return "bg-amber-500/15 text-amber-400 border-amber-500/30";
    case "failed":
    case "cancelled":
    case "interrupted":
      return "bg-rose-500/15 text-rose-400 border-rose-500/30";
    default:
      return "bg-surface text-subtext border-border-variant";
  }
}

export function Ai4NetDrawer({
  tab,
  onChangeTab,
  onClose,
  projectId,
  workspace,
  env,
  jobs,
  selectedArtifact,
  onSelectArtifact,
  onRunQuickExperiment,
  onCancelJob,
  runningToolName,
}: Ai4NetDrawerProps) {
  const qc = useQueryClient();
  const [reviewFilter, setReviewFilter] = useState<"all" | "candidate" | "active" | "archived">("all");
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [previewOffset, setPreviewOffset] = useState(0);
  const [artifactCategoryFilter, setArtifactCategoryFilter] = useState<string>("all");

  // Standard workflow selector & high-order parameters (strictly aligned with tool_catalog.py)
  const [activeWorkflowId, setActiveWorkflowId] = useState<Ai4NetStandardWorkflow["id"]>("wf1-ccl");
  const [topoKind, setTopoKind] = useState<string>("leaf_spine");
  const [scenarioName, setScenarioName] = useState<string>("degraded");
  const [numGpus, setNumGpus] = useState<number>(8);
  const [linkGbps, setLinkGbps] = useState<number>(100);
  const [collectiveOp, setCollectiveOp] = useState<"allgather" | "allreduce">("allgather");
  const [workload, setWorkload] = useState<string>("incast");
  const [inputBytes, setInputBytes] = useState<number>(262144);
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  // High-order CC & LB parameters
  const [ccProtocol, setCcProtocol] = useState<string>("dcqcn");
  const [lbMode, setLbMode] = useState<string>("ecmp");
  const [bufferSizeMb, setBufferSizeMb] = useState<number>(16);
  const [enablePfc, setEnablePfc] = useState<boolean>(true);
  const [kminKb, setKminKb] = useState<string>("");
  const [kmaxKb, setKmaxKb] = useState<string>("");
  const [uTarget, setUTarget] = useState<string>("0.95");
  const [ecmpSeed, setEcmpSeed] = useState<number>(1);
  const [flowletGapUs, setFlowletGapUs] = useState<number>(25);
  const [qpsPerFlow, setQpsPerFlow] = useState<number>(1);
  // Custom algorithm uploader (DSL v2 JSON / MSCCL XML / Schedule CSV)
  const [algoSource, setAlgoSource] = useState<"baseline" | "exact_solver" | "custom">("baseline");
  const [customAlgoText, setCustomAlgoText] = useState<string>("");
  const [customAlgoFilename, setCustomAlgoFilename] = useState<string>("");

  const activeWorkflow = useMemo(
    () => AI4NET_STANDARD_WORKFLOWS.find((w) => w.id === activeWorkflowId) ?? AI4NET_STANDARD_WORKFLOWS[0],
    [activeWorkflowId],
  );

  const stageMap = useMemo(() => {
    const m: Record<string, { completed: boolean; artifactCount: number; label: string }> = {};
    for (const s of workspace?.stages ?? []) {
      m[s.id] = { completed: Boolean(s.completed), artifactCount: s.artifactCount, label: s.label };
    }
    return m;
  }, [workspace?.stages]);

  const buildMergedArgs = (tool: string, baseArgs: Record<string, unknown>): Record<string, unknown> => {
    const merged: Record<string, unknown> = { ...baseArgs };
    if ("topology_kind" in merged) merged.topology_kind = topoKind;
    if ("kind" in merged && tool === "build_topology_scenario") merged.kind = topoKind;
    if ("scenario_name" in merged) merged.scenario_name = scenarioName;
    if ("n" in merged && tool !== "run_exact_solver") merged.n = numGpus;
    if ("bw_gbps" in merged) merged.bw_gbps = linkGbps;
    if ("op" in merged) merged.op = collectiveOp;
    if ("workload_pattern" in merged) merged.workload_pattern = workload;
    if ("pattern" in merged && tool === "generate_traffic_workload") merged.pattern = workload;
    if ("input_bytes" in merged && tool !== "run_exact_solver") merged.input_bytes = inputBytes;
    if ("message_bytes" in merged) merged.message_bytes = inputBytes;
    if ("cc_protocol" in merged) merged.cc_protocol = ccProtocol;
    if ("lb_mode" in merged) merged.lb_mode = lbMode;
    if ("flowlet_gap_us" in merged) merged.flowlet_gap_us = flowletGapUs;
    if ("ecmp_seed" in merged) merged.ecmp_seed = ecmpSeed;
    if ("qps_per_flow" in merged) merged.qps_per_flow = qpsPerFlow;
    if (tool === "analyze_ccl_bottleneck") {
      merged.algorithm_source = algoSource;
      merged.buffer_size_mb = bufferSizeMb;
      merged.enable_pfc = enablePfc;
      if (kminKb.trim()) merged.kmin_kb = Number(kminKb);
      if (kmaxKb.trim()) merged.kmax_kb = Number(kmaxKb);
      if (uTarget.trim()) merged.u_target = Number(uTarget);
      merged.ecmp_seed = ecmpSeed;
      merged.flowlet_gap_us = flowletGapUs;
      if (algoSource === "custom" && customAlgoText.trim()) {
        merged.custom_algorithm_text = customAlgoText;
      }
    }
    return merged;
  };

  const reviewsQuery = useQuery({
    queryKey: workspaceKey("ai4netReviews", projectId),
    queryFn: ({ signal }) => listAi4NetReviews(projectId, signal),
    enabled: Boolean(projectId) && tab === "reviews",
    staleTime: 5_000,
  });

  const previewQuery = useQuery({
    queryKey: workspaceKey(
      "ai4netArtifactPreview",
      projectId,
      selectedArtifact?.path ?? "",
      String(previewOffset),
    ),
    queryFn: ({ signal }) =>
      previewAi4NetArtifact(projectId, selectedArtifact!.path, previewOffset, 50, signal),
    enabled: Boolean(projectId && selectedArtifact && tab === "artifacts"),
    staleTime: 5_000,
  });

  const mutateCardMutation = useMutation({
    mutationFn: (vars: {
      cardId: string;
      targetStatus: "active" | "candidate" | "archived";
      sha256: string;
      note?: string;
    }) => mutateAi4NetCard(projectId, vars),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: workspaceKey("ai4netReviews", projectId) });
      void qc.invalidateQueries({ queryKey: workspaceKey("ai4netWorkspace", projectId) });
      const label =
        vars.targetStatus === "active"
          ? "已批准晋升为 active"
          : vars.targetStatus === "archived"
            ? "已归档"
            : "已退回 candidate";
      showAlert(`知识卡 ${vars.cardId} ${label}（SHA-256 锁校验通过）`, "success");
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      showAlert(`审核提交失败：${msg}`, "error");
      void qc.invalidateQueries({ queryKey: workspaceKey("ai4netReviews", projectId) });
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (vars: { snapshot: string; sha256: string }) => rollbackAi4NetKb(projectId, vars),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: workspaceKey("ai4netReviews", projectId) });
      void qc.invalidateQueries({ queryKey: workspaceKey("ai4netWorkspace", projectId) });
      showAlert(`RSI 知识库已回滚至快照 ${vars.snapshot}`, "success");
    },
    onError: (err) => {
      showAlert(`知识库回滚失败：${err instanceof Error ? err.message : String(err)}`, "error");
    },
  });

  const filteredCards = useMemo(() => {
    const cards = reviewsQuery.data?.cards ?? [];
    if (reviewFilter === "all") return cards;
    return cards.filter((c) => c.status === reviewFilter);
  }, [reviewsQuery.data?.cards, reviewFilter]);

  const artifactCategories = useMemo(() => {
    const set = new Set<string>();
    for (const item of workspace?.artifacts ?? []) {
      set.add(item.category || "other");
    }
    return ["all", ...Array.from(set).sort()];
  }, [workspace?.artifacts]);

  const filteredArtifacts = useMemo(() => {
    const list = workspace?.artifacts ?? [];
    if (artifactCategoryFilter === "all") return list;
    return list.filter((a) => (a.category || "other") === artifactCategoryFilter);
  }, [workspace?.artifacts, artifactCategoryFilter]);

  const renderCardTitle = (card: Ai4NetRsiCard) =>
    card.title || card.name || card.id;

  return (
    <aside className="flex h-full w-full flex-col border-s border-border-variant bg-background lg:w-[460px] xl:w-[520px] shrink-0">
      {/* Drawer Header Tabs */}
      <div className="flex items-center justify-between gap-2 border-b border-border-variant px-3 py-2.5">
        <div className="flex items-center gap-1 overflow-x-auto">
          {(
            [
              { id: "experiment", label: "实验配置", Icon: Activity },
              { id: "reviews", label: "知识卡审核", Icon: ShieldCheck },
              { id: "artifacts", label: "遥测与产物", Icon: Package },
              { id: "env", label: "仿真引擎", Icon: Cpu },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onChangeTab(id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-primary-subtle text-primary"
                    : "text-subtext hover:bg-surface hover:text-text"
                }`}
              >
                <Icon size={13} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭侧栏"
          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-text"
        >
          <X size={15} />
        </button>
      </div>

      {/* Drawer Body */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4">
        {/* TAB 1: STANDARD WORKFLOWS + HIGH-ORDER EXPERIMENT CONFIG + ASYNC JOBS */}
        {tab === "experiment" && (
          <>
            {/* Standard 4-Workflow Switcher + Guided Pipeline */}
            <section className="rounded-xl border border-primary/25 bg-primary-subtle/20 p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Workflow size={14} className="text-primary" />
                  <h3 className="m-0 text-xs font-semibold text-text">标准科研工作流（对标 8 阶段范式）</h3>
                </div>
                <span className="font-mono text-xs text-primary">{activeWorkflow.badge}</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {AI4NET_STANDARD_WORKFLOWS.map((wf) => {
                  const sel = wf.id === activeWorkflow.id;
                  return (
                    <button
                      key={wf.id}
                      type="button"
                      onClick={() => setActiveWorkflowId(wf.id)}
                      className={`cursor-pointer rounded-lg border px-2 py-1.5 text-left transition-colors ${
                        sel
                          ? "border-primary bg-primary text-background font-semibold"
                          : "border-border-variant bg-background/80 text-text hover:border-border-strong"
                      }`}
                    >
                      <div className="text-xs opacity-80">{wf.badge}</div>
                      <div className="truncate text-xs">{wf.title}</div>
                    </button>
                  );
                })}
              </div>
              <p className="m-0 text-xs text-subtext">{activeWorkflow.summary}</p>
              <div className="space-y-1.5">
                {activeWorkflow.steps.map((step) => {
                  const stInfo = stageMap[step.stageId];
                  const done = Boolean(stInfo?.completed);
                  const busy = Boolean(step.tool && runningToolName === step.tool);
                  return (
                    <div
                      key={`${activeWorkflow.id}-${step.stageId}-${step.stepNo}`}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-background/90 px-2.5 py-2"
                    >
                      <div className="flex min-w-0 items-start gap-2">
                        {done ? (
                          <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-400" />
                        ) : (
                          <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border-strong font-mono text-xs text-subtext">
                            {step.stepNo}
                          </span>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-text">{step.title}</div>
                          <div className="truncate text-xs text-subtext">{step.subtitle}</div>
                        </div>
                      </div>
                      {step.reviewTab ? (
                        <Button
                          variant="default"
                          onClick={() => onChangeTab("reviews")}
                          className="shrink-0 !h-6 !px-2 !text-xs"
                        >
                          <ShieldCheck size={11} />
                          <span>去审核</span>
                        </Button>
                      ) : step.tool ? (
                        <Button
                          variant={step.stageId === "bottleneck" ? "primary" : "default"}
                          disabled={!projectId || busy}
                          onClick={() =>
                            void onRunQuickExperiment(
                              step.tool!,
                              buildMergedArgs(step.tool!, step.args ?? {}),
                              Boolean(step.longRunning),
                            )
                          }
                          className="shrink-0 !h-6 !px-2 !text-xs"
                        >
                          {busy ? <Spinner /> : <Play size={11} />}
                          <span>运行</span>
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Inline Automated Root-Cause Diagnosis Card (when latestDiagnosis exists) */}
            {workspace?.latestDiagnosis?.headline && (
              <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="m-0 text-xs font-semibold text-text">
                    最新 CCL 瓶颈归因诊断卡 · {workspace.latestDiagnosis.algorithm?.label ?? "target"}
                  </h3>
                  <button
                    type="button"
                    onClick={() => onChangeTab("artifacts")}
                    className="cursor-pointer text-xs text-primary hover:underline"
                  >
                    查看五联图表 →
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-center text-xs">
                  <div className="rounded-lg border border-border-variant bg-background/80 p-1.5">
                    <div className="text-xs text-subtext">实测 T_ns3</div>
                    <div className="font-mono font-semibold text-text">
                      {workspace.latestDiagnosis.headline.measured_us ?? "-"} us
                    </div>
                  </div>
                  <div className="rounded-lg border border-border-variant bg-background/80 p-1.5">
                    <div className="text-xs text-subtext">物理下界 T_LB</div>
                    <div className="font-mono font-semibold text-sky-400">
                      {workspace.latestDiagnosis.headline.t_lb_us ?? "-"} us
                    </div>
                  </div>
                  <div className="rounded-lg border border-border-variant bg-background/80 p-1.5">
                    <div className="text-xs text-subtext">Gap-to-LB</div>
                    <div className="font-mono font-semibold text-amber-400">
                      {workspace.latestDiagnosis.headline.gap_to_lb ?? "-"}x
                    </div>
                  </div>
                </div>
                {workspace.latestDiagnosis.waterfall && workspace.latestDiagnosis.waterfall.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-background">
                      {workspace.latestDiagnosis.waterfall.map((seg, i) => {
                        const cols = ["bg-sky-500", "bg-amber-500", "bg-violet-500", "bg-pink-500", "bg-rose-500"];
                        return (
                          <div
                            key={seg.id}
                            className={cols[i % cols.length]}
                            style={{ width: `${Math.max(0, seg.pct)}%` }}
                            title={`${seg.label}: ${seg.us} us (${seg.pct}%)`}
                          />
                        );
                      })}
                    </div>
                    <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-xs text-subtext">
                      {workspace.latestDiagnosis.waterfall.map((seg) => (
                        <span key={seg.id}>
                          {seg.label.split(" ")[0]} {seg.pct}%
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {workspace.latestDiagnosis.rootCauseCard?.primary_description && (
                  <p className="m-0 text-xs text-text">
                    <strong className="text-amber-400">首要瓶颈：</strong>
                    {workspace.latestDiagnosis.rootCauseCard.primary_description}（占比{" "}
                    {workspace.latestDiagnosis.rootCauseCard.primary_share_pct}%）
                  </p>
                )}
                {workspace.latestDiagnosis.rootCauseCard?.prescriptions?.length ? (
                  <div className="space-y-1.5">
                    {workspace.latestDiagnosis.rootCauseCard.prescriptions.slice(0, 2).map((rx, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-background/80 px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-text">{rx.title}</div>
                          <div className="truncate text-xs text-subtext">{rx.reason}</div>
                        </div>
                        <Button
                          variant="default"
                          disabled={!projectId || runningToolName === rx.recommended_tool}
                          onClick={() =>
                            void onRunQuickExperiment(rx.recommended_tool, rx.recommended_args, true)
                          }
                          className="shrink-0 !h-6 !px-2 !text-xs"
                        >
                          执行处方
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            )}

            {/* Interactive Basic + Collapsible High-Order Parameter Configurator */}
            <section className="rounded-xl border border-border-variant bg-surface/60 p-3 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="m-0 text-xs font-semibold text-text">实验拓扑与高阶参数配置台</h3>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border-variant bg-background px-2 py-0.5 text-xs text-primary hover:border-primary/50"
                >
                  <SlidersHorizontal size={11} />
                  <span>{showAdvanced ? "收起高阶参数" : "展开 CC/LB/自定义算法"}</span>
                  {showAdvanced ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-subtext">物理拓扑家族</span>
                  <select
                    value={topoKind}
                    onChange={(e) => setTopoKind(e.target.value)}
                    className="rounded-lg border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                  >
                    <option value="leaf_spine">leaf_spine (Clos)</option>
                    <option value="fat_tree">fat_tree (Fat-Tree)</option>
                    <option value="dual_rail">dual_rail (双轨)</option>
                    <option value="rail_optimized">rail_optimized (Rail)</option>
                    <option value="fullmesh">fullmesh (全互连)</option>
                    <option value="fullmesh_routers">fullmesh_routers (路由全互连)</option>
                    <option value="torus_routers">torus_routers (2D Torus)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-subtext">故障与非对称场景</span>
                  <select
                    value={scenarioName}
                    onChange={(e) => setScenarioName(e.target.value)}
                    className="rounded-lg border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                  >
                    <option value="base">base (基准对称)</option>
                    <option value="degraded">degraded (链路降速)</option>
                    <option value="failed">failed (链路中断)</option>
                    <option value="recovered">recovered (故障恢复)</option>
                    <option value="partitioned">partitioned (分区退化)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-subtext">规模 / 带宽 / 算子</span>
                  <div className="flex gap-1">
                    <select
                      value={numGpus}
                      onChange={(e) => setNumGpus(Number(e.target.value))}
                      className="w-1/3 rounded-lg border border-border-variant bg-background px-1.5 py-1.5 text-xs text-text"
                    >
                      <option value={4}>4G</option>
                      <option value={8}>8G</option>
                      <option value={16}>16G</option>
                    </select>
                    <select
                      value={linkGbps}
                      onChange={(e) => setLinkGbps(Number(e.target.value))}
                      className="w-1/3 rounded-lg border border-border-variant bg-background px-1.5 py-1.5 text-xs text-text"
                    >
                      <option value={25}>25G</option>
                      <option value={100}>100G</option>
                      <option value={200}>200G</option>
                      <option value={400}>400G</option>
                      <option value={800}>800G</option>
                    </select>
                    <select
                      value={collectiveOp}
                      onChange={(e) => setCollectiveOp(e.target.value as "allgather" | "allreduce")}
                      className="w-1/3 rounded-lg border border-border-variant bg-background px-1 py-1.5 text-xs text-text"
                    >
                      <option value="allgather">AG</option>
                      <option value="allreduce">AR</option>
                    </select>
                  </div>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-subtext">流量负载与消息尺寸</span>
                  <div className="flex gap-1.5">
                    <select
                      value={workload}
                      onChange={(e) => setWorkload(e.target.value)}
                      className="w-3/5 rounded-lg border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                    >
                      <option value="incast">incast</option>
                      <option value="alltoall">alltoall</option>
                      <option value="moe_skewed">moe_skewed</option>
                      <option value="permutation">permutation</option>
                      <option value="websearch_mix">websearch</option>
                      <option value="ccl_plus_background">ccl+bg</option>
                    </select>
                    <select
                      value={inputBytes}
                      onChange={(e) => setInputBytes(Number(e.target.value))}
                      className="w-2/5 rounded-lg border border-border-variant bg-background px-1.5 py-1.5 text-xs text-text"
                    >
                      <option value={65536}>64K</option>
                      <option value={131072}>128K</option>
                      <option value={262144}>256K</option>
                      <option value={524288}>512K</option>
                      <option value={1048576}>1M</option>
                    </select>
                  </div>
                </label>
              </div>

              {showAdvanced && (
                <div className="space-y-2.5 border-t border-border-variant pt-2.5 text-xs">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-subtext">底层拥塞控制 (11 种 CC)</span>
                      <select
                        value={ccProtocol}
                        onChange={(e) => setCcProtocol(e.target.value)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                      >
                        <option value="dcqcn">DCQCN (CC=1 原生)</option>
                        <option value="hpcc">HPCC (CC=3 INT)</option>
                        <option value="timely">TIMELY (CC=7 RTT)</option>
                        <option value="dctcp">DCTCP (CC=8 ECN)</option>
                        <option value="hpcc_pint">HPCC-PINT (CC=10)</option>
                        <option value="swift">Swift (CC=11 SIGCOMM'20)</option>
                        <option value="poseidon">Poseidon (CC=12 NSDI'23)</option>
                        <option value="bolt">Bolt (CC=13 EuroSys'23)</option>
                        <option value="aeolus">Aeolus (CC=14 SIGCOMM'20)</option>
                        <option value="bfc">BFC (CC=15 SIGCOMM'21)</option>
                        <option value="custom_cc">Custom RSI-CC (CC=99)</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-subtext">交换机负载均衡 (7 种 LB)</span>
                      <select
                        value={lbMode}
                        onChange={(e) => setLbMode(e.target.value)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                      >
                        <option value="ecmp">ECMP (5-Tuple 静态哈希)</option>
                        <option value="wcmp">WCMP (带宽加权分流)</option>
                        <option value="flowlet">Flowlet / LetFlow 切流</option>
                        <option value="drill">DRILL (SIGCOMM'17 Po2C)</option>
                        <option value="packet_spray">Packet Spraying (逐包喷洒)</option>
                        <option value="po2c">Po2C 拥塞感知路由</option>
                        <option value="reps">REPS (NSDI'25 熵回收)</option>
                      </select>
                    </label>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">缓存 Buffer (MB)</span>
                      <input
                        type="number"
                        min={1}
                        max={256}
                        value={bufferSizeMb}
                        onChange={(e) => setBufferSizeMb(Number(e.target.value) || 16)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">ECN Kmin (KB)</span>
                      <input
                        type="number"
                        placeholder="默认"
                        value={kminKb}
                        onChange={(e) => setKminKb(e.target.value)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">ECN Kmax (KB)</span>
                      <input
                        type="number"
                        placeholder="默认"
                        value={kmaxKb}
                        onChange={(e) => setKmaxKb(e.target.value)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">ECMP Seed</span>
                      <input
                        type="number"
                        value={ecmpSeed}
                        onChange={(e) => setEcmpSeed(Number(e.target.value) || 1)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">Flowlet δ (us)</span>
                      <input
                        type="number"
                        value={flowletGapUs}
                        onChange={(e) => setFlowletGapUs(Number(e.target.value) || 25)}
                        className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-xs text-subtext">Multi-QP / U_target</span>
                      <div className="flex gap-1">
                        <input
                          type="number"
                          min={1}
                          max={16}
                          value={qpsPerFlow}
                          onChange={(e) => setQpsPerFlow(Number(e.target.value) || 1)}
                          className="w-1/2 rounded-lg border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                        />
                        <input
                          type="text"
                          value={uTarget}
                          onChange={(e) => setUTarget(e.target.value)}
                          className="w-1/2 rounded-lg border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                        />
                      </div>
                    </label>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-text">
                      <input
                        type="checkbox"
                        checked={enablePfc}
                        onChange={(e) => setEnablePfc(e.target.checked)}
                      />
                      <span>启用无损反压 PFC</span>
                    </label>
                    <select
                      value={algoSource}
                      onChange={(e) => setAlgoSource(e.target.value as "baseline" | "exact_solver" | "custom")}
                      className="rounded-lg border border-border-variant bg-background px-2 py-1 text-xs text-text"
                    >
                      <option value="baseline">被测算法：内置最优基线</option>
                      <option value="exact_solver">被测算法：CP-SAT 精确解 (n≤8)</option>
                      <option value="custom">被测算法：上传自定义算法</option>
                    </select>
                  </div>

                  {algoSource === "custom" && (
                    <div className="rounded-lg border border-dashed border-primary/40 bg-background/80 p-2 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-text">
                          导入自定义算法（DSL v2 JSON / MSCCL XML / CSV 调度表）
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1 rounded bg-primary-subtle px-2 py-0.5 text-xs font-medium text-primary">
                          <Upload size={11} />
                          <span>{customAlgoFilename || "选择文件"}</span>
                          <input
                            type="file"
                            accept=".json,.xml,.csv,.tsv,.txt"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (!file) return;
                              setCustomAlgoFilename(file.name);
                              const reader = new FileReader();
                              reader.onload = () => setCustomAlgoText(String(reader.result ?? ""));
                              reader.readAsText(file);
                            }}
                          />
                        </label>
                      </div>
                      <textarea
                        rows={3}
                        value={customAlgoText}
                        onChange={(e) => setCustomAlgoText(e.target.value)}
                        placeholder='粘贴 DSL v2 JSON、MSCCL <algo> XML 或 CSV (stage,src,dst,bytes)...'
                        className="w-full rounded-md border border-border-variant bg-surface/50 p-1.5 font-mono text-xs text-text"
                      />
                    </div>
                  )}

                  <Button
                    variant="primary"
                    disabled={!projectId || runningToolName === "analyze_ccl_bottleneck"}
                    onClick={() =>
                      void onRunQuickExperiment(
                        "analyze_ccl_bottleneck",
                        buildMergedArgs("analyze_ccl_bottleneck", {
                          topology_kind: topoKind,
                          scenario_name: scenarioName,
                          n: numGpus,
                          bw_gbps: linkGbps,
                          op: collectiveOp,
                          input_bytes: inputBytes,
                          cc_protocol: ccProtocol,
                          lb_mode: lbMode,
                          generate_figures_now: true,
                        }),
                        true,
                      )
                    }
                    className="w-full justify-center !h-8 !text-xs"
                  >
                    {runningToolName === "analyze_ccl_bottleneck" ? <Spinner /> : <Play size={12} />}
                    <span>冻结高阶契约并执行五联瓶颈可视化定位</span>
                  </Button>
                </div>
              )}
            </section>

            {/* Quick deterministic experiment launchers */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="m-0 text-xs font-semibold text-text">一键确定性实验工具</h3>
                <span className="text-xs text-muted">耗时仿真自动入队</span>
              </div>
              <div className="space-y-2">
                {AI4NET_QUICK_EXPERIMENTS.map((item) => {
                  const busy = runningToolName === item.tool;
                  const mergedArgs = buildMergedArgs(item.tool, { ...item.args });

                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-border-variant bg-surface/40 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-mono text-xs font-semibold text-primary">
                            {item.layer}
                          </span>
                          <span className="truncate text-xs font-medium text-text">{item.title}</span>
                        </div>
                        <p className="m-0 mt-0.5 truncate text-xs text-subtext">{item.subtitle}</p>
                      </div>
                      <Button
                        variant="default"
                        disabled={!projectId || busy}
                        onClick={() => void onRunQuickExperiment(item.tool, mergedArgs, item.longRunning)}
                        className="shrink-0 !h-7 !px-2.5 !text-xs"
                      >
                        {busy ? <Spinner /> : <Play size={12} />}
                        <span>{item.longRunning ? "入队运行" : "立即运行"}</span>
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Pipeline stages overview */}
            {workspace?.stages?.length ? (
              <section className="space-y-2">
                <h3 className="m-0 text-xs font-semibold text-text">科研流水线进度</h3>
                <div className="grid grid-cols-2 gap-1.5">
                  {workspace.stages.map((st) => (
                    <div
                      key={st.id}
                      className="flex items-center justify-between rounded-lg border border-border-variant bg-surface/40 px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex items-center gap-1.5 truncate text-text">
                        {st.completed ? (
                          <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                        ) : (
                          <Layers size={13} className="shrink-0 text-muted" />
                        )}
                        <span className="truncate">{st.label}</span>
                      </span>
                      <span className="font-mono text-xs text-subtext">{st.artifactCount}</span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* Active / Recent Async Jobs */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="m-0 text-xs font-semibold text-text">异步仿真任务队列 ({jobs.length})</h3>
                <button
                  type="button"
                  onClick={() =>
                    void qc.invalidateQueries({ queryKey: workspaceKey("ai4netJobs", projectId) })
                  }
                  className="inline-flex cursor-pointer items-center gap-1 text-xs text-subtext hover:text-text"
                >
                  <RefreshCw size={11} />
                  <span>刷新</span>
                </button>
              </div>
              {jobs.length === 0 ? (
                <p className="m-0 rounded-xl border border-dashed border-border-variant p-3 text-center text-xs text-muted">
                  暂无后台仿真任务。点击上方实验或通过左侧对话发起 CCL / CC / LB 仿真。
                </p>
              ) : (
                <div className="space-y-2">
                  {jobs.slice(0, 12).map((job) => {
                    const active = job.status === "running" || job.status === "queued";
                    return (
                      <div
                        key={job.id}
                        className="rounded-xl border border-border-variant bg-surface/50 p-2.5 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-xs font-medium text-text">
                            {job.toolName}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`rounded-full border px-2 py-0.5 text-xs font-medium ${statusPillClass(job.status)}`}
                            >
                              {job.status}
                            </span>
                            {active && (
                              <button
                                type="button"
                                onClick={() => void onCancelJob(job.id)}
                                title="终止任务进程树"
                                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded bg-rose-500/15 text-rose-400 hover:bg-rose-500/25"
                              >
                                <Square size={10} />
                              </button>
                            )}
                          </div>
                        </div>
                        {job.message && (
                          <p className="m-0 text-xs text-subtext break-words">{job.message}</p>
                        )}
                        {active && typeof job.progressPercent === "number" && (
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-background">
                            <div
                              className="h-full bg-primary transition-all"
                              style={{ width: `${Math.max(4, Math.min(100, job.progressPercent))}%` }}
                            />
                          </div>
                        )}
                        {job.errorText && (
                          <p className="m-0 rounded bg-rose-500/10 p-1.5 font-mono text-xs text-rose-300 break-all">
                            {job.errorText}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}

        {/* TAB 2: RSI KNOWLEDGE CARD HUMAN REVIEW GATE */}
        {tab === "reviews" && (
          <>
            <div className="rounded-xl border border-border-variant bg-surface/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="m-0 text-xs font-semibold text-text">RSI 知识卡人工审核与门禁</h3>
                  <p className="m-0 mt-0.5 text-xs text-subtext">
                    AI 仅可生成 candidate 候选卡片；所有晋升 active 或归档均受 SHA-256 乐观锁保护。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void reviewsQuery.refetch()}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border-variant bg-background text-subtext hover:text-text"
                  title="刷新知识库"
                >
                  <RefreshCw size={13} />
                </button>
              </div>
              {reviewsQuery.data && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
                    Active: {reviewsQuery.data.summary.active}
                  </span>
                  <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-amber-400">
                    待审核 Candidate: {reviewsQuery.data.summary.candidate}
                  </span>
                  <span className="rounded-md bg-surface px-2 py-0.5 text-subtext">
                    Archived: {reviewsQuery.data.summary.archived}
                  </span>
                  <span className="ms-auto font-mono text-xs text-muted" title={reviewsQuery.data.sha256}>
                    SHA-256: {reviewsQuery.data.sha256.slice(0, 10)}
                  </span>
                </div>
              )}
              <div className="flex gap-1 pt-1">
                {(["all", "candidate", "active", "archived"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setReviewFilter(st)}
                    className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium ${
                      reviewFilter === st
                        ? "bg-primary text-background"
                        : "bg-background text-subtext hover:text-text"
                    }`}
                  >
                    {st === "all"
                      ? "全部"
                      : st === "candidate"
                        ? "待审核"
                        : st === "active"
                          ? "已激活"
                          : "已归档"}
                  </button>
                ))}
              </div>
            </div>

            {reviewsQuery.isLoading ? (
              <div className="flex items-center justify-center py-8">
                <Spinner />
              </div>
            ) : filteredCards.length === 0 ? (
              <p className="m-0 rounded-xl border border-dashed border-border-variant p-4 text-center text-xs text-muted">
                当前筛选下暂无知识卡。运行 `distill_and_gate_rsi_cards` 可从最新 SimAI 仿真产物中提炼新卡片。
              </p>
            ) : (
              <div className="space-y-3">
                {filteredCards.map((card) => {
                  const sha = reviewsQuery.data?.sha256 ?? "";
                  const note = reviewNotes[card.id] ?? card.review_note ?? "";
                  return (
                    <article
                      key={card.id}
                      className="rounded-xl border border-border-variant bg-surface/40 p-3 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-xs text-muted">{card.id}</div>
                          <h4 className="m-0 text-xs font-semibold text-text">{renderCardTitle(card)}</h4>
                        </div>
                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${statusPillClass(card.status)}`}
                        >
                          {card.status}
                        </span>
                      </div>
                      {(card.summary || card.principle || card.mechanism) && (
                        <p className="m-0 text-xs leading-relaxed text-subtext">
                          {card.summary || card.principle || card.mechanism}
                        </p>
                      )}
                      {card.applicable_topologies && card.applicable_topologies.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {card.applicable_topologies.map((t) => (
                            <span
                              key={t}
                              className="rounded border border-border-variant bg-background px-1.5 py-0.5 font-mono text-xs text-subtext"
                            >
                              {t}
                            </span>
                          ))}
                        </div>
                      )}
                      <input
                        type="text"
                        value={note}
                        onChange={(e) =>
                          setReviewNotes((prev) => ({ ...prev, [card.id]: e.target.value }))
                        }
                        placeholder="审稿批注（可选，将写入审计日志）"
                        className="w-full rounded-lg border border-border-variant bg-background px-2.5 py-1 text-xs text-text placeholder:text-muted"
                      />
                      <div className="flex flex-wrap items-center gap-1.5">
                        {card.status !== "active" && (
                          <Button
                            variant="primary"
                            disabled={mutateCardMutation.isPending}
                            onClick={() =>
                              mutateCardMutation.mutate({
                                cardId: card.id,
                                targetStatus: "active",
                                sha256: sha,
                                note,
                              })
                            }
                            className="!h-7 !px-2.5 !text-xs"
                          >
                            <CheckCircle2 size={12} />
                            <span>批准晋升 active</span>
                          </Button>
                        )}
                        {card.status === "active" && (
                          <Button
                            variant="default"
                            disabled={mutateCardMutation.isPending}
                            onClick={() =>
                              mutateCardMutation.mutate({
                                cardId: card.id,
                                targetStatus: "candidate",
                                sha256: sha,
                                note,
                              })
                            }
                            className="!h-7 !px-2.5 !text-xs"
                          >
                            <ShieldAlert size={12} />
                            <span>降级为 candidate</span>
                          </Button>
                        )}
                        {card.status !== "archived" && (
                          <Button
                            variant="default"
                            disabled={mutateCardMutation.isPending}
                            onClick={() =>
                              mutateCardMutation.mutate({
                                cardId: card.id,
                                targetStatus: "archived",
                                sha256: sha,
                                note,
                              })
                            }
                            className="!h-7 !px-2.5 !text-xs"
                          >
                            <Archive size={12} />
                            <span>归档</span>
                          </Button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {/* Snapshot rollback section */}
            {reviewsQuery.data?.snapshots && reviewsQuery.data.snapshots.length > 0 && (
              <section className="rounded-xl border border-border-variant bg-surface/40 p-3 space-y-2">
                <h4 className="m-0 flex items-center gap-1.5 text-xs font-semibold text-text">
                  <History size={13} />
                  <span>知识库版本快照与回滚</span>
                </h4>
                <div className="space-y-1.5">
                  {reviewsQuery.data.snapshots.slice(0, 6).map((snap) => (
                    <div
                      key={snap.name}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs"
                    >
                      <span className="truncate font-mono text-xs text-subtext">{snap.name}</span>
                      <button
                        type="button"
                        disabled={rollbackMutation.isPending}
                        onClick={() =>
                          rollbackMutation.mutate({
                            snapshot: snap.name,
                            sha256: reviewsQuery.data!.sha256,
                          })
                        }
                        className="shrink-0 cursor-pointer rounded border border-border-variant px-2 py-0.5 text-xs text-text hover:border-primary hover:text-primary"
                      >
                        回滚
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {/* TAB 3: ARTIFACTS & TELEMETRY PREVIEW */}
        {tab === "artifacts" && (
          <>
            <div className="flex flex-wrap items-center gap-1">
              {artifactCategories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setArtifactCategoryFilter(cat)}
                  className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium ${
                    artifactCategoryFilter === cat
                      ? "bg-primary text-background"
                      : "bg-surface text-subtext hover:text-text"
                  }`}
                >
                  {cat === "all" ? `全部 (${workspace?.artifacts.length ?? 0})` : cat}
                </button>
              ))}
            </div>

            {selectedArtifact && (
              <section className="rounded-xl border border-primary/40 bg-surface/60 p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-text">
                      {selectedArtifact.name}
                    </div>
                    <div className="truncate font-mono text-xs text-muted">
                      {selectedArtifact.path} · {formatBytes(selectedArtifact.size)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <a
                      href={ai4NetArtifactFileUrl(projectId, selectedArtifact.path)}
                      target="_blank"
                      rel="noreferrer"
                      download={selectedArtifact.name}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-border-variant bg-background px-2 text-xs text-text no-underline hover:border-primary"
                    >
                      <Download size={12} />
                      <span>下载</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => onSelectArtifact(null)}
                      className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-border-variant bg-background text-muted hover:text-text"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>

                {previewQuery.isLoading ? (
                  <div className="flex justify-center py-6">
                    <Spinner />
                  </div>
                ) : previewQuery.error ? (
                  <p className="m-0 text-xs text-rose-400">
                    预览失败：{previewQuery.error instanceof Error ? previewQuery.error.message : String(previewQuery.error)}
                  </p>
                ) : previewQuery.data?.kind === "image" ? (
                  <div className="overflow-hidden rounded-lg border border-border-variant bg-white p-2">
                    <img
                      src={ai4NetArtifactFileUrl(projectId, selectedArtifact.path)}
                      alt={selectedArtifact.name}
                      className="max-h-96 w-full object-contain"
                    />
                  </div>
                ) : previewQuery.data?.kind === "markdown" ? (
                  <div className="max-h-96 overflow-y-auto rounded-lg border border-border-variant bg-background p-3 text-xs">
                    <Md text={previewQuery.data.content || ""} />
                  </div>
                ) : previewQuery.data?.kind === "table" && previewQuery.data.columns ? (
                  <div className="space-y-2">
                    <div className="max-h-80 overflow-auto rounded-lg border border-border-variant bg-background">
                      <table className="w-full border-collapse text-left font-mono text-xs">
                        <thead>
                          <tr className="border-b border-border-variant bg-surface">
                            {previewQuery.data.columns.map((col) => (
                              <th key={col} className="whitespace-nowrap px-2 py-1 text-subtext">
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {(previewQuery.data.rows ?? []).map((row, idx) => (
                            <tr key={idx} className="border-b border-border-variant/50">
                              {previewQuery.data!.columns!.map((col) => (
                                <td key={col} className="whitespace-nowrap px-2 py-1 text-text">
                                  {row[col] ?? ""}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex items-center justify-between text-xs text-subtext">
                      <span>共 {previewQuery.data.totalRows ?? 0} 行</span>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          disabled={previewOffset === 0}
                          onClick={() => setPreviewOffset((o) => Math.max(0, o - 50))}
                          className="cursor-pointer rounded border border-border-variant px-2 py-0.5 disabled:opacity-40"
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          disabled={
                            previewOffset + 50 >= (previewQuery.data.totalRows ?? 0)
                          }
                          onClick={() => setPreviewOffset((o) => o + 50)}
                          className="cursor-pointer rounded border border-border-variant px-2 py-0.5 disabled:opacity-40"
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <pre className="m-0 max-h-96 overflow-auto rounded-lg border border-border-variant bg-background p-2.5 font-mono text-xs text-text whitespace-pre-wrap break-all">
                    {previewQuery.data?.content ??
                      (previewQuery.data?.data
                        ? JSON.stringify(previewQuery.data.data, null, 2)
                        : "无可预览文本内容，请点击下载查看。")}
                  </pre>
                )}
              </section>
            )}

            {filteredArtifacts.length === 0 ? (
              <p className="m-0 rounded-xl border border-dashed border-border-variant p-4 text-center text-xs text-muted">
                当前项目 outputs/ 下暂无仿真产物。
              </p>
            ) : (
              <div className="space-y-1.5">
                {filteredArtifacts.map((item) => {
                  const isImg = /\.(png|svg|jpe?g|webp)$/i.test(item.extension);
                  const isTable = /\.(csv|tsv)$/i.test(item.extension);
                  const active = selectedArtifact?.path === item.path;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setPreviewOffset(0);
                        onSelectArtifact(item);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
                        active
                          ? "border-primary bg-primary-subtle/50"
                          : "border-border-variant bg-surface/40 hover:border-border-strong"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {isImg ? (
                          <ImageIcon size={14} className="shrink-0 text-sky-400" />
                        ) : isTable ? (
                          <Table2 size={14} className="shrink-0 text-emerald-400" />
                        ) : (
                          <FileText size={14} className="shrink-0 text-subtext" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-text">{item.name}</div>
                          <div className="truncate font-mono text-xs text-muted">
                            {item.category} · {formatBytes(item.size)}
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* TAB 4: SIMULATION ENGINE & SOLVERS ENVIRONMENT */}
        {tab === "env" && (
          <div className="space-y-3">
            <section className="rounded-xl border border-border-variant bg-surface/50 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="m-0 text-xs font-semibold text-text">SimAI / ns-3 原生仿真侧车</h3>
                <span
                  className={`rounded-full border px-2 py-0.5 text-xs font-medium ${
                    env?.sidecar?.ok
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                      : "bg-rose-500/15 text-rose-400 border-rose-500/30"
                  }`}
                >
                  {env?.sidecar?.ok ? "在线就绪" : "未连接"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                {[
                  { label: "simai-replay", ok: env?.sidecar?.binaries?.replay },
                  { label: "simai-replay-dag (2D-DAG)", ok: env?.sidecar?.binaries?.replayDag },
                  { label: "simai-replay-flow (CC/LB)", ok: env?.sidecar?.binaries?.replayFlow },
                  { label: "SimAI 只读挂载", ok: env?.sidecar?.simaiMounted },
                ].map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between rounded-lg border border-border-variant bg-background px-2.5 py-1.5"
                  >
                    <span className="truncate text-xs text-subtext">{row.label}</span>
                    {row.ok ? (
                      <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle size={13} className="shrink-0 text-rose-400" />
                    )}
                  </div>
                ))}
              </div>
              {env?.sidecar?.error && (
                <p className="m-0 rounded bg-rose-500/10 p-2 font-mono text-xs text-rose-300">
                  {env.sidecar.error}
                </p>
              )}
            </section>

            <section className="rounded-xl border border-border-variant bg-surface/50 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="m-0 text-xs font-semibold text-text">全开源精确求解器栈</h3>
                <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-400">
                  免 Gurobi 商业许可
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                {[
                  { label: "HiGHS MILP (SciPy)", ok: env?.sidecar?.solvers?.highs_milp },
                  { label: "OR-Tools CP-SAT", ok: env?.sidecar?.solvers?.cp_sat },
                  { label: "Z3 SMT Solver", ok: env?.sidecar?.solvers?.z3 },
                  { label: "MSCCL / SCCL", ok: env?.sidecar?.solvers?.official_sccl },
                ].map((s) => (
                  <div
                    key={s.label}
                    className="flex items-center justify-between rounded-lg border border-border-variant bg-background px-2.5 py-1.5"
                  >
                    <span className="truncate text-xs text-subtext">{s.label}</span>
                    {s.ok ? (
                      <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle size={13} className="shrink-0 text-rose-400" />
                    )}
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-xl border border-border-variant bg-surface/50 p-3 space-y-2">
              <h3 className="m-0 text-xs font-semibold text-text">RDMA 拥塞控制（11 种）与交换机负载均衡（7 种）</h3>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(
                  env?.supportedCcModes ?? {
                    "1": "dcqcn",
                    "3": "hpcc",
                    "7": "timely",
                    "8": "dctcp",
                    "10": "hpcc_pint",
                    "11": "swift",
                    "12": "poseidon",
                    "13": "bolt",
                    "14": "aeolus",
                    "15": "bfc",
                    "99": "custom_cc",
                  },
                ).map(([mode, name]) => (
                  <span
                    key={mode}
                    className="rounded-md border border-border-variant bg-background px-2 py-0.5 font-mono text-xs text-text"
                  >
                    CC={mode}·{name}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {Object.entries(
                  env?.lbModes ?? {
                    "0": "ecmp",
                    "1": "wcmp",
                    "2": "flowlet",
                    "3": "drill",
                    "4": "packet_spray",
                    "5": "po2c",
                    "6": "reps",
                  },
                ).map(([mode, name]) => (
                  <span
                    key={mode}
                    className="rounded-md border border-primary/30 bg-primary-subtle/30 px-2 py-0.5 font-mono text-xs text-primary"
                  >
                    LB={mode}·{name}
                  </span>
                ))}
              </div>
              <p className="m-0 text-xs text-subtext">
                内置 5 维同步遥测（FCT/PFC/队列/带宽/QP速率与CNP）+ 交换机逐端口负载均衡遥测。
              </p>
            </section>

            <section className="rounded-xl border border-border-variant bg-surface/50 p-3 space-y-1.5 text-xs">
              <h3 className="m-0 text-xs font-semibold text-text">大模型推理与 RSI 知识库</h3>
              <div className="flex justify-between text-xs">
                <span className="text-subtext">LLM 状态</span>
                <span className="font-mono text-text">
                  {env?.llm?.configured ? `${env.llm.provider ?? ""} / ${env.llm.model ?? ""}` : "未检测到配置"}
                </span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-subtext">预置 RSI 知识卡</span>
                <span className="font-mono text-text">
                  Active {env?.rsiStore?.activeCards ?? 0} / Total {env?.rsiStore?.totalCards ?? 0}
                </span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-subtext">运行架构</span>
                <span className="font-mono text-text">{env?.architecture ?? "aarch64"}</span>
              </div>
            </section>
          </div>
        )}
      </div>
    </aside>
  );
}
