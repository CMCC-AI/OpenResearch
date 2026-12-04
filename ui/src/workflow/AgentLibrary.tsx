import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Bot, CheckCircle2, Circle, CircleDot, Plus, Search, Sparkles, Trash2, X } from "lucide-react";
import { createWorkflowAgent, deleteWorkflowAgent, generateWorkflowAgentDraft, updateWorkflowAgent } from "../api";
import { createClientTurnId } from "../clientTurnId";
import { buildAgentPromptSnippetForOperators, type ScientificOperator } from "./scientificOperators";
import { onAgentDraftProgress } from "../events";
import { useDialogFocus } from "../components/useDialogFocus";
import { Badge, Button, IconButton, Input, showAlert, Spinner } from "../components/ui";
import { useLocale } from "../locale";
import { agentAvatarSrc } from "./agentAvatar";
import { agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, expertGroupRank, type AgentDisplay } from "./agentDisplay";
import type { WorkflowAgent, WorkflowAgentInput, WorkflowAgentSkill, WorkflowLibrarySkill, McpServer } from "./model";

const emptyAgent: WorkflowAgentInput = { name: "", description: "", prompt: "", mcpServers: [], userSkills: [] };

const CARD_GRID = "grid gap-3 sm:grid-cols-2 xl:grid-cols-3";

/** 专家头像：内置专家用专家团的头像图（与节点库、画布卡片同一张）；
 * 自定义专家按 id 从头像池里稳定分一张；头像图加载失败退回机器人图标。 */
function AgentAvatar({ agent, size }: { agent: Pick<WorkflowAgent, "id">; size: "card" | "detail" }) {
  return <AvatarImage key={agent.id} src={agentAvatarSrc(agent.id)} size={size} />;
}

function AvatarImage({ src, size }: { src: string | null; size: "card" | "detail" }) {
  const [failed, setFailed] = useState(false);
  const box = size === "detail" ? "size-16 rounded-2xl" : "size-12 rounded-xl";
  if (!src || failed) return <span aria-hidden="true" className={`flex shrink-0 items-center justify-center bg-primary/10 text-primary ${box}`}><Bot size={size === "detail" ? 28 : 22} /></span>;
  return <img src={src} alt="" className={`shrink-0 object-cover ${box}`} onError={() => setFailed(true)} />;
}

/** 生成期间右侧清单的阶段与文案；key 与后端 agentDraft.progress 事件的 stage 一一对应。 */
const DRAFT_STAGES = [
  { key: "inventory", label: "整理可用的专家、工具和技能" },
  { key: "engine", label: "启动生成引擎" },
  { key: "writing", label: "AI 正在撰写专家设定" },
  { key: "reviewing", label: "检查并整理草稿" },
] as const;

/** 生成期间的过程视图：每个阶段都对应后端真实动作；撰写阶段就地计时。 */
export function AgentDraftProgress({ stage, startedAt, now }: { stage: string; startedAt: number; now: number }) {
  const current = Math.max(0, DRAFT_STAGES.findIndex((step) => step.key === stage));
  const elapsed = Math.floor(Math.max(0, now - startedAt) / 1000);
  return <div className="mx-auto flex max-w-3xl flex-col gap-4" role="status" aria-label="正在创建专家">
    <div>
      <h2 className="m-0 text-lg font-normal">正在创建这个专家</h2>
      <p className="mb-0 mt-1 text-sm text-subtext">生成通常要一两分钟。完成后草稿会自动填进这份表单，你确认或修改后再保存。</p>
    </div>
    <ol className="m-0 flex list-none flex-col gap-2.5 text-sm">
      {DRAFT_STAGES.map((step, index) => {
        const state = index < current ? "done" : index === current ? "running" : "pending";
        return <li key={step.key} className={`flex items-center gap-2 ${state === "pending" ? "text-subtext" : "text-text"}`}>
          {state === "done"
            ? <CheckCircle2 size={15} aria-hidden className="shrink-0" />
            : state === "running"
              ? <CircleDot size={15} aria-hidden className="shrink-0 motion-safe:animate-pulse" />
              : <Circle size={15} aria-hidden className="shrink-0 opacity-50" />}
          <span>{step.label}{step.key === "writing" && state === "running" && elapsed > 0 ? `（已等待 ${elapsed} 秒）` : ""}</span>
        </li>;
      })}
    </ol>
  </div>;
}

/** 打字机填表的总字数：名称→能力说明→提示词 三段接力展示。 */
export function agentDraftTypingTotal(target: WorkflowAgentInput): number {
  return [...Array.from(target.name), ...Array.from(target.description), ...Array.from(target.prompt)].length;
}

/** 已展示 shown 个字时某字段的可见文本；按字符切分，避免拆散代理对。 */
export function agentDraftTypingValue(target: WorkflowAgentInput, field: "name" | "description" | "prompt", shown: number): string {
  const chars = Array.from(target[field]);
  const before = field === "name" ? 0
    : field === "description" ? Array.from(target.name).length
    : Array.from(target.name).length + Array.from(target.description).length;
  return chars.slice(0, Math.max(0, Math.min(chars.length, shown - before))).join("");
}

/** 内置 skill 名称对非开发者不直观；悬浮展开名称与用途说明（内容来自后端技能描述）。 */
function SkillBadge({ skill }: { skill: WorkflowAgentSkill }) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  function show() {
    const trigger = triggerRef.current;
    const card = cardRef.current;
    if (!trigger || !card) return;
    if (!card.matches(":popover-open")) card.showPopover();
    const anchor = trigger.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.left - 8, window.innerWidth - bounds.width - 8));
    card.style.left = `${left}px`;
    card.style.top = anchor.top > bounds.height + 16 ? `${anchor.top - bounds.height - 8}px` : `${anchor.bottom + 8}px`;
  }

  function hide() {
    if (!triggerRef.current?.matches(":hover, :focus-visible")) cardRef.current?.hidePopover();
  }

  useEffect(() => {
    const dismiss = () => cardRef.current?.hidePopover();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  return <span
    ref={triggerRef}
    tabIndex={0}
    role="img"
    aria-label={`${skill.name}：${skill.description}`}
    className="inline-flex cursor-help rounded-full outline-none focus-visible:outline-2 focus-visible:outline-text focus-visible:outline-offset-2"
    onMouseEnter={show}
    onMouseLeave={hide}
    onFocus={(event) => {
      if (event.target.matches(":focus-visible")) show();
    }}
    onBlur={hide}
    onKeyDown={(event) => {
      if (event.key === "Escape" && cardRef.current?.matches(":popover-open")) {
        event.preventDefault();
        event.stopPropagation();
        cardRef.current.hidePopover();
      }
    }}
  >
    <Badge size="small">{skill.name}</Badge>
    <div
      ref={cardRef}
      role="tooltip"
      popover="manual"
      className="pointer-events-none fixed inset-auto z-100 m-0 w-80 whitespace-normal rounded-md border-0 bg-text px-3 py-2.5 font-sans text-sm font-normal leading-relaxed text-background shadow-control-subtle"
    >
      <strong className="mb-1 block font-mono text-xs font-normal opacity-80">{skill.name}</strong>
      {skill.description || "暂无说明"}
    </div>
  </span>;
}

/** 专家卡片：头像、角色名与昵称、一句话职责、专家组标签；自定义专家只多出版本号。 */
function AgentCard({ agent, info, onOpen }: { agent: WorkflowAgent; info: AgentDisplay; onOpen: () => void }) {
  return <button type="button" onClick={onOpen} className="capability-card flex min-w-0 items-start gap-3 rounded-lg border border-border-variant bg-background p-3 text-start focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2">
    <AgentAvatar agent={agent} size="card" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <strong className="min-w-0 truncate text-sm font-normal text-text">{info.title}</strong>
        {info.nickname && <span className="shrink-0 text-sm text-subtext">{info.nickname}</span>}
      </span>
      <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-subtext">{info.summary || "暂无能力说明"}</span>
      <span className="mt-2 flex flex-wrap gap-1.5">
        {info.group && <Badge size="small">{info.group}</Badge>}
        <Badge size="small">{agent.builtIn ? "内置" : `v${agent.version}`}</Badge>
      </span>
    </span>
  </button>;
}

/** 内置专家的说明弹窗：大头像、角色名与昵称、能力说明、专家组，往下是工具权限与内置技能。 */
export function AgentDetail({ agent, onClose }: { agent: WorkflowAgent; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(dialogRef, onClose);
  const info = agentDisplay(agent);
  return <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="max-h-full w-140 max-w-full overflow-y-auto rounded-xl border border-border bg-background p-6 shadow-modal">
    <div className="flex items-start gap-4">
      <AgentAvatar agent={agent} size="detail" />
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="m-0 text-lg font-normal leading-6 text-text">{info.title}</h2>
        {info.nickname && <p className="mb-0 mt-1 text-sm text-subtext">{info.nickname}</p>}
      </div>
      <IconButton data-initial-focus aria-label="关闭" onClick={onClose}><X size={16} /></IconButton>
    </div>
    <p className="mb-0 mt-4 text-sm leading-relaxed text-text">{info.brief || "暂无能力说明"}</p>
    <div className="mt-3 flex flex-wrap gap-1.5">
      {info.group && <Badge size="small">{info.group}</Badge>}
      <Badge size="small">内置</Badge>
    </div>
    {(agent.toolPermissions || agent.skills) && <div className="mt-5 flex flex-col gap-5 border-t border-border pt-5">
      {agent.toolPermissions && <section className="flex flex-col gap-1.5 text-sm" aria-label="工具与执行权限">
        <h3 className="m-0 text-sm font-normal">工具与执行权限</h3>
        <ul className="m-0 flex list-disc flex-col gap-2 ps-5 leading-relaxed text-text">{agent.toolPermissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
      </section>}
      {agent.skills && <section className="flex flex-col gap-1.5 text-sm" aria-label="内置 Skills">
        <h3 className="m-0 text-sm font-normal">内置 Skills（{agent.skills.length}）<span className="ms-2 text-xs font-normal text-subtext">悬浮查看用途说明</span></h3>
        <div className="flex flex-wrap gap-2">{agent.skills.map((skill) => <SkillBadge key={skill.name} skill={skill} />)}</div>
      </section>}
    </div>}
    <p className="mb-0 mt-5 text-xs leading-relaxed text-subtext">这是现有专家团的内置角色，可直接加入工作流。角色配置保持只读；提示词由团队统一调优维护，不对外展示，确保历史计划按原规范执行。</p>
    <p className="mb-0 mt-2 font-mono text-xs text-muted">{agent.id}</p>
  </div>;
}

/** 新建与编辑自定义专家的表单；typed 非空时字段显示打字机进度（AI 草稿填表）。 */
export function AgentForm({ selected, form, typed, busy, mcpServers, userSkills, operators = [], operatorBaseUrl, onFormChange, onBack, onSave, onDelete }: {
  selected: WorkflowAgent | null;
  form: WorkflowAgentInput;
  typed: { name: string; description: string; prompt: string } | null;
  busy: boolean;
  mcpServers: McpServer[];
  userSkills: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  onFormChange: (next: WorkflowAgentInput) => void;
  onBack: () => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  const edit = (field: "name" | "description" | "prompt", value: string) => onFormChange({ ...form, [field]: value });
  function insertOperator(op: ScientificOperator) {
    const snippet = buildAgentPromptSnippetForOperators([op], operatorBaseUrl);
    const current = (typed ? typed.prompt : form.prompt).trim();
    if (current.includes(op.scriptPath)) {
      showAlert(`提示词中已包含算子「${op.name}」的调用说明`, "info");
      return;
    }
    edit("prompt", current ? `${current}\n\n${snippet}` : snippet);
    showAlert(`已将算子「${op.name}」调用规范写入角色提示词`, "success");
  }
  return <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
    <Button variant="ghost" className="self-start" disabled={busy} onClick={onBack}><ArrowLeft size={14} />返回 Agents</Button>
    <div><h2 className="m-0 text-lg font-normal">{selected ? `编辑 ${selected.name}` : "创建自定义 Agent"}</h2><p className="mb-0 mt-1 text-sm text-subtext">自定义 Agent 可与内置专家混合编排。保存修改会递增版本，不会改写已批准任务。</p></div>
    <label className="flex flex-col gap-1.5 text-sm">名称<Input value={typed ? typed.name : form.name} maxLength={120} placeholder="例如：论文统计审查员" onChange={(event) => edit("name", event.target.value)} /></label>
    <label className="flex flex-col gap-1.5 text-sm">能力说明<Input value={typed ? typed.description : form.description} maxLength={2048} placeholder="用于识别该 Agent 的职责和适用范围" onChange={(event) => edit("description", event.target.value)} /></label>
    <label className="flex flex-col gap-1.5 text-sm">角色提示词<textarea className="min-h-64 resize-y rounded-md border border-border bg-background p-3 text-sm text-text outline-none focus:border-text" value={typed ? typed.prompt : form.prompt} maxLength={24000} placeholder="说明这个专家的职责、怎么使用证据、要输出什么、不能做什么" onChange={(event) => edit("prompt", event.target.value)} /></label>
    <fieldset className="m-0 min-w-0 border-0 p-0 flex flex-col gap-1.5 text-sm">
      <legend className="p-0">MCP 服务<span className="ms-2 text-xs font-normal text-subtext">该专家工作时可以调用这些服务</span></legend>
      {mcpServers.length === 0 ? <p className="m-0 text-subtext">还没有登记 MCP 服务；可先到 MCP 页添加，或在对话里让 AI 提议。</p> : <div className="flex flex-col gap-1.5">
        {mcpServers.map((server) => <label key={server.id} className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={form.mcpServers.includes(server.id)} onChange={(event) => onFormChange({ ...form, mcpServers: event.target.checked ? [...form.mcpServers, server.id] : form.mcpServers.filter((id) => id !== server.id) })} />
          <span className="min-w-0"><span className="text-text">{server.name}</span>{server.description && <span className="ms-2 text-xs text-subtext">{server.description}</span>}</span>
        </label>)}
      </div>}
    </fieldset>
    <fieldset className="m-0 min-w-0 border-0 p-0 flex flex-col gap-1.5 text-sm">
      <legend className="p-0">使用的技能<span className="ms-2 text-xs font-normal text-subtext">该专家工作时自动携带这些技能；未勾选的技能不生效</span></legend>
      {userSkills.length === 0 ? <p className="m-0 text-subtext">还没有上传技能；可先到 Skills 页上传，或在对话里让 AI 登记。</p> : <div className="flex flex-col gap-1.5">
        {userSkills.map((skill) => <label key={skill.name} className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={form.userSkills.includes(skill.name)} onChange={(event) => onFormChange({ ...form, userSkills: event.target.checked ? [...form.userSkills, skill.name] : form.userSkills.filter((name) => name !== skill.name) })} />
          <span className="min-w-0"><span className="text-text">{skill.name}</span>{skill.description && <span className="ms-2 text-xs text-subtext">{skill.description}</span>}</span>
        </label>)}
      </div>}
    </fieldset>
    {operators.length > 0 && <fieldset className="m-0 min-w-0 border-0 p-0 flex flex-col gap-1.5 text-sm">
      <legend className="p-0">挂载科学工具算子<span className="ms-2 text-xs font-normal text-subtext">点击算子即可把对应的拉取与运行规范插入角色提示词</span></legend>
      <div className="flex flex-wrap gap-1.5">
        {operators.map((op) => (
          <Button key={op.id} size="small" variant="ghost" onClick={() => insertOperator(op)}>+ {op.name}</Button>
        ))}
      </div>
    </fieldset>}
    <div className="flex items-center justify-between gap-3">
      <div>{selected && !selected.builtIn && <Button variant="danger" disabled={busy} onClick={onDelete}><Trash2 size={14} />删除</Button>}</div>
      <Button variant="primary" disabled={busy || !form.name.trim() || !form.prompt.trim()} onClick={onSave}>{selected ? "保存新版本" : "创建 Agent"}</Button>
    </div>
  </div>;
}

/** Agents 页：专家以卡片铺开（头像、一句话职责、专家组），可搜索和按专家组筛选；
 * 内置专家点开看说明弹窗，自定义 Agent 点开进编辑表单。新建靠空白表单或「AI 帮我建」生成草稿。 */
export function AgentLibrary({ agents, mcpServers = [], userSkills = [], operators = [], operatorBaseUrl, pendingOperatorDraft = null, onConsumePendingOperatorDraft, onChanged }: {
  agents: WorkflowAgent[];
  mcpServers?: McpServer[];
  userSkills?: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  pendingOperatorDraft?: { intent: string; operatorIds: string[] } | null;
  onConsumePendingOperatorDraft?: () => void;
  onChanged: () => Promise<unknown>;
}) {
  // browse=卡片网格；form=新建或编辑自定义专家，占满内容区。
  const [view, setView] = useState<"browse" | "form">("browse");
  // 表单正在编辑的自定义专家；为空表示新建。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.id === selectedId) ?? null;
  // 内置专家只读：点卡片在弹窗里看说明。
  const [detailId, setDetailId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [form, setForm] = useState<WorkflowAgentInput>(emptyAgent);
  const [busy, setBusy] = useState(false);
  // AI 生成的草稿：非空时覆盖表单重置逻辑，让生成结果落进创建表单。
  const [draft, setDraft] = useState<WorkflowAgentInput | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftIntent, setDraftIntent] = useState("");
  const [draftOperatorIds, setDraftOperatorIds] = useState<string[]>([]);
  const [draftBusy, setDraftBusy] = useState(false);
  // 生成过程的过程视图：requestId 匹配本页请求，stage 推进清单，startedAt 用于撰写计时。
  const [draftRequestId, setDraftRequestId] = useState<string | null>(null);
  const [draftStage, setDraftStage] = useState("inventory");
  const [draftStartedAt, setDraftStartedAt] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  // 打字机填表：草稿到手后按 名称→能力说明→提示词 顺序限时填入；手动编辑即跳到完整值。
  const [typing, setTyping] = useState<{ target: WorkflowAgentInput; shown: number } | null>(null);
  const locale = useLocale();
  useEffect(() => {
    setForm(draft ?? (selected ? { name: selected.name, description: selected.description, prompt: selected.prompt ?? "", mcpServers: selected.mcpServers ?? [], userSkills: selected.userSkills ?? [] } : emptyAgent));
  }, [selectedId, draft]);

  useEffect(() => {
    if (!pendingOperatorDraft) return;
    setView("browse");
    setDraftIntent(pendingOperatorDraft.intent);
    setDraftOperatorIds(pendingOperatorDraft.operatorIds);
    setDraftOpen(true);
    onConsumePendingOperatorDraft?.();
  }, [pendingOperatorDraft]);

  // 只推进本页发起的生成；SSE 断线时清单停在当前阶段，请求返回仍会正常收尾。
  useEffect(() => {
    if (!draftRequestId) return;
    return onAgentDraftProgress((event) => {
      if (event.requestId === draftRequestId) setDraftStage(event.stage);
    });
  }, [draftRequestId]);

  // 生成期间每秒刷新计时；结束即停。
  useEffect(() => {
    if (!draftBusy) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [draftBusy]);

  // 打字机动画：全程限时约 2.4 秒，步长随总字数放大，长提示词也快进完。
  useEffect(() => {
    if (!typing) return;
    const total = agentDraftTypingTotal(typing.target);
    if (typing.shown >= total) {
      setTyping(null);
      return;
    }
    const step = Math.max(2, Math.ceil(total / 150));
    const timer = window.setTimeout(() => {
      setTyping((current) => current && current.target === typing.target ? { ...current, shown: Math.min(total, current.shown + step) } : current);
    }, 16);
    return () => window.clearTimeout(timer);
  }, [typing]);

  const typed = typing
    ? {
      name: agentDraftTypingValue(typing.target, "name", typing.shown),
      description: agentDraftTypingValue(typing.target, "description", typing.shown),
      prompt: agentDraftTypingValue(typing.target, "prompt", typing.shown),
    }
    : null;

  const filters = useMemo(() => agentFilters(agents), [agents]);
  // 筛选的组里最后一个专家被删掉后，选项随之消失：这时回到「全部」，不留一个点不到的筛选。
  const activeFilter = filters.some((option) => option.value === filter) ? filter : "all";
  const visible = agents.filter((agent) => agentMatchesFilter(agent, activeFilter) && agentMatchesQuery(agent, query));
  // 自定义 Agent 单独一组排在前面，方便找到自己的；内置专家按专家组分组排在后面，同组挨在一起。
  const byGroup = (left: WorkflowAgent, right: WorkflowAgent) => expertGroupRank(agentDisplay(left).group) - expertGroupRank(agentDisplay(right).group);
  const builtin = visible.filter((agent) => agent.builtIn).sort(byGroup);
  const custom = visible.filter((agent) => !agent.builtIn);
  const detail = agents.find((agent) => agent.id === detailId && agent.builtIn) ?? null;

  function openForm(agent: WorkflowAgent | null) {
    setDraft(null);
    setTyping(null);
    setSelectedId(agent?.id ?? null);
    setView("form");
  }

  function backToBrowse() {
    setDraft(null);
    setTyping(null);
    setView("browse");
  }

  async function generateDraft() {
    const rawIntent = draftIntent.trim();
    if (!rawIntent || draftBusy) return;
    const pickedOps = operators.filter((op) => draftOperatorIds.includes(op.id) && !rawIntent.includes(op.scriptPath));
    const intent = pickedOps.length > 0
      ? `${rawIntent}\n\n${buildAgentPromptSnippetForOperators(pickedOps, operatorBaseUrl)}`
      : rawIntent;
    // 服务器托管的 HTTP 部署没有 crypto.randomUUID，沿用对话轮次那套带兜底的生成器。
    const requestId = createClientTurnId();
    setDraftStage("inventory");
    setDraftStartedAt(Date.now());
    setDraftRequestId(requestId);
    setDraftBusy(true);
    try {
      const agent = await generateWorkflowAgentDraft({ intent, locale, requestId });
      setDraft(agent);
      setSelectedId(null);
      setView("form");
      setDraftOpen(false);
      setDraftIntent("");
      setDraftOperatorIds([]);
      setTyping({ target: agent, shown: 0 });
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setDraftBusy(false);
      setDraftRequestId(null);
    }
  }

  async function save() {
    setBusy(true);
    setDraft(null);
    setTyping(null);
    try {
      const saved = selected && !selected.builtIn
        ? await updateWorkflowAgent(selected.id, form)
        : await createWorkflowAgent(form);
      await onChanged();
      setSelectedId(saved.id);
      showAlert(selected ? "Agent 已保存为新版本；已经在跑的研究继续用原来的版本" : "自定义 Agent 已创建", "success");
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(agent: WorkflowAgent) {
    if (!window.confirm(`删除自定义 Agent“${agent.name}”？已经在跑的计划仍保留当时的提示词。`)) return;
    setBusy(true);
    setDraft(null);
    setTyping(null);
    try {
      await deleteWorkflowAgent(agent.id);
      await onChanged();
      backToBrowse();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  }

  const browse = <>
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-lg font-normal">Agents</h2>
          <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">内置专家来自科研专家团，在编排页的节点库里可以直接拖用；自定义 Agent 按你的需要创建，和内置专家混合编排。</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="relative" onKeyDown={(event) => { if (event.key === "Escape" && draftOpen) { event.stopPropagation(); setDraftOpen(false); } }}>
            <Button variant="ghost" aria-expanded={draftOpen} aria-haspopup="dialog" onClick={() => setDraftOpen((value) => !value)}><Sparkles size={15} />AI 帮我建</Button>
            {draftOpen && <div role="dialog" aria-label="AI 建专家" className="absolute top-full end-0 z-50 mt-2 flex w-96 max-w-[90vw] flex-col gap-2 rounded-md border border-border bg-background p-3 shadow-dropdown">
              <strong className="text-sm font-normal">用一句话描述这个专家</strong>
              <p className="m-0 text-xs text-subtext">比如：帮我建一个专门做质谱寻峰与代谢组学分析的专家。可勾选下方科学工具算子，AI 润色时会自动绑定真实调用脚本。</p>
              <textarea className="min-h-24 resize-y rounded-md border border-border bg-background p-2.5 text-sm text-text outline-none focus:border-text" value={draftIntent} placeholder="这个专家要负责什么？" onChange={(event) => setDraftIntent(event.target.value)} />
              {operators.length > 0 && <div className="flex flex-col gap-1">
                <span className="text-xs text-subtext">关联科学工具算子（已选 {draftOperatorIds.length} 个）</span>
                <div className="max-h-32 overflow-y-auto rounded border border-border p-1.5 flex flex-col gap-1">
                  {operators.map((op) => (
                    <label key={op.id} className="flex cursor-pointer items-center gap-2 text-xs text-text">
                      <input
                        type="checkbox"
                        checked={draftOperatorIds.includes(op.id)}
                        onChange={(event) => setDraftOperatorIds((prev) => event.target.checked ? [...prev, op.id] : prev.filter((id) => id !== op.id))}
                      />
                      <span className="truncate">{op.name}</span>
                    </label>
                  ))}
                </div>
              </div>}
              <div className="flex items-center justify-between gap-2">
                <Button size="small" variant="ghost" onClick={() => setDraftOpen(false)}>关闭</Button>
                <Button size="small" variant="primary" disabled={!draftIntent.trim() || draftBusy} onClick={() => void generateDraft()}>
                  {draftBusy ? <span className="flex items-center gap-2"><Spinner />生成中…</span> : "生成草稿"}
                </Button>
              </div>
            </div>}
          </div>
          <Button variant="primary" onClick={() => openForm(null)}><Plus size={15} />新建 Agent</Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-0 flex-1 sm:max-w-xs">
          <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-subtext" />
          <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、昵称或职责" aria-label="搜索 Agent" className="ps-8" />
        </label>
        <div role="group" aria-label="按专家组筛选" className="flex flex-wrap items-center gap-2">
          {filters.map((option) => <Button key={option.value} size="small" variant="ghost" active={activeFilter === option.value} aria-pressed={activeFilter === option.value} onClick={() => setFilter(option.value)}>{option.label}</Button>)}
        </div>
      </div>
    </header>
    {agents.length === 0
      ? <p className="m-0 text-sm text-subtext">内置专家随产品发布；自定义 Agent 点右上角「新建 Agent」创建。</p>
      : visible.length === 0
        ? <p className="m-0 text-sm text-subtext">没有匹配的 Agent，换个关键词或切回「全部」。</p>
        : <>
          {custom.length > 0 && <section aria-label="自定义 Agent" className="flex flex-col gap-2">
            <h3 className="m-0 text-sm font-normal text-subtext">自定义 Agent（{custom.length}）</h3>
            <div className={CARD_GRID}>{custom.map((agent) => <AgentCard key={agent.id} agent={agent} info={agentDisplay(agent)} onOpen={() => openForm(agent)} />)}</div>
          </section>}
          {builtin.length > 0 && <section aria-label="内置专家" className="flex flex-col gap-2">
            <h3 className="m-0 text-sm font-normal text-subtext">{activeFilter === "all" || activeFilter === "custom" ? "内置专家" : activeFilter}（{builtin.length}）</h3>
            <div className={CARD_GRID}>{builtin.map((agent) => <AgentCard key={agent.id} agent={agent} info={agentDisplay(agent)} onOpen={() => setDetailId(agent.id)} />)}</div>
          </section>}
        </>}
  </>;

  return <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-label={draftBusy ? "正在创建专家" : view === "browse" ? "Agents" : selected ? "编辑 Agent" : "创建 Agent"}>
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      {draftBusy ? <AgentDraftProgress stage={draftStage} startedAt={draftStartedAt} now={nowTick} />
        : view === "form" ? <AgentForm
          selected={selected}
          form={form}
          typed={typed}
          busy={busy}
          mcpServers={mcpServers}
          userSkills={userSkills}
          operators={operators}
          operatorBaseUrl={operatorBaseUrl}
          onFormChange={(next) => { setTyping(null); setForm(next); }}
          onBack={backToBrowse}
          onSave={() => void save()}
          onDelete={() => selected && void remove(selected)}
        />
          : browse}
    </div>
    {detail && createPortal(
      <div className="fixed inset-0 z-200 flex items-center justify-center bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) setDetailId(null); }}>
        <AgentDetail agent={detail} onClose={() => setDetailId(null)} />
      </div>,
      document.body,
    )}
  </section>;
}
