import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  FlaskConical,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Trash2,
} from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  createProject,
  interruptChat,
  isQuickChatProject,
  listProjects,
  respondChat,
  type ChatMessage,
  type ChatPart,
  type PromptAnswer,
} from "../api";
import {
  dispatchMetabolomicsSession,
  getMetabolomicsEnvironment,
  getMetabolomicsWorkspace,
  listMetabolomicsTools,
  metabolomicsArtifactFileUrl,
  mountMetabolomicsDataset,
  previewMetabolomicsArtifact,
  runMetabolomicsTool,
  scanMetabolomicsDirectory,
  unmountMetabolomicsDataset,
  type MetabolomicsArtifactItem,
  type MetabolomicsArtifactPreview,
  type MetabolomicsScanResult,
} from "../api/metabolomics";
import { getChatSession } from "../api";
import { Md } from "../components/Md";
import { PromptCard } from "../components/chat/PromptCard";
import { Button, showAlert, Spinner } from "../components/ui";
import { useChatState } from "../queries/chatStore";
import { workspaceKey } from "../queries/client";
import { MetabolomicsReviewPanel } from "./MetabolomicsReviewPanel";
import { PlatformFrame } from "./ProductNav";

type WorkbenchTab = "orchestrate" | "datasets" | "reviews" | "artifacts";

const QUICK_PROMPTS = [
  {
    title: "全流程智能规划",
    description: "探测当前挂载数据起点，自动制定 RAW/mzML → MS-DIAL → 质控 → 差异 → 通路与报告计划",
    prompt:
      "请先扫描当前项目已挂载的数据目录和环境状态，根据数据起点（RAW / mzML / MS-DIAL 矩阵）规划完整的环境暴露代谢组学分析步骤，先从基础数据准备与质控开始执行。",
  },
  {
    title: "生成样本分组草稿",
    description: "扫描文件名并按实验设计生成 sample_metadata.csv（暂停交由研究者审核）",
    prompt:
      "请调用 prepare_sample_metadata 扫描已挂载数据目录中的样本文件，生成待审核样本分组草稿并告知我需要在“科研审核”中核对的要点。",
  },
  {
    title: "M05 质控与差异统计",
    description: "基于已批准分组和双口径面积矩阵执行特征过滤、漂移校正与 M06 差异分析",
    prompt:
      "请检查样本分组审核状态和 MS-DIAL 产物，使用确定性工具执行 M05 质控与 M06 差异统计分析，并总结主要显著代谢特征。",
  },
  {
    title: "环境筛查与机制报告",
    description: "联合 GNPS 污染物筛查、PubMed/CTD 与 MetaboAnalystR 生成中文报告",
    prompt:
      "请基于当前已完成的差异和通路结果，执行环境污染物候选筛查与文献证据绑定，汇总生成可追溯的中文科学报告。",
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function StageStatusBadge({ status }: { status: "completed" | "needs_review" | "pending" }) {
  if (status === "completed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-green-subtle px-2 py-0.5 text-xs font-medium text-accent-green">
        <CheckCircle2 size={12} aria-hidden="true" />
        已完成
      </span>
    );
  }
  if (status === "needs_review") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent-amber-subtle px-2 py-0.5 text-xs font-medium text-accent-amber">
        <ShieldAlert size={12} aria-hidden="true" />
        待审核
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-surface px-2 py-0.5 text-xs text-muted">
      待运行
    </span>
  );
}

function MessagePartView({
  part,
  onRespond,
}: {
  part: ChatPart;
  onRespond: (partId: string, answer: PromptAnswer) => void;
}) {
  if (part.type === "text" && part.text?.trim()) {
    return <Md text={part.text} />;
  }
  if (part.type === "tool") {
    const status = part.state?.status ?? "running";
    const title = part.state?.title || part.tool || part.name || "工具调用";
    return (
      <details className="my-2 rounded-xl border border-border-variant bg-surface/70 px-3 py-2 text-xs">
        <summary className="flex cursor-pointer items-center justify-between gap-2 font-medium text-text">
          <span className="flex items-center gap-2">
            {status === "running" ? <Spinner /> : <Cpu size={13} className="text-primary" />}
            <span>{title}</span>
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-xs ${
              status === "completed"
                ? "bg-accent-green-subtle text-accent-green"
                : status === "error"
                  ? "bg-accent-red-subtle text-accent-red"
                  : "bg-accent-blue-subtle text-accent-blue"
            }`}
          >
            {status === "completed" ? "完成" : status === "error" ? "失败" : "执行中"}
          </span>
        </summary>
        {part.state?.input?.command && (
          <pre className="mt-2 overflow-x-auto rounded-lg bg-background p-2 font-mono text-xs text-subtext">
            {part.state.input.command}
          </pre>
        )}
        {(part.state?.output || part.state?.error) && (
          <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-background p-2 font-mono text-xs text-subtext">
            {part.state.error || part.state.output}
          </pre>
        )}
      </details>
    );
  }
  if (part.prompt) {
    return <PromptCard part={part} onRespond={(answer) => onRespond(part.id, answer)} />;
  }
  return null;
}

export function MetabolomicsWorkbench() {
  const qc = useQueryClient();
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    try {
      return localStorage.getItem("orx-metabolomics-project-id") ?? "";
    } catch {
      return "";
    }
  });
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("orchestrate");
  const [envOpen, setEnvOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);

  const projectsQuery = useQuery({
    queryKey: workspaceKey("listProjects"),
    queryFn: ({ signal }) => listProjects(signal),
    staleTime: 15_000,
  });

  const researchProjects = useMemo(
    () => (projectsQuery.data ?? []).filter((p) => !isQuickChatProject(p)),
    [projectsQuery.data],
  );

  useEffect(() => {
    if (!researchProjects.length) return;
    if (!selectedProjectId || !researchProjects.some((p) => p.id === selectedProjectId)) {
      setSelectedProjectId(researchProjects[0].id);
    }
  }, [researchProjects, selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    try {
      localStorage.setItem("orx-metabolomics-project-id", selectedProjectId);
    } catch {
      /* ignore */
    }
  }, [selectedProjectId]);

  const envQuery = useQuery({
    queryKey: ["metabolomics", "environment"],
    queryFn: ({ signal }) => getMetabolomicsEnvironment(signal),
    staleTime: 60_000,
  });

  const toolsQuery = useQuery({
    queryKey: ["metabolomics", "tools"],
    queryFn: ({ signal }) => listMetabolomicsTools(signal),
    staleTime: 120_000,
  });

  const workspaceQuery = useQuery({
    queryKey: workspaceKey("metabolomicsWorkspace", selectedProjectId),
    queryFn: ({ signal }) => getMetabolomicsWorkspace(selectedProjectId, signal),
    enabled: Boolean(selectedProjectId),
    refetchInterval: 8_000,
  });

  const workspace = workspaceQuery.data;
  const sessionId = workspace?.sessionId ?? null;
  const [chatState, , messagesQuery] = useChatState(selectedProjectId || "__none__", sessionId);
  const sessionQuery = useQuery({
    queryKey: workspaceKey("metabolomicsSession", sessionId ?? ""),
    queryFn: () => getChatSession(sessionId!),
    enabled: Boolean(sessionId),
    refetchInterval: 4_000,
  });

  const messages: ChatMessage[] = useMemo(
    () => (sessionId ? chatState.messagesBySession[sessionId] ?? messagesQuery.data?.messages ?? [] : []),
    [sessionId, chatState.messagesBySession, messagesQuery.data],
  );
  const sessionBusy = Boolean(
    sessionId && (chatState.busySessions.has(sessionId) || sessionQuery.data?.busy),
  );

  const [promptInput, setPromptInput] = useState("");
  const [sending, setSending] = useState(false);
  const [mountPath, setMountPath] = useState("");
  const [mountLabel, setMountLabel] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanPreview, setScanPreview] = useState<MetabolomicsScanResult | null>(null);
  const [toolBusy, setToolBusy] = useState(false);
  const [selectedTool, setSelectedTool] = useState("prepare_sample_metadata");
  const [toolArgsText, setToolArgsText] = useState(
    JSON.stringify(
      {
        input_dir: "",
        description: "",
        output_dir: "outputs/metadata",
      },
      null,
      2,
    ),
  );
  const [toolOutput, setToolOutput] = useState<string>("");
  const [selectedArtifact, setSelectedArtifact] = useState<MetabolomicsArtifactItem | null>(null);
  const [previewOffset, setPreviewOffset] = useState(0);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, sessionBusy]);

  const artifactPreviewQuery = useQuery({
    queryKey: workspaceKey("metabolomicsPreview", selectedProjectId, selectedArtifact?.path ?? "", String(previewOffset)),
    queryFn: ({ signal }) =>
      previewMetabolomicsArtifact(selectedProjectId, selectedArtifact!.path, previewOffset, 50, signal),
    enabled: Boolean(selectedProjectId && selectedArtifact && activeTab === "artifacts"),
  });

  const refreshWorkspace = () => {
    if (!selectedProjectId) return;
    void qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsWorkspace", selectedProjectId) });
    if (sessionId) {
      void qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsSession", sessionId) });
    }
  };

  const handleCreateProject = async () => {
    setCreatingProject(true);
    try {
      const stamp = Date.now().toString(36);
      const created = await createProject({
        name: `环境暴露代谢组学-${new Date().toISOString().slice(0, 10)}`,
        path: `~/MobileSci/metabolomics-${stamp}`,
        creationMode: "blank",
        createFolder: true,
        initializeGit: true,
      });
      await qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      setSelectedProjectId(created.project.id);
    } catch (cause) {
      showAlert(`创建项目失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setCreatingProject(false);
    }
  };

  const handleSendPrompt = async (textOverride?: string) => {
    const text = (textOverride ?? promptInput).trim();
    if (!text || !selectedProjectId || sending) return;
    setSending(true);
    try {
      const result = await dispatchMetabolomicsSession(selectedProjectId, { prompt: text });
      if (result.dispatchError) {
        showAlert(`底层引擎派发失败：${result.dispatchError}`, "error");
      } else if (!textOverride) {
        setPromptInput("");
      }
      refreshWorkspace();
      void qc.invalidateQueries({ queryKey: workspaceKey("getChatMessages", result.session.id) });
    } catch (cause) {
      showAlert(`启动底层执行引擎失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setSending(false);
    }
  };

  const handleScan = async () => {
    const trimmed = mountPath.trim();
    if (!trimmed) return;
    setScanning(true);
    try {
      const res = await scanMetabolomicsDirectory(trimmed, selectedProjectId || undefined);
      setScanPreview(res);
    } catch (cause) {
      showAlert(`目录扫描失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setScanning(false);
    }
  };

  const handleMount = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || !mountPath.trim()) return;
    setScanning(true);
    try {
      await mountMetabolomicsDataset(selectedProjectId, mountPath.trim(), mountLabel.trim() || undefined);
      setMountPath("");
      setMountLabel("");
      setScanPreview(null);
      refreshWorkspace();
    } catch (cause) {
      showAlert(`挂载数据目录失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setScanning(false);
    }
  };

  const handleRunDeterministicTool = async () => {
    if (!selectedProjectId || toolBusy) return;
    setToolBusy(true);
    setToolOutput("");
    try {
      const parsed = JSON.parse(toolArgsText) as Record<string, unknown>;
      const result = await runMetabolomicsTool(selectedProjectId, selectedTool, parsed);
      setToolOutput(JSON.stringify(result, null, 2));
      refreshWorkspace();
    } catch (cause) {
      showAlert(`执行确定性工具失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setToolBusy(false);
    }
  };

  const pendingReviewsCount = useMemo(
    () => (workspace?.reviews ?? []).filter((r) => !r.alreadyApproved).length,
    [workspace?.reviews],
  );

  const env = envQuery.data;

  return (
    <PlatformFrame projectId={selectedProjectId || undefined}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
        {/* 顶部行业工作台指挥栏 */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border-variant bg-background px-6 py-3.5">
          <div className="flex items-center gap-3">
            <Link
              to="/disciplines"
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 text-xs font-medium text-subtext no-underline transition-colors hover:border-border-strong hover:text-text"
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>学科广场</span>
            </Link>
            <div className="flex items-center gap-2.5">
              <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-primary-subtle text-primary">
                <FlaskConical size={18} aria-hidden="true" />
              </span>
              <div>
                <h1 className="m-0 text-base font-semibold text-text">环境暴露代谢组学 AI 工作台</h1>
                <p className="m-0 text-xs text-subtext">
                  OpenResearch 执行引擎调度 · 轻重分离 x86_64 转码与 MS-DIAL / MetaboAnalystR 核
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-xl border border-border-variant bg-surface px-2.5 py-1">
              <span className="text-xs text-muted">研究项目</span>
              <select
                aria-label="选择研究项目"
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="max-w-52 bg-transparent text-xs font-medium text-text focus:outline-none"
              >
                {researchProjects.length === 0 && <option value="">暂无研究项目</option>}
                {researchProjects.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={creatingProject}
                onClick={() => void handleCreateProject()}
                title="新建代谢组学专用项目"
                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-background px-2 py-1 text-xs font-medium text-primary hover:bg-primary-subtle"
              >
                <Plus size={12} aria-hidden="true" />
                <span>新建</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setEnvOpen((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-border-variant bg-surface px-3 py-1.5 text-xs text-text transition-colors hover:border-border-strong"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  env?.msdial.ready || env?.pathway.metaboAnalystRReady
                    ? "bg-accent-green"
                    : env?.python.scientificDeps
                      ? "bg-accent-amber"
                      : "bg-accent-red"
                }`}
              />
              <span>
                {env
                  ? `${env.architecture} · ${env.executionMode === "x86_64-docker" ? "x86_64 容器" : "本机引擎"}`
                  : "探测算力环境…"}
              </span>
            </button>
          </div>
        </header>

        {/* 环境健康探针展开面板 */}
        {envOpen && env && (
          <section className="shrink-0 border-b border-border-variant bg-surface/70 px-6 py-3 text-xs">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <div className="rounded-xl border border-border-variant bg-background p-3">
                <div className="font-semibold text-text">宿主机与计算模式</div>
                <p className="m-0 mt-1 text-subtext">
                  架构：{env.architecture}（{env.isX86_64 ? "原生 x86_64 就绪" : "非 x86_64，MS-DIAL/Wine 建议路由至 x86_64 Linux 节点"}）
                </p>
                <p className="m-0 mt-0.5 text-muted">Python {env.python.version}</p>
              </div>
              <div className="rounded-xl border border-border-variant bg-background p-3">
                <div className="font-semibold text-text">原始转码双路后端</div>
                <p className="m-0 mt-1 text-subtext">
                  ThermoRawFileParser：{env.converters.thermoNativeReady ? "就绪（原生快路径）" : "未检测到"}
                </p>
                <p className="m-0 mt-0.5 text-subtext">
                  Wine pwiz 容器：{env.converters.pwizWineContainerImage ? "Docker 按需可用" : "未就绪"}
                </p>
              </div>
              <div className="rounded-xl border border-border-variant bg-background p-3">
                <div className="font-semibold text-text">MS-DIAL 与谱库</div>
                <p className="m-0 mt-1 text-subtext">
                  ConsoleApp：{env.msdial.ready ? "就绪" : "未在当前节点就绪（可从导出矩阵起跑）"}
                </p>
                <p className="m-0 mt-0.5 text-subtext">
                  MSP 谱库：{env.msdial.mspLibrariesReady ? "已挂载正/负离子库" : "未找到全量 MSP 库"}
                </p>
              </div>
              <div className="rounded-xl border border-border-variant bg-background p-3">
                <div className="font-semibold text-text">R / MetaboAnalystR 通路</div>
                <p className="m-0 mt-1 text-subtext">
                  MetaboAnalystR：{env.pathway.metaboAnalystRReady ? "就绪" : "未安装（支持本地生成通路准备输入）"}
                </p>
                <p className="m-0 mt-0.5 text-subtext">
                  本地 hsa 库：{env.pathway.hsaLibraryReady ? "已内置" : "缺失"}
                </p>
              </div>
            </div>
          </section>
        )}

        {/* 8 阶段代谢组学管线状态轨道 */}
        <section className="shrink-0 border-b border-border-variant bg-panel px-6 py-3">
          <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
            {(workspace?.stages ?? []).map((stage) => (
              <button
                key={stage.id}
                type="button"
                onClick={() => {
                  if (stage.requiresReview && stage.status === "needs_review") setActiveTab("reviews");
                  else if (stage.outputDir) setActiveTab("artifacts");
                  else setActiveTab("orchestrate");
                }}
                title={stage.hint || stage.title}
                className="flex shrink-0 cursor-pointer items-center gap-2 rounded-xl border border-border-variant bg-background px-3 py-1.5 text-xs transition-colors hover:border-primary"
              >
                <span className="font-medium text-text">{stage.title}</span>
                <StageStatusBadge status={stage.status} />
              </button>
            ))}
          </div>
        </section>

        {/* 工作台功能区切换 Tab */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-border-variant bg-background px-6 py-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="代谢组学工作台分区">
            {[
              { id: "orchestrate" as const, label: "AI 编排与执行引擎", icon: Bot },
              { id: "datasets" as const, label: "数据挂载与确定性工具", icon: HardDrive, badge: workspace?.mounts.length || undefined },
              { id: "reviews" as const, label: "科研审核台", icon: ShieldAlert, badge: pendingReviewsCount || undefined },
              { id: "artifacts" as const, label: "产物与科学报告", icon: FileSpreadsheet, badge: workspace?.artifacts.length || undefined },
            ].map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? "bg-primary text-background"
                      : "text-subtext hover:bg-surface hover:text-text"
                  }`}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                        active ? "bg-background/20 text-background" : "bg-surface text-text"
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            {sessionId && selectedProjectId && (
              <Link
                to="/projects/$projectId/tasks/$sessionId"
                params={{ projectId: selectedProjectId, sessionId }}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary no-underline hover:underline"
              >
                <span>在通用工作区打开完整会话</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            )}
            <Button size="small" variant="default" onClick={refreshWorkspace}>
              <RefreshCw size={12} />
              同步状态
            </Button>
          </div>
        </div>

        {/* 主体内容区 */}
        <main className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {!selectedProjectId ? (
            <div className="mx-auto flex max-w-xl flex-col items-center justify-center rounded-2xl border border-dashed border-border-variant bg-surface p-10 text-center">
              <FlaskConical size={36} className="text-primary" aria-hidden="true" />
              <h2 className="m-0 mt-3 text-base font-semibold text-text">创建一个代谢组学分析项目</h2>
              <p className="m-0 mt-1.5 text-xs leading-relaxed text-subtext">
                所有代谢组学分析产物、Git 版本记录、科研审核审计日志都将隔离保存在受管的 OpenResearch 项目空间中。
              </p>
              <Button className="mt-4" variant="primary" disabled={creatingProject} onClick={() => void handleCreateProject()}>
                <Plus size={14} />
                新建代谢组学分析项目
              </Button>
            </div>
          ) : activeTab === "orchestrate" ? (
            <div className="mx-auto flex max-w-5xl flex-col gap-5">
              {/* 快捷行业任务启动卡片 */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
                {QUICK_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    disabled={sending || sessionBusy}
                    onClick={() => void handleSendPrompt(item.prompt)}
                    className="flex cursor-pointer flex-col items-start rounded-2xl border border-border-variant bg-surface p-4 text-left transition-colors hover:border-primary disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-text">{item.title}</span>
                      <Play size={12} className="text-primary" aria-hidden="true" />
                    </div>
                    <p className="m-0 mt-1.5 text-xs leading-relaxed text-subtext">{item.description}</p>
                  </button>
                ))}
              </div>

              {/* 数据挂载提醒条 */}
              {(!workspace || workspace.mounts.length === 0) && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-blue-border bg-accent-blue-subtle px-4 py-3 text-xs">
                  <div className="text-text">
                    <strong>尚未挂载质谱数据目录：</strong>
                    支持直接挂载 <code>.mzML</code>、<code>MS-DIAL</code> 导出表，或 Thermo <code>.raw</code> / Agilent <code>.d</code> / SCIEX <code>.wiff</code> 原始目录（不复制大文件）。
                  </div>
                  <Button size="small" variant="default" onClick={() => setActiveTab("datasets")}>
                    <FolderPlus size={13} />
                    去挂载数据目录
                  </Button>
                </div>
              )}

              {/* 底层 OpenResearch 执行引擎对话流 */}
              <section className="flex flex-col rounded-2xl border border-border-variant bg-surface/50">
                <div className="flex items-center justify-between border-b border-border-variant px-4 py-3 text-xs">
                  <div className="flex items-center gap-2 font-semibold text-text">
                    <Activity size={14} className="text-primary" aria-hidden="true" />
                    <span>OpenResearch 底层引擎会话流（orx-metabolomics 技能受控执行）</span>
                  </div>
                  {sessionBusy && sessionId && (
                    <Button
                      size="small"
                      variant="default"
                      onClick={() => void interruptChat(sessionId)}
                    >
                      <Square size={12} />
                      停止当前轮次
                    </Button>
                  )}
                </div>

                <div className="max-h-112 min-h-56 space-y-4 overflow-y-auto p-4">
                  {messages.length === 0 ? (
                    <div className="py-10 text-center text-xs text-subtext">
                      <p className="m-0 font-medium text-text">工作台引擎已就绪</p>
                      <p className="m-0 mt-1">
                        输入自然语言研究目标（例如：实验设计、对照组/暴露组名称、分析范围），底层 Harness 将自动调用{" "}
                        <code>orx metabolomics</code> 确定性工具执行，并在需要审核的节点暂停。
                      </p>
                    </div>
                  ) : (
                    messages.map((message) => (
                      <div
                        key={message.id}
                        className={`rounded-2xl p-4 text-sm ${
                          message.role === "user"
                            ? "ms-auto max-w-3xl bg-primary-subtle text-text"
                            : "border border-border-variant bg-background text-text"
                        }`}
                      >
                        <div className="mb-1.5 flex items-center justify-between text-xs text-muted">
                          <span>{message.role === "user" ? "研究者" : "代谢组学 AI 引擎"}</span>
                        </div>
                        <div className="space-y-1">
                          {message.parts.map((part) => (
                            <MessagePartView
                              key={part.id}
                              part={part}
                              onRespond={(_partId, answer) => {
                                if (sessionId) {
                                  void respondChat(sessionId, answer);
                                }
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                  <div ref={transcriptEndRef} />
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSendPrompt();
                  }}
                  className="flex items-end gap-2 border-t border-border-variant bg-background p-3 rounded-b-2xl"
                >
                  <textarea
                    rows={2}
                    value={promptInput}
                    disabled={sending}
                    onChange={(e) => setPromptInput(e.target.value)}
                    placeholder="描述您的质谱样本命名规则、研究设计（独立组 / 配对 / 三时间点重复测量）和分析目标…"
                    className="min-h-11 flex-1 resize-y rounded-xl border border-border-variant bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={sending || sessionBusy || !promptInput.trim()}
                  >
                    {sending ? <Spinner /> : <Send size={14} />}
                    发送执行
                  </Button>
                </form>
              </section>
            </div>
          ) : activeTab === "datasets" ? (
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-2">
              {/* 左侧：目录挂载与格式边界 */}
              <section className="flex flex-col gap-4 rounded-2xl border border-border-variant bg-surface p-5">
                <div>
                  <h2 className="m-0 text-sm font-semibold text-text">挂载质谱数据目录（不经 HTTP 上传拷贝）</h2>
                  <p className="m-0 mt-1 text-xs leading-relaxed text-subtext">
                    优先导入 <strong>.mzML</strong> 或 <strong>MS-DIAL 导出面积矩阵</strong>（秒级直跑，无转码开销）。
                    原始数据支持：Thermo <code>.raw</code>（原生 Linux 快路径）、Agilent <code>.d</code>、SCIEX{" "}
                    <code>.wiff/.wiff2</code>、Shimadzu <code>.lcd</code>、Waters MassLynx <code>.raw</code> 目录（按批次拉起 Wine 容器）。
                  </p>
                  <p className="m-0 mt-1.5 rounded-lg bg-accent-amber-subtle px-3 py-2 text-xs text-accent-amber">
                    格式边界提示：Waters UNIFI 等专有格式暂不支持容器内直转，请先在仪器工作站导出为 .mzML 后直接导入。
                  </p>
                </div>

                <form onSubmit={handleMount} className="flex flex-col gap-2.5">
                  <label className="flex flex-col gap-1 text-xs font-medium text-text">
                    <span>本地或共享卷目录绝对路径</span>
                    <input
                      value={mountPath}
                      onChange={(e) => setMountPath(e.target.value)}
                      placeholder="/data/cohort_mzml 或 /Users/.../samples"
                      className="rounded-xl border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs font-medium text-text">
                    <span>显示别名（可选）</span>
                    <input
                      value={mountLabel}
                      onChange={(e) => setMountLabel(e.target.value)}
                      placeholder="例如：环境暴露队列正离子批次"
                      className="rounded-xl border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                    />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="default" disabled={scanning || !mountPath.trim()} onClick={() => void handleScan()}>
                      扫描预览
                    </Button>
                    <Button type="submit" variant="primary" disabled={scanning || !mountPath.trim()}>
                      <FolderPlus size={14} />
                      扫描并挂载到本项目
                    </Button>
                  </div>
                </form>

                {scanPreview && (
                  <div className="rounded-xl border border-accent-blue-border bg-accent-blue-subtle p-3.5 text-xs">
                    <div className="font-semibold text-text">预扫描结果：{scanPreview.recommendedLabel}</div>
                    <p className="m-0 mt-1 text-subtext">
                      原始样本：{scanPreview.counts.raw} · mzML：{scanPreview.counts.mzml} · MS-DIAL 结果：
                      {scanPreview.counts.msdialArtifacts} · 不支持格式：{scanPreview.counts.unsupported}
                    </p>
                    {scanPreview.unsupportedItems.length > 0 && (
                      <ul className="m-0 mt-2 list-disc ps-4 text-accent-amber">
                        {scanPreview.unsupportedItems.map((u) => (
                          <li key={u.name}>
                            {u.name}：{u.reason}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="space-y-2 border-t border-divider-faint pt-3">
                  <div className="text-xs font-semibold text-text">已挂载目录（{workspace?.mounts.length ?? 0}）</div>
                  {(!workspace || workspace.mounts.length === 0) && (
                    <p className="m-0 text-xs text-muted">暂无挂载目录。</p>
                  )}
                  {(workspace?.mounts ?? []).map((mount) => (
                    <div key={mount.path} className="flex items-start justify-between gap-3 rounded-xl border border-border-variant bg-background p-3 text-xs">
                      <div className="min-w-0">
                        <div className="font-semibold text-text">{mount.label}</div>
                        <div className="truncate font-mono text-muted" title={mount.path}>
                          {mount.path}
                        </div>
                        {mount.scanSummary && (
                          <div className="mt-1 text-subtext">{mount.scanSummary.recommendedLabel}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void unmountMetabolomicsDataset(selectedProjectId, mount.path).then(refreshWorkspace)
                        }
                        title="卸载目录"
                        className="cursor-pointer rounded-lg p-1.5 text-muted hover:bg-surface hover:text-accent-red"
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              </section>

              {/* 右侧：确定性生信工具直跑 */}
              <section className="flex flex-col gap-4 rounded-2xl border border-border-variant bg-surface p-5">
                <div>
                  <h2 className="m-0 text-sm font-semibold text-text">确定性生信工具直跑控制台</h2>
                  <p className="m-0 mt-1 text-xs text-subtext">
                    直接执行经过校验的确定性 Python / R / MS-DIAL 工具（严格 Schema 校验），或供底层 Agent 自动调度。
                  </p>
                </div>

                <label className="flex flex-col gap-1 text-xs font-medium text-text">
                  <span>选择确定性工具（共 {toolsQuery.data?.length ?? 17} 个）</span>
                  <select
                    value={selectedTool}
                    onChange={(e) => setSelectedTool(e.target.value)}
                    className="rounded-xl border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                  >
                    {(toolsQuery.data ?? []).map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name} — {t.description.slice(0, 46)}…
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium text-text">
                  <span>JSON 参数载荷</span>
                  <textarea
                    rows={8}
                    value={toolArgsText}
                    onChange={(e) => setToolArgsText(e.target.value)}
                    className="rounded-xl border border-border-variant bg-background p-3 font-mono text-xs text-text focus:border-primary focus:outline-none"
                  />
                </label>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted">所有产物将写入受管项目 outputs/ 子目录</span>
                  <Button variant="primary" disabled={toolBusy} onClick={() => void handleRunDeterministicTool()}>
                    {toolBusy ? <Spinner /> : <Play size={14} />}
                    执行工具
                  </Button>
                </div>

                {toolOutput && (
                  <pre className="max-h-64 overflow-auto rounded-xl border border-border-variant bg-background p-3 font-mono text-xs text-subtext">
                    {toolOutput}
                  </pre>
                )}

                {(workspace?.recentRuns.length ?? 0) > 0 && (
                  <div className="border-t border-divider-faint pt-3">
                    <div className="mb-2 text-xs font-semibold text-text">最近确定性运行记录</div>
                    <div className="space-y-1.5 text-xs">
                      {workspace!.recentRuns.slice(0, 6).map((run, idx) => (
                        <div key={idx} className="flex items-center justify-between gap-2 rounded-lg bg-background px-3 py-1.5">
                          <span className="font-mono text-text">{run.toolName}</span>
                          <span className={run.success ? "text-accent-green" : "text-accent-red"}>
                            {run.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : activeTab === "reviews" ? (
            <div className="mx-auto max-w-6xl">
              <MetabolomicsReviewPanel
                projectId={selectedProjectId}
                hasSession={Boolean(sessionId)}
                onApprovedOrChanged={refreshWorkspace}
              />
            </div>
          ) : (
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5 lg:grid-cols-12">
              {/* 产物列表 */}
              <aside className="flex flex-col gap-2 rounded-2xl border border-border-variant bg-surface p-4 lg:col-span-4">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-sm font-semibold text-text">分析产物与报告（{workspace?.artifacts.length ?? 0}）</h2>
                </div>
                {(!workspace || workspace.artifacts.length === 0) ? (
                  <p className="m-0 py-8 text-center text-xs text-muted">尚未生成分析产物。</p>
                ) : (
                  <div className="max-h-128 space-y-1.5 overflow-y-auto">
                    {workspace.artifacts.map((item) => {
                      const active = selectedArtifact?.id === item.id;
                      const Icon =
                        item.extension === ".png" || item.extension === ".jpg" || item.extension === ".svg"
                          ? ImageIcon
                          : item.extension === ".md"
                            ? FileText
                            : item.extension === ".csv" || item.extension === ".tsv"
                              ? FileSpreadsheet
                              : Layers;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setSelectedArtifact(item);
                            setPreviewOffset(0);
                          }}
                          className={`flex w-full cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-left text-xs transition-colors ${
                            active
                              ? "border-primary bg-primary-subtle text-text"
                              : "border-border-variant bg-background text-subtext hover:border-border-strong hover:text-text"
                          }`}
                        >
                          <Icon size={15} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-text">{item.name}</div>
                            <div className="truncate text-muted">
                              {formatBytes(item.size)} · {item.path}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </aside>

              {/* 右侧预览区 */}
              <section className="flex flex-col gap-3 rounded-2xl border border-border-variant bg-background p-5 lg:col-span-8">
                {!selectedArtifact ? (
                  <div className="flex flex-col items-center justify-center py-20 text-center text-xs text-subtext">
                    <Database size={32} className="text-muted" aria-hidden="true" />
                    <p className="m-0 mt-3">请从左侧选择一个 CSV 结果表、质控图或中文科学报告进行在线预览。</p>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-divider-faint pb-3">
                      <div className="min-w-0">
                        <h3 className="m-0 truncate text-sm font-semibold text-text">{selectedArtifact.name}</h3>
                        <p className="m-0 mt-0.5 truncate font-mono text-xs text-muted">{selectedArtifact.path}</p>
                      </div>
                      <a
                        href={metabolomicsArtifactFileUrl(selectedProjectId, selectedArtifact.path)}
                        download={selectedArtifact.name}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-3 py-1.5 text-xs font-medium text-text no-underline hover:border-primary"
                      >
                        <Download size={13} aria-hidden="true" />
                        <span>下载原文件</span>
                      </a>
                    </div>

                    {artifactPreviewQuery.isLoading && (
                      <div className="flex items-center gap-2 py-8 text-xs text-subtext">
                        <Spinner />
                        <span>正在解析预览…</span>
                      </div>
                    )}
                    {artifactPreviewQuery.error && (
                      <p className="m-0 text-xs text-accent-red">
                        {artifactPreviewQuery.error instanceof Error
                          ? artifactPreviewQuery.error.message
                          : "无法预览该文件"}
                      </p>
                    )}

                    {artifactPreviewQuery.data && <ArtifactPreviewBody preview={artifactPreviewQuery.data} projectId={selectedProjectId} offset={previewOffset} onOffsetChange={setPreviewOffset} />}
                  </>
                )}
              </section>
            </div>
          )}
        </main>
      </div>
    </PlatformFrame>
  );
}

function ArtifactPreviewBody({
  preview,
  projectId,
  offset,
  onOffsetChange,
}: {
  preview: MetabolomicsArtifactPreview;
  projectId: string;
  offset: number;
  onOffsetChange: (next: number) => void;
}) {
  if (preview.kind === "table") {
    return (
      <div className="flex flex-col gap-3">
        <div className="max-h-112 overflow-auto rounded-xl border border-border-variant">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-surface text-subtext">
              <tr>
                {preview.columns.map((col, idx) => (
                  <th key={idx} className="whitespace-nowrap border-b border-border-variant px-2.5 py-2 font-medium">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-divider-faint">
              {preview.rows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-surface/40">
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="max-w-56 truncate whitespace-nowrap px-2.5 py-1.5 text-text" title={cell}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between text-xs text-subtext">
          <span>
            第 {preview.rows.length ? offset + 1 : 0}–{offset + preview.rows.length} 行
            {preview.truncated ? "（仅展示前 30 列）" : ""}
          </span>
          <div className="flex gap-2">
            <Button size="small" variant="default" disabled={offset === 0} onClick={() => onOffsetChange(Math.max(0, offset - 50))}>
              上一页
            </Button>
            <Button size="small" variant="default" disabled={!preview.hasMore} onClick={() => onOffsetChange(offset + 50)}>
              下一页
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (preview.kind === "text") {
    return preview.format === "markdown" ? (
      <article className="prose prose-sm max-w-none overflow-y-auto text-text">
        <Markdown remarkPlugins={[remarkGfm]}>{preview.text}</Markdown>
      </article>
    ) : (
      <pre className="max-h-112 overflow-auto rounded-xl border border-border-variant bg-surface p-4 font-mono text-xs text-text">
        {preview.text}
      </pre>
    );
  }
  if (preview.kind === "image") {
    return (
      <div className="flex justify-center rounded-xl border border-border-variant bg-surface p-4">
        <img
          src={metabolomicsArtifactFileUrl(projectId, preview.path)}
          alt={preview.name}
          className="max-h-128 max-w-full rounded-lg object-contain"
        />
      </div>
    );
  }
  return <p className="m-0 text-xs text-subtext">{preview.message}</p>;
}
