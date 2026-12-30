export interface WorkflowAgentSkill {
  name: string;
  description: string;
}

/** 能力库技能条目：内置 orx-* 模块与用户技能合并后的只读视图。 */
export interface WorkflowLibrarySkill {
  name: string;
  description?: string | null;
  source: "builtin" | "user";
  /** 镜像来源（某个 coding agent 或插件）；上传技能没有该字段。 */
  origin?: string | null;
  bytes?: number | null;
  /** 技能包里的文件数（含 SKILL.md）；内置技能没有这个字段。 */
  files?: number | null;
  updatedAt?: number | null;
  /** 历史上传：按需绑定上线前已存在，保留全局生效。 */
  legacyGlobal?: boolean;
  /** 绑定的项目 id 列表（生效范围）。 */
  boundProjects?: string[];
  /** 绑定的自定义专家 id 列表（生效范围）。 */
  boundAgents?: string[];
}

/** 详情页用的技能全貌：正文、文件清单，以及是否允许在页内修改。 */
export interface WorkflowSkillDetail {
  name: string;
  description: string;
  source: "builtin" | "user";
  origin?: string | null;
  bytes: number;
  files: { path: string; bytes: number }[];
  updatedAt?: number | null;
  /** SKILL.md 去掉 frontmatter 后的 Markdown 正文；内置技能保密，恒为 null。 */
  body: string | null;
  editable: boolean;
}

export interface WorkflowAgent {
  id: string;
  name: string;
  description: string;
  /** 用户选定的头像池条目（如 custom-03）；空或缺省表示按 id 自动分配。 */
  icon?: string;
  /** 角色提示词；内置专家的提示词由核心调优维护，后端不下发。 */
  prompt?: string;
  /** 挂载的 MCP 服务 id；内置专家为空数组。 */
  mcpServers?: string[];
  /** 挂载的上传技能名；内置专家为空数组。派发该专家的会话自动携带这些技能。 */
  userSkills?: string[];
  toolPermissions?: string[];
  skills?: WorkflowAgentSkill[];
  builtIn: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowAgentInput {
  name: string;
  description: string;
  /** 头像池条目；空串表示按 id 自动分配。 */
  icon: string;
  prompt: string;
  mcpServers: string[];
  userSkills: string[];
}

/** MCP 服务登记条目；命令与环境变量存本机 config_dir/mcp.json（0600），不入库不进工作树。 */
export interface McpServer {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  description: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerInput {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  description: string;
  enabled: boolean;
}

/** 研究负责人提交的 MCP 提案：用户在聊天卡片确认后才写入登记表。 */
export interface McpProposal {
  id: string;
  sessionId: string;
  name: string;
  payload: McpServerInput | null;
  rationale: string;
  status: "pending" | "approved" | "rejected";
  createdAt: number;
  decidedAt: number | null;
}

/** 分流节点的条件定义。 */
export interface WorkflowRoute {
  /** 判断方式："agent" 由流程管控智能体按判断标准在直连下游任务里选一个；"verdict"/"failure" 是旧数据，打开草稿时统一转成智能体判断。 */
  on: "agent" | "verdict" | "failure";
  /** verdict：读哪个前置任务的结论产物。 */
  source?: string;
  /** verdict：结论为哪个值时走「成立」。 */
  verdictIs?: "pass" | "blocked";
  /** 判断不了时怎么办：留空 = 停下来等我；否则直接继续这个下游任务。 */
  defaultBranch?: string;
  /** 智能体判断的判断标准：用大白话写什么情况选哪个下游任务。 */
  criteria?: string;
  /** 旧版命名分支：现行判断按直连下游任务选择，此数组只为已保存旧草稿原样往返保留（对应 Rust RouteSpec.branches），新草稿不再写；when 为旧数据的分支说明，可为空。 */
  branches?: { id: string; label: string; when?: string }[];
}

export interface WorkflowTask {
  id: string;
  role: string;
  brief: string;
  dependsOn: string[];
  outputs: string[];
  forceRerun?: boolean;
  /** 声明要读取的上游产物路径，派发时自动注入专家开工指令。 */
  inputs?: string[];
  /** 完成后需研究负责人在人工确认页批准才放行下游。 */
  requiresApproval?: boolean;
  /** 结论把关：完成时读取 <首个产物>.verdict.json，有问题时暂停下游任务。 */
  gateDownstream?: boolean;
  /** 结论为阻塞时自动带意见返工上游的轮数上限（0–3）。 */
  maxRework?: number;
  /** 节点类型：缺省为专家任务；"route" 条件分流；"human" 研究负责人亲自完成；"experiment" 实验执行。 */
  kind?: "agent" | "route" | "human" | "experiment";
  /** kind = "route" 时的条件定义。 */
  route?: WorkflowRoute;
  /** 旧版固定规则分流的分支标记（如 "b1"）：现行智能体判断不使用，只为已保存旧草稿原样往返保留（对应 Rust TaskSpec.route_branch）。 */
  routeBranch?: string;
  /** 多前置汇合策略：缺省等全部完成；"any" 任一完成即继续。 */
  waitFor?: "all" | "any";
}

/** 阶段分组框：纯展示，只存画布位置，不进入执行计划与批准范围。 */
export interface WorkflowFrame {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 结论把关允许的最大自动返工轮数，与 Rust 侧 MAX_REWORK 保持一致。 */
export const MAX_REWORK = 3;
/** 一个分流节点最多有几个直连下游任务作为判断选项，与 Rust 侧 MAX_ROUTE_BRANCHES 保持一致。 */
export const MAX_ROUTE_BRANCHES = 6;

/** 这是不是一个由流程管控智能体判断的分流节点。 */
export function isAgentRoute(task: Pick<WorkflowTask, "kind" | "route">): boolean {
  return task.kind === "route" && task.route?.on === "agent";
}

/** 智能体判断的判断记录路径：由界面维护，不露给用户。 */
export function routeDecisionPath(taskId: string): string {
  return `routes/${taskId}.decision.json`;
}

/**
 * 已下线的节点类型：逐项处理（foreach）与事件等待（wait）。不能再添加，AI 排流程也不再生成；
 * 留着只为认出旧草稿里的残留节点，提示研究负责人删掉，而不是报一句“专家不存在”。
 */
export const RETIRED_NODE_KINDS = new Set(["foreach", "wait"]);

export interface FlowPoint { x: number; y: number }
export interface FlowViewport { x: number; y: number; zoom: number }

/** 编辑画布上可手动连线的固定系统环节（G1/G4）与任务检查点（G5）的 id 前缀；与 graph.ts 的 systemNodeIds 同值。 */
export const SCOPE_GATE_ID = ":system:G1";
export const DELIVERY_GATE_ID = ":system:G4";
export const APPROVAL_GATE_PREFIX = ":system:G5:";
export const approvalGateId = (taskId: string) => `${APPROVAL_GATE_PREFIX}${taskId}`;
export const isApprovalGateId = (id: string) => id.startsWith(APPROVAL_GATE_PREFIX);

/** 系统环节与任务之间的手动连线：只在编辑画布上表达先后，不进入执行计划，也不参与批准。 */
export interface WorkflowSystemLink { source: string; target: string }

/** 草稿流程标记：literature 是旧数据兼容取值；提交时一律按自定义编排（workflow:null）处理。 */
export type WorkflowIdentity = "literature" | "custom";

export interface WorkflowDraftInput {
  name: string;
  /** 兼容字段：研究目标已移到提交运行时，新保存的草稿恒为空字符串。 */
  objective: string;
  /** 兼容字段：计划摘要由服务端在提交时生成，新保存的草稿恒为空字符串。 */
  summary: string;
  workflow: WorkflowIdentity;
  tasks: WorkflowTask[];
  /** 当前工作流专家栏里的候选专家；只加入候选不会自动生成画布任务。 */
  expertIds?: string[];
  positions: Record<string, FlowPoint>;
  viewport?: FlowViewport | null;
  /** 阶段分组框；旧草稿没有此字段，读取时按空数组处理。 */
  frames?: WorkflowFrame[];
  /** 画布上系统环节（G1/G4、任务检查点）与任务之间的手动连线；旧草稿没有此字段，读取时按空数组处理。 */
  systemLinks?: WorkflowSystemLink[];
}

export interface WorkflowDraft extends WorkflowDraftInput {
  id: string;
  /** 工作流库是共享的：这里只记录创建来源项目（"" 表示全局创建），不限制谁能使用。 */
  projectId: string;
  createdAt: number;
  updatedAt: number;
}

const WORKFLOW_NAME_MAX_BYTES = 200;

/** 与后端 workflow_name_stem 一致：只剥末尾「 (数字)」（括号前必须有空格），无空格括号留在词干里。 */
function workflowNameStem(name: string): string {
  const trimmed = name.trim();
  const open = trimmed.lastIndexOf(" (");
  if (open >= 0 && trimmed.endsWith(")")) {
    const inner = trimmed.slice(open + 2, -1);
    if (inner.length > 0 && /^[0-9]+$/.test(inner)) {
      const stem = trimmed.slice(0, open).trimEnd();
      if (stem) return stem;
    }
  }
  return trimmed;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let used = 0;
  let out = "";
  for (const char of value) {
    const size = encoder.encode(char).length;
    if (used + size > maxBytes) break;
    used += size;
    out += char;
  }
  return out;
}

/** 与后端 unique_workflow_name 同一套规则：名称不撞名就原样返回，撞名时按「词干 (n)」递增并把词干截断进 200 字节预算；用于编辑器改名时的重名预览提示。 */
export function nextAvailableWorkflowName(name: string, takenNames: Iterable<string>): string {
  const base = name.trim();
  const taken = new Set(Array.from(takenNames, (item) => item.trim()));
  if (!base || !taken.has(base)) return base;
  const stem = workflowNameStem(base);
  const encoder = new TextEncoder();
  for (let index = 1; ; index += 1) {
    const suffix = ` (${index})`;
    const budget = Math.max(0, WORKFLOW_NAME_MAX_BYTES - encoder.encode(suffix).length);
    const candidate = `${truncateUtf8(stem, budget).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 工作流挑选界面的统一搜索：名称与任务说明都参与匹配，大小写不敏感；空关键词原样返回。 */
export function searchWorkflows(drafts: WorkflowDraft[], keyword: string): WorkflowDraft[] {
  const query = keyword.trim().toLowerCase();
  if (!query) return drafts;
  return drafts.filter((draft) => draft.name.toLowerCase().includes(query) || draft.tasks.some((task) => task.brief.toLowerCase().includes(query)));
}

const literatureTasks = [
  ["as-literature-strategist", "search-strategy", "制定可复现的检索问题、数据库、关键词、时间范围、纳入排除标准与去重规则。", "strategy/search.md"],
  ["as-literature-researcher", "literature-discovery", "按检索策略执行文献发现，记录检索式、命中量、筛选过程与排除原因。", "discovery/papers.md"],
  ["as-paper-evidence-analyst", "paper-evidence", "逐篇阅读入选论文，提取带页码或章节定位的方法、结果、限制与原文证据。", "evidence/papers.md"],
  ["as-research-synthesizer", "evidence-synthesis", "比较研究主题、方法、共识、争议与证据强弱，形成有来源的研究空白分析。", "synthesis/themes.md"],
  ["as-outline-architect", "review-outline", "基于证据综合组织综述论点、章节结构和引用映射。", "outline/outline.md"],
  ["as-evidence-writer", "review-writing", "按大纲撰写中文综述，区分原文声明、综合推论与研究空白，保留引用定位。", "writing/review.md"],
  ["as-independent-reviewer", "independent-review", "独立检查论证、证据覆盖、引用支持、负面结果与研究限制，列出需要处理的问题。", "review/independent.md"],
  ["as-quality-citation-auditor", "citation-audit", "逐项核验正文声明与原文定位、实验证据和推论边界，输出引用审计记录。", "audit/citations.md"],
  ["as-research-package-curator", "research-package", "整理最终综述、证据、审查记录、失败与限制，形成成果归档清单。", "package/manifest.md"],
] as const;

/** 自动保存下编辑器不再强制先命名：新草稿先用默认名落库，研究负责人随时可以改名。 */
export const DEFAULT_WORKFLOW_NAME = "未命名工作流";

export function createBlankDraft(): WorkflowDraftInput {
  // 新建工作流从空白画布开始：任务为空，由研究负责人自行组合专家；名称先用默认名，
  // 编辑器里的改动由自动保存落库，改名直接覆盖。
  return {
    name: DEFAULT_WORKFLOW_NAME,
    objective: "",
    summary: "",
    workflow: "custom",
    tasks: [],
    expertIds: [],
    positions: {},
    viewport: null,
    frames: [],
  };
}

export function createLiteratureDraft(): WorkflowDraftInput {
  // 文献综述模板：不再作为新建默认，仅供测试当作结构完整的夹具；节点可自由增删重连，
  // 草稿按自定义编排提交，不绑定预设契约。
  // 默认展示三种控制属性：检索策略需研究负责人确认，审稿阻塞时自动返工写作，审计阻塞时拦截下游。
  const controls: Partial<Record<string, Pick<WorkflowTask, "requiresApproval" | "gateDownstream" | "maxRework">>> = {
    "search-strategy": { requiresApproval: true },
    "independent-review": { gateDownstream: true, maxRework: 2 },
    "citation-audit": { gateDownstream: true },
  };
  const tasks: WorkflowTask[] = literatureTasks.map(([role, id, brief, output], index) => ({
    id,
    role,
    brief,
    dependsOn: index ? [literatureTasks[index - 1][1]] : [],
    outputs: [output],
    ...controls[id],
  }));
  return {
    name: "系统文献综述",
    objective: "",
    summary: "",
    workflow: "custom",
    tasks,
    expertIds: literatureTasks.map(([role]) => role),
    positions: gridPositions(tasks),
    viewport: null,
  };
}

function gridPositions(tasks: WorkflowTask[]): Record<string, FlowPoint> {
  return Object.fromEntries(tasks.map((task, index) => [task.id, { x: (index % 3) * 320, y: Math.floor(index / 3) * 380 }]));
}

// 旧版默认草稿把任务排成一条 280px 间距的横排，fitView 被迫整体缩小、节点文字难以阅读；
// 识别该机器默认布局并换成网格，让已保存的旧草稿恢复时也能以可读缩放打开。
export function migrateDraftLayout(draft: WorkflowDraftInput): WorkflowDraftInput {
  const legacy = draft.tasks.length > 3 && draft.tasks.every((task, index) => {
    const position = draft.positions[task.id];
    return position?.y === 0 && position?.x === index * 280;
  });
  if (!legacy) return draft;
  return { ...draft, positions: gridPositions(draft.tasks), viewport: null };
}

/** AI 排流程的返回：名称加一组节点（专家任务 + 可选的人工/分流节点）。后端只保证结构与引用合法，不带画布坐标。 */
export interface GeneratedWorkflowDraft {
  name: string;
  tasks: WorkflowTask[];
}

/** 同一层的任务并排展开的间距：对齐现有网格的 320 列距，节点宽 256，互不遮挡。 */
const LAYER_PEER_GAP = 320;
/** 层与层之间的间距：节点高度随内容变化，留出简报折叠后仍不重叠的距离。 */
const LAYER_STEP = 300;
/**
 * 排版时假设的画布形状（宽 ÷ 高）。编辑器是「节点库 | 画布 | 属性栏」三栏，画布实测
 * 约 460×670，是个竖长的区域——流程自上而下走能用上它更长的那条边。这个值只在两种
 * 排法之间做比较用，不参与实际渲染；窗口变化时 fitView 自己会再适配。
 */
const CANVAS_ASPECT = 460 / 670;

/** 每个任务所在的层：= 它最晚完成的前置所在层 + 1。成环等不到前置的任务兜底落回第 0 层。 */
function dependencyRanks(tasks: WorkflowTask[]): Map<string, number> {
  const ranks = new Map<string, number>();
  const remaining = new Set(tasks.map((task) => task.id));
  while (remaining.size) {
    let advanced = false;
    for (const task of tasks) {
      if (!remaining.has(task.id) || task.dependsOn.some((id) => remaining.has(id))) continue;
      ranks.set(task.id, Math.max(-1, ...task.dependsOn.filter((id) => ranks.has(id)).map((id) => ranks.get(id)!)) + 1);
      remaining.delete(task.id);
      advanced = true;
    }
    // 一份坏草稿不该把界面卡死：剩下的都在环里，直接放到起点层。
    if (!advanced) { for (const id of remaining) ranks.set(id, 0); break; }
  }
  return ranks;
}

/**
 * 按依赖分层排版：同一层的任务按声明顺序并排。方向按流程形状和画布形状一起选——
 * 画布打开时要把整张图放进视野，能放多大取决于内容的长边落在画布的哪条边上。
 * 所以分别算「流程横着走」和「流程竖着走」各能得到的缩放，取大的那个。
 */
export function layeredPositions(tasks: WorkflowTask[]): Record<string, FlowPoint> {
  const ranks = dependencyRanks(tasks);
  const widthOf = new Map<number, number>();
  let layerCount = 0;
  for (const rank of ranks.values()) {
    widthOf.set(rank, (widthOf.get(rank) ?? 0) + 1);
    layerCount = Math.max(layerCount, rank + 1);
  }
  const widest = Math.max(0, ...widthOf.values());
  // 内容在「流程方向」与「并排方向」上各占多长。
  const along = layerCount * LAYER_STEP;
  const across = widest * LAYER_PEER_GAP;
  // 画布按上面的比例归一成「宽 = CANVAS_ASPECT、高 = 1」；放进视野的缩放是两个方向里更紧的那个。
  const fitZoom = (wide: number, tall: number) => Math.min(CANVAS_ASPECT / wide, 1 / tall);
  // 横排：流程方向占画布的宽边。竖排：流程方向占画布的高边。
  const horizontal = fitZoom(along, across) >= fitZoom(across, along);
  const seen = new Map<number, number>();
  return Object.fromEntries(tasks.map((task) => {
    const rank = ranks.get(task.id) ?? 0;
    const peer = seen.get(rank) ?? 0;
    seen.set(rank, peer + 1);
    const flow = rank * LAYER_STEP;
    const side = peer * LAYER_PEER_GAP;
    return [task.id, horizontal ? { x: flow, y: side } : { x: side, y: flow }];
  }));
}

/**
 * AI 生成的任务组 → 可直接进编辑器的完整草稿。坐标按依赖分层补齐；名称用模型给的，
 * 空则落回默认名；目标与摘要是提交运行时才收集的内容，这里保持为空。
 */
export function workflowExpertIds(draft: Pick<WorkflowDraftInput, "expertIds" | "tasks">): string[] {
  return [...new Set([...(draft.expertIds ?? []), ...draft.tasks.map((task) => task.role).filter(Boolean)])];
}

export function generatedToDraftInput(generated: GeneratedWorkflowDraft): WorkflowDraftInput {
  return {
    name: generated.name.trim() || DEFAULT_WORKFLOW_NAME,
    objective: "",
    summary: "",
    workflow: "custom",
    tasks: generated.tasks,
    expertIds: generated.tasks.map((task) => task.role).filter(Boolean),
    positions: layeredPositions(generated.tasks),
    viewport: null,
    frames: [],
  };
}

/**
 * 从流式回复的累计文本里取出已经写完的任务。模型一次输出一个 JSON 对象，
 * 任务在 "tasks" 数组里按顺序到达：只收花括号配平的完整对象，尾部没写完的
 * 留到下一次；缺 id/brief 的跳过（控制节点没有 role，按 kind 保留）。最终仍以后端的结构校验结果为准。
 */
export function parsePartialTasks(text: string): WorkflowTask[] {
  const key = text.indexOf('"tasks"');
  if (key < 0) return [];
  const open = text.indexOf("[", key);
  if (open < 0) return [];
  const tasks: WorkflowTask[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = open + 1; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const task = parseStreamedTask(text.slice(start, index + 1));
        if (task && !seen.has(task.id)) {
          seen.add(task.id);
          tasks.push(task);
        }
        start = -1;
      }
    } else if (char === "]" && depth === 0) {
      break;
    }
  }
  return tasks;
}

const STREAMED_CONTROL_KINDS = new Set(["route", "human", "experiment"]);

function parseStreamedTask(raw: string): WorkflowTask | null {
  let value: Partial<WorkflowTask>;
  try {
    value = JSON.parse(raw) as Partial<WorkflowTask>;
  } catch {
    return null;
  }
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  // 控制节点没有专家角色，但同样要在流式预览里出现；专家任务仍要求角色。
  const kind = typeof value.kind === "string" && STREAMED_CONTROL_KINDS.has(value.kind)
    ? value.kind as WorkflowTask["kind"]
    : undefined;
  if (!kind && (typeof value.role !== "string" || !value.role.trim())) return null;
  if (typeof value.brief !== "string") return null;
  const strings = (input: unknown) =>
    Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
  const object = (input: unknown) => input && typeof input === "object" && !Array.isArray(input) ? input : null;
  return {
    id: value.id.trim(),
    role: kind ? "" : (value.role as string).trim(),
    brief: value.brief,
    dependsOn: strings(value.dependsOn),
    outputs: strings(value.outputs),
    ...(kind ? { kind } : {}),
    ...(object(value.route) ? { route: value.route } : {}),
    ...(value.requiresApproval === true ? { requiresApproval: true } : {}),
    ...(value.gateDownstream === true ? { gateDownstream: true } : {}),
  };
}

export function addAgentTask(draft: WorkflowDraftInput, agent: WorkflowAgent, position?: FlowPoint): WorkflowDraftInput {
  let index = draft.tasks.length + 1;
  while (draft.tasks.some((task) => task.id === `task-${index}`)) index++;
  const id = `task-${index}`;
  return {
    ...draft,
    expertIds: [...new Set([...workflowExpertIds(draft), agent.id])],
    tasks: [...draft.tasks, {
      id,
      role: agent.id,
      brief: `请完成“${agent.name}”承担的科研任务，并记录使用的方法、证据和限制。`,
      dependsOn: [],
      outputs: [`${id}/result.md`],
    }],
    positions: {
      ...draft.positions,
      // 拖拽时用落点直接放置；缺省时 -380 下探使空白画布的第一个任务落在 (0, 0)，之后始终排在现有最高节点下方。
      [id]: position ?? { x: 0, y: Math.max(-380, ...Object.values(draft.positions).map((point) => point.y)) + 380 },
    },
  };
}

/** 新拖入的分流由流程管控智能体判断：选项就是之后连上来的下游任务，判断标准在属性面板里写。 */
export function addRouteTask(draft: WorkflowDraftInput, position?: FlowPoint): WorkflowDraftInput {
  let index = draft.tasks.length + 1;
  while (draft.tasks.some((task) => task.id === `route-${index}`)) index++;
  const id = `route-${index}`;
  return {
    ...draft,
    tasks: [...draft.tasks, {
      id,
      role: "",
      brief: "条件分流",
      dependsOn: [],
      outputs: [routeDecisionPath(id)],
      kind: "route",
      route: { on: "agent", criteria: "" },
    }],
    positions: {
      ...draft.positions,
      [id]: position ?? { x: 0, y: Math.max(-380, ...Object.values(draft.positions).map((point) => point.y)) + 380 },
    },
  };
}

/**
 * 打开草稿时统一成新的分流协议：旧的固定规则转成智能体判断，旧的命名分支与分支标记摘掉。
 * 选项就是全部直连下游任务；判断标准若还引用旧分支名，由研究负责人点 AI 润色按任务重写。
 * 没有可迁移的改动时原样返回，不触发额外保存。
 */
export function migrateFixedRoutes(draft: WorkflowDraftInput): WorkflowDraftInput {
  const stripLegacy = (task: WorkflowTask): WorkflowTask => {
    if (!("routeBranch" in task)) return task;
    const rest = { ...task };
    delete (rest as WorkflowTask & { routeBranch?: string }).routeBranch;
    return rest;
  };
  let changed = false;
  const tasks = draft.tasks.map((task): WorkflowTask => {
    const clean = stripLegacy(task);
    if (clean.kind !== "route" || !clean.route) { if (clean !== task) changed = true; return clean; }
    if (clean.route.on === "agent") {
      // 新协议的分流：只留下判断标准与有效兜底，其余旧键（source/verdictIs/branches）摘掉。
      // 旧的兜底填的是命名分支 id：先按后续任务的分支标记折算成任务 id，再决定去留。
      // 没有旧键、产物齐、兜底已经落在直连任务上时才原样返回。
      const children = draft.tasks.filter((candidate) => candidate.dependsOn.includes(clean.id));
      const fallback = clean.route.defaultBranch;
      const fallbackTask = !fallback
        ? undefined
        : children.find((candidate) => candidate.id === fallback)
          ?? children.find((candidate) => (candidate as WorkflowTask & { routeBranch?: string }).routeBranch === fallback);
      const defaultSettled = !fallback || fallbackTask?.id === fallback;
      const extraKeys = Object.keys(clean.route).filter((key) => !["on", "criteria", "defaultBranch"].includes(key));
      const outputsOk = clean.outputs.length === 1 && clean.outputs[0] === routeDecisionPath(clean.id);
      if (!extraKeys.length && defaultSettled && outputsOk && clean === task) return task;
      changed = true;
      const route: WorkflowRoute = { on: "agent", criteria: clean.route.criteria ?? "" };
      if (fallbackTask) route.defaultBranch = fallbackTask.id;
      return { ...clean, route, outputs: outputsOk ? clean.outputs : [routeDecisionPath(clean.id)] };
    }
    changed = true;
    return {
      ...clean,
      outputs: [routeDecisionPath(clean.id)],
      inputs: clean.inputs?.length ? clean.inputs : [...new Set(clean.dependsOn.flatMap((dependency) => draft.tasks.find((candidate) => candidate.id === dependency)?.outputs ?? []))],
      route: { on: "agent", criteria: "" },
    };
  });
  return changed ? { ...draft, tasks } : draft;
}

export function addWorkflowFrame(draft: WorkflowDraftInput, frame: WorkflowFrame): WorkflowDraftInput {
  return { ...draft, frames: [...(draft.frames ?? []), frame] };
}

export function addHumanTask(draft: WorkflowDraftInput, position?: FlowPoint): WorkflowDraftInput {
  let index = draft.tasks.length + 1;
  while (draft.tasks.some((task) => task.id === `mine-${index}`)) index++;
  const id = `mine-${index}`;
  return {
    ...draft,
    tasks: [...draft.tasks, {
      id,
      role: "",
      brief: "等你完成的一项",
      dependsOn: [],
      outputs: [`${id}.md`],
      kind: "human",
    }],
    positions: {
      ...draft.positions,
      [id]: position ?? { x: 0, y: Math.max(-380, ...Object.values(draft.positions).map((point) => point.y)) + 380 },
    },
  };
}

export function addExperimentTask(draft: WorkflowDraftInput, position?: FlowPoint): WorkflowDraftInput {
  let index = draft.tasks.length + 1;
  while (draft.tasks.some((task) => task.id === `exp-${index}`)) index++;
  const id = `exp-${index}`;
  return {
    ...draft,
    tasks: [...draft.tasks, {
      id,
      role: "",
      brief: "运行实验",
      dependsOn: [],
      outputs: [`${id}/metrics.md`],
      kind: "experiment",
    }],
    positions: {
      ...draft.positions,
      [id]: position ?? { x: 0, y: Math.max(-380, ...Object.values(draft.positions).map((point) => point.y)) + 380 },
    },
  };
}

export function updateWorkflowFrame(draft: WorkflowDraftInput, id: string, update: Partial<WorkflowFrame>): WorkflowDraftInput {
  return { ...draft, frames: (draft.frames ?? []).map((frame) => frame.id === id ? { ...frame, ...update } : frame) };
}

export function removeWorkflowFrame(draft: WorkflowDraftInput, id: string): WorkflowDraftInput {
  return { ...draft, frames: (draft.frames ?? []).filter((frame) => frame.id !== id) };
}

/** 任务被删时，把连着它的手动连线一起清掉；没有命中的连线就原样返回。 */
function withoutSystemLinks(draft: WorkflowDraftInput, touches: (link: WorkflowSystemLink) => boolean): WorkflowDraftInput {
  const links = draft.systemLinks;
  if (!links?.some(touches)) return draft;
  return { ...draft, systemLinks: links.filter((link) => !touches(link)) };
}

export function removeWorkflowTask(draft: WorkflowDraftInput, id: string): WorkflowDraftInput {
  const positions = { ...draft.positions };
  delete positions[id];
  const gateId = approvalGateId(id);
  delete positions[gateId];
  const remaining = draft.tasks.filter((task) => task.id !== id);
  return withoutSystemLinks({
    ...draft,
    tasks: remaining.map((task) => ({
      ...task,
      dependsOn: task.dependsOn.filter((dependency) => dependency !== id),
    })),
    positions,
    // 撤下人工确认后检查点消失：连向它的手动连线一并清理。
  }, (link) => link.source === id || link.target === id || link.source === gateId || link.target === gateId);
}

const isFixedGate = (id: string) => id === SCOPE_GATE_ID || id === DELIVERY_GATE_ID;

/**
 * 系统环节与任务之间的手动连线：G1 只能连向任务，任务只能连向 G4。这些线只表达画布上的先后，
 * 不进执行计划，默认都不带线。任务检查点（G5）已自动接在「任务 → 检查点 → 下游」的链路里，不再接受手动连线。
 */
function connectSystemLine(draft: WorkflowDraftInput, source: string, target: string): WorkflowDraftInput {
  if (isFixedGate(source) || isFixedGate(target)) {
    const forward = isFixedGate(source);
    if (forward && isFixedGate(target)) throw new Error("「研究开始」和「研究结束」之间要先放任务，再分别连线");
    const gate = forward ? source : target;
    if (gate === DELIVERY_GATE_ID && forward) throw new Error("「研究结束」在流程最后面，只能从任务连向它");
    if (gate === SCOPE_GATE_ID && !forward) throw new Error("「研究开始」在流程最前面，只能从它连向任务");
    if (!draft.tasks.some((task) => task.id === (forward ? target : source))) throw new Error(forward ? "「研究开始」只能连到任务" : "只能从任务连向「研究结束」");
  } else if (isApprovalGateId(source) || isApprovalGateId(target)) {
    throw new Error("确认点已自动接在它的任务和下游任务之间，不用手动连线");
  } else {
    throw new Error("系统环节之间不能直接连线：从「研究开始」连向任务，或从任务连向「研究结束」");
  }
  if ((draft.systemLinks ?? []).some((link) => link.source === source && link.target === target)) return draft;
  return { ...draft, systemLinks: [...(draft.systemLinks ?? []), { source, target }] };
}

export function connectWorkflowTasks(draft: WorkflowDraftInput, source: string, target: string): WorkflowDraftInput {
  if (source === target) throw new Error("任务不能依赖自身");
  const sourceTask = draft.tasks.find((task) => task.id === source);
  const targetTask = draft.tasks.find((task) => task.id === target);
  // 系统展示节点的 id 以冒号开头（合法任务 ID 不含冒号）：与它们相连的线单独登记，不进依赖。
  if (source.startsWith(":system:") || target.startsWith(":system:")) return connectSystemLine(draft, source, target);
  if (!sourceTask || !targetTask) throw new Error("依赖任务不存在");
  if (targetTask.dependsOn.includes(source)) return draft;
  const reachesTarget = (id: string, visited = new Set<string>()): boolean => {
    if (id === target) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    return draft.tasks.find((task) => task.id === id)?.dependsOn.some((dependency) => reachesTarget(dependency, visited)) ?? false;
  };
  if (reachesTarget(source)) throw new Error("这条连线会形成循环依赖");
  return {
    ...draft,
    tasks: draft.tasks.map((task) => {
      if (task.id !== target) return task;
      const updated = { ...task, dependsOn: [...task.dependsOn, source] };
      // 智能体判断的分流第一次连上上游时，默认把直接前置的产物都勾进「判断时要看」，之后由研究负责人取舍。
      if (isAgentRoute(updated) && updated.inputs === undefined) {
        updated.inputs = [...new Set(updated.dependsOn.flatMap((dependency) => draft.tasks.find((candidate) => candidate.id === dependency)?.outputs ?? []))];
      }
      return updated;
    }),
  };
}

/** 拖动已有连线端点改接：先移除旧线（任务依赖或系统环节的手动连线）再按新端点连线，换向（A→B 改为 B→A）不误报循环。 */
export function reconnectWorkflowTasks(
  draft: WorkflowDraftInput,
  oldEdge: { source: string; target: string },
  nextSource: string,
  nextTarget: string,
): WorkflowDraftInput {
  const oldLink = (draft.systemLinks ?? []).find((link) => link.source === oldEdge.source && link.target === oldEdge.target);
  const oldDependency = draft.tasks.some((task) => task.id === oldEdge.target && task.dependsOn.includes(oldEdge.source));
  if (!oldLink && !oldDependency) throw new Error("这条连线不再存在，请刷新后重试");
  if (oldEdge.source === nextSource && oldEdge.target === nextTarget) return draft;
  const withoutOld: WorkflowDraftInput = oldLink
    ? withoutSystemLinks(draft, (link) => link === oldLink)
    : {
      ...draft,
      tasks: draft.tasks.map((task) => task.id === oldEdge.target ? { ...task, dependsOn: task.dependsOn.filter((id) => id !== oldEdge.source) } : task),
    };
  return connectWorkflowTasks(withoutOld, nextSource, nextTarget);
}

// 报错与提醒要能和画布对上：卡片上显示的就是节点名（专家名或自起的名称），这里只用名字指代节点。
// 内部 ID 不进文案——画布上看不到它，写出来只会增加阅读负担。
function taskLabel(agents: WorkflowAgent[], task: WorkflowTask): string {
  if (task.kind === "route") return `「${task.brief.trim() || "条件分流"}」`;
  if (task.kind === "human") return `「${task.brief.trim() || "人工任务"}」`;
  if (task.kind === "experiment") return `「${task.brief.trim() || "实验节点"}」`;
  const name = agents.find((agent) => agent.id === task.role)?.name;
  return `「${name?.trim() || task.role || task.id}」`;
}

/** 任务的全部上游 id（依赖的传递闭包）。 */
export function upstreamTaskIds(draft: WorkflowDraftInput, taskId: string): Set<string> {
  const byId = new Map(draft.tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  const stack = [...(byId.get(taskId)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return seen;
}

/** 任务的全部上游产物（依赖的传递闭包）：输入与判断材料可来自任一上游，
 * 不再要求直接前置——连线只表达执行顺序，读谁的产物在节点上声明。 */
export function upstreamTaskOutputs(draft: WorkflowDraftInput, taskId: string): string[] {
  const byId = new Map(draft.tasks.map((task) => [task.id, task]));
  return [...new Set([...upstreamTaskIds(draft, taskId)].flatMap((id) => byId.get(id)?.outputs ?? []))];
}

/** 校验问题带定位：taskIds/edge 供画布红标与弹窗「定位」跳转，message 供横幅与弹窗展示。 */
export type WorkflowDraftIssue = {
  message: string;
  /** 问题所在任务；环检测这类覆盖多任务的问题列出环上全部任务。 */
  taskIds?: string[];
  /** 问题出在某条依赖线上时给出两端，画布据此把线标红。 */
  edge?: { source: string; target: string };
};

/** 注入画布节点/连线的红标数据：count 画角标，messages 悬浮展示原因。 */
export type WorkflowIssueBadge = { count: number; messages: string[] };

export function validateWorkflowDraft(draft: WorkflowDraftInput, agents: WorkflowAgent[]): WorkflowDraftIssue[] {
  const errors: WorkflowDraftIssue[] = [];
  // 定位信息跟着问题走：能落到任务/连线上的，画布才能标红、弹窗才能跳转。
  const push = (message: string, locate: { taskIds?: string[]; edge?: { source: string; target: string } } = {}) => errors.push({ message, ...locate });
  const labelOf = (task: WorkflowTask) => taskLabel(agents, task);
  if (!draft.tasks.length) push("画布上还没有任务：从左侧拖一个专家进来，或点「AI 排流程」用一句话生成。");
  if (draft.tasks.length > 40) push("任务太多了：一个工作流最多 40 个任务，先合并或删掉一些。");
  const ids = new Set(draft.tasks.map((task) => task.id));
  if (ids.size !== draft.tasks.length) push("有两个任务的内部编号重复：删掉其中一个，再加回来。");
  const knownAgents = new Set(agents.map((agent) => agent.id));
  // 产物路径 → 首个声明它的任务：路径冲突时把两个任务一起标出来。
  const outputs = new Map<string, string>();
  for (const task of draft.tasks) {
    // 旧草稿里可能还留着已下线的节点：画布上照常显示、可以删，这里只说明该怎么处理。
    if (RETIRED_NODE_KINDS.has(task.kind ?? "")) {
      push(`「${task.brief.trim() || task.id}」是已经下线的节点：把它删掉，需要的话换成专家任务。`, { taskIds: [task.id] });
      continue;
    }
    const label = labelOf(task);
    if (!task.id || task.id.length > 80 || !/^[A-Za-z0-9_-]+$/.test(task.id)) push(`任务的内部编号无效（当前：${task.id || "空"}）：只能用字母、数字、下划线和短横线，最多 80 个字符。`, { taskIds: [task.id] });
    const isRoute = task.kind === "route";
    if (isRoute) {
      // 分流节点的规则：不选专家、必须有前置；选项是全部直连下游任务，判断标准写清楚什么情况下选哪一个。
      if (task.role) push(`${label}是分流节点，只负责选下一步，不用选专家：删掉这个节点，重新拖一个「条件分流」。`, { taskIds: [task.id] });
      if (!task.brief.trim()) push(`${label}还没起名：在右侧「名称」里写一个，方便在画布上认出它。`, { taskIds: [task.id] });
      if (!task.dependsOn.length) push(`${label}还没有前置任务：先从上游连一条线进来。`, { taskIds: [task.id] });
      const route = task.route;
      if (!route) {
        push(`${label}的分流配置缺失：删掉这个节点，重新拖一个「条件分流」。`, { taskIds: [task.id] });
      } else if (isAgentRoute(task)) {
        if (route.source || route.verdictIs) push(`${label}由智能体判断，用不到结论来源：删掉这个节点，重新拖一个「条件分流」。`, { taskIds: [task.id] });
        if (!route.criteria?.trim()) push(`${label}还没写判断标准：在右侧「判断标准」里写清楚什么情况下选哪个下游任务。`, { taskIds: [task.id] });
        const options = draft.tasks.filter((candidate) => candidate.dependsOn.includes(task.id));
        if (options.length < 2 || options.length > MAX_ROUTE_BRANCHES) push(`${label}要有 2–${MAX_ROUTE_BRANCHES} 个直连下游任务作为选项：从它向下连线，每条线就是一个选项。`, { taskIds: [task.id] });
        if (route.defaultBranch && !options.some((candidate) => candidate.id === route.defaultBranch)) push(`${label}的「判断不了时怎么办」指向一个不存在或不直连的任务：在右侧重新选一次。`, { taskIds: [task.id] });
        if (task.outputs.length !== 1 || task.outputs[0] !== routeDecisionPath(task.id)) push(`${label}的判断记录被改动了：删掉这个节点，重新拖一个「条件分流」。`, { taskIds: [task.id] });
      } else {
        push(`${label}是旧的固定规则分流，已不支持：删掉这个节点，重新拖一个「条件分流」，写判断标准即可。`, { taskIds: [task.id] });
      }
    } else if (task.kind === "human") {
      // 人工任务的规则：用户亲自完成，提交即验收，不叠加确认或把关。
      if (task.role) push(`${label}是人工任务，由你亲自完成，不用选专家：删掉这个节点，重新拖一个「人工任务」。`, { taskIds: [task.id] });
      if (task.outputs.length !== 1) push(`${label}的「产出文件」只能填一个路径：你提交的内容会写进这个文件。`, { taskIds: [task.id] });
      if (task.requiresApproval) push(`${label}是人工任务，提交就算完成，不用再设「完成后确认」：这处设置要去掉（删掉节点重新拖一个即可）。`, { taskIds: [task.id] });
      if (task.gateDownstream || (task.maxRework ?? 0) > 0) push(`${label}是人工任务，不支持「结论把关」或「返工」：删掉这个节点，重新拖一个「人工任务」。`, { taskIds: [task.id] });
      if (task.route) push(`${label}是人工任务，用不到分流：删掉这个节点，重新拖一个「人工任务」。`, { taskIds: [task.id] });
    } else if (task.kind === "experiment") {
      // 实验节点的规则：无专家、声明运行产物；契约绑定与 G2/G3 授权沿用运行流程。
      if (task.role) push(`${label}是实验节点，由系统直接运行，不用选专家：删掉这个节点，重新拖一个「实验节点」。`, { taskIds: [task.id] });
      if (!task.outputs.length || task.outputs.length > 30) push(`${label}需要声明 1–30 个产物路径（每行一个）：跑完后系统逐个检查是否生成。`, { taskIds: [task.id] });
      if (task.requiresApproval) push(`${label}是实验节点，开跑前你已经确认过一次，跑完不再停：这处「完成后确认」要去掉（删掉节点重新拖一个即可）。`, { taskIds: [task.id] });
      if (task.gateDownstream || (task.maxRework ?? 0) > 0) push(`${label}是实验节点，不支持「结论把关」或「返工」：删掉这个节点，重新拖一个「实验节点」。`, { taskIds: [task.id] });
      if (task.route) push(`${label}是实验节点，用不到分流：删掉这个节点，重新拖一个「实验节点」。`, { taskIds: [task.id] });
    } else {
      if (!knownAgents.has(task.role)) push(`${label}选的专家已经不在了：在右侧「Agent」里换一位。`, { taskIds: [task.id] });
      if (!task.brief.trim()) push(`${label}还没写任务简报：在右侧「任务简报」里写清楚要它做什么。`, { taskIds: [task.id] });
      if (!task.outputs.length) push(`${label}还没写产物：在右侧「声明产物」里写上它会生成的文件路径。`, { taskIds: [task.id] });
      if (task.route) push(`${label}不是分流节点，用不到分流条件：这处设置要去掉（删掉节点重新拖一个即可）。`, { taskIds: [task.id] });
    }
    for (const output of task.outputs) {
      if (!output || output.startsWith("/") || output.includes("..") || output.includes("\\") || output.includes(":")) push(`${label}的产物路径无效（${output || "空"}）：要填研究目录里的相对路径，不能以 / 开头，也不能带 .. \\ :。`, { taskIds: [task.id] });
      const owner = outputs.get(output);
      if (owner !== undefined) push(`有两个任务要把结果写进同一个文件（${output}）：改掉其中一个路径。`, { taskIds: owner !== task.id ? [task.id, owner] : [task.id] });
      else outputs.set(output, task.id);
    }
    for (const dependency of task.dependsOn) if (!ids.has(dependency)) push(`${label}连着一个已经不存在的任务（${dependency}）：重新连一条线，或删掉这条线。`, { taskIds: [task.id] });
    // 传递冗余的依赖线只会在画布上画出平行的重复线：前置已经经由其他前置可达时，这条线多余。
    // 「任一前置完成即继续」靠直接连线提前放行，分流节点的出线是选项声明，都不参与化简。
    if (task.waitFor !== "any") {
      for (const dependency of task.dependsOn) {
        const source = draft.tasks.find((candidate) => candidate.id === dependency);
        if (!source || source.kind === "route") continue;
        if (task.dependsOn.some((other) => other !== dependency && upstreamTaskIds(draft, other).has(dependency))) {
          push(`${label}到「${taskLabel(agents, source)}」的连线是多余的：它已经经由其他前置在上游，删掉这条线。`, { taskIds: [task.id], edge: { source: dependency, target: task.id } });
        }
      }
    }
    const waitFor = task.waitFor;
    if (waitFor && waitFor !== "all" && waitFor !== "any") push(`${label}的汇合方式无效：在右侧「汇合方式」里重新选。`, { taskIds: [task.id] });
    if (waitFor === "any" && task.dependsOn.length < 2) push(`${label}选了「任一前置完成即继续」，但只连了一个前置：再连一个，或改回「等全部前置完成」。`, { taskIds: [task.id] });
    const ancestorOutputs = new Set(upstreamTaskOutputs(draft, task.id));
    const seenInputs = new Set<string>();
    for (const input of task.inputs ?? []) {
      if (!ancestorOutputs.has(input)) push(`${label}的输入 ${input} 不是上游任务的产物：把产出这个文件的任务连到它的上游，或取消勾选。`, { taskIds: [task.id] });
      if (seenInputs.has(input)) push(`${label}重复勾了同一个输入：${input}。`, { taskIds: [task.id] });
      seenInputs.add(input);
    }
    const maxRework = task.maxRework ?? 0;
    if (!Number.isInteger(maxRework) || maxRework < 0 || maxRework > MAX_REWORK) push(`${label}的返工上限要在 0–${MAX_REWORK} 之间：在右侧「结论有问题时自动返工」里重新选。`, { taskIds: [task.id] });
    if (maxRework > 0 && !task.gateDownstream) push(`${label}设了自动返工，但没开「结论把关」：返工由结论触发，先打开结论把关。`, { taskIds: [task.id] });
    if (task.gateDownstream && !task.dependsOn.length) push(`${label}开了「结论把关」，但前面没有任务可把关：先连一个前置任务进来，或关掉结论把关。`, { taskIds: [task.id] });
    if (isRoute && (task.requiresApproval || task.gateDownstream || (task.maxRework ?? 0) > 0)) {
      push(`${label}是分流节点，不支持「完成后确认 / 结论把关 / 返工」：删掉这个节点，重新拖一个「条件分流」。`, { taskIds: [task.id] });
    }
  }
  // 环检测要带定位：维护显式栈，撞见回头边时从栈里截出整圈任务。
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (id: string) => {
    if (visiting.has(id)) {
      const cycle = stack.slice(stack.indexOf(id));
      push("任务的连线绕成了圈：删掉多余的一条线，让流程只往一个方向走。", cycle.length ? { taskIds: cycle } : {});
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    stack.push(id);
    draft.tasks.find((task) => task.id === id)?.dependsOn.forEach(visit);
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };
  draft.tasks.forEach((task) => visit(task.id));
  // 阶段分组框只占画布空间，与后端约定同一套上限。
  if ((draft.frames?.length ?? 0) > 12) push("阶段分组最多 12 个：先合并或删掉一些。");
  for (const frame of draft.frames ?? []) {
    if (!frame.title.trim() || frame.title.length > 60) push(`阶段分组的名称要 1–60 个字符（当前：${frame.title || frame.id}）。`);
    if (!Number.isFinite(frame.width) || !Number.isFinite(frame.height) || frame.width < 160 || frame.height < 120 || frame.width > 6000 || frame.height > 6000) push(`阶段分组「${frame.title}」的尺寸超出了画布范围：拖动右下角把它调小。`);
  }
  // 画布草稿按自定义编排提交：专家与依赖由研究负责人自由组合，不做预设名册检查。
  // W1–W4 预设契约只约束聊天里 AI 自动路由登记的计划。
  // 同文案的问题只保留第一条：对象按引用去重会失效，改为按 message 去重。
  const unique: WorkflowDraftIssue[] = [];
  const seenMessages = new Set<string>();
  for (const issue of errors) {
    if (seenMessages.has(issue.message)) continue;
    seenMessages.add(issue.message);
    unique.push(issue);
  }
  return unique;
}

/** 提交前的软提醒：与主流程不相连的任务不算错误（多起点并行是合法用法），但批准研究范围后
 *  它们会作为独立起点直接开跑，研究负责人应当知情。返回空数组表示画布是一个整体。 */
export function workflowDraftWarnings(draft: WorkflowDraftInput, agents: WorkflowAgent[]): string[] {
  if (draft.tasks.length < 2) return [];
  const byId = new Map(draft.tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  const components: WorkflowTask[][] = [];
  for (const task of draft.tasks) {
    if (seen.has(task.id)) continue;
    const component: WorkflowTask[] = [];
    const queue = [task.id];
    seen.add(task.id);
    while (queue.length) {
      const current = byId.get(queue.pop() as string);
      if (!current) continue;
      component.push(current);
      // 无向遍历：前置与后继都算相连，孤岛按「整组与主流程断开」识别。
      const downstream = draft.tasks.filter((other) => other.dependsOn.includes(current.id)).map((other) => other.id);
      for (const id of [...current.dependsOn, ...downstream]) {
        if (!seen.has(id) && byId.has(id)) {
          seen.add(id);
          queue.push(id);
        }
      }
    }
    components.push(component);
  }
  if (components.length < 2) return [];
  // 最大的一块视为主流程（并列时取画布顺序靠前的），其余的逐块提醒。
  const main = components.reduce((best, component) => (component.length > best.length ? component : best));
  return components.filter((component) => component !== main).map((component) => {
    const names = component.map((task) => taskLabel(agents, task)).join("、");
    return component.length === 1
      ? `${names}与主流程没有连线：批准研究范围后会作为独立起点直接开跑。有意并行就继续，否则先把它连回主流程。`
      : `${names}连在一起但与主流程不相连：批准研究范围后会作为独立的一组直接开跑。有意并行就继续，否则先把它们连回主流程。`;
  });
}
