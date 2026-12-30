import { CircleAlert } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Button } from "./ui";

/** 读取失败的统一错误状态：图标圆底 + 标题 + 原因 + 重试，替换各页一行红字的报错块。
 *  compact 用于右侧栏、弹层等窄容器；红色只落在小图标与圆底上，不铺整块状态色。 */
export function ErrorState({ title, detail, onRetry, retryLabel = m.error_retry_default(), compact = false }: {
  title: string;
  /** 一行失败原因（error.message），取不到时省略。 */
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
}) {
  return <div role="alert" className={`flex flex-1 flex-col items-center justify-center gap-2 text-center ${compact ? "p-5" : "p-8"}`}>
    <span className={`flex shrink-0 items-center justify-center rounded-full bg-accent-red-subtle text-accent-red ${compact ? "size-8" : "size-10"}`}><CircleAlert size={compact ? 16 : 20} aria-hidden="true" /></span>
    <p className="m-0 text-sm font-medium text-text">{title}</p>
    {detail && <p className="m-0 max-w-96 text-xs leading-5 break-all text-subtext">{detail}</p>}
    {onRetry && <Button size="small" className="mt-1" onClick={onRetry}>{retryLabel}</Button>}
  </div>;
}
