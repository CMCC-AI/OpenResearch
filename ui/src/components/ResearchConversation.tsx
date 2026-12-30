import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, CheckCircle2, ChevronDown, Circle, CircleDot, CircleStop, Diamond, FileText, ShieldCheck } from "lucide-react";
import { artifactUrl, getArtifactFileText, interruptChat, reopenHumanTask, type ChatMessage } from "../api";
import type { ChatState } from "../queries/chatState";
import { queryClient, workspaceKey } from "../queries/client";
import { useChatState } from "../queries/chatStore";
import { activePath } from "../transcriptTree";
import { m } from "../paraglide/messages.js";
import { expertRoles, researchArtifactLabel, researchAttention, researchConversationNotices, researchDeliveryConfirmed, researchDisplayContent, researchFileSize, researchProgress, researchTaskStatus, resolveArtifactLinkPath, type ResearchStudy, type ResearchTask, type ResearchTaskStatus, type WorkflowState } from "../research";
import { researchTimelineActive } from "../researchTimeline";
import { formatTaskTiming } from "../taskTiming";
import { useNow } from "../useNow";
import { agentAvatarSrc } from "../workflow/agentAvatar";
import { sha256Hex } from "../product/sha256";
import type { TabOpenIntent } from "../tabPreview";
import { Button, Spinner } from "./ui";
import { Md } from "./Md";
import { ResearchPanel } from "./ResearchPanel";
import { HumanSubmitForm } from "./ResearchWorkflowParts";
import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";

type ExpertRenderer = (message: ChatMessage, sessionId: string, running: boolean) => ReactNode;

function StateIcon({ state }: { state: WorkflowState }) {
  const Icon = state === "completed" ? CheckCircle2 : state === "running" ? CircleDot : state === "blocked" ? ShieldCheck : Circle;
  return <Icon size={16} className={`shrink-0 ${state === "running" ? "animate-pulse motion-reduce:animate-none" : ""}`} aria-hidden="true" />;
}

/** 行本身保持中性，只用图标颜色提示任务状态，避免整张卡片被状态色淹没。 */
const stateTextTone: Record<WorkflowState, string> = {
  completed: "text-accent-green",
  running: "text-primary",
  blocked: "text-accent-amber",
  waiting: "text-subtext",
  optional: "text-muted",
  stopped: "text-subtext",
};

/** The expert's own replies on its active branch, oldest first. */
function expertMessages(state: ChatState, sessionId: string): ChatMessage[] {
  return activePath(state.messagesBySession[sessionId] ?? [], state.activeLeafBySession[sessionId]).filter(message => message.role === "assistant");
}

/** Reads original, persisted child messages; SSE updates the existing query cache.
 * `live` marks a task the plan still calls running, so its last call keeps its
 * in-progress treatment even when the child session's busy flag lags behind. */
function ExpertTranscript({ projectId, sessionId, renderMessage, live = false }: { projectId: string; sessionId: string; renderMessage: ExpertRenderer; live?: boolean }) {
  const [state, , history] = useChatState(projectId, sessionId);
  return <ExpertTranscriptView state={state} history={history} sessionId={sessionId} renderMessage={renderMessage} live={live} />;
}

function ExpertTranscriptView({ state, history, sessionId, renderMessage, live = false }: { state: ChatState; history: ReturnType<typeof useChatState>[2]; sessionId: string; renderMessage: ExpertRenderer; live?: boolean }) {
  const messages = expertMessages(state, sessionId);
  if (history.isPending) return <p role="status" className="flex items-center gap-2 text-sm text-subtext"><Spinner />{m.rconv_loading_records()}</p>;
  if (history.error) return <div role="alert" className="text-sm text-accent-red">{m.rconv_records_failed()}<Button size="small" onClick={() => void history.refetch()}>{m.app_retry()}</Button></div>;
  return <div className="flex flex-col gap-4">{messages.length ? messages.map(message => <div key={message.id} data-expert-message-id={message.id}>{renderMessage(message, sessionId, (live || state.busySessions.has(sessionId)) && message === messages.at(-1))}</div>) : <p role="status" className="m-0 text-sm text-subtext">{m.rconv_waiting_progress()}</p>}</div>;
}

/** 专家最新的一句说明：从最后一条回复往前找第一段有字的正文。 */
function latestExpertLine(messages: ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const parts = messages[index].parts;
    for (let part = parts.length - 1; part >= 0; part--) {
      const text = parts[part].type === "text" ? parts[part].text?.trim() : "";
      if (text) return text.replace(/\s+/g, " ");
    }
  }
  return null;
}

/** 发言行的正文区：运行中只露最新一句和耗时；展开后，或专家正等着用户回答时，才铺出全程。 */
function ExpertSpeechBody({ projectId, sessionId, renderMessage, live, expanded, startedAt }: { projectId: string; sessionId: string; renderMessage: ExpertRenderer; live: boolean; expanded: boolean; startedAt?: number }) {
  const [state, , history] = useChatState(projectId, sessionId);
  const messages = expertMessages(state, sessionId);
  const awaitingAnswer = messages.some(message => message.parts.some(part => part.type === "prompt" && Boolean(part.prompt) && !part.prompt!.resolved));
  // 时间感只在运行中展示：跑多久（会话创建时刻起算）、最近一次开口离现在多远，卡住时一眼可辨。
  const now = useNow(30000, live);
  const timing = live && startedAt !== undefined ? formatTaskTiming({ startedAt, now, lastOutputAt: messages.length ? messages.at(-1)!.createdAt : null }) : null;
  return <>
    {live && <p className="m-0 truncate text-xs text-subtext">{latestExpertLine(messages) ?? m.rconv_executing()}</p>}
    {timing && <p className="m-0 text-xs text-subtext">{timing}</p>}
    {(expanded || awaitingAnswer) && <div className="rounded-lg bg-surface p-3"><ExpertTranscriptView state={state} history={history} sessionId={sessionId} renderMessage={renderMessage} live={live} /></div>}
  </>;
}

/** 群聊时间线里一位专家的发言：头像加名字，正文是它的话。运行中只露最新一句，展开才看全程；
 * 完成后原位换成总结。专家的提问卡等不得折叠，出现时自动展开。 */
export function ExpertSpeechRow({ projectId, study, task, renderMessage, onOpenSession, onInspectInWorkflow, startedAt }: { projectId: string; study: ResearchStudy; task: ResearchTask; renderMessage: ExpertRenderer; onOpenSession?: (id: string) => void; /** 在右侧流程总览里定位这一步。 */ onInspectInWorkflow?: (taskId: string) => void; /** 专家开口时刻（会话创建时刻）：运行中用它算「已运行多久」。 */ startedAt?: number }) {
  const [expanded, setExpanded] = useState(false);
  const live = task.state === "running";
  const status = researchTaskStatus(study, task);
  const route = task.kind === "route";
  const name = taskDisplayName(task);
  // 分流节点没有总结，它的话就是判了哪条分支、依据是什么。
  const summary = live ? null : task.summary?.trim() || (status.headline ? [status.headline, status.detail].filter(Boolean).join("\n\n") : null);
  const avatar = route ? null : agentAvatarSrc(task.agent?.id ?? task.role);
  // 小标只放状态词：分流节点的完整判定（走了哪条分支、依据）留在正文里，不挤占名字。
  const pill = status.headline ? m.rconv_decided_pill() : status.state === "blocked" ? m.rconv_blocked_pill() : status.label;
  return <div className="expert-speech flex min-w-0 flex-col" data-expert-task-id={task.id} data-speaker-name={name}>
    <div className="flex items-center gap-2.5">
      {route ? <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary-subtle text-primary"><Diamond size={14} aria-hidden="true" /></span>
        : avatar ? <img src={avatar} alt="" width={28} height={28} className="size-7 shrink-0 rounded-lg" />
          : <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface text-subtext"><Bot size={14} aria-hidden="true" /></span>}
      <strong className="min-w-0 truncate text-sm font-medium text-text">{name}</strong>
      <span role="status" title={status.label} className={`ms-auto inline-flex min-w-0 shrink items-center gap-1 truncate rounded-full bg-background px-2 py-0.5 text-xs ${stateTextTone[status.state]}`}><StateIcon state={status.state} /><span className="truncate">{pill}</span></span>
    </div>
    <div className="mt-1.5 flex min-w-0 flex-col gap-2 ps-9">
      {(live || expanded) && task.sessionId && <ExpertSpeechBody projectId={projectId} sessionId={task.sessionId} renderMessage={renderMessage} live={live} expanded={expanded} startedAt={startedAt} />}
      {summary && <div className={`min-w-0 text-sm leading-relaxed text-text${expanded ? "" : " line-clamp-4"}`}><Md text={summary} /></div>}
      {status.state === "blocked" && <p className="m-0 text-xs text-accent-amber">{status.label}</p>}
      {!summary && !live && status.state !== "blocked" && <p className="m-0 text-sm text-subtext">{status.label}</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {task.sessionId && <button type="button" data-work-toggle aria-expanded={expanded} onClick={() => setExpanded(value => !value)} className="text-subtext hover:text-text">{expanded ? m.rconv_collapse_all() : m.rconv_expand_all()}</button>}
        {task.sessionId && onOpenSession && <button type="button" className="text-primary hover:underline" onClick={() => onOpenSession(task.sessionId!)}>{route ? m.rconv_view_route_chat() : m.rconv_open_expert_chat()}</button>}
        {onInspectInWorkflow && <button type="button" className="text-subtext hover:text-text" onClick={() => onInspectInWorkflow(task.id)}>{m.rconv_inspect_in_workflow()}</button>}
      </div>
    </div>
  </div>;
}

/** 产物文件按需读取工作区现况，打开折叠时才请求，并校验内容与验收哈希一致。 */
function useArtifactText(projectId: string, studyId: string, artifact: ResearchTask["artifacts"][number], enabled: boolean) {
  return useQuery({
    queryKey: workspaceKey("getArtifactFileText", projectId, studyId, artifact.path, artifact.sha256),
    enabled,
    queryFn: async ({ signal }) => {
      const file = await getArtifactFileText(projectId, `research/${studyId}/${artifact.path}`, signal);
      if (!file) throw new Error(m.rconv_artifact_missing());
      if (!file.binary && !file.truncated && await sha256Hex(new TextEncoder().encode(file.content)) !== artifact.sha256) throw new Error(m.rconv_artifact_changed());
      // 交接用的 YAML frontmatter 不进入阅读视图；哈希仍按原文校验，下载也保留原文。
      return file.binary ? file : { ...file, content: researchDisplayContent(file.content) };
    },
    staleTime: Infinity,
  });
}

/** 报告内图片只解析到本次验收登记过的产物路径，外链原样放行。 */
function artifactImageResolver(projectId: string, studyId: string, artifact: ResearchTask["artifacts"][number], paths: Set<string>) {
  return (src: string) => {
    if (/^https?:\/\//i.test(src)) return [{ url: src, resolveAsset: () => null }];
    let candidate = src;
    try { candidate = decodeURIComponent(src); } catch { /* Keep literal registered paths. */ }
    if (!paths.has(candidate)) {
      const base = artifact.path.split("/").slice(0, -1);
      for (const segment of candidate.split("/")) {
        if (segment === "..") { if (!base.length) return []; base.pop(); }
        else if (segment && segment !== ".") base.push(segment);
      }
      candidate = base.join("/");
    }
    return paths.has(candidate) ? [{ url: artifactUrl(projectId, `research/${studyId}/${candidate}`), resolveAsset: () => null }] : [];
  };
}

/** 产物正文里的相对链接解析到验收登记过的产物路径；命中时返回 `artifacts/` 前缀的
 * 研究产物路径交给文件面板，未命中的链接保持纯文本。 */
function artifactLinkResolver(studyId: string, currentPath: string, paths: Set<string>) {
  return (href: string): string | null => {
    const resolved = resolveArtifactLinkPath(href, currentPath, paths);
    return resolved ? `artifacts/research/${studyId}/${resolved}` : null;
  };
}

function ArtifactBody({ projectId, studyId, artifact, paths, query, contentClassName, onOpenArtifactFile }: { projectId: string; studyId: string; artifact: ResearchTask["artifacts"][number]; paths: Set<string>; query: ReturnType<typeof useArtifactText>; contentClassName?: string; onOpenArtifactFile?: (path: string, intent: TabOpenIntent) => void }) {
  const readOnly = useReadOnlyWorkspace();
  if (query.isPending) return <p role="status" className="text-sm text-subtext">{m.rconv_loading_artifact()}</p>;
  if (query.error) return <div role="alert" className="text-sm text-accent-red">{query.error.message}<Button size="small" onClick={() => void query.refetch()}>{m.app_retry()}</Button></div>;
  if (query.data?.binary) return <p className="text-sm text-subtext">{m.rconv_binary_format()}</p>;
  return <>
    <div className={`file-view-md min-w-0${contentClassName ? ` ${contentClassName}` : ""}`}><Md text={query.data?.content ?? ""} inert={Boolean(readOnly)} resolveImageSrc={artifactImageResolver(projectId, studyId, artifact, paths)} onOpenFile={onOpenArtifactFile ? (path, _line, _exp, _ref, intent) => onOpenArtifactFile(path, intent) : undefined} resolveFilePath={onOpenArtifactFile ? artifactLinkResolver(studyId, artifact.path, paths) : undefined} /></div>
    {query.data?.truncated && <p className="m-0 text-xs text-subtext">{m.rconv_partial_content()}</p>}
  </>;
}

function taskDisplayName(task: ResearchTask): string {
  if (task.agent?.name) return task.agent.name;
  if (task.role && expertRoles[task.role]) return expertRoles[task.role];
  if (task.kind === "route") return m.rconv_kind_route();
  if (task.kind === "human") return m.rconv_kind_human();
  if (task.kind === "experiment") return m.rconv_kind_exp();
  return task.role || task.id;
}

/** 产物卡片：以研究里的角色命名文件，路径和大小放在次要位置，默认不打扰阅读。 */
function ResearchArtifact({ projectId, studyId, artifact, paths, onOpenArtifactFile, defaultOpen = false, label, deliverable = true }: { projectId: string; studyId: string; artifact: ResearchTask["artifacts"][number]; paths: Set<string>; onOpenArtifactFile?: (path: string, intent: TabOpenIntent) => void; defaultOpen?: boolean; label?: string; deliverable?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const readOnly = useReadOnlyWorkspace();
  const path = `research/${studyId}/${artifact.path}`;
  const query = useArtifactText(projectId, studyId, artifact, open);
  const meta = [artifact.path, researchFileSize(artifact.bytes)].filter(Boolean).join(" · ");
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} data-artifact-path={artifact.path} className="group min-w-0">
    <summary className="flex cursor-pointer list-none items-center gap-2.5 py-2 [&::-webkit-details-marker]:hidden">
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-surface text-subtext"><FileText size={14} aria-hidden="true" /></span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm text-text">{label ?? researchArtifactLabel(artifact.path)}</span>
          {!deliverable && <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-xs text-subtext">{m.rconv_process_record()}</span>}
        </span>
        <span className="mt-0.5 block truncate text-xs text-subtext">{meta}</span>
      </span>
      <ChevronDown size={14} className={`shrink-0 text-subtext transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden="true" />
    </summary>
    <div className="flex flex-col gap-2 pb-3 ps-9">
      <ArtifactBody projectId={projectId} studyId={studyId} artifact={artifact} paths={paths} query={query} contentClassName="max-h-96 overflow-y-auto rounded-lg bg-surface p-3" onOpenArtifactFile={onOpenArtifactFile} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {onOpenArtifactFile && <button type="button" className="text-primary hover:underline" onClick={() => onOpenArtifactFile(`artifacts/${path}`, "preview")}>{m.rconv_open_in_files()}</button>}
        {!readOnly && <a className="text-primary hover:underline" href={artifactUrl(projectId, path)} download>{m.rconv_download_source()}</a>}
      </div>
    </div>
  </details>;
}

function historicalStatus(task: ResearchTask): ResearchTaskStatus {
  return { state: task.state === "completed" ? "completed" : "stopped", label: m.rconv_hist_label({ status: task.state === "completed" ? m.rconv_hist_accepted() : task.state === "running" ? m.rconv_hist_running() : m.rconv_hist_incomplete() }) };
}

/** One checklist row per expert task; running rows expand to the live transcript, finished ones stay collapsed. */
function TaskRow({ projectId, study, task, version, renderMessage, onOpenArtifactFile, delivered = false }: { projectId: string; study: ResearchStudy; task: ResearchTask; version: number; renderMessage: ExpertRenderer; onOpenArtifactFile?: (path: string, intent: TabOpenIntent) => void; delivered?: boolean }) {
  const readOnly = useReadOnlyWorkspace();
  const current = version === study.plans.at(-1)?.version;
  // 等待用户的人工任务直接在对话里展开提交框；历史计划或已结束的研究不再开放提交。
  const humanAwaiting = current && task.kind === "human" && task.state === "awaiting" && study.status !== "stopped";
  const canReopen = current && !readOnly && task.kind === "human" && task.state === "completed" && study.status === "active" && !delivered;
  const [expanded, setExpanded] = useState(current && (task.state === "running" || Boolean(humanAwaiting)));
  const [processOpen, setProcessOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  async function actReopen() {
    setReopening(true); setReopenError(null);
    try {
      await reopenHumanTask(study.id, task.id);
      setConfirmReopen(false);
      await queryClient.invalidateQueries({ queryKey: workspaceKey("researchStudy", study.sessionId) });
    } catch (error) {
      setReopenError(error instanceof Error ? error.message : String(error));
    } finally {
      setReopening(false);
    }
  }
  const status = current ? researchTaskStatus(study, task) : historicalStatus(task);
  const name = taskDisplayName(task);
  const canExpand = Boolean(humanAwaiting || task.sessionId || task.summary || task.verdict?.status === "blocked" || task.artifacts.length);
  const open = expanded && canExpand;
  const runningLive = current && task.state === "running";
  const paths = new Set(study.plans.find(plan => plan.version === version)?.tasks.flatMap(item => item.artifacts.map(file => file.path)) ?? []);
  const counters = `${(task.reworkCount ?? 0) > 0 ? m.rconv_rework_suffix({ count: task.reworkCount ?? 0 }) : ""}${(task.attempts ?? 0) > 0 ? m.rconv_retry_suffix({ count: task.attempts ?? 0 }) : ""}`;
  // 状态文案长短不定（人工任务的简介、分流判定的依据）：宽行里标题按需占宽、最多 65%，状态拿走其余空间，
  // 放不下才省略；行本身不够宽（窄视口，或宽视口里的窄栏）时状态排到标题下方完整换行。
  // 长说明（detail）另起一行；图标与箭头对齐标题行，不随行高漂移。
  // 容器查询只对子元素生效，所以断点类都放在行内各块上；行内排布时标题列至少 24px 高，
  // 单行行高保持 44px（原先由图标行框撑出的约 43px）。
  const headline = status.headline ?? status.label;
  const header = <>
    <span className={`flex h-5 shrink-0 self-start items-center ${stateTextTone[status.state]}`}><StateIcon state={status.state} /></span>
    <span className="min-w-0 flex-1 sm:@md:min-h-6">
      <span className="grid grid-cols-1 items-baseline gap-x-3 sm:@md:grid-cols-[fit-content(65%)_minmax(0,1fr)]">
        <strong className="min-w-0 break-words text-sm font-medium text-text">{name}</strong>
        <span className="hidden min-w-0 truncate text-end text-xs text-subtext sm:@md:block" role="status">{headline}{counters}</span>
      </span>
      <span className="mt-0.5 flex items-center gap-1.5 break-words text-xs text-subtext sm:@md:hidden" role="status">{headline}{counters}</span>
      {status.detail && <span className="mt-0.5 block break-words text-xs leading-relaxed text-subtext">{status.detail}</span>}
    </span>
    <span className="flex h-5 shrink-0 self-start items-center"><ChevronDown size={14} className={`shrink-0 text-subtext transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden="true" /></span>
  </>;
  return <li data-research-task-id={task.id} aria-label={m.rconv_task_aria({ name })} className="min-w-0">
    {canExpand ? <button type="button" aria-expanded={open} onClick={() => setExpanded(value => !value)} className="@container flex w-full items-center gap-2.5 px-3 py-2.5 text-start transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-primary">{header}</button> : <div className="@container flex w-full items-center gap-2.5 px-3 py-2.5">{header}</div>}
    {open && <div className="flex flex-col gap-3 border-t border-border-variant px-3 py-3">
      <div className="flex min-w-0 items-start gap-3">
        <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap text-sm leading-relaxed text-subtext">{task.brief}</p>
        {runningLive && task.sessionId && !readOnly && <Button size="small" variant="ghost" disabled={cancelling} className="shrink-0" onClick={() => {
          setCancelling(true); setCancelError(null);
          void interruptChat(task.sessionId!).catch(error => { setCancelError(error instanceof Error ? error.message : String(error)); }).finally(() => { setCancelling(false); void queryClient.invalidateQueries({ queryKey: workspaceKey("researchStudy", study.sessionId) }); });
        }}><CircleStop size={13} aria-hidden="true" />{cancelling ? m.rconv_stopping() : m.rconv_stop_expert()}</Button>}
      </div>
      {humanAwaiting && !readOnly && <HumanSubmitForm study={study} task={task} />}
      {cancelError && <p role="alert" className="m-0 text-sm text-accent-red">{m.rconv_stop_failed({ error: cancelError })}</p>}
      {task.verdict?.status === "blocked" && <p role="status" className="m-0 text-sm text-accent-amber">{m.rconv_action_needed({ reasons: task.verdict.reasons.join("; ") })}</p>}
      {task.summary && <div className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface p-3"><span className="text-xs text-subtext">{m.rconv_expert_summary()}</span><div className="min-w-0 text-sm leading-relaxed text-text"><Md text={task.summary} /></div></div>}
      {current && task.kind === "human" && task.state === "completed" && delivered && study.status === "active" && <p className="m-0 text-xs text-subtext">{m.rconv_delivered_edit_hint()}</p>}
      {canReopen && <div className="flex flex-col gap-2">
        {confirmReopen ? <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-amber-subtle p-2.5 text-xs">
          <span className="min-w-0 flex-1">{m.rconv_reopen_warning()}</span>
          <Button size="small" disabled={reopening} onClick={() => void actReopen()}>{reopening ? m.rconv_reopening() : m.rconv_confirm_reopen()}</Button>
          <Button size="small" variant="ghost" disabled={reopening} onClick={() => setConfirmReopen(false)}>{m.confirm_cancel()}</Button>
        </div> : <Button size="small" variant="ghost" className="self-start" onClick={() => setConfirmReopen(true)}>{m.rconv_edit_step()}</Button>}
        {reopenError && <p role="alert" className="m-0 text-xs text-accent-red">{m.rconv_reopen_failed({ error: reopenError })}</p>}
      </div>}
      {task.artifacts.length > 0 && <div className="flex min-w-0 flex-col divide-y divide-border-variant">
        {task.artifacts.map(artifact => <ResearchArtifact key={artifact.sha256 + artifact.path} projectId={projectId} studyId={study.id} artifact={artifact} label={researchArtifactLabel(artifact.path)} paths={paths} onOpenArtifactFile={onOpenArtifactFile} />)}
      </div>}
      {task.sessionId && (runningLive ? <ExpertTranscript projectId={projectId} sessionId={task.sessionId} renderMessage={renderMessage} live /> : <details open={processOpen} onToggle={event => setProcessOpen(event.currentTarget.open)}><summary className="cursor-pointer text-xs text-subtext">{m.rconv_exec_log()}</summary>{processOpen && <div className="mt-2"><ExpertTranscript projectId={projectId} sessionId={task.sessionId} renderMessage={renderMessage} /></div>}</details>)}
    </div>}
  </li>;
}

export function ResearchConversation({ projectId, study, renderMessage, onInspect, onOpenArtifactFile }: { projectId: string; study: ResearchStudy; renderMessage: ExpertRenderer; onInspect?: () => void; onOpenArtifactFile?: (path: string, intent: TabOpenIntent) => void }) {
  const plan = study.plans.at(-1);
  const tasks = plan?.tasks ?? [];
  const progress = researchProgress(study);
  const delivered = researchDeliveryConfirmed(study);
  // 计划还没开始时，每个任务都显示同一条「等待确认」：折成一行摘要，展开才看名单。
  const notStarted = tasks.length > 0 && tasks.every(task => task.state === "pending" && !task.sessionId && !(task.reworkCount ?? 0));
  const sharedStatus = notStarted ? [...new Set(tasks.map((task) => researchTaskStatus(study, task).label))] : [];
  const taskList = <ol className="m-0 flex list-none flex-col divide-y divide-border-variant p-0" data-research-task-list>{tasks.map(task => <TaskRow key={`${plan!.version}:${task.id}:${task.sessionId ?? "pending"}`} projectId={projectId} study={study} task={task} version={plan!.version} renderMessage={renderMessage} onOpenArtifactFile={onOpenArtifactFile} delivered={delivered} />)}</ol>;
  // 群聊时间线（已绑定工作流）：专家的话在时间线里，过程与确认记录在右侧栏；
  // 这里只留需要你动手的内容，没有就不占一行。
  const timeline = researchTimelineActive(study);
  const actionable = tasks.filter(task => task.kind === "human" && task.state === "awaiting" && study.status !== "stopped");
  const notices = researchConversationNotices(study, !timeline);
  if (timeline && !delivered && !notices && actionable.length === 0) return null;
  return <section aria-label={m.rconv_workflow_aria()} className={`flex min-w-0 flex-col gap-4${timeline ? "" : " rounded-xl border border-border-variant bg-surface p-4"}`} onClickCapture={event => { if (event.target instanceof Element && event.target.closest("summary")) onInspect?.(); }}>
    {!timeline && <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-sm font-semibold text-text">{plan?.workflowSource?.name ?? m.rconv_default_title()}{plan && study.plans.length > 1 ? m.rconv_plan_ver_suffix({ version: plan.version }) : ""}</strong>
      <span role="status" className="rounded-full bg-background px-2 py-0.5 text-xs text-subtext">{researchAttention(study)}</span>
    </div>}
    {!timeline && progress.total > 0 && !notStarted && <div className="flex items-center gap-3"><div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-background" role="progressbar" aria-label={m.rconv_progress_aria()} aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.completed}><div className="h-full rounded-full bg-primary" style={{ width: `${progress.completed / progress.total * 100}%` }} /></div><span className="shrink-0 text-xs text-subtext">{m.rconv_steps_done({ done: progress.completed, total: progress.total })}</span></div>}
    <ResearchPanel placement="conversation" sessionId={study.sessionId} disabled={false} records={!timeline} />
    {timeline ? (actionable.length > 0 && <ol className="m-0 flex list-none flex-col divide-y divide-border-variant overflow-hidden rounded-lg border border-border-variant bg-background p-0" data-research-action-list aria-label={m.rconv_action_list_aria()}>{actionable.map(task => <TaskRow key={`${plan!.version}:${task.id}`} projectId={projectId} study={study} task={task} version={plan!.version} renderMessage={renderMessage} onOpenArtifactFile={onOpenArtifactFile} delivered={delivered} />)}</ol>) : tasks.length ? (notStarted
      ? <details className="group min-w-0 overflow-hidden rounded-lg border border-border-variant bg-background">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm text-subtext [&::-webkit-details-marker]:hidden">
          <Circle size={16} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{m.rconv_steps_count({ count: tasks.length })}{sharedStatus.length === 1 ? ` · ${sharedStatus[0]}` : m.rconv_not_started()}</span>
          <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="border-t border-border-variant">{taskList}</div>
      </details>
      : <div className="overflow-hidden rounded-lg border border-border-variant bg-background">{taskList}</div>) : plan && <p role="status" className="m-0 text-sm text-subtext">{m.rconv_waiting_experts()}</p>}
  </section>;
}
