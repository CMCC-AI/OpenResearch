import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FlaskConical, Plus, Trash2, Workflow } from "lucide-react";
import { deleteWorkflow, listWorkflows, timeAgo } from "../api";
import { queryClient, workspaceKey } from "../queries/client";
import { Button, IconButton, showAlert, Spinner } from "../components/ui";
import { CapabilityTile } from "./CapabilityTile";
import { WorkflowSearchBox } from "./WorkflowSearch";
import { searchWorkflows, type WorkflowDraft } from "./model";
import { ScientificOperatorLibrary } from "./ScientificOperatorLibrary";
import { listScientificOperators, type ScientificOperator } from "./scientificOperators";

export function WorkflowLibrary({ onEdit, onCreateAgentFromOperators }: {
  onEdit: (draftId: string | null) => void;
  onCreateAgentFromOperators?: (ops: ScientificOperator[], intent: string) => void;
}) {
  const [section, setSection] = useState<"workflows" | "operators">("workflows");
  const drafts = useQuery({ queryKey: workspaceKey("workflowList"), queryFn: ({ signal }) => listWorkflows(signal) });
  const operatorsQuery = useQuery({ queryKey: ["scientificOperatorsCatalog"], queryFn: ({ signal }) => listScientificOperators(signal) });
  const operatorCount = operatorsQuery.data?.operators.length ?? 0;
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  // 库对全部项目共享：projectId 只记录创建来源，这里仅作展示，不限制查看与编辑。
  const all = drafts.data ?? [];
  const matched = searchWorkflows(all, search).map((draft) => ({ draft, source: draft.projectId === "" ? "全局工作流" : "项目工作流", experts: new Set(draft.tasks.map((task) => task.role)).size }));

  function invalidateLibrary() {
    void queryClient.invalidateQueries({ queryKey: workspaceKey("workflowList") });
  }

  async function removeDraft(draft: WorkflowDraft) {
    if (!window.confirm(`删除工作流「${draft.name}」？已登记的研究计划不受影响。`)) return;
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
        <Button variant="primary" size="small" onClick={() => onEdit(null)}><Plus size={14} />新建工作流</Button>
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
        <Button variant="primary" onClick={() => onEdit(null)}><Plus size={14} />新建工作流</Button>
      </header>
      {drafts.isPending ? <p role="status" className="flex items-center gap-2 text-sm text-subtext"><Spinner />正在读取工作流库…</p> : drafts.error ? <div role="alert" className="flex flex-col items-start gap-3 text-sm text-accent-red">
        <p className="m-0">工作流读取失败：{drafts.error.message}</p>
        <Button onClick={() => void drafts.refetch()}>重试</Button>
      </div> : all.length === 0 ? <section className="flex flex-col items-start gap-3 py-8">
        <h2 className="product-page-section-title m-0">工作流库还是空的</h2>
        <p className="product-page-copy m-0 text-subtext">从空白画布编排一条工作流保存入库，所有项目都能在聊天中按它执行。</p>
        <Button variant="primary" onClick={() => onEdit(null)}>编排一条新工作流</Button>
      </section> : <>
        <WorkflowSearchBox value={search} onChange={setSearch} matched={matched.length} total={all.length} />
        {matched.length === 0 ? <p role="status" className="m-0 text-sm text-subtext">没有匹配「{search.trim()}」的工作流，换个关键词试试。</p> : <div className="grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-sm:grid-cols-1">
          {matched.map(({ draft, source, experts }) => <article key={draft.id} className="capability-card relative flex min-w-0 flex-col rounded-xl border border-border-variant bg-background p-5">
            <button type="button" onClick={() => onEdit(draft.id)} className="m-0 flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-start">
              <CapabilityTile kind="workflow" name={draft.name} size="md" />
              <strong className="product-page-card-title mt-4 break-words line-clamp-2">{draft.name}</strong>
              <span className="product-page-copy mt-2 break-words text-subtext">{source} · {draft.tasks.length} 个任务 · {experts} 位专家</span>
              <span className="mt-1 text-xs text-muted">更新于 {timeAgo(draft.updatedAt)}</span>
            </button>
            <div className="absolute end-4 top-4">
              <IconButton size="small" aria-label={`删除 ${draft.name}`} title="删除" disabled={busyId === draft.id} onClick={() => void removeDraft(draft)}><Trash2 size={14} /></IconButton>
            </div>
          </article>)}
        </div>}
      </>}
    </div>
  </div>}
  </div>;
}
