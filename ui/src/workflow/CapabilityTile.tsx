import { Activity, Blocks, BookOpen, BookMarked, Bot, Boxes, ChartColumn, CodeXml, Component, Compass, Container, Cpu, Database, FileText, FlaskConical, GitBranch, Globe, Hammer, Layers, LayoutGrid, Lightbulb, ListChecks, ListTree, MessageSquare, Package, PenLine, Play, Presentation, Puzzle, RotateCcw, Route, Scale, ScrollText, Search, Server, Settings2, Shapes, ShieldCheck, Sparkles, SquareStack, Table2, Users, Workflow } from "lucide-react";
import type { WorkflowLibrarySkill } from "./model";

/** 能力库的彩色图标磁贴：按名称关键词确定性映射图标与色系，
 * 与能力中心的彩色图标语言保持一致；未知名称按名字哈希轮换色系，不引入随机性。 */

type CapabilityTone = "blue" | "green" | "amber" | "teal" | "purple" | "red";

const TONE_CLASSES: Record<CapabilityTone, string> = {
  blue: "bg-accent-blue-subtle text-accent-blue",
  green: "bg-accent-green-subtle text-accent-green",
  amber: "bg-accent-amber-subtle text-accent-amber",
  teal: "bg-accent-teal-subtle text-accent-teal",
  purple: "bg-accent-purple-subtle text-accent-purple",
  red: "bg-accent-red-subtle text-accent-red",
};

const TONES: CapabilityTone[] = ["blue", "green", "amber", "teal", "purple", "red"];

const SIZE_CLASSES = { sm: "size-6 rounded-md", list: "size-9 rounded-lg", md: "size-10 rounded-lg" } as const;
const ICON_SIZES = { sm: 14, list: 18, md: 20 } as const;

type Icon = typeof Blocks;

// 内置技能：按 id 精确映射，16 个技能用 16 个互不相同的图标，语义贴合各自职责。
// 放在关键词规则之前——内置技能名带 orx- 前缀，光靠关键词会有多个撞成同一个图标。
const SKILL_ID_ICONS: Record<string, [Icon, CapabilityTone]> = {
  "orx-research-team": [Users, "teal"],
  "orx-experiment-tree": [FlaskConical, "green"],
  "orx-git": [GitBranch, "amber"],
  "orx-agent-delegation": [Workflow, "purple"],
  "orx-compute": [Cpu, "purple"],
  "orx-instances": [Server, "teal"],
  "orx-logs": [ScrollText, "red"],
  "orx-results": [Table2, "teal"],
  "orx-reports": [FileText, "amber"],
  "orx-figures": [ChartColumn, "amber"],
  "orx-paper": [BookOpen, "blue"],
  "orx-customize": [Settings2, "red"],
  "orx-skill-creator": [Hammer, "purple"],
  "orx-lit-review": [BookMarked, "blue"],
  "orx-feedback": [MessageSquare, "green"],
  "orx-create": [Sparkles, "amber"],
};

// 自定义/镜像技能：按文献/实验/数据等关键词对号入座。
// 动作词排前面——像 metabolomics-correct / -qc 这类"领域+动作"命名，要按动作区分图标。
const SKILL_RULES: Array<[RegExp, Icon, CapabilityTone]> = [
  [/correct|校正|校准/, Settings2, "amber"],
  [/design|设计/, PenLine, "purple"],
  [/ingest|import|导入|摄取/, Database, "teal"],
  [/interpret|解读|解释/, Lightbulb, "blue"],
  [/qc|qa|质控|质检|quality/, ShieldCheck, "green"],
  [/route|路由|编排/, Route, "purple"],
  [/stat|统计|statistics/, ChartColumn, "amber"],
  [/repro|复现|reproduc/, RotateCcw, "teal"],
  [/check|审查|校验/, ListChecks, "blue"],
  [/lab|实验室|legacy/, FlaskConical, "green"],
  [/lit|paper|review|survey|文献|综述/, BookOpen, "blue"],
  [/search|retriev|discover|检索|发现/, Search, "blue"],
  [/experiment|protocol|实验/, FlaskConical, "green"],
  [/result|table|dataset|结果|数据/, Table2, "teal"],
  [/report|报告/, FileText, "purple"],
  [/figure|chart|plot|图/, ChartColumn, "amber"],
  [/git|branch|repo/, GitBranch, "amber"],
  [/compute|instance|cpu|sandbox|uv|算力|实例/, Cpu, "purple"],
  [/log|history|日志/, ScrollText, "teal"],
  [/team|delegation|collab|协作|团队/, Users, "teal"],
  [/run|执行/, Play, "green"],
];

// 专家：按角色职责映射；规则顺序即优先级，更具体的职责放前面。
const AGENT_RULES: Array<[RegExp, Icon, CapabilityTone]> = [
  [/审计|盘点|audit/, Scale, "purple"],
  [/代码|code/, CodeXml, "blue"],
  [/写作|引用|citation|编辑|润色/, PenLine, "purple"],
  [/实验/, FlaskConical, "green"],
  [/诊断|失败|diagnos/, Activity, "teal"],
  [/执行|operator|run/, Play, "green"],
  [/审稿|独立|independent|验证|gate/, ShieldCheck, "teal"],
  [/图表|figure|图/, ChartColumn, "amber"],
  [/检索|search|策略/, Search, "blue"],
  [/可行性|需求|intent|顾问|advisor|识别|router/, Compass, "blue"],
  [/方法|method/, ListChecks, "teal"],
  [/大纲|outline/, ListTree, "blue"],
  [/文献|literature|论文|paper/, BookOpen, "blue"],
];

// 工作流：按流程用途映射图标与色系，让不同流程一眼可辨；规则顺序即优先级，更具体的用途放前面。
const WORKFLOW_RULES: Array<[RegExp, Icon, CapabilityTone]> = [
  [/排版|格式|format|layout/, FileText, "amber"],
  [/汇报|讲解|演示|复现|presentation|slide|report/, Presentation, "purple"],
  [/代谢|靶向|定量|实验|assay|experiment|protocol/, FlaskConical, "green"],
  [/数据|统计|分析|data|stat|analytics|table|表格/, ChartColumn, "teal"],
  [/文献|综述|论文|paper|literature|review|survey/, BookOpen, "blue"],
  [/检索|搜索|search|discover/, Search, "blue"],
  [/代码|仓库|code|repo|git/, CodeXml, "amber"],
  [/算力|实例|instance|cpu|sandbox/, Cpu, "purple"],
  [/执行|运行|automation|schedule|定时|自动/, Play, "green"],
];

/** 未命中任何关键词的技能按名字哈希分到这些中性图标，避免所有自定义技能都撞成同一个方块。 */
const FALLBACK_SKILL_ICONS: Icon[] = [Blocks, Boxes, Layers, Package, Component, Puzzle, Shapes, LayoutGrid, Container, SquareStack];

/** djb2：按字符位置累积，比简单求和分散得好（delta/epsilon 这类字符和相同的名字不会撞）。 */
function hashSeed(seed: string): number {
  let hash = 5381;
  for (let index = 0; index < seed.length; index += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function toneFor(seed: string): CapabilityTone {
  // 加盐让色系与图标用哈希的不同片段，避免两者取值相关导致颜色扎堆。
  return TONES[hashSeed(`${seed}:tone`) % TONES.length];
}

function iconFor(kind: "skill" | "agent" | "mcp" | "workflow", text: string, hint: string | undefined): { icon: Icon; tone: CapabilityTone } {
  if (kind === "skill" && SKILL_ID_ICONS[text]) {
    const [icon, tone] = SKILL_ID_ICONS[text];
    return { icon, tone };
  }
  if (kind === "workflow") {
    for (const [pattern, icon, tone] of WORKFLOW_RULES) {
      if (pattern.test(text)) return { icon, tone };
    }
    // 未命名/无关键词的工作流按 名称+来源 轮换色系，避免同名的项目/全局工作流撞色。
    return { icon: Workflow, tone: toneFor(`${text}:${hint ?? ""}`) };
  }
  if (kind === "mcp") return hint === "http" ? { icon: Globe, tone: "teal" } : { icon: Server, tone: "teal" };
  const rules = kind === "agent" ? AGENT_RULES : SKILL_RULES;
  for (const [pattern, icon, tone] of rules) {
    if (pattern.test(text)) return { icon, tone };
  }
  if (kind === "agent") return { icon: Bot, tone: toneFor(text) };
  return { icon: FALLBACK_SKILL_ICONS[hashSeed(text) % FALLBACK_SKILL_ICONS.length], tone: toneFor(text) };
}

/** 技能图标供斜杠菜单、消息技能标签等无磁贴场景复用，与技能卡片保持同一套图标语言。
 * 斜杠语法会带 @u/@p 来源后缀，先剥掉再匹配内置技能 id。 */
export function skillIconFor(name: string): Icon {
  const base = name.toLowerCase().split("@")[0];
  return iconFor("skill", base, undefined).icon;
}

export function CapabilityTile({ kind, name, size = "sm", hint }: { kind: "skill" | "agent" | "mcp" | "workflow"; name: string; size?: keyof typeof SIZE_CLASSES; hint?: string }) {
  const { icon: Icon, tone } = iconFor(kind, name.toLowerCase(), hint);
  return <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]} ${TONE_CLASSES[tone]}`}>
    <Icon size={ICON_SIZES[size]} strokeWidth={1.75} />
  </span>;
}

/** 技能卡片的说明行：有描述用描述，没有则回退到来源说明（与侧栏行一致）。 */
export function skillCardSummary(skill: Pick<WorkflowLibrarySkill, "source" | "origin" | "description">): string {
  return skill.description || (skill.source === "builtin" ? "内置技能模块" : skill.origin ? `来自 ${skill.origin} 的镜像技能` : "本地上传的技能包");
}
