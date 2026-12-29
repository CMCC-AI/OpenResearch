import { lazy, Suspense } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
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
  // 库页自带页内标题与页签栏，不再叠一条 PlatformFrame 全局页头横幅；编辑器同理。
  return <PlatformFrame>
    <div className="flex min-h-0 flex-1 flex-col"><Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-sm text-subtext">正在打开工作流…</div>}><WorkflowStudio initialDraftId={draftId} onBackToLibrary={() => void navigate({ to: "/workflows", search: {} })} onOpenSession={(sessionId, projectId) => {
      void navigate({ to: "/projects/$projectId/tasks/$sessionId", params: { projectId, sessionId } });
    }} onOpenChats={() => void navigate({ to: "/projects" })} /></Suspense></div>
  </PlatformFrame>;
}
