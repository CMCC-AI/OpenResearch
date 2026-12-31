import {
  Activity, AlarmClock, Archive, ArrowLeftRight, ArrowUpDown, Atom, BadgeCheck, Beaker, BellRing, Binary,
  Binoculars, Blocks, BookCopy, BookMarked, BookOpen, BookOpenCheck, BookmarkCheck, Bot, Braces, Brain,
  BrainCircuit, Bug, CalendarClock, ChartArea, ChartColumn, ChartColumnBig, ChartLine, ChartPie, ChartScatter, CheckCheck,
  ClipboardCheck, ClipboardList, Clock, Cloud, Code, CodeXml, Compass, Component, Container, Cpu,
  Crown, Database, DatabaseBackup, Dna, Download, Eye, FileCode2, FileSpreadsheet, FileText, Files,
  Fish, Flag, FlaskConical, FlaskRound, Flower2, FolderKanban, Gem, GitBranch, GitCommitHorizontal, GitFork,
  GitMerge, GitPullRequest, Globe, HardDrive, HeartPulse, Hexagon, History, KanbanSquare, KeyRound,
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
  { pattern: /\u57fa\u56e0|\u86cb\u767d|\u7ec6\u80de|\u7ec4\u5b66|\u751f\u7269|\u4e34\u5e8a|\u533b\u5b66|\u75c5\u7406|\u514d\u75ab|gene|protein|cell|omic|bio|clinical|medic|patholog|immun/, icons: [ // i18n-legacy-cjk
    Dna, HeartPulse, Stethoscope, Syringe, Pill, Leaf, Sprout, Bug, Fish, Flower2,
  ] },
  { pattern: /\u4ee3\u8c22|\u8d28\u8c31|\u5149\u8c31|\u5316\u5b66|\u5b9a\u91cf|\u53cd\u5e94|\u5b9e\u9a8c|\u5408\u6210|metabol|mass spec|lc-ms|spectra|chem|quant|reaction|assay|synth/, icons: [ // i18n-legacy-cjk
    FlaskConical, FlaskRound, TestTube, TestTubeDiagonal, TestTubes, Pipette, Microscope, Beaker, Atom, Magnet,
  ] },
  { pattern: /\u7efc\u8ff0|\u6587\u732e|\u8bba\u6587\u9605\u8bfb|\u7cbe\u8bfb|\u9605\u8bfb|\u5f15\u7528|review|literature|paper|reading|cit/, icons: [ // i18n-legacy-cjk
    BookOpen, BookMarked, BookCopy, Library, LibraryBig, BookOpenCheck, ScrollText, BookmarkCheck, NotebookText, NotebookPen,
  ] },
  { pattern: /\u7ec4\u4f1a|\u6c47\u62a5|\u6f14\u793a|\u8bb2\u89e3|\u8bb2\u7a3f|\u5e7b\u706f|ppt|meeting|present|slide|deck|talk|briefing/, icons: [ // i18n-legacy-cjk
    Presentation, Monitor, Projector, ScreenShare, TvMinimalPlay, Megaphone, MessagesSquare, MessageSquareText, Speech, Video,
  ] },
  { pattern: /\u6392\u7248|\u683c\u5f0f|\u6587\u4ef6|\u6587\u6863|\u8868\u683c|\u5f52\u6863|\u6574\u7406|\u624b\u518c|format|doc|file|table|archive|manual|handbook/, icons: [ // i18n-legacy-cjk
    FileText, FileSpreadsheet, FileCode2, Files, ClipboardList, ListChecks, Table2, PenLine, PenTool, PencilRuler,
  ] },
  { pattern: /\u4ee3\u7801|\u7f16\u7a0b|\u4ed3\u5e93|git|\u5f00\u53d1|\u811a\u672c|code|program|repo|dev|script/, icons: [ // i18n-legacy-cjk
    CodeXml, Code, SquareTerminal, Terminal, Braces, Binary, GitBranch, GitFork, GitMerge, GitCommitHorizontal,
  ] },
  { pattern: /\u4eba\u5de5\u667a\u80fd|\u5927\u6a21\u578b|\u673a\u5668\u5b66\u4e60|\u6df1\u5ea6\u5b66\u4e60|\u667a\u80fd\u4f53|\u795e\u7ecf\u7f51\u7edc|llm|\bai\b|machine learning|deep learning|agent|neural/, icons: [ // i18n-legacy-cjk
    BrainCircuit, Brain, Sparkles, Bot, WandSparkles, Lightbulb, Puzzle, Component, Shapes, Hexagon,
  ] },
  { pattern: /\u7b97\u529b|\u8ba1\u7b97|\u96c6\u7fa4|\u670d\u52a1\u5668|\u6570\u636e\u5e93|\u6a21\u578b\u90e8\u7f72|\u9ad8\u6027\u80fd|\u8d85\u7b97|compute|cluster|server|database|deploy|hpc/, icons: [ // i18n-legacy-cjk
    Cpu, Server, Database, HardDrive, Cloud, Container, Network, Workflow, Layers, Blocks,
  ] },
  { pattern: /\u5ba1\u7a3f|\u8bc4\u5ba1|\u8d28\u63a7|\u8d28\u91cf|\u5ba1\u8ba1|\u6821\u9a8c|\u628a\u5173|\u5408\u89c4|audit|quality|\bqc\b|validat|compliance|peer review/, icons: [ // i18n-legacy-cjk
    ShieldCheck, BadgeCheck, CheckCheck, Scale, ListTodo, Target, Eye, ScanEye, ListTree, ClipboardCheck,
  ] },
  { pattern: /\u5206\u6d41|\u5206\u652f|\u7f16\u6392|\u6d41\u7a0b|\u8c03\u5ea6|\u81ea\u52a8\u5316|route|branch|orchestrat|workflow|pipeline|schedul|automat/, icons: [ // i18n-legacy-cjk
    Route, Split, Merge, Shuffle, Repeat, Repeat1, ArrowLeftRight, ArrowUpDown, GitPullRequest, Webhook,
  ] },
  { pattern: /\u641c\u7d22|\u68c0\u7d22|\u8c03\u7814|\u63a2\u7d22|\u53d1\u73b0|\u8def\u7ebf|\u9009\u9898|\u5730\u7406|\u751f\u6001|search|retriev|explor|discover|survey|roadmap|ecolog/, icons: [ // i18n-legacy-cjk
    Search, SearchCheck, ScanSearch, Compass, Map, Globe, Telescope, Binoculars, Radar, LocateFixed,
  ] },
  { pattern: /\u8ba1\u5212|\u4efb\u52a1|\u9879\u76ee|\u8fdb\u5ea6|\u65e5\u7a0b|\u6392\u671f|plan|task|project|progress|schedule|timeline/, icons: [ // i18n-legacy-cjk
    FolderKanban, KanbanSquare, CalendarClock, Clock, Timer, History, BellRing, Flag, AlarmClock, ListFilter,
  ] },
  { pattern: /\u590d\u73b0|reproduc|\u5feb\u7167|\u5907\u4efd|\u7248\u672c|\u73af\u5883|snapshot|backup|version|env/, icons: [ // i18n-legacy-cjk
    RotateCcw, RefreshCw, Package, PackageCheck, Archive, Lock, KeyRound, Shield, Save, DatabaseBackup,
  ] },
  { pattern: /\u6210\u679c|\u62a5\u544a|\u4ea4\u4ed8|\u6307\u6807|\u7ee9\u6548|\u589e\u957f|\u8f93\u51fa|report|deliver|metric|outcome|output|result/, icons: [ // i18n-legacy-cjk
    Trophy, Crown, Gem, Rocket, Zap, Send, Download, Upload, Link2, Share2,
  ] },
  { pattern: /\u6570\u636e|\u7edf\u8ba1|\u5206\u6790|\u7ed8\u56fe|\u56fe\u8868|\u53ef\u89c6\u5316|data|stat|analy|plot|chart|visual/, icons: [ // i18n-legacy-cjk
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
