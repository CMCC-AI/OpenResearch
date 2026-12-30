import { useId, useRef } from "react";
import { CircleAlert, Crosshair } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Button } from "../components/ui";
import { useDialogFocus } from "../components/useDialogFocus";
import type { WorkflowDraftIssue } from "./model";

/** 工作流设计失败的统一弹窗：AI 排流程失败 / 校验不过 / 保存失败共用。
 *  校验不过按设计稿呈现：浅红编号问题卡 + 右侧「去定位」，底部「取消 + 去修改」。 */
export function WorkflowIssueDialog({ title, message, issues, closeLabel = m.wf_ab_close(), cancelLabel, retryLabel, onRetry, onLocate, onClose }: {
  title: string;
  /** 一句话原因（生成、保存失败用）。 */
  message?: string;
  /** 问题清单（校验不过用）。 */
  issues?: WorkflowDraftIssue[];
  closeLabel?: string;
  /** 次按钮文案；提供时主按钮执行去修改（跳到首个可定位问题），取消按钮仅关窗。 */
  cancelLabel?: string;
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
  const goEdit = () => {
    const first = issues?.find((issue) => issue.taskIds?.length);
    if (first && onLocate) {
      locate(first);
      return;
    }
    close();
  };
  return <div className="modal-backdrop fixed inset-0 z-100 flex items-center justify-center overflow-y-auto bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} tabIndex={-1}
      className="modal w-125 max-w-full overflow-hidden rounded-2xl border border-border bg-background text-text shadow-modal">
      <div className="px-10 pt-8">
        <h2 id={titleId} className="m-0 flex items-center gap-2.5 text-base leading-6 font-semibold"><CircleAlert size={18} className="shrink-0 text-accent-red" aria-hidden="true" />{title}</h2>
      </div>
      <div id={descriptionId} className="text-sm leading-6 text-subtext">
        {message && <p className="mx-6 mt-4 mb-0">{message}</p>}
        {!!issues?.length && <ul className="m-0 mt-4 flex max-h-72 list-none flex-col gap-2 overflow-y-auto px-6 py-0">
          {issues.map((issue, index) => <li key={`${index}-${issue.message}`} className="flex items-start justify-between gap-3 rounded-xl bg-accent-red-subtle px-4 py-4">
            <span className="min-w-0 break-words"><span aria-hidden="true">{index + 1} </span>{issue.message}</span>
            {issue.taskIds?.length && onLocate && <Button size="small" variant="ghost" className="h-6 rounded-md px-1 font-normal text-accent-red [&:hover:not(:disabled)]:bg-transparent [&:hover:not(:disabled)]:text-accent-red" aria-label={m.wf_iss_locate_aria({ msg: issue.message })} onClick={() => locate(issue)}><Crosshair size={16} aria-hidden="true" />{m.wf_iss_go_locate()}</Button>}
          </li>)}
        </ul>}
      </div>
      <div className="mt-8 flex items-center justify-end gap-2 border-t border-border px-4 py-4">
        {retryLabel && onRetry ? <>
          <Button data-initial-focus className="h-9 rounded-xl px-4 font-normal" onClick={close}>{closeLabel}</Button>
          <Button variant="primary" className="h-9 rounded-xl px-4 font-normal" onClick={onRetry}>{retryLabel}</Button>
        </> : cancelLabel ? <>
          <Button data-initial-focus className="h-9 rounded-xl px-4 font-normal" onClick={close}>{cancelLabel}</Button>
          <Button variant="primary" className="h-9 rounded-xl px-4 font-normal" onClick={goEdit}>{closeLabel}</Button>
        </> : <Button data-initial-focus className="h-9 rounded-xl px-4 font-normal" onClick={close}>{closeLabel}</Button>}
      </div>
    </div>
  </div>;
}
