import { useId, useRef } from "react";
import { Crosshair, TriangleAlert } from "lucide-react";
import { Button } from "../components/ui";
import { useDialogFocus } from "../components/useDialogFocus";
import type { WorkflowDraftIssue } from "./model";

/** 工作流设计失败的统一弹窗：AI 排流程失败 / 校验不过 / 保存失败共用。
 *  单条原因走 message，问题清单走 issues；带 taskIds 的条目可「定位」到画布对应节点。 */
export function WorkflowIssueDialog({ title, message, issues, closeLabel = "关闭", retryLabel, onRetry, onLocate, onClose }: {
  title: string;
  /** 一句话原因（生成、保存失败用）。 */
  message?: string;
  /** 问题清单（校验不过用）。 */
  issues?: WorkflowDraftIssue[];
  closeLabel?: string;
  retryLabel?: string;
  onRetry?: () => void;
  onLocate?: (issue: WorkflowDraftIssue) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const close = () => onClose();
  useDialogFocus(ref, close);
  const locate = (issue: WorkflowDraftIssue) => {
    onLocate?.(issue);
    // 定位即关窗：模态挡着画布，跳过去就要让用户直接看到节点。
    onClose();
  };
  return <div className="modal-backdrop fixed inset-0 z-100 flex items-center justify-center overflow-y-auto bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} tabIndex={-1}
      className="modal w-100 max-w-full rounded-xl border border-border bg-background p-6 text-text shadow-modal">
      <h2 id={titleId} className="m-0 mb-2.5 flex items-center gap-2.5 text-lg font-semibold"><span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-red-subtle text-accent-red"><TriangleAlert size={16} aria-hidden="true" /></span>{title}</h2>
      <div id={descriptionId} className="text-sm leading-6 text-subtext">
        {message && <p className="m-0">{message}</p>}
        {!!issues?.length && <ul className={`mb-0 flex max-h-72 list-none flex-col gap-1.5 overflow-y-auto p-0 ${message ? "mt-2" : "mt-0"}`}>
          {issues.map((issue, index) => <li key={`${index}-${issue.message}`} className="flex items-start justify-between gap-2">
            <span className="flex min-w-0 items-baseline gap-2"><span aria-hidden="true" className="shrink-0 font-mono text-xs">{index + 1}</span><span className="min-w-0">{issue.message}</span></span>
            {issue.taskIds?.length && onLocate && <Button size="small" variant="ghost" className="shrink-0" aria-label={`定位：${issue.message}`} onClick={() => locate(issue)}><Crosshair size={13} />定位</Button>}
          </li>)}
        </ul>}
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button data-initial-focus onClick={close}>{closeLabel}</Button>
        {retryLabel && onRetry && <Button variant="primary" onClick={onRetry}>{retryLabel}</Button>}
      </div>
    </div>
  </div>;
}
