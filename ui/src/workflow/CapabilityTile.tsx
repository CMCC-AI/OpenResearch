import { Activity, Blocks, BookOpen, BookMarked, Bot, Boxes, ChartColumn, CodeXml, Component, Compass, Container, Cpu, Database, FileText, FlaskConical, GitBranch, Globe, Hammer, Layers, LayoutGrid, Lightbulb, ListChecks, ListTree, MessageSquare, Package, PenLine, Play, Presentation, Puzzle, RotateCcw, Route, Scale, ScrollText, Search, Server, Settings2, Shapes, ShieldCheck, Sparkles, SquareStack, Table2, Users, Workflow } from "lucide-react";
import skillTileBg0 from "../assets/workbench/skill-tile-0.png";
import skillTileBg1 from "../assets/workbench/skill-tile-1.png";
import skillTileBg2 from "../assets/workbench/skill-tile-2.png";
import skillTileBg3 from "../assets/workbench/skill-tile-3.png";
import skillTileBg4 from "../assets/workbench/skill-tile-4.png";

/** 能力库图标：按名称语义确定性映射 lucide 图标。
 * 技能磁贴背景直接用 Figma「我的工作流V1.0」草稿一的 5 套玻璃叠层彩色底块（抠除原白图标后的干净底图），
 * 上面放白色语义图标；同名技能哈希选底图，同名同底；Agents / MCP 磁贴沿用品牌蓝样式。 */

type Icon = typeof Blocks;

const SIZE_CLASSES = { sm: "size-6 rounded-md", list: "size-9 rounded-lg", md: "size-10 rounded-lg" } as const;
const ICON_SIZES = { sm: 14, list: 18, md: 20 } as const;
const TILE_CLASS = "bg-skill-blue-subtle text-skill-blue";

/** 技能磁贴背景图（88×88 PNG，透明圆角已烘焙在 alpha 中）：青蓝、紫罗兰、靛蓝、深靛蓝、青绿。 */
export const SKILL_TILE_BACKGROUNDS: string[] = [
  skillTileBg0,
  skillTileBg1,
  skillTileBg2,
  skillTileBg3,
  skillTileBg4,
];

// 内置技能：按 id 精确映射，16 个技能用 16 个互不相同的图标，语义贴合各自职责。
// 放在关键词规则之前——内置技能名带 orx- 前缀，光靠关键词会有多个撞成同一个图标。
const SKILL_ID_ICONS: Record<string, Icon> = {
  "orx-research-team": Users,
  "orx-experiment-tree": FlaskConical,
  "orx-git": GitBranch,
  "orx-agent-delegation": Workflow,
  "orx-compute": Cpu,
  "orx-instances": Server,
  "orx-logs": ScrollText,
  "orx-results": Table2,
  "orx-reports": FileText,
  "orx-figures": ChartColumn,
  "orx-paper": BookOpen,
  "orx-customize": Settings2,
  "orx-skill-creator": Hammer,
  "orx-lit-review": BookMarked,
  "orx-feedback": MessageSquare,
  "orx-create": Sparkles,
};

// 自定义/镜像技能：按文献/实验/数据等关键词对号入座。
// 动作词排前面——像 metabolomics-correct / -qc 这类"领域+动作"命名，要按动作区分图标。
const SKILL_RULES: Array<[RegExp, Icon]> = [
  [/correct|校正|校准/, Settings2],
  [/design|设计/, PenLine],
  [/ingest|import|导入|摄取/, Database],
  [/interpret|解读|解释/, Lightbulb],
  [/qc|qa|质控|质检|quality/, ShieldCheck],
  [/route|路由|编排/, Route],
  [/stat|统计|statistics/, ChartColumn],
  [/repro|复现|reproduc/, RotateCcw],
  [/check|审查|校验/, ListChecks],
  [/lab|实验室|legacy/, FlaskConical],
  [/lit|paper|review|survey|文献|综述/, BookOpen],
  [/search|retriev|discover|检索|发现/, Search],
  [/experiment|protocol|实验/, FlaskConical],
  [/result|table|dataset|结果|数据/, Table2],
  [/report|报告/, FileText],
  [/figure|chart|plot|图/, ChartColumn],
  [/git|branch|repo/, GitBranch],
  [/compute|instance|cpu|sandbox|uv|算力|实例/, Cpu],
  [/log|history|日志/, ScrollText],
  [/team|delegation|collab|协作|团队/, Users],
  [/run|执行/, Play],
];

// 专家：按角色职责映射；规则顺序即优先级，更具体的职责放前面。
const AGENT_RULES: Array<[RegExp, Icon]> = [
  [/审计|盘点|audit/, Scale],
  [/代码|code/, CodeXml],
  [/写作|引用|citation|编辑|润色/, PenLine],
  [/实验/, FlaskConical],
  [/诊断|失败|diagnos/, Activity],
  [/执行|operator|run/, Play],
  [/审稿|独立|independent|验证|gate/, ShieldCheck],
  [/图表|figure|图/, ChartColumn],
  [/检索|search|策略/, Search],
  [/可行性|需求|intent|顾问|advisor|识别|router/, Compass],
  [/方法|method/, ListChecks],
  [/大纲|outline/, ListTree],
  [/文献|literature|论文|paper/, BookOpen],
];

// 工作流：按流程用途映射图标，让不同流程一眼可辨；规则顺序即优先级，更具体的用途放前面。
// 名称来自 draft.name（中文为主），关键词需覆盖真实的研究流程命名。
const WORKFLOW_RULES: Array<[RegExp, Icon]> = [
  [/排版|格式|format|layout/, FileText],
  [/组会|讲稿|讲解|汇报|演示|复现|presentation|slide|report/, Presentation],
  [/代谢|靶向|定量|实验|assay|experiment|protocol/, FlaskConical],
  [/数据|统计|分析|data|stat|analytics|table|表格/, ChartColumn],
  [/把关|审稿|评审|校验|gate/, ShieldCheck],
  [/文献|综述|论文|paper|literature|review|survey/, BookOpen],
  [/检索|搜索|search|discover/, Search],
  [/代码|仓库|code|repo|git/, CodeXml],
  [/算力|实例|instance|cpu|sandbox/, Cpu],
  [/执行|运行|automation|schedule|定时|自动/, Play],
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

function iconFor(kind: "skill" | "agent" | "mcp" | "workflow", text: string, hint: string | undefined): Icon {
  if (kind === "skill" && SKILL_ID_ICONS[text]) return SKILL_ID_ICONS[text];
  if (kind === "workflow") {
    for (const [pattern, icon] of WORKFLOW_RULES) {
      if (pattern.test(text)) return icon;
    }
    return Workflow;
  }
  if (kind === "mcp") return hint === "http" ? Globe : Server;
  const rules = kind === "agent" ? AGENT_RULES : SKILL_RULES;
  for (const [pattern, icon] of rules) {
    if (pattern.test(text)) return icon;
  }
  if (kind === "agent") return Bot;
  return FALLBACK_SKILL_ICONS[hashSeed(text) % FALLBACK_SKILL_ICONS.length];
}

/** 技能图标供斜杠菜单、消息技能标签等无磁贴场景复用，与技能卡片保持同一套图标语言。
 * 斜杠语法会带 @u/@p 来源后缀，先剥掉再匹配内置技能 id。 */
export function skillIconFor(name: string): Icon {
  const base = name.toLowerCase().split("@")[0];
  return iconFor("skill", base, undefined);
}

/** murmur3 雪崩混排，避免内置技能等连续命名的余数扎堆到同一两个颜色。 */
function mixHash(value: number): number {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function skillTilePaletteIndex(name: string): number {
  const base = name.toLowerCase().split("@")[0];
  return mixHash(hashSeed(base)) % SKILL_TILE_BACKGROUNDS.length;
}

export function CapabilityTile({ kind, name, size = "sm", hint }: { kind: "skill" | "agent" | "mcp" | "workflow"; name: string; size?: keyof typeof SIZE_CLASSES; hint?: string }) {
  const base = name.toLowerCase().split("@")[0];
  const Icon = iconFor(kind, base, hint);
  if (kind === "skill") {
    const bg = SKILL_TILE_BACKGROUNDS[skillTilePaletteIndex(name)];
    return <span aria-hidden="true" style={{ backgroundImage: `url("${bg}")`, backgroundSize: "cover", backgroundPosition: "center" }} className={`inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]}`}>
      <Icon size={ICON_SIZES[size]} stroke="#FFFFFF" strokeWidth={2} />
    </span>;
  }
  return <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]} ${TILE_CLASS}`}>
    <Icon size={ICON_SIZES[size]} strokeWidth={1.75} />
  </span>;
}

