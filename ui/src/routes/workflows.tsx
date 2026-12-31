import { lazy, Suspense } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { m } from "../paraglide/messages.js";
import { PlatformFrame } from "../product/ProductNav";

// 工作室（画布/AI 生成/能力库）只在 /workflows 路由需要；懒加载让主入口
// 不背这块体积，CI 的 UI entry budget 才守得住。
const WorkflowStudio = lazy(() => import("../workflow/WorkflowStudio").then((module) => ({ default: module.WorkflowStudio })));

export const Route = createFileRoute("/workflows")({
  validateSearch: (search: Record<string, unknown>): { draftId?: string } => ({
    draftId: typeof search.draftId === "string" && search.draftId.trim() ? search.draftId.trim() : undefined,
  }),
  component: WorkflowPage,
});

function WorkflowPage() {
  const navigate = useNavigate();
  const { draftId } = Route.useSearch();
  return <PlatformFrame>
    <div className="flex min-h-0 flex-1 flex-col"><Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-sm text-subtext">{m.wf_page_loading()}</div>}><WorkflowStudio initialDraftId={draftId} onBackToLibrary={() => void navigate({ to: "/workflows", search: {} })} onOpenSession={(sessionId, projectId) => {
      void navigate({ to: "/projects/$projectId/tasks/$sessionId", params: { projectId, sessionId } });
    }} onOpenChats={() => void navigate({ to: "/projects" })} /></Suspense></div>
  </PlatformFrame>;
}
