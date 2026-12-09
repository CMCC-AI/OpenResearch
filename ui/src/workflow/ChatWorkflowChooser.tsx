import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Workflow } from "lucide-react";
import { listWorkflows } from "../api";
import { workspaceKey } from "../queries/client";
import { Button, IconButton, Spinner } from "../components/ui";
import { ErrorState } from "../components/ErrorState";
import { workflowConversationRequest } from "./conversation";
import { WorkflowSearchBox } from "./WorkflowSearch";
import { searchWorkflows } from "./model";

export function ChatWorkflowChooser({ disabled, onChoose }: { disabled: boolean; onChoose: (request: string) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = useQuery({ queryKey: workspaceKey("workflowList"), queryFn: ({ signal }) => listWorkflows(signal), enabled: open });
  const matched = searchWorkflows(query.data ?? [], search);
  return <div className="relative shrink-0" onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); } }}>
    <IconButton type="button" disabled={disabled} aria-label="选择工作流" title="选择工作流" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(value => !value)}><Workflow size={16} /></IconButton>
    {open && <div role="dialog" aria-label="选择已有工作流" className="absolute bottom-full start-0 z-50 mb-2 flex max-h-80 w-64 flex-col gap-2 overflow-y-auto rounded-md border border-border bg-background p-3 shadow-dropdown">
      <div className="flex items-center justify-between gap-2"><strong className="text-sm font-normal">选择工作流</strong><Button size="small" variant="ghost" onClick={() => setOpen(false)}>关闭</Button></div>
      <p className="m-0 text-xs text-subtext">选好后在聊天中描述目标和约束。</p>
      {query.isPending ? <span role="status" className="flex gap-2 text-sm"><Spinner />正在读取…</span> : query.error ? <ErrorState compact title="工作流读取失败" detail={query.error.message} onRetry={() => void query.refetch()} /> : !query.data?.length ? <p className="m-0 text-sm text-subtext">还没有保存的工作流，可先到「我的工作流」中创建。</p> : <>
        <WorkflowSearchBox value={search} onChange={setSearch} matched={matched.length} total={query.data.length} onKeyDown={(event) => event.stopPropagation()} />
        {matched.length === 0 ? <p className="m-0 text-sm text-subtext">没有匹配「{search.trim()}」的工作流，换个关键词试试。</p> : matched.map(workflow => <button key={workflow.id} type="button" className="min-h-11 rounded-md px-2 py-2 text-start text-sm hover:bg-surface" onClick={() => { onChoose(workflowConversationRequest(workflow)); setOpen(false); }}>{workflow.name}<span className="mt-1 block text-xs text-subtext">{workflow.tasks.length} 个任务</span></button>)}
      </>}
    </div>}
  </div>;
}
