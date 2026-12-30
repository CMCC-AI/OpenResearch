import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { deleteWorkflow, listWorkflows, timeAgo } from "../api";
import { queryClient, workspaceKey } from "../queries/client";
import { Button, IconButton, showAlert, Spinner } from "../components/ui";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState } from "../components/ErrorState";
import { WorkflowCardIcon } from "./WorkflowCardIcon";
import { WorkflowSearchBox } from "./WorkflowSearch";
import { searchWorkflows, type WorkflowDraft } from "./model";
import { WORKFLOW_EXAMPLES, type WorkflowExample } from "./exampleWorkflows";
export function WorkflowLibrary({ onEdit, onUseExample, examplesDisabled = false }: {
  onEdit: (draftId: string | null) => void;
  /** 点示例卡片：把示例对象交给外层按当前专家清单 build 成草稿进编辑器。 */
  onUseExample?: (example: WorkflowExample) => void;
  /** 专家清单尚未加载完时禁用示例卡，避免按空清单解析占位符后冻进草稿。 */
  examplesDisabled?: boolean;
}) {

  const drafts = useQuery({ queryKey: workspaceKey("workflowList"), queryFn: ({ signal }) => listWorkflows(signal) });

  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkflowDraft | null>(null);
  // 库对全部项目共享：projectId 只记录创建来源，这里仅作展示，不限制查看与编辑。
  const all = drafts.data ?? [];
  const matched = searchWorkflows(all, search).map((draft) => ({ draft, source: draft.projectId === "" ? m.wf_lib_src_global() : m.wf_lib_src_project(), experts: new Set(draft.tasks.map((task) => task.role)).size }));

  function invalidateLibrary() {
    void queryClient.invalidateQueries({ queryKey: workspaceKey("workflowList") });
  }

  async function removeDraft(draft: WorkflowDraft) {
    setBusyId(draft.id);
    try {
      await deleteWorkflow(draft.id);
      invalidateLibrary();
      showAlert(m.wf_lib_deleted_ok(), "success");
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId(null);
    }
  }

  return <div className="flex h-full min-h-0 flex-col bg-background">
    {/* 总览页不再放顶部页签横行；科学工具算子库只在编辑器里与 Agents/Skills/MCP 同级。 */}
    <div className="min-h-0 flex-1 overflow-y-auto px-7 py-10 [@media((max-width:_960px))]:px-5 max-sm:px-4">
    <div className="mx-auto flex w-full max-w-280 flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-4 win-titlebar:pe-38">
        <h1 className="product-page-title m-0">{m.wf_page_title()}</h1>
        <Button variant="primary" size="small" className="shrink-0 rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => onEdit(null)}><Plus size={14} />{m.wf_lib_new_btn()}</Button>
      </header>
      {drafts.isPending ? <p role="status" className="flex items-center gap-2 text-sm text-subtext"><Spinner />{m.wf_lib_loading()}</p> : drafts.error ? <ErrorState title={m.wf_cwc_load_err()} detail={drafts.error.message} onRetry={() => void drafts.refetch()} /> : all.length === 0 ? <section className="wf-empty">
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
          <h2 className="wf-empty-title">{m.wf_lib_empty_title()}</h2>
          <p className="wf-empty-desc">{m.wf_lib_empty_desc()}</p>
        </div>
        <div className="wf-empty-steps">
          <div className="wf-empty-step"><span className="wf-empty-step-num">1</span><span><b>{m.wf_lib_step1_t()}</b><small>{m.wf_lib_step1_d()}</small></span></div>
          <div className="wf-empty-step"><span className="wf-empty-step-num">2</span><span><b>{m.wf_lib_step2_t()}</b><small>{m.wf_lib_step2_d()}</small></span></div>
        </div>
        <Button variant="primary" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => onEdit(null)}><Plus size={14} />{m.wf_lib_new_btn()}</Button>
      </section> : <>
        <WorkflowSearchBox value={search} onChange={setSearch} matched={matched.length} total={all.length} />
        {matched.length === 0 ? <p role="status" className="m-0 text-sm text-subtext">{m.wf_cwc_no_match({ query: search.trim() })}</p> : <div className="grid grid-cols-3 gap-x-6 gap-y-3 max-lg:grid-cols-2 max-sm:grid-cols-1">
          {matched.map(({ draft, source, experts }) => <article key={draft.id} className="capability-card group relative flex min-w-0 flex-col rounded-lg p-4">
            <button type="button" onClick={() => onEdit(draft.id)} className="m-0 flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-start">
              <WorkflowCardIcon name={draft.name} seed={draft.id} />
              <strong className="product-page-card-title mt-3 break-words line-clamp-1">{draft.name}</strong>
              <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                <span>{m.wf_cwc_task_count({ count: draft.tasks.length })}</span>
                <span>{m.wf_lib_expert_count({ count: experts })}</span>
                <span>{source}</span>
                <span>{timeAgo(draft.updatedAt)}</span>
              </span>
            </button>
            <div className="absolute end-3 top-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-100">
              <IconButton size="small" aria-label={m.wf_lib_del_aria({ name: draft.name })} title={m.wf_mcp_delete_btn()} disabled={busyId === draft.id} onClick={() => setRemoving(draft)}><Trash2 size={14} /></IconButton>
            </div>
          </article>)}
        </div>}
      </>}
      <section aria-label={m.wf_lib_examples_title()} className="flex flex-col gap-3">
        <h2 className="m-0 text-sm font-medium text-subtext">{m.wf_lib_examples_title()}</h2>
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 max-sm:grid-cols-1">
          {WORKFLOW_EXAMPLES.map((example) => <article key={example.id} data-example={example.id} className="capability-card relative flex min-w-0 flex-col rounded-lg p-4">
            <button type="button" data-example={example.id} disabled={examplesDisabled} onClick={() => onUseExample?.(example)} className="m-0 flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-start disabled:cursor-wait disabled:opacity-60">
              <WorkflowCardIcon name={example.title} seed={example.id} />
              <strong className="product-page-card-title mt-3 break-words line-clamp-1">{example.title}</strong>
              <span className="mt-1 mb-0 line-clamp-2 text-xs leading-relaxed text-muted">{example.description}</span>
              <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                <span>{m.wf_cwc_task_count({ count: example.taskCount })}</span>
                <span>{m.wf_lib_expert_count({ count: example.expertCount })}</span>
                <span className="rounded-full bg-background px-2 py-0.5 text-subtext">{m.wf_lib_example_badge()}</span>
              </span>
            </button>
          </article>)}
        </div>
      </section>
    </div>
    </div>
    {removing && <ConfirmDialog
      title={m.wf_lib_del_title()}
      description={<>{m.wf_lib_del_desc({ name: removing.name })}</>}
      confirmLabel={m.wf_mcp_delete_btn()}
      danger
      pendingLabel={m.wf_lib_deleting()}
      onConfirm={() => removeDraft(removing)}
      onClose={() => setRemoving(null)}
    />}
  </div>;
}
