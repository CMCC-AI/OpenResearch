import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, Check, CheckCircle2, Circle, CircleDot, Plus, Search, Sparkles, Trash2, X } from "lucide-react";
import { createWorkflowAgent, deleteWorkflowAgent, generateWorkflowAgentDraft, updateWorkflowAgent } from "../api";
import { createClientTurnId } from "../clientTurnId";
import { onAgentDraftProgress } from "../events";
import { useDialogFocus } from "../components/useDialogFocus";
import { Button, IconButton, Input, showAlert, Spinner } from "../components/ui";
import { useLocale } from "../locale";
import { customAvatarPool, customAvatarSrc } from "./agentAvatar";
import { AgentCard, AgentDetail, AgentGroupTabs, AgentSearchField, AgentSections, AgentSourceTabs, agentSourceCounts } from "./agentBrowse";
import { CapabilityTile } from "./CapabilityTile";
import { agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, agentMatchesSource, type AgentSourceFilter } from "./agentDisplay";
import { EmptyHint, FormSection } from "./formParts";
import { buildAgentPromptSnippetForOperators, type ScientificOperator } from "./scientificOperators";
import type { WorkflowAgent, WorkflowAgentInput, WorkflowLibrarySkill, McpServer } from "./model";

const emptyAgent: WorkflowAgentInput = { name: "", description: "", prompt: "", icon: "", mcpServers: [], userSkills: [] };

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

/** 分区内的关键词过滤框：胶囊圆角 + 内嵌图标，输入即过滤配置项。 */
function FilterInput({ value, onChange, placeholder, label }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
}) {
  return <label className="agent-filter">
    <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-subtext" />
    <Input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} aria-label={label} className="ps-9" />
  </label>;
}

/** 可勾选的配置项：与能力库同款无边框列表行——降饱和图标 + 名称 + 单行说明，
 * 行尾圆形勾选表达选中；不描边、不抬升，避免表单里出现一排卡片框。 */
function ToggleCard({ checked, title, description, kind = "skill", onChange }: {
  checked: boolean;
  title: string;
  description?: string | null;
  kind?: "skill" | "mcp";
  onChange: (checked: boolean) => void;
}) {
  return <label className={`agent-toggle-row capability-card${checked ? " is-checked" : ""}`}>
    <input type="checkbox" className="peer sr-only" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    <span className="agent-toggle-tile library-tile"><CapabilityTile kind={kind} name={title} size="list" /></span>
    <span className="min-w-0 flex-1">
      <span className="agent-toggle-title">{title}</span>
      {description && <span title={description} className="agent-toggle-desc">{description}</span>}
    </span>
    <span aria-hidden="true" className="agent-toggle-check"><Check size={9} strokeWidth={2.75} /></span>
  </label>;
}

/** 图标选择器：头像池缩略图排一行，第一张「自动」表示不指定、按 id 稳定分配；
 * 选中项用主题色描边，radiogroup 语义方便键盘与读屏。 */
function AgentIconPicker({ value, onChange }: { value: string; onChange: (icon: string) => void }) {
  const labelId = useId();
  const tile = (checked: boolean) => [
    "flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border transition-colors",
    "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2",
    checked ? "border-primary ring-2 ring-primary/25" : "border-border bg-background hover:border-subtext",
  ].join(" ");
  return <div className="flex flex-col gap-1.5">
    <div className="flex items-baseline justify-between gap-2 text-sm">
      <span id={labelId} className="text-text">图标</span>
      <span className="text-xs text-muted">{value ? "已选定" : "不选则自动分配"}</span>
    </div>
    <div role="radiogroup" aria-labelledby={labelId} className="flex flex-wrap items-center gap-2">
      <button type="button" role="radio" aria-checked={!value} title="自动分配" onClick={() => onChange("")} className={`${tile(!value)} ${value ? "text-subtext" : "text-primary"}`}>
        <Bot size={18} aria-hidden="true" />
      </button>
      {customAvatarPool.map((name) => <button key={name} type="button" role="radio" aria-checked={value === name} title={name} onClick={() => onChange(name)} className={tile(value === name)}>
        <img src={customAvatarSrc(name)} alt="" className="size-full object-cover" />
      </button>)}
    </div>
  </div>;
}

/** 表单字段本体：由右侧抽屉装载，标题与底部操作栏交给抽屉外壳；typed 非空时字段显示打字机进度（AI 草稿填表）。 */
export function AgentForm({ form, typed, mcpServers, userSkills, operators = [], operatorBaseUrl, onFormChange }: {
  form: WorkflowAgentInput;
  typed: { name: string; description: string; prompt: string } | null;
  mcpServers: McpServer[];
  userSkills: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  onFormChange: (next: WorkflowAgentInput) => void;
}) {
  const fieldId = useId();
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
  const nameValue = typed ? typed.name : form.name;
  const descriptionValue = typed ? typed.description : form.description;
  const promptValue = typed ? typed.prompt : form.prompt;
  // 技能和服务靠关键词找：列表超过 4 条才出现过滤框，条目少时直接勾选更快。
  const [mcpQuery, setMcpQuery] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  const mcpNeedle = mcpQuery.trim().toLowerCase();
  const skillNeedle = skillQuery.trim().toLowerCase();
  const matchesNeedle = (name: string, description?: string | null, needle = "") => !needle || name.toLowerCase().includes(needle) || (description ?? "").toLowerCase().includes(needle);
  const visibleMcpServers = mcpServers.filter((server) => matchesNeedle(server.name, server.description, mcpNeedle));
  const visibleUserSkills = userSkills.filter((skill) => matchesNeedle(skill.name, skill.description, skillNeedle));
  return <div className="flex w-full flex-col gap-5">
    <div className="flex min-w-0 flex-col gap-6">
      <FormSection title="基本信息">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <label htmlFor={`${fieldId}-name`} className="text-text">名称</label>
              <span className="text-xs tabular-nums text-muted">{nameValue.length}/120</span>
            </div>
            <Input id={`${fieldId}-name`} data-initial-focus value={nameValue} maxLength={120} placeholder="例如：论文统计审查员" onChange={(event) => edit("name", event.target.value)} />
          </div>
          <AgentIconPicker value={form.icon} onChange={(icon) => onFormChange({ ...form, icon })} />
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <label htmlFor={`${fieldId}-description`} className="text-text">能力说明</label>
              <span className="text-xs tabular-nums text-muted">{descriptionValue.length}/2048</span>
            </div>
            <Input id={`${fieldId}-description`} value={descriptionValue} maxLength={2048} placeholder="用于识别该 Agent 的职责和适用范围" onChange={(event) => edit("description", event.target.value)} />
          </div>
        </FormSection>
        <FormSection title="角色提示词" count={`${promptValue.length}/24000`}>
          <label htmlFor={`${fieldId}-prompt`} className="sr-only">角色提示词</label>
          <textarea id={`${fieldId}-prompt`} className="min-h-64 resize-y rounded-md border border-border bg-background p-3 text-sm leading-relaxed text-text outline-none focus:border-text" value={promptValue} maxLength={24000} placeholder="说明这个专家的职责、怎么使用证据、要输出什么、不能做什么" onChange={(event) => edit("prompt", event.target.value)} />
        </FormSection>
        <FormSection title="MCP 服务" hint="该专家工作时可以调用这些服务" count={mcpServers.length > 0 ? `已选 ${form.mcpServers.length}/${mcpServers.length}` : undefined}>
          {mcpServers.length === 0
            ? <EmptyHint>还没有登记 MCP 服务；可先到 MCP 页添加，或在对话里让 AI 提议。</EmptyHint>
            : <>
              {mcpServers.length > 4 && <FilterInput value={mcpQuery} onChange={setMcpQuery} placeholder="搜索服务名称或说明" label="搜索 MCP 服务" />}
              {visibleMcpServers.length === 0
                ? <EmptyHint>没有匹配「{mcpQuery.trim()}」的 MCP 服务。</EmptyHint>
                : <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                  {visibleMcpServers.map((server) => <ToggleCard
                    key={server.id}
                    checked={form.mcpServers.includes(server.id)}
                    title={server.name}
                    description={server.description}
                    kind="mcp"
                    onChange={(checked) => onFormChange({ ...form, mcpServers: checked ? [...form.mcpServers, server.id] : form.mcpServers.filter((id) => id !== server.id) })}
                  />)}
                </div>}
            </>}
        </FormSection>
        <FormSection title="使用的技能" hint="未勾选的技能不生效" count={userSkills.length > 0 ? `已选 ${form.userSkills.length}/${userSkills.length}` : undefined}>
          {userSkills.length === 0
            ? <EmptyHint>还没有上传技能；可先到 Skills 页上传，或在对话里让 AI 登记。</EmptyHint>
            : <>
              {userSkills.length > 4 && <FilterInput value={skillQuery} onChange={setSkillQuery} placeholder="搜索技能名称或说明" label="搜索技能" />}
              {visibleUserSkills.length === 0
                ? <EmptyHint>没有匹配「{skillQuery.trim()}」的技能。</EmptyHint>
                : <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                  {visibleUserSkills.map((skill) => <ToggleCard
                    key={skill.name}
                    checked={form.userSkills.includes(skill.name)}
                    title={skill.name}
                    description={skill.description}
                    onChange={(checked) => onFormChange({ ...form, userSkills: checked ? [...form.userSkills, skill.name] : form.userSkills.filter((name) => name !== skill.name) })}
                  />)}
                </div>}
            </>}
        </FormSection>
        {operators.length > 0 && <FormSection title="挂载科学工具算子" hint="点击算子即可把对应的拉取与运行规范插入角色提示词">
          <div className="flex flex-wrap gap-1.5">
            {operators.map((op) => (
              <Button key={op.id} size="small" variant="ghost" onClick={() => insertOperator(op)}>+ {op.name}</Button>
            ))}
          </div>
        </FormSection>}
      </div>
  </div>;
}

/** 右侧抽屉外壳：Agents 列表留在左侧照常可看，新建/编辑与 AI 生成过程都在这块面板里完成，
 * 不再把整个内容区换成一张表单页。 */
export function AgentFormDrawer({ selected, form, typed, busy, drafting, draftStage, draftStartedAt, now, mcpServers, userSkills, operators = [], operatorBaseUrl, onFormChange, onClose, onSave, onDelete }: {
  selected: WorkflowAgent | null;
  form: WorkflowAgentInput;
  typed: { name: string; description: string; prompt: string } | null;
  busy: boolean;
  drafting: boolean;
  draftStage: string;
  draftStartedAt: number;
  now: number;
  mcpServers: McpServer[];
  userSkills: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  onFormChange: (next: WorkflowAgentInput) => void;
  onClose: () => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(dialogRef, onClose);
  const title = drafting ? "正在创建这个专家" : selected ? `编辑 ${selected.name}` : "创建自定义 Agent";
  const hint = drafting
    ? "生成完成后草稿会自动填进这份表单，确认或修改后再保存。"
    : selected ? "修改名称、提示词和挂载能力，保存后立即生效。" : "填写名称与角色设定，保存后就能加入工作流。";
  const canSave = Boolean(form.name.trim() && form.prompt.trim());
  return <>
    <div aria-hidden="true" className="agent-drawer-backdrop absolute inset-0 z-30" onClick={onClose} />
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="agent-drawer-panel absolute inset-y-0 end-0 z-40 flex w-full max-w-xl flex-col border-s border-border bg-background shadow-modal outline-none"
    >
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 id={titleId} className="m-0 text-base font-normal text-text">{title}</h2>
          <p className="mb-0 mt-1 text-xs leading-relaxed text-subtext">{hint}</p>
        </div>
        <IconButton aria-label="关闭" title="关闭" disabled={busy || drafting} onClick={onClose}><X size={16} /></IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {drafting
          ? <AgentDraftProgress stage={draftStage} startedAt={draftStartedAt} now={now} />
          : <AgentForm form={form} typed={typed} mcpServers={mcpServers} userSkills={userSkills} operators={operators} operatorBaseUrl={operatorBaseUrl} onFormChange={onFormChange} />}
      </div>
      {!drafting && <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
        <div>{selected && !selected.builtIn && <Button variant="danger" disabled={busy} onClick={onDelete}><Trash2 size={14} />删除</Button>}</div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy || !canSave} onClick={onSave}>
            {busy ? <span className="flex items-center gap-2"><Spinner />保存中…</span> : selected ? "保存" : "创建 Agent"}
          </Button>
        </div>
      </footer>}
    </div>
  </>;
}

/** Agents 页：专家以卡片铺开（头像、一句话职责、专家组、来源标签），可搜索；
 * 顶部「全部 / 内置 / 自定义」按来源分开找，内置页里再按专家组细分。
 * 内置专家点开看说明弹窗，自定义 Agent 点开从右侧抽屉里编辑；新建与「AI 帮我建」
 * 也都在抽屉里完成，卡片列表始终留在左侧，不另开一张表单页。
 * initialFormOpen 供深链接直接展开新建抽屉。 */
export function AgentLibrary({ agents, mcpServers = [], userSkills = [], operators = [], operatorBaseUrl, pendingOperatorDraft = null, onConsumePendingOperatorDraft, initialFormOpen = false, onChanged }: {
  agents: WorkflowAgent[];
  mcpServers?: McpServer[];
  userSkills?: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  pendingOperatorDraft?: { intent: string; operatorIds: string[] } | null;
  onConsumePendingOperatorDraft?: () => void;
  initialFormOpen?: boolean;
  onChanged: () => Promise<unknown>;
}) {
  // 抽屉是否展开；卡片网格一直渲染，抽屉只是叠在内容区右侧。
  const [formOpen, setFormOpen] = useState(initialFormOpen);
  // 表单正在编辑的自定义专家；为空表示新建。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.id === selectedId) ?? null;
  // 内置专家只读：点卡片在弹窗里看说明。
  const [detailId, setDetailId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  // 来源标签：内置 / 自定义分开找，几十位内置专家不会把自建的挤到后面。
  const [source, setSource] = useState<AgentSourceFilter>("all");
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
    setForm(draft ?? (selected ? { name: selected.name, description: selected.description, prompt: selected.prompt ?? "", icon: selected.icon ?? "", mcpServers: selected.mcpServers ?? [], userSkills: selected.userSkills ?? [] } : emptyAgent));
  }, [selectedId, draft]);

  useEffect(() => {
    if (!pendingOperatorDraft) return;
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
  // 来源标签上先标出每边有多少位，点之前就知道会不会空。
  const sourceCounts = useMemo(() => agentSourceCounts(agents), [agents]);
  // 专家组只描述内置专家；自定义页不受专家组筛选影响。
  const visible = agents.filter((agent) => agentMatchesSource(agent, source)
    && agentMatchesFilter(agent, source === "builtin" ? activeFilter : "all")
    && agentMatchesQuery(agent, query));
  const detail = agents.find((agent) => agent.id === detailId && agent.builtIn) ?? null;

  function openForm(agent: WorkflowAgent | null) {
    setDraft(null);
    setTyping(null);
    setSelectedId(agent?.id ?? null);
    setDetailId(null);
    setDraftOpen(false);
    setFormOpen(true);
  }

  function closeForm() {
    setDraft(null);
    setTyping(null);
    setSelectedId(null);
    setFormOpen(false);
  }

  async function generateDraft() {
    const rawIntent = draftIntent.trim();
    if (!rawIntent || draftBusy) return;
    const pickedOps = operators.filter((op) => draftOperatorIds.includes(op.id) && !rawIntent.includes(op.scriptPath));
    const intent = pickedOps.length > 0
      ? `${rawIntent}\n\n${buildAgentPromptSnippetForOperators(pickedOps, operatorBaseUrl)}`
      : rawIntent;
    // 生成过程也放进抽屉：收起一句话输入的小弹层，进度清单在抽屉里推进。
    const wasOpen = formOpen;
    // 服务器托管的 HTTP 部署没有 crypto.randomUUID，沿用对话轮次那套带兜底的生成器。
    const requestId = createClientTurnId();
    setDraftStage("inventory");
    setDraftStartedAt(Date.now());
    setDraftRequestId(requestId);
    setDraftBusy(true);
    setDraftOpen(false);
    setSelectedId(null);
    setFormOpen(true);
    try {
      const agent = await generateWorkflowAgentDraft({ intent, locale, requestId });
      setDraft(agent);
      setDraftIntent("");
      setDraftOperatorIds([]);
      setTyping({ target: agent, shown: 0 });
    } catch (error) {
      // 生成失败时不要把用户卡在空白抽屉里：原本在列表就退回列表，原本在表单就回到表单。
      if (!wasOpen) closeForm();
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
      await (selected && !selected.builtIn
        ? updateWorkflowAgent(selected.id, form)
        : createWorkflowAgent(form));
      await onChanged();
      // 保存后回到列表：新卡片直接出现在左侧，不用再点一次关闭。
      closeForm();
      showAlert(selected ? "Agent 已保存" : "自定义 Agent 已创建", "success");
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
      closeForm();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  }

  // 生成中或保存中不允许收起抽屉：请求还在飞，关掉会让草稿/结果落到已经卸载的表单上。
  function requestClose() {
    if (draftBusy || busy) return;
    closeForm();
  }

  const browse = <>
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-lg font-normal">Agents</h2>
          <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">内置专家来自科研专家团，随产品发布、配置只读；自定义 Agent 由你新建，可以和内置专家混合编排。用来源标签分开找。</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="relative" onKeyDown={(event) => { if (event.key === "Escape" && draftOpen) { event.stopPropagation(); setDraftOpen(false); } }}>
            <Button variant="ghost" className="rounded-full" aria-expanded={draftOpen} aria-haspopup="dialog" onClick={() => setDraftOpen((value) => !value)}><Sparkles size={15} />AI 帮我建</Button>
            {draftOpen && <div role="dialog" aria-label="AI 建专家" className="absolute top-full end-0 z-50 mt-2 flex w-96 max-w-[90vw] flex-col gap-2 rounded-md border border-border bg-background p-3 shadow-dropdown">
              <strong className="text-sm font-normal">用一句话描述这个专家</strong>
              <p className="m-0 text-xs text-subtext">比如：帮我建一个专门做质谱寻峰与代谢组学分析的专家。可勾选下方科学工具算子，AI 润色时会自动绑定真实调用脚本。</p>
              <textarea className="min-h-24 resize-y rounded-md border border-border bg-background p-2.5 text-sm text-text outline-none focus:border-text" value={draftIntent} placeholder="这个专家要负责什么？" onChange={(event) => setDraftIntent(event.target.value)} />
              {operators.length > 0 && <div className="flex flex-col gap-1">
                <span className="text-xs text-subtext">关联科学工具算子（已选 {draftOperatorIds.length} 个）</span>
                <div className="flex max-h-32 flex-col gap-1 overflow-y-auto rounded border border-border p-1.5">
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
          <Button variant="primary" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => openForm(null)}><Plus size={15} />新建 Agent</Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <AgentSourceTabs value={source} counts={sourceCounts} onChange={setSource} />
        <AgentSearchField value={query} onChange={setQuery} label="搜索 Agent" />
      </div>
      {/* 专家组只归属内置专家：内置页里再细分，全部和自定义页不显示这排无效筛选。 */}
      {source === "builtin" && filters.length > 1 && <AgentGroupTabs options={filters} value={activeFilter} onChange={setFilter} />}
    </header>
    {agents.length === 0
      ? <p className="m-0 text-sm text-subtext">内置专家随产品发布；自定义 Agent 点右上角「新建 Agent」创建。</p>
      : visible.length === 0
        ? <p className="m-0 text-sm text-subtext">{source === "custom" ? "还没有自定义 Agent，点右上角「新建 Agent」创建。" : "没有匹配的 Agent，换个关键词或切回「全部」。"}</p>
        : <AgentSections
          agents={visible}
          activeFilter={activeFilter}
          render={(agent) => <AgentCard
            key={agent.id}
            agent={agent}
            info={agentDisplay(agent)}
            onClick={() => (agent.builtIn ? setDetailId(agent.id) : openForm(agent))}
          />}
        />}
  </>;

  return <div className="relative flex min-h-0 flex-1 flex-col">
    <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-label="Agents">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">{browse}</div>
    </section>
    {formOpen && <AgentFormDrawer
      selected={selected}
      form={form}
      typed={typed}
      busy={busy}
      drafting={draftBusy}
      draftStage={draftStage}
      draftStartedAt={draftStartedAt}
      now={nowTick}
      mcpServers={mcpServers}
      userSkills={userSkills}
      operators={operators}
      operatorBaseUrl={operatorBaseUrl}
      onFormChange={(next) => { setTyping(null); setForm(next); }}
      onClose={requestClose}
      onSave={() => void save()}
      onDelete={() => selected && void remove(selected)}
    />}
    {detail && createPortal(
      <div className="fixed inset-0 z-200 flex items-center justify-center bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) setDetailId(null); }}>
        <AgentDetail agent={detail} onClose={() => setDetailId(null)} />
      </div>,
      document.body,
    )}
  </div>;
}
