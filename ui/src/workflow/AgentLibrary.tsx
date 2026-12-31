import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bot, Check, Plus, Search, Sparkle, Sparkles, Trash2, X } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { createWorkflowAgent, deleteWorkflowAgent, generateWorkflowAgentDraft, updateWorkflowAgent } from "../api";
import { createClientTurnId } from "../clientTurnId";
import { onAgentDraftDelta, onAgentDraftProgress } from "../events";
import { useDialogFocus } from "../components/useDialogFocus";
import { Button, IconButton, Input, showAlert, Spinner } from "../components/ui";
import { useClock } from "../useClock";
import { useLocale } from "../locale";
import { customAvatarPool, customAvatarSrc } from "./agentAvatar";
import { AgentCard, AgentDetail, AgentGroupTabs, AgentSearchField, AgentSections, AgentSourceTabs, agentSourceCounts } from "./agentBrowse";
import { CapabilityTile } from "./CapabilityTile";
import { agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, agentMatchesSource, type AgentSourceFilter } from "./agentDisplay";
import { EmptyHint, FormSection } from "./formParts";
import { buildAgentPromptSnippetForOperators, type ScientificOperator } from "./scientificOperators";
import type { WorkflowAgent, WorkflowAgentInput, WorkflowLibrarySkill, McpServer } from "./model";

const emptyAgent: WorkflowAgentInput = { name: "", description: "", prompt: "", icon: "", mcpServers: [], userSkills: [] };

/** 生成期间的阶段文案；key 与后端 agentDraft.progress 事件的 stage 一一对应，
 * 只进 sr-only 供读屏播报，页面上由星星与流式文字表达进度。 */
const DRAFT_STAGES = [
  { key: "inventory", get label() { return m.wf_al_stage_inventory(); } },
  { key: "engine", get label() { return m.wf_al_stage_engine(); } },
  { key: "writing", get label() { return m.wf_al_stage_writing(); } },
  { key: "reviewing", get label() { return m.wf_al_stage_reviewing(); } },
] as const;

/** 流式正文里已经能确定的一个字段：text 是当前可见文本，done 表示 JSON 字符串已闭合。 */
export interface AgentDraftStreamField {
  text: string;
  done: boolean;
}

/** 从累计正文快照增量解析草稿字段：跳到第一个 {，再按 "key": "value" 扫描；
 * 字符串里的转义逐个解开，截断在转义序列中间时只展示已解开的部分。
 * 只转写模型已经写出的字，一个字段都还没开始时返回 null。 */
export function agentDraftStreamFields(text: string): Partial<Record<"name" | "description" | "prompt", AgentDraftStreamField>> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  const body = text.slice(start + 1);
  const found: Partial<Record<"name" | "description" | "prompt", AgentDraftStreamField>> = {};
  for (const key of ["name", "description", "prompt"] as const) {
    const hit = scanStringAfterKey(body, key);
    if (hit) found[key] = hit;
  }
  return Object.keys(found).length > 0 ? found : null;
}

/** 在正文里找 "key": 后面的 JSON 字符串并尽量解到当前快照末尾；没开始则 null。 */
function scanStringAfterKey(body: string, key: string): AgentDraftStreamField | null {
  const match = body.match(new RegExp(`"${key}"\\s*:\\s*"`));
  if (!match || match.index === undefined) return null;
  let cursor = match.index + match[0].length;
  let out = "";
  while (cursor < body.length) {
    const ch = body[cursor];
    if (ch === '"') return { text: out, done: true };
    if (ch !== "\\") {
      out += ch;
      cursor += 1;
      continue;
    }
    // 转义序列：完整才解，截断的等下一个快照补齐。
    if (cursor + 1 >= body.length) return { text: out, done: false };
    const esc = body[cursor + 1];
    if (esc === "u") {
      const hex = body.slice(cursor + 2, cursor + 6);
      if (hex.length < 4 || /[^0-9a-fA-F]/.test(hex)) return { text: out, done: false };
      out += String.fromCharCode(Number.parseInt(hex, 16));
      cursor += 6;
      continue;
    }
    const decoded: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };
    if (!(esc in decoded)) return { text: out, done: false };
    out += decoded[esc];
    cursor += 2;
  }
  return { text: out, done: false };
}

/** 等待 AI 撰写的格子不放文字，放一颗 WorkBuddy 同款呼吸的品牌色星星；
 * 阶段与计时走 sr-only，读屏听得到、页面上不占一行文字。 */
function DraftSparkle() {
  return <Sparkle size={16} aria-hidden className="draft-sparkle shrink-0 text-primary" />;
}

/** 流式「填单」预览：按表单版式展示正在生成的草稿——还没写到的格子星星闪烁，
 * 写到的格子随正文快照往外长字、正在写的带闪烁光标；阶段与计时只进 sr-only。 */
export function AgentDraftPreview({ fields, stage, startedAt, now }: {
  fields: Partial<Record<"name" | "description" | "prompt", AgentDraftStreamField>> | null;
  stage: string;
  startedAt: number;
  now: number;
}) {
  const current = Math.max(0, DRAFT_STAGES.findIndex((step) => step.key === stage));
  const keys = ["name", "description", "prompt"] as const;
  // 正在写的格子 = 第一个还没闭合的字段；全部闭合后没有光标。
  const writing = keys.find((key) => fields?.[key] && !fields[key]!.done) ?? null;
  const elapsed = Math.floor(Math.max(0, now - startedAt) / 1000);
  const promptText = fields?.prompt?.text ?? "";
  const promptRef = useRef<HTMLDivElement>(null);
  // 提示词块跟着内容长高，滚动条始终停在最新一行。
  useEffect(() => {
    const node = promptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [promptText]);
  const caret = <span aria-hidden className="ms-0.5 inline-block h-4 w-0.5 translate-y-0.5 bg-primary motion-safe:animate-pulse" />;
  const cell = (key: (typeof keys)[number], label: string) => {
    const field = fields?.[key];
    return <div className="flex flex-col gap-1.5">
      <span className="text-sm text-text">{label}</span>
      <div className={`flex min-h-8 items-center rounded-md border border-border px-3 py-2 text-sm leading-relaxed ${field ? "bg-background text-text" : "bg-canvas text-subtext"}`}>
        {field
          ? <span className="whitespace-pre-wrap break-words">{field.text}{writing === key && caret}</span>
          : <DraftSparkle />}
      </div>
    </div>;
  };
  return <div className="flex w-full flex-col gap-6" role="status" aria-label={m.wf_al_creating_aria()}>
    <span className="sr-only">
      {DRAFT_STAGES[current]?.label ?? DRAFT_STAGES[0].label}{stage === "writing" && elapsed > 0 ? m.wf_al_waited_sec({ sec: elapsed }) : ""}
    </span>
    <FormSection title={m.wf_al_sec_basic()}>
      <div className="flex flex-col gap-4">
        {cell("name", m.wf_al_label_name())}
        {cell("description", m.wf_al_label_desc())}
      </div>
    </FormSection>
    <FormSection title={m.wf_al_sec_prompt()} count={promptText ? `${promptText.length}/24000` : undefined}>
      <div ref={promptRef} className="flex max-h-72 min-h-48 items-start overflow-y-auto rounded-md border border-border bg-background px-3 py-2.5 text-sm leading-relaxed text-text">
        {fields?.prompt
          ? <span className="whitespace-pre-wrap break-words">{promptText}{writing === "prompt" && caret}</span>
          : <DraftSparkle />}
      </div>
    </FormSection>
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
      <span id={labelId} className="text-text">{m.wf_al_icon_label()}</span>
      <span className="text-xs text-muted">{value ? m.wf_al_icon_selected() : m.wf_al_icon_auto_hint()}</span>
    </div>
    <div role="radiogroup" aria-labelledby={labelId} className="flex flex-wrap items-center gap-2">
      <button type="button" role="radio" aria-checked={!value} title={m.wf_al_icon_auto_title()} onClick={() => onChange("")} className={`${tile(!value)} ${value ? "text-subtext" : "text-primary"}`}>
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
      showAlert(m.wf_al_op_exists({ name: op.name }), "info");
      return;
    }
    edit("prompt", current ? `${current}\n\n${snippet}` : snippet);
    showAlert(m.wf_al_op_inserted({ name: op.name }), "success");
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
      <FormSection title={m.wf_al_sec_basic()}>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <label htmlFor={`${fieldId}-name`} className="text-text">{m.wf_al_label_name()}</label>
              <span className="text-xs tabular-nums text-muted">{nameValue.length}/120</span>
            </div>
            <Input id={`${fieldId}-name`} data-initial-focus value={nameValue} maxLength={120} placeholder={m.wf_al_placeholder_name()} onChange={(event) => edit("name", event.target.value)} />
          </div>
          <AgentIconPicker value={form.icon} onChange={(icon) => onFormChange({ ...form, icon })} />
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <label htmlFor={`${fieldId}-description`} className="text-text">{m.wf_al_label_desc()}</label>
              <span className="text-xs tabular-nums text-muted">{descriptionValue.length}/2048</span>
            </div>
            <Input id={`${fieldId}-description`} value={descriptionValue} maxLength={2048} placeholder={m.wf_al_placeholder_desc()} onChange={(event) => edit("description", event.target.value)} />
          </div>
        </FormSection>
        <FormSection title={m.wf_al_sec_prompt()} count={`${promptValue.length}/24000`}>
          <label htmlFor={`${fieldId}-prompt`} className="sr-only">{m.wf_al_sec_prompt()}</label>
          <textarea id={`${fieldId}-prompt`} className="min-h-64 resize-y rounded-md border border-border bg-background p-3 text-sm leading-relaxed text-text outline-none focus:border-text" value={promptValue} maxLength={24000} placeholder={m.wf_al_placeholder_prompt()} onChange={(event) => edit("prompt", event.target.value)} />
        </FormSection>
        <FormSection title={m.wf_al_sec_mcp()} hint={m.wf_al_sec_mcp_hint()} count={mcpServers.length > 0 ? m.wf_al_selected_ratio({ selected: form.mcpServers.length, total: mcpServers.length }) : undefined}>
          {mcpServers.length === 0
            ? <EmptyHint>{m.wf_al_mcp_empty()}</EmptyHint>
            : <>
              {mcpServers.length > 4 && <FilterInput value={mcpQuery} onChange={setMcpQuery} placeholder={m.wf_al_search_mcp_ph()} label={m.wf_al_search_mcp_aria()} />}
              {visibleMcpServers.length === 0
                ? <EmptyHint>{m.wf_al_no_mcp_match({ query: mcpQuery.trim() })}</EmptyHint>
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
        <FormSection title={m.wf_al_sec_skills()} hint={m.wf_al_sec_skills_hint()} count={userSkills.length > 0 ? m.wf_al_selected_ratio({ selected: form.userSkills.length, total: userSkills.length }) : undefined}>
          {userSkills.length === 0
            ? <EmptyHint>{m.wf_al_skills_empty()}</EmptyHint>
            : <>
              {userSkills.length > 4 && <FilterInput value={skillQuery} onChange={setSkillQuery} placeholder={m.wf_al_search_skills_ph()} label={m.wf_al_search_skills_aria()} />}
              {visibleUserSkills.length === 0
                ? <EmptyHint>{m.wf_al_no_skill_match({ query: skillQuery.trim() })}</EmptyHint>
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
        {operators.length > 0 && <FormSection title={m.wf_al_sec_ops()} hint={m.wf_al_sec_ops_hint()}>
          <div className="flex flex-wrap gap-1.5">
            {operators.map((op) => (
              <Button key={op.id} size="small" variant="ghost" onClick={() => insertOperator(op)}>+ {op.name}</Button>
            ))}
          </div>
        </FormSection>}
      </div>
  </div>;
}

/** 新建抽屉顶部的「AI 帮我建」入口：收起时是一枚按钮，展开后只要一句话描述；
 * 算子不用手选——目录随请求带给模型，挑中的 id 回来后自动拼上调用说明。
 * 生成过程走抽屉的进度视图，草稿到手再打字机填表。只在新建模态出现，编辑已有专家不提供。 */
function AgentDraftSection({ open, busy, intent, operators, onToggle, onIntentChange, onGenerate }: {
  open: boolean;
  busy: boolean;
  intent: string;
  operators: ScientificOperator[];
  onToggle: () => void;
  onIntentChange: (value: string) => void;
  onGenerate: () => void;
}) {
  if (!open) return <div className="flex flex-wrap items-center gap-2.5">
    <Button onClick={onToggle}><Sparkles size={15} />{m.wf_al_ai_btn()}</Button>
    <span className="text-xs text-subtext">{m.wf_al_ai_sub()}</span>
  </div>;
  return <FormSection title={m.wf_al_ai_btn()} action={<Button size="small" variant="ghost" onClick={onToggle}>{m.wf_al_ai_collapse()}</Button>}>
    <div className="flex flex-col gap-2">
      <textarea className="min-h-24 resize-y rounded-md border border-border bg-background p-2.5 text-sm text-text outline-none focus:border-text" value={intent} placeholder={m.wf_al_ai_ph()} onChange={(event) => onIntentChange(event.target.value)} />
      <p className="m-0 text-xs text-subtext">
        {m.wf_al_ai_example()}
        {operators.length > 0 && m.wf_al_ai_ops_note()}
      </p>
      <div className="flex items-center justify-end">
        <Button size="small" variant="primary" disabled={!intent.trim() || busy} onClick={onGenerate}>
          {busy ? <span className="flex items-center gap-2"><Spinner />{m.wf_al_generating()}</span> : m.wf_al_generate_draft()}
        </Button>
      </div>
    </div>
  </FormSection>;
}

/** 右侧抽屉外壳：Agents 列表留在左侧照常可看，新建/编辑与 AI 生成过程都在这块面板里完成，
 * 不再把整个内容区换成一张表单页。 */
export function AgentFormDrawer({ selected, form, typed, busy, drafting, draftStage, draftStartedAt, now, draftFields, mcpServers, userSkills, operators = [], operatorBaseUrl, draftPanel, onFormChange, onClose, onSave, onDelete, onStopDraft }: {
  selected: WorkflowAgent | null;
  form: WorkflowAgentInput;
  typed: { name: string; description: string; prompt: string } | null;
  busy: boolean;
  drafting: boolean;
  draftStage: string;
  draftStartedAt: number;
  now: number;
  /** 流式「填单」预览的字段（生成中由正文快照增量解析）；null 表示还没解析出任何字段。 */
  draftFields: Partial<Record<"name" | "description" | "prompt", AgentDraftStreamField>> | null;
  mcpServers: McpServer[];
  userSkills: WorkflowLibrarySkill[];
  operators?: ScientificOperator[];
  operatorBaseUrl?: string;
  /** 创建态顶部的「AI 帮我建」入口；编辑态不传，生成期间会被进度视图整体替换。 */
  draftPanel?: ReactNode;
  onFormChange: (next: WorkflowAgentInput) => void;
  onClose: () => void;
  onSave: () => void;
  onDelete: () => void;
  onStopDraft?: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(dialogRef, onClose);
  const title = drafting ? m.wf_al_drawer_creating() : selected ? m.wf_al_drawer_edit({ name: selected.name }) : m.wf_al_drawer_create();
  const hint = drafting
    ? m.wf_al_hint_creating()
    : selected ? m.wf_al_hint_edit() : m.wf_al_hint_create();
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
        <IconButton aria-label={m.wf_ab_close()} title={m.wf_ab_close()} disabled={busy} onClick={onClose}><X size={16} /></IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {drafting
          ? <AgentDraftPreview fields={draftFields} stage={draftStage} startedAt={draftStartedAt} now={now} />
          : <div className="flex flex-col gap-6">
              {draftPanel}
              <AgentForm form={form} typed={typed} mcpServers={mcpServers} userSkills={userSkills} operators={operators} operatorBaseUrl={operatorBaseUrl} onFormChange={onFormChange} />
            </div>}
      </div>
      {drafting && onStopDraft && <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
        <span className="text-xs text-subtext">{m.wf_al_draft_stop_hint()}</span>
        <Button variant="ghost" onClick={onStopDraft}>{m.wf_al_draft_stop_btn()}</Button>
      </footer>}
      {!drafting && <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
        <div>{selected && !selected.builtIn && <Button variant="danger" disabled={busy} onClick={onDelete}><Trash2 size={14} />{m.wf_mcp_delete_btn()}</Button>}</div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{m.wf_al_cancel()}</Button>
          <Button variant="primary" disabled={busy || !canSave} onClick={onSave}>
            {busy ? <span className="flex items-center gap-2"><Spinner />{m.wf_al_saving()}</span> : selected ? m.wf_al_save() : m.wf_al_create_btn()}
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
  const [draftBusy, setDraftBusy] = useState(false);
  // 「AI 帮我建」在途请求：停止生成或关闭抽屉时中断；迟到的响应不得再落表单。
  const draftAbortRef = useRef<AbortController | null>(null);
  // 生成过程的过程视图：requestId 匹配本页请求，stage 推进状态行，startedAt 用于撰写计时；
  // draftStream 收正文快照（约 150ms 一次），增量解析成「填单」预览。
  const [draftRequestId, setDraftRequestId] = useState<string | null>(null);
  const [draftStage, setDraftStage] = useState("inventory");
  const [draftStartedAt, setDraftStartedAt] = useState(0);
  const [draftStream, setDraftStream] = useState<string | null>(null);
  // 生成回调是异步闭包，读到的是启动那一刻的 state；收尾判断走 ref 拿最新快照。
  const draftStreamRef = useRef<string | null>(null);
  // 打字机填表：草稿到手后按 名称→能力说明→提示词 顺序限时填入；手动编辑即跳到完整值。
  const [typing, setTyping] = useState<{ target: WorkflowAgentInput; shown: number } | null>(null);
  const locale = useLocale();
  useEffect(() => {
    setForm(draft ?? (selected ? { name: selected.name, description: selected.description, prompt: selected.prompt ?? "", icon: selected.icon ?? "", mcpServers: selected.mcpServers ?? [], userSkills: selected.userSkills ?? [] } : emptyAgent));
  }, [selectedId, draft]);

  useEffect(() => {
    if (!pendingOperatorDraft) return;
    // 从算子库跳转过来：直接开新建抽屉并展开 AI 面板，一句话里已带算子调用说明。
    setDraft(null);
    setTyping(null);
    setDraftIntent(pendingOperatorDraft.intent);
    setSelectedId(null);
    setDetailId(null);
    setDraftOpen(true);
    setFormOpen(true);
    onConsumePendingOperatorDraft?.();
  }, [pendingOperatorDraft]);

  // 只推进本页发起的生成；SSE 断线时清单停在当前阶段，请求返回仍会正常收尾。
  useEffect(() => {
    if (!draftRequestId) return;
    return onAgentDraftProgress((event) => {
      if (event.requestId === draftRequestId) setDraftStage(event.stage);
    });
  }, [draftRequestId]);

  // 正文快照只收本页请求的；事件是全文累计，直接整体替换。
  useEffect(() => {
    if (!draftRequestId) return;
    return onAgentDraftDelta((event) => {
      if (event.requestId === draftRequestId) {
        draftStreamRef.current = event.text;
        setDraftStream(event.text);
      }
    });
  }, [draftRequestId]);

  // 生成期间每秒刷新计时；结束即停。
  const nowTick = useClock(1000, draftBusy);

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
    draftAbortRef.current?.abort();
    draftAbortRef.current = null;
    setDraftBusy(false);
    setDraftRequestId(null);
    setDraft(null);
    setTyping(null);
    setSelectedId(null);
    setFormOpen(false);
  }

  // 卸载时同样中断在途生成，避免结果落到已离开的页面。
  useEffect(() => () => draftAbortRef.current?.abort(), []);

  // 流式「填单」预览的字段：只在生成中解析，其余时刻不参与渲染。
  const draftFields = draftBusy && draftStream !== null ? agentDraftStreamFields(draftStream) : null;

  async function generateDraft() {
    const intent = draftIntent.trim();
    if (!intent || draftBusy) return;
    // 服务器托管的 HTTP 部署没有 crypto.randomUUID，沿用对话轮次那套带兜底的生成器。
    const requestId = createClientTurnId();
    setDraftStage("inventory");
    setDraftStartedAt(Date.now());
    setDraftRequestId(requestId);
    setDraftStream(null);
    draftStreamRef.current = null;
    setDraftBusy(true);
    setDraftOpen(false);
    setSelectedId(null);
    setFormOpen(true);
    const controller = new AbortController();
    draftAbortRef.current = controller;
    try {
      // 旧后端不回 operators 字段：按没挑中算，别让整个生成流程崩掉。
      const { agent, operators: operatorIds = [] } = await generateWorkflowAgentDraft({
        intent,
        locale,
        requestId,
        // 算子目录整份随行：模型按这句话挑真正用得上的，编造的 id 后端就地丢弃。
        operators: operators.map((op) => ({ id: op.id, name: op.name, summary: op.summary })),
      }, controller.signal);
      // 已停止或抽屉已关：迟到的草稿不落表单。
      if (controller.signal.aborted) return;
      // 挑中的算子由前端补上准确的拉取运行说明（URL 只有浏览器一侧知道）；
      // 提示词里已提到该脚本的（如从算子库带话过来）不重复追加。
      const picked = operators.filter((op) => operatorIds.includes(op.id) && !agent.prompt.includes(op.scriptPath));
      const drafted = picked.length > 0
        ? { ...agent, prompt: `${agent.prompt}\n\n${buildAgentPromptSnippetForOperators(picked, operatorBaseUrl)}` }
        : agent;
      setDraft(drafted);
      setDraftIntent("");
      // 流式预览已经把名称和提示词「填」完的，表单直接落定；
      // 没赶上流（SSE 断线或旧后端不广播）才退回打字机补场。
      const streamed = draftStreamRef.current === null ? null : agentDraftStreamFields(draftStreamRef.current);
      if (streamed?.name?.done && streamed.prompt?.done) {
        setTyping(null);
      } else {
        setTyping({ target: drafted, shown: 0 });
      }
    } catch (error) {
      // 用户主动停止：不弹错误，展开 AI 面板保留已写的一句话；抽屉已关则保持关闭。
      if (controller.signal.aborted) {
        if (draftAbortRef.current === controller) setDraftOpen(true);
        return;
      }
      // 生成失败停在抽屉里：展开 AI 面板保留已写的一句话，改完就能重试。
      setDraftOpen(true);
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      // 只有当前在途请求才收尾；关闭后重新发起的请求不被旧请求的 finally 顶掉。
      if (draftAbortRef.current === controller) {
        draftAbortRef.current = null;
        setDraftBusy(false);
        setDraftRequestId(null);
      }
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
      showAlert(selected ? m.wf_al_saved_ok() : m.wf_al_created_ok(), "success");
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(agent: WorkflowAgent) {
    if (!window.confirm(m.wf_al_confirm_delete({ name: agent.name }))) return;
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

  // 保存中不允许收起抽屉；生成中允许关闭，closeForm 会中断请求并保留已写的一句话。
  function requestClose() {
    if (busy) return;
    closeForm();
  }

  const browse = <>
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-lg font-normal">Agents</h2>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="primary" className="rounded-full border-text bg-text text-background [&:hover:not(:disabled)]:border-text [&:hover:not(:disabled)]:bg-text/90" onClick={() => openForm(null)}><Plus size={15} />{m.wf_al_new_btn()}</Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <AgentSourceTabs value={source} counts={sourceCounts} onChange={setSource} />
        <AgentSearchField value={query} onChange={setQuery} label={m.wf_al_search_aria()} />
      </div>
      {/* 专家组只归属内置专家：内置页里再细分，全部和自定义页不显示这排无效筛选。 */}
      {source === "builtin" && filters.length > 1 && <AgentGroupTabs options={filters} value={activeFilter} onChange={setFilter} />}
    </header>
    {agents.length === 0
      ? <p className="m-0 text-sm text-subtext">{m.wf_al_empty_all()}</p>
      : visible.length === 0
        ? <p className="m-0 text-sm text-subtext">{source === "custom" ? m.wf_al_empty_custom() : m.wf_al_empty_match()}</p>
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
      draftFields={draftFields}
      mcpServers={mcpServers}
      userSkills={userSkills}
      operators={operators}
      operatorBaseUrl={operatorBaseUrl}
      draftPanel={selected ? undefined : <AgentDraftSection
        open={draftOpen}
        busy={draftBusy}
        intent={draftIntent}
        operators={operators}
        onToggle={() => setDraftOpen((value) => !value)}
        onIntentChange={setDraftIntent}
        onGenerate={() => void generateDraft()}
      />}
      onFormChange={(next) => { setTyping(null); setForm(next); }}
      onClose={requestClose}
      onSave={() => void save()}
      onDelete={() => selected && void remove(selected)}
      onStopDraft={() => draftAbortRef.current?.abort()}
    />}
    {detail && createPortal(
      <div className="fixed inset-0 z-200 flex items-center justify-center bg-modal-backdrop p-5" onClick={(event) => { if (event.target === event.currentTarget) setDetailId(null); }}>
        <AgentDetail agent={detail} onClose={() => setDetailId(null)} />
      </div>,
      document.body,
    )}
  </div>;
}
