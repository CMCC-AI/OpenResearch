import { Activity, Blocks, BookOpen, BookMarked, Bot, Boxes, ChartColumn, CodeXml, Component, Compass, Container, Cpu, Database, FileText, FlaskConical, GitBranch, Globe, Hammer, Layers, LayoutGrid, Lightbulb, ListChecks, ListTree, MessageSquare, Package, PenLine, Play, Presentation, Puzzle, RotateCcw, Route, Scale, ScrollText, Search, Server, Settings2, Shapes, ShieldCheck, Sparkles, SquareStack, Table2, Users, Workflow } from "lucide-react";
import { SchemeCBadgeBackground, schemeCBadgeVariant } from "./schemeCBadgeBackground";

/** 能力库图标：按名称语义确定性映射 lucide 图标。
 * 技能磁贴背景与科研工作流徽标互换后，采用原工作流的方案 C 浅蓝叠片背景（120 种叠片造型），
 * 上面放白色技能语义图标；Agents / MCP 磁贴沿用品牌蓝样式。 */
type Icon = typeof Blocks;

const SIZE_CLASSES = { sm: "size-6 rounded-md", list: "size-9 rounded-lg", md: "size-10 rounded-lg" } as const;
const ICON_SIZES = { sm: 14, list: 18, md: 20 } as const;
const TILE_CLASS = "bg-skill-blue-subtle text-skill-blue";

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

const SKILL_RULES: Array<[RegExp, Icon]> = [
  [/correct|\u6821\u6b63|\u6821\u51c6/, Settings2],
  [/design|\u8bbe\u8ba1/, PenLine],
  [/ingest|import|\u5bfc\u5165|\u6444\u53d6/, Database],
  [/interpret|\u89e3\u8bfb|\u89e3\u91ca/, Lightbulb],
  [/qc|qa|\u8d28\u63a7|\u8d28\u68c0|quality/, ShieldCheck],
  [/route|\u8def\u7531|\u7f16\u6392/, Route],
  [/stat|\u7edf\u8ba1|statistics/, ChartColumn],
  [/repro|\u590d\u73b0|reproduc/, RotateCcw],
  [/check|\u5ba1\u67e5|\u6821\u9a8c/, ListChecks],
  [/lab|\u5b9e\u9a8c\u5ba4|legacy/, FlaskConical],
  [/lit|paper|review|survey|\u6587\u732e|\u7efc\u8ff0/, BookOpen],
  [/search|retriev|discover|\u68c0\u7d22|\u53d1\u73b0/, Search],
  [/experiment|protocol|\u5b9e\u9a8c/, FlaskConical],
  [/result|table|dataset|\u7ed3\u679c|\u6570\u636e/, Table2],
  [/report|\u62a5\u544a/, FileText],
  [/figure|chart|plot|\u56fe/, ChartColumn],
  [/git|branch|repo/, GitBranch],
  [/compute|instance|cpu|sandbox|uv|\u7b97\u529b|\u5b9e\u4f8b/, Cpu],
  [/log|history|\u65e5\u5fd7/, ScrollText],
  [/team|delegation|collab|\u534f\u4f5c|\u56e2\u961f/, Users],
  [/run|\u6267\u884c/, Play],
];

const AGENT_RULES: Array<[RegExp, Icon]> = [
  [/\u5ba1\u8ba1|\u76d8\u70b9|audit/, Scale],
  [/\u4ee3\u7801|code/, CodeXml],
  [/\u5199\u4f5c|\u5f15\u7528|citation|\u7f16\u8f91|\u6da6\u8272/, PenLine],
  [/\u5b9e\u9a8c/, FlaskConical],
  [/\u8bca\u65ad|\u5931\u8d25|diagnos/, Activity],
  [/\u6267\u884c|operator|run/, Play],
  [/\u5ba1\u7a3f|\u72ec\u7acb|independent|\u9a8c\u8bc1|gate/, ShieldCheck],
  [/\u56fe\u8868|figure|\u56fe/, ChartColumn],
  [/\u68c0\u7d22|search|\u7b56\u7565/, Search],
  [/\u53ef\u884c\u6027|\u9700\u6c42|intent|\u987e\u95ee|advisor|\u8bc6\u522b|router/, Compass],
  [/\u65b9\u6cd5|method/, ListChecks],
  [/\u5927\u7eb2|outline/, ListTree],
  [/\u6587\u732e|literature|\u8bba\u6587|paper/, BookOpen],
];

const WORKFLOW_RULES: Array<[RegExp, Icon]> = [
  [/\u6392\u7248|\u683c\u5f0f|format|layout/, FileText],
  [/\u7ec4\u4f1a|\u8bb2\u7a3f|\u8bb2\u89e3|\u6c47\u62a5|\u6f14\u793a|\u590d\u73b0|presentation|slide|report/, Presentation],
  [/\u4ee3\u8c22|\u9776\u5411|\u5b9a\u91cf|\u5b9e\u9a8c|assay|experiment|protocol/, FlaskConical],
  [/\u6570\u636e|\u7edf\u8ba1|\u5206\u6790|data|stat|analytics|table|\u8868\u683c/, ChartColumn],
  [/\u628a\u5173|\u5ba1\u7a3f|\u8bc4\u5ba1|\u6821\u9a8c|gate/, ShieldCheck],
  [/\u6587\u732e|\u7efc\u8ff0|\u8bba\u6587|paper|literature|review|survey/, BookOpen],
  [/\u68c0\u7d22|\u641c\u7d22|search|discover/, Search],
  [/\u4ee3\u7801|\u4ed3\u5e93|code|repo|git/, CodeXml],
  [/\u7b97\u529b|\u5b9e\u4f8b|instance|cpu|sandbox/, Cpu],
  [/\u6267\u884c|\u8fd0\u884c|automation|schedule|\u5b9a\u65f6|\u81ea\u52a8/, Play],
];

const FALLBACK_SKILL_ICONS: Icon[] = [Blocks, Boxes, Layers, Package, Component, Puzzle, Shapes, LayoutGrid, Container, SquareStack];

function hashSeed(seed: string): number {
  let hash = 5381;
  for (let index = 0; index < seed.length; index += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function mixHashSmall(value: number): number {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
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

export function skillIconFor(name: string): Icon {
  const base = name.toLowerCase().split("@")[0];
  return iconFor("skill", base, undefined);
}

export function CapabilityTile({ kind, name, size = "sm", hint }: { kind: "skill" | "agent" | "mcp" | "workflow"; name: string; size?: keyof typeof SIZE_CLASSES; hint?: string }) {
  const base = name.toLowerCase().split("@")[0];
  const Icon = iconFor(kind, base, hint);
  if (kind === "skill") {
    const variant = schemeCBadgeVariant(base);
    const idPrefix = `sk-sc-${mixHashSmall(hashSeed(base)).toString(36)}`;
    // 前景叠片与图标整体放大 1.2 倍（围绕叠片中心 (24,21)），避免白图标超出蓝色前景范围。
    const glyph = { x: 16.5, y: 13.5, width: 15, height: 15 };
    return <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]}`}>
      <svg viewBox="0 0 44 44" className="size-full" aria-hidden="true">
        <SchemeCBadgeBackground variant={variant} idPrefix={idPrefix} frontScale={1.2}>
          <Icon {...glyph} viewBox="0 0 24 24" stroke="#FFFFFF" strokeWidth={2.2} fill="none" aria-hidden="true" />
        </SchemeCBadgeBackground>
      </svg>
    </span>;
  }
  return <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]} ${TILE_CLASS}`}>
    <Icon size={ICON_SIZES[size]} strokeWidth={1.75} />
  </span>;
}


