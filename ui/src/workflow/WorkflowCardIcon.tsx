import {
  Activity, AlarmClock, Archive, ArrowLeftRight, ArrowUpDown, Atom, BadgeCheck, Beaker, BellRing, Binary,
  Binoculars, Blocks, BookCopy, BookMarked, BookOpen, BookOpenCheck, BookmarkCheck, Bot, Braces, Brain,
  BrainCircuit, Bug, CalendarClock, ChartArea, ChartColumn, ChartColumnBig, ChartLine, ChartPie, ChartScatter, CheckCheck,
  ClipboardCheck, ClipboardList, Clock, Cloud, Code, CodeXml, Compass, Component, Container, Cpu,
  Crown, Database, DatabaseBackup, Dna, Download, Eye, FileCode2, FileSpreadsheet, FileText, Files,
  Fish, Flag, FlaskConical, FlaskRound, Flower2, FolderKanban, Gem, GitBranch, GitCommitHorizontal, GitFork,
  GitMerge, GitPullRequest, Globe, HardDrive, HeartPulse, Hexagon, History, Icon, KanbanSquare, KeyRound,
  Layers, Leaf, Library, LibraryBig, Lightbulb, Link2, ListChecks, ListFilter, ListTodo, ListTree,
  LocateFixed, Lock, Magnet, Map, Megaphone, Merge, MessageSquareText, MessagesSquare, Microscope, Monitor,
  Network, NotebookPen, NotebookText, Package, PackageCheck, PenLine, PenTool, PencilRuler, Pill, Pipette,
  Presentation, Projector, Puzzle, Radar, RefreshCw, Repeat, Repeat1, Rocket, RotateCcw, Route,
  Save, Scale, ScanEye, ScanSearch, ScreenShare, ScrollText, Search, SearchCheck, Send, Server,
  Shapes, Share2, Shield, ShieldCheck, Shuffle, Sigma, Sparkles, Speech, Spline, Split,
  Sprout, SquareTerminal, Stethoscope, Syringe, Table2, Target, Telescope, Terminal, TestTube, TestTubeDiagonal,
  TestTubes, Timer, TrendingUp, Trophy, TvMinimalPlay, Upload, Video, WandSparkles, Webhook, Workflow,
  Zap,
} from "lucide-react";
import skillTileBg0 from "../assets/workbench/skill-tile-0.png";
import skillTileBg1 from "../assets/workbench/skill-tile-1.png";
import skillTileBg2 from "../assets/workbench/skill-tile-2.png";
import skillTileBg3 from "../assets/workbench/skill-tile-3.png";
import skillTileBg4 from "../assets/workbench/skill-tile-4.png";

/** 科研工作流卡片徽标：5 套 V1.0 玻璃叠层底图 + 150 种经去重的白色 lucide 图标（15 个语义大类各 10 个）。
 * 先按名称匹配大类，再在所属大类的 10 个图标里按 seed（草稿 id）确定性抽取——同名草稿也会错开图标，
 * 未命中大类的从全部 150 个图标里抽；底图与图标用不同盐值哈希独立搭配。 */

type Icon = typeof Workflow;

const WORKFLOW_ICON_GROUPS: Array<{ pattern: RegExp; icons: Icon[] }> = [
  { pattern: /基因|蛋白|细胞|组学|生物|临床|医学|病理|免疫/, icons: [
    Dna, HeartPulse, Stethoscope, Syringe, Pill, Leaf, Sprout, Bug, Fish, Flower2,
  ] },
  { pattern: /代谢|质谱|光谱|化学|定量|反应|实验|合成/, icons: [
    FlaskConical, FlaskRound, TestTube, TestTubeDiagonal, TestTubes, Pipette, Microscope, Beaker, Atom, Magnet,
  ] },
  { pattern: /综述|文献|论文阅读|精读|阅读|引用/, icons: [
    BookOpen, BookMarked, BookCopy, Library, LibraryBig, BookOpenCheck, ScrollText, BookmarkCheck, NotebookText, NotebookPen,
  ] },
  { pattern: /组会|汇报|演示|讲解|讲稿|幻灯|ppt/, icons: [
    Presentation, Monitor, Projector, ScreenShare, TvMinimalPlay, Megaphone, MessagesSquare, MessageSquareText, Speech, Video,
  ] },
  { pattern: /排版|格式|文件|文档|表格|归档|整理|手册/, icons: [
    FileText, FileSpreadsheet, FileCode2, Files, ClipboardList, ListChecks, Table2, PenLine, PenTool, PencilRuler,
  ] },
  { pattern: /代码|编程|仓库|git|开发|脚本/, icons: [
    CodeXml, Code, SquareTerminal, Terminal, Braces, Binary, GitBranch, GitFork, GitMerge, GitCommitHorizontal,
  ] },
  { pattern: /人工智能|大模型|机器学习|深度学习|智能体|神经网络|llm|\bai\b/, icons: [
    BrainCircuit, Brain, Sparkles, Bot, WandSparkles, Lightbulb, Puzzle, Component, Shapes, Hexagon,
  ] },
  { pattern: /算力|计算|集群|服务器|数据库|模型部署|高性能|超算/, icons: [
    Cpu, Server, Database, HardDrive, Cloud, Container, Network, Workflow, Layers, Blocks,
  ] },
  { pattern: /审稿|评审|质控|质量|审计|校验|把关|合规/, icons: [
    ShieldCheck, BadgeCheck, CheckCheck, Scale, ListTodo, Target, Eye, ScanEye, ListTree, ClipboardCheck,
  ] },
  { pattern: /分流|分支|编排|流程|调度|自动化/, icons: [
    Route, Split, Merge, Shuffle, Repeat, Repeat1, ArrowLeftRight, ArrowUpDown, GitPullRequest, Webhook,
  ] },
  { pattern: /搜索|检索|调研|探索|发现|路线|选题|地理|生态/, icons: [
    Search, SearchCheck, ScanSearch, Compass, Map, Globe, Telescope, Binoculars, Radar, LocateFixed,
  ] },
  { pattern: /计划|任务|项目|进度|日程|排期/, icons: [
    FolderKanban, KanbanSquare, CalendarClock, Clock, Timer, History, BellRing, Flag, AlarmClock, ListFilter,
  ] },
  { pattern: /复现|reproduc|快照|备份|版本|环境/, icons: [
    RotateCcw, RefreshCw, Package, PackageCheck, Archive, Lock, KeyRound, Shield, Save, DatabaseBackup,
  ] },
  { pattern: /成果|报告|交付|指标|绩效|增长|输出/, icons: [
    Trophy, Crown, Gem, Rocket, Zap, Send, Download, Upload, Link2, Share2,
  ] },
  { pattern: /数据|统计|分析|绘图|图表|可视化/, icons: [
    ChartColumn, ChartPie, ChartLine, ChartArea, TrendingUp, Activity, Spline, ChartScatter, ChartColumnBig, Sigma,
  ] },
];

export const WORKFLOW_ICON_POOL: Icon[] = [
  ...new Set(WORKFLOW_ICON_GROUPS.flatMap((group) => group.icons)),
];

export const WORKFLOW_GLASS_BACKGROUNDS: string[] = [
  skillTileBg0,
  skillTileBg1,
  skillTileBg2,
  skillTileBg3,
  skillTileBg4,
];

function hashSeed(seed: string): number {
  let hash = 5381;
  for (let index = 0; index < seed.length; index += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function mixHash(value: number): number {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function workflowGlassBackgroundIndex(seed: string): number {
  return mixHash(hashSeed(seed) ^ 0x5bd1e995) % WORKFLOW_GLASS_BACKGROUNDS.length;
}

export function workflowIconFor(name: string, seed: string = name): Icon {
  const lowerName = name.toLowerCase();
  const group = WORKFLOW_ICON_GROUPS.find((entry) => entry.pattern.test(lowerName));
  const pool = group ? group.icons : WORKFLOW_ICON_POOL;
  const index = mixHash(hashSeed(seed) ^ 0x9e3779b9) % pool.length;
  return pool[index];
}

export function WorkflowCardIcon({ name, seed }: { name: string; seed?: string }) {
  const key = seed ?? name;
  const bg = WORKFLOW_GLASS_BACKGROUNDS[workflowGlassBackgroundIndex(key)];
  const Glyph = workflowIconFor(name, key);
  return <span aria-hidden="true" style={{ backgroundImage: `url("${bg}")`, backgroundSize: "cover", backgroundPosition: "center" }} className="inline-flex size-9 shrink-0 items-center justify-center">
    <Glyph size={20} stroke="#FFFFFF" strokeWidth={2.1} aria-hidden="true" />
  </span>;
}
