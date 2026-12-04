import type { ReactNode } from "react";

/** 表单分区：标题 + 装饰标记 + 右侧动作/计数徽章，分区只靠留白；说明文字能省则省。
 * Agents 抽屉与工作流属性面板共用同一套分区头（alphadata 式排版的项目内基准）。 */
export function FormSection({ title, hint, action, count, children }: {
  title: string;
  hint?: string;
  /** 标题行右侧的内联操作（如分流「判断标准」的 AI 润色按钮），与计数并排。 */
  action?: ReactNode;
  count?: string;
  children: ReactNode;
}) {
  return <section className="flex flex-col gap-3">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h3 className="agent-section-title">
        <span className="agent-section-mark" aria-hidden="true" />
        {title}
        {hint && <span className="ms-2 text-xs font-normal text-subtext">{hint}</span>}
      </h3>
      {(action || count) && <div className="flex min-w-0 items-center gap-2">{action}{count && <span className="agent-section-count">{count}</span>}</div>}
    </div>
    {children}
  </section>;
}

/** 空态引导：浅底圆角提示块写明下一步该做什么，不渲染空勾选组、也不再套虚线框。 */
export function EmptyHint({ children }: { children: ReactNode }) {
  return <p className="m-0 rounded-lg bg-canvas px-3 py-2.5 text-xs leading-relaxed text-subtext">{children}</p>;
}
