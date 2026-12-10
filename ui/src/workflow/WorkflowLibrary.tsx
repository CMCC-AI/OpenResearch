import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FlaskConical, Plus, Trash2, Workflow } from "lucide-react";
import { deleteWorkflow, listWorkflows, timeAgo } from "../api";
import { queryClient, workspaceKey } from "../queries/client";
import { Button, IconButton, showAlert, Spinner } from "../components/ui";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState } from "../components/ErrorState";
import { CapabilityTile } from "./CapabilityTile";
import { WorkflowSearchBox } from "./WorkflowSearch";
import { searchWorkflows, type WorkflowDraft, type WorkflowDraftInput } from "./model";
import { WORKFLOW_EXAMPLES } from "./exampleWorkflows";
import { ScientificOperatorLibrary } from "./ScientificOperatorLibrary";
import { listScientificOperators, type ScientificOperator } from "./scientificOperators";

export function WorkflowLibrary({ onEdit, onCreateAgentFromOperators, onUseExample }: {
  onEdit: (draftId: string | null) => void;
  onCreateAgentFromOperators?: (ops: ScientificOperator[], intent: string) => void;
  /** 点示例卡片：带整份示例草稿进编辑器，动手编辑后由自动保存落成自己库里的一份。 */
  onUseExample?: (draft: WorkflowDraftInput) => void;
}) {
  const [section, setSection] = useState<"workflows" | "operators">("workflows");
  const drafts = useQuery({ queryKey: workspaceKey("workflowList"), queryFn: ({ signal }) => listWorkflows(signal) });
  const operatorsQuery = useQuery({ queryKey: ["scientificOperatorsCatalog"], queryFn: ({ signal }) => listScientificOperators(signal) });
  const operatorCount = operatorsQuery.data?.operators.length ?? 0;
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkflowDraft | null>(null);
  // 库对全部项目共享：projectId 只记录创建来源，这里仅作展示，不限制查看与编辑。
  const all = drafts.data ?? [];
  const matched = searchWorkflows(all, search).map((draft) => ({ draft, source: draft.projectId === "" ? "全局工作流" : "项目工作流", experts: new Set(draft.tasks.map((task) => task.role)).size }));

  function invalidateLibrary() {
    void queryClient.invalidateQueries({ queryKey: workspaceKey("workflowList") });
  }

  async function removeDraft(draft: WorkflowDraft) {
    setBusyId(draft.id);
    try {
      await deleteWorkflow(draft.id);
      invalidateLibrary();
      showAlert("工作流已删除", "success");
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId(null);
    }
  }

  return <div className="flex h-full min-h-0 flex-col bg-background">
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-6 py-2" role="tablist" aria-label="我的工作流导航">
      <Button variant="ghost" active={section === "workflows"} aria-pressed={section === "workflows"} onClick={() => setSection("workflows")}><Workflow size={15} />我的工作流 <span className="text-xs text-subtext">{all.length}</span></Button>
      <Button variant="ghost" active={section === "operators"} aria-pressed={section === "operators"} onClick={() => setSection("operators")}><FlaskConical size={15} />科学工具算子库 <span className="text-xs text-subtext">{operatorCount}</span></Button>
      <div className="ms-auto">
        <Button variant="primary" size="small" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => onEdit(null)}><Plus size={14} />新建工作流</Button>
      </div>
    </div>
    {section === "operators" ? (
      <ScientificOperatorLibrary
        onSkillCreated={() => queryClient.invalidateQueries({ queryKey: workspaceKey("workflowSkills") })}
        onCreateAgentWithOperators={onCreateAgentFromOperators}
      />
    ) : <div className="min-h-0 flex-1 overflow-y-auto px-7 py-10 [@media((max-width:_960px))]:px-5 max-sm:px-4">
    <div className="mx-auto flex w-full max-w-280 flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="product-page-title m-0 flex items-center gap-3"><Workflow size={30} className="shrink-0 text-primary" />我的工作流</h1>
          <p className="product-page-description mb-0 mt-2">这里汇集可复用的研究方法：点击卡片查看或编辑，之后在聊天中让 AI 按流程执行。</p>
        </div>
      </header>
      {drafts.isPending ? <p role="status" className="flex items-center gap-2 text-sm text-subtext"><Spinner />正在读取工作流库…</p> : drafts.error ? <ErrorState title="工作流读取失败" detail={drafts.error.message} onRetry={() => void drafts.refetch()} /> : all.length === 0 ? <section className="wf-empty">
        <div className="wf-empty-art" aria-hidden="true">
          <svg viewBox="0 0 240 132" fill="none" role="presentation">
            <defs>
              <linearGradient id="wf-glass-blue" x1="12" y1="24" x2="60" y2="56" gradientUnits="userSpaceOnUse">
                <stop stopColor="#8CC6FF" />
                <stop offset="0.52" stopColor="#3A8DFF" />
                <stop offset="1" stopColor="#1856B8" />
              </linearGradient>
              <linearGradient id="wf-glass-teal" x1="12" y1="80" x2="60" y2="112" gradientUnits="userSpaceOnUse">
                <stop stopColor="#7FE0D1" />
                <stop offset="0.52" stopColor="#1DB8A6" />
                <stop offset="1" stopColor="#0E786B" />
              </linearGradient>
              <linearGradient id="wf-glass-purple" x1="180" y1="24" x2="228" y2="56" gradientUnits="userSpaceOnUse">
                <stop stopColor="#C4B8FF" />
                <stop offset="0.52" stopColor="#8372F0" />
                <stop offset="1" stopColor="#5342B0" />
              </linearGradient>
            </defs>
            <path d="M60 40 H120 C132 40 132 96 144 96 H180" className="wf-empty-line" strokeWidth="2" strokeDasharray="4 4" />
            <path d="M60 96 H120 C132 96 132 40 144 40 H180" className="wf-empty-line" strokeWidth="2" strokeDasharray="4 4" />
            <rect x="12" y="24" width="48" height="32" rx="9" fill="url(#wf-glass-blue)" stroke="white" strokeOpacity="0.5" />
            <rect x="12" y="80" width="48" height="32" rx="9" fill="url(#wf-glass-teal)" stroke="white" strokeOpacity="0.5" />
            <rect x="180" y="24" width="48" height="32" rx="9" fill="url(#wf-glass-purple)" stroke="white" strokeOpacity="0.5" />
            <rect x="180" y="80" width="48" height="32" rx="9" fill="url(#wf-glass-blue)" stroke="white" strokeOpacity="0.5" />
            <path d="M21 31 h25" stroke="white" strokeOpacity="0.7" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M21 87 h25" stroke="white" strokeOpacity="0.7" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M189 31 h25" stroke="white" strokeOpacity="0.7" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M189 87 h25" stroke="white" strokeOpacity="0.7" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="120" cy="40" r="4" className="wf-empty-dot" />
            <circle cx="120" cy="96" r="4" className="wf-empty-dot" />
            <path d="M30 40 l3 3 6-7" className="wf-empty-check" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M198 96 l3 3 6-7" className="wf-empty-check" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
        <div className="wf-empty-text">
          <h2 className="wf-empty-title">把研究方法，编排成可复用的流程</h2>
          <p className="wf-empty-desc">画布上组合专家与任务、连好步骤，保存后所有项目都能在聊天里让 AI 按这条流程执行。</p>
        </div>
        <div className="wf-empty-steps">
          <div className="wf-empty-step"><span className="wf-empty-step-num">1</span><span><b>编排画布</b><small>把专家和任务拖进画布，连成一条流程</small></span></div>
          <div className="wf-empty-step"><span className="wf-empty-step-num">2</span><span><b>在对话中执行</b><small>保存后即可在聊天中按流程自动推进</small></span></div>
        </div>
        <Button variant="primary" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => onEdit(null)}><Plus size={14} />新建工作流</Button>
      </section> : <>
        <WorkflowSearchBox value={search} onChange={setSearch} matched={matched.length} total={all.length} />
        {matched.length === 0 ? <p role="status" className="m-0 text-sm text-subtext">没有匹配「{search.trim()}」的工作流，换个关键词试试。</p> : <div className="grid grid-cols-3 gap-x-6 gap-y-3 max-lg:grid-cols-2 max-sm:grid-cols-1">
          {matched.map(({ draft, source, experts }) => <article key={draft.id} className="capability-card group relative flex min-w-0 flex-col rounded-lg p-4">
            <button type="button" onClick={() => onEdit(draft.id)} className="m-0 flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-start">
              <span className="library-tile"><CapabilityTile kind="workflow" name={draft.name} hint={source} size="list" /></span>
              <strong className="product-page-card-title mt-3 break-words line-clamp-1">{draft.name}</strong>
              <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                <span>{draft.tasks.length} 个任务</span>
                <span>{experts} 位专家</span>
                <span>{source}</span>
                <span>{timeAgo(draft.updatedAt)}</span>
              </span>
            </button>
            <div className="absolute end-3 top-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100">
              <IconButton size="small" aria-label={`删除 ${draft.name}`} title="删除" disabled={busyId === draft.id} onClick={() => setRemoving(draft)}><Trash2 size={14} /></IconButton>
            </div>
          </article>)}
        </div>}
      </>}
      <section aria-label="示例流程" className="flex flex-col gap-3">
        <h2 className="m-0 text-sm font-medium text-subtext">示例流程</h2>
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 max-sm:grid-cols-1">
          {WORKFLOW_EXAMPLES.map((example) => <article key={example.id} data-example={example.id} className="capability-card relative flex min-w-0 flex-col rounded-lg p-4">
            <button type="button" data-example={example.id} onClick={() => onUseExample?.(example.build())} className="m-0 flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-start">
              <span className="library-tile"><CapabilityTile kind="workflow" name={example.title} hint="示例" size="list" /></span>
              <strong className="product-page-card-title mt-3 break-words line-clamp-1">{example.title}</strong>
              <span className="mt-1 mb-0 line-clamp-2 text-xs leading-relaxed text-muted">{example.description}</span>
              <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                <span>{example.taskCount} 个任务</span>
                <span>{example.expertCount} 位专家</span>
                <span className="rounded-full bg-background px-2 py-0.5 text-subtext">示例</span>
              </span>
            </button>
          </article>)}
        </div>
      </section>
    </div>
    </div>}
    {removing && <ConfirmDialog
      title="删除工作流"
      description={<>确定删除工作流「{removing.name}」？已登记的研究计划不受影响。</>}
      confirmLabel="删除"
      danger
      pendingLabel="删除中…"
      onConfirm={() => removeDraft(removing)}
      onClose={() => setRemoving(null)}
    />}
  </div>;
}
