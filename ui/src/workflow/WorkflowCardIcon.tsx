import {
  Atom, BookOpen, BrainCircuit, ChartColumn, ChartPie, CodeXml, Compass, Cpu, Database, Dna,
  FileSpreadsheet, FileText, FlaskConical, GitBranch, Globe, Layers, Microscope, Network,
  NotebookPen, Play, Presentation, Search, ShieldCheck, Spline, TestTube2, Waves, Workflow,
} from "lucide-react";
import type { ReactNode } from "react";

/** 工作流卡片徽标：沿用 Figma 方案 C 的浅蓝白底 + 浅蓝叠片 + 主蓝渐变 + 白色图形。
 *  外框统一为浅蓝圆角方块；内部叠片由「10 种浅蓝底层形状 × 4 种主蓝前景形状 × 3 种错位摆位」
 *  组合出 120 种造型，加上 20 余种按名称语义匹配的白色小图标，让同批卡片很难撞款。
 *  纯函数组件、渐变 id 由 seed 确定性生成：不用 useId，兼容测试直接调用与多实例同页。 */

type Icon = typeof Workflow;

// 与 CapabilityTile 的工作流用途规则保持一致并扩充：具体用途在前，通用兜底在后。
const WORKFLOW_GLYPH_RULES: Array<[RegExp, Icon]> = [
  [/排版|格式|参考文献格式|format|layout/, FileText],
  [/组会|讲稿|讲解|汇报|演示|复现|presentation|slide/, Presentation],
  [/文献综述|系统综述|综述|literature review|survey/, BookOpen],
  [/检索|搜索|文献发现|search|discover/, Search],
  [/精读|阅读|翻译|笔记|paper reading/, NotebookPen],
  [/代谢|质谱定量|靶向|定量|代谢物/, FlaskConical],
  [/质谱|光谱|谱图|信号处理|spectrum|signal/, Waves],
  [/蛋白|基因|测序|序列|dna|rna|基因组/, Dna],
  [/细胞|显微|病理|镜检|microscopy/, Microscope],
  [/分子|化合物|化学反应|chemistry|molecule/, Atom],
  [/试剂|滴定|合成路线|有机合成|synthesis/, TestTube2],
  [/数据清洗|预处理|表格处理|spreadsheet|tabular/, FileSpreadsheet],
  [/数据库|数据集管理|存储|database|dataset/, Database],
  [/占比|构成|饼图|比例|pie/, ChartPie],
  [/拟合|曲线|回归|regression|curve|fitting/, Spline],
  [/数据|统计|分析|绘图|图表|可视化|data|stat|analytics|图表/, ChartColumn],
  [/把关|审稿|评审|校验|质控|质量|gate|quality/, ShieldCheck],
  [/代码|仓库|编程|code|repo|git/, CodeXml],
  [/知识图谱|网络|关联|network/, Network],
  [/空间|地理|气候|生态|环境|spatial|climate|geo/, Globe],
  [/训练|机器学习|深度学习|神经网络|模型训练|neural|machine learning/, BrainCircuit],
  [/仿真|模拟|超算|算力|计算加速|gpu|simulation|compute/, Cpu],
  [/多阶段|分层|体系|框架|框架搭建|layers|architecture/, Layers],
  [/探索|调研|路线|compass|roadmap|landscape/, Compass],
  [/分流|分支|决策树|branch/, GitBranch],
  [/实验|experiment|protocol/, FlaskConical],
  [/文献|论文|paper|literature|review/, BookOpen],
  [/执行|运行|automation|schedule|定时|自动/, Play],
];

export const WORKFLOW_BADGE_VARIANT_COUNT = 120;
const BACK_KIND_COUNT = 10;
const FRONT_KIND_COUNT = 4;

/** djb2 基础哈希；variant 再叠一层 murmur3 雪崩混排，避免相似 id 的前 120 个余数扎堆。 */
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

export function workflowBadgeVariant(seed: string): number {
  return mixHash(hashSeed(seed)) % WORKFLOW_BADGE_VARIANT_COUNT;
}

/** 外框固定一致；内叠片都在 44×44 外框内留白边，前景主体落在 (24,21) 附近容纳白色小图标。 */
const BADGE_OUTER = <rect width="44" height="44" rx="12" fill="#F2F7FB" />;

// 三种错位摆位：左上露出、左下露出、右上露出，相对基准点 (21.5, 21.5) 偏移。
const BACK_OFFSETS: Array<[number, number]> = [[-3.6, -3.4], [-3.8, 3.8], [4.2, -3.2]];
const BACK_ANGLES: number[][] = [
  [0, 0, 0],        // 圆
  [-18, -10, 14],   // 圆角方块
  [-22, -14, 18],   // 横胶囊
  [12, -8, 20],     // 菱形（额外 45°）
  [8, -12, 20],     // 六边形
  [0, 0, 0],        // 圆环
  [-18, 12, -12],   // 竖胶囊
  [-10, 16, 28],    // 双圆簇
  [12, -8, 22],     // 八边形
  [-14, 8, 18],     // 圆角三角
];

function badgeInnerShapes(variant: number, gradientFill: string): { back: ReactNode; front: ReactNode } {
  const backKind = variant % BACK_KIND_COUNT;
  const frontKind = Math.floor(variant / BACK_KIND_COUNT) % FRONT_KIND_COUNT;
  const placement = Math.floor(variant / (BACK_KIND_COUNT * FRONT_KIND_COUNT)) % BACK_OFFSETS.length;
  const [dx, dy] = BACK_OFFSETS[placement];
  const angle = BACK_ANGLES[backKind][placement];
  const backAngle = backKind === 3 ? angle + 45 : angle;
  const bx = Number((21.5 + dx).toFixed(2));
  const by = Number((21.5 + dy).toFixed(2));

  let front: ReactNode;
  switch (frontKind) {
    case 1:
      front = <rect x="12.5" y="9.5" width="23" height="23" rx="6.5" fill={gradientFill} />;
      break;
    case 2:
      front = <rect x="11.5" y="11" width="25" height="20" rx="10" fill={gradientFill} />;
      break;
    case 3:
      front = <path d="M24 9L35.2 15.2L35.2 26.8L24 33L12.8 26.8L12.8 15.2Z" fill={gradientFill} stroke={gradientFill} strokeWidth="2.2" strokeLinejoin="round" />;
      break;
    default:
      front = <circle cx="24" cy="21" r="11.5" fill={gradientFill} />;
  }

  return {
    back: (
      <g transform={`translate(${bx} ${by}) rotate(${backAngle})`}>
        {renderBackLocal(backKind)}
      </g>
    ),
    front,
  };
}

function renderBackLocal(kind: number): ReactNode {
  const fill = "#A9C6FF";
  switch (kind) {
    case 1: return <rect x={-9.5} y={-9.5} width={19} height={19} rx={5} fill={fill} />;
    case 2: return <rect x={-11} y={-8} width={22} height={16} rx={8} fill={fill} />;
    case 3: return <rect x={-9} y={-9} width={18} height={18} rx={4} fill={fill} />;
    case 4: return <path d="M0 -10.5L9.1 -5.25L9.1 5.25L0 10.5L-9.1 5.25L-9.1 -5.25Z" fill={fill} stroke={fill} strokeWidth="2" strokeLinejoin="round" />;
    case 5: return <><circle cx="0" cy="0" r="11" fill={fill} /><circle cx="0" cy="0" r="5" fill="#F2F7FB" /></>;
    case 6: return <rect x={-8} y={-11.5} width={16} height={23} rx={8} fill={fill} />;
    case 7: return <><circle cx="-2.5" cy="2.5" r="8" fill={fill} /><circle cx="-4.5" cy="-6" r="4.2" fill={fill} /></>;
    case 8: return <path d="M4.2 -10.2L-4.2 -10.2L-10.2 -4.2L-10.2 4.2L-4.2 10.2L4.2 10.2L10.2 4.2L10.2 -4.2Z" fill={fill} stroke={fill} strokeWidth="1.8" strokeLinejoin="round" />;
    case 9: return <path d="M0 -8.5L9.5 8L-9.5 8Z" fill={fill} stroke={fill} strokeWidth="3" strokeLinejoin="round" />;
    default: return <circle cx="0" cy="0" r="11" fill={fill} />;
  }
}

export function WorkflowCardIcon({ name, seed, variant }: { name: string; seed?: string; variant?: number }) {
  const variantIndex = variant ?? workflowBadgeVariant(seed ?? name);
  const normalizedVariant = ((variantIndex % WORKFLOW_BADGE_VARIANT_COUNT) + WORKFLOW_BADGE_VARIANT_COUNT) % WORKFLOW_BADGE_VARIANT_COUNT;
  const gradientId = `wf-card-grad-${normalizedVariant}-${mixHash(hashSeed(seed ?? name)).toString(36)}`;
  const gradientFill = `url(#${gradientId})`;
  const shapes = badgeInnerShapes(normalizedVariant, gradientFill);
  const lowerName = name.toLowerCase();
  const Glyph = WORKFLOW_GLYPH_RULES.find(([pattern]) => pattern.test(lowerName))?.[1] ?? Workflow;
  return <svg aria-hidden="true" viewBox="0 0 44 44" className="block size-9 shrink-0">
    {BADGE_OUTER}
    {shapes.back}
    <defs>
      <linearGradient id={gradientId} x1="24" y1="9" x2="24" y2="33" gradientUnits="userSpaceOnUse">
        <stop stopColor="#1560F7" />
        <stop offset="1" stopColor="#5C92FF" />
      </linearGradient>
    </defs>
    {shapes.front}
    <Glyph x={16.5} y={13.5} width={15} height={15} viewBox="0 0 24 24" stroke="#FFFFFF" strokeWidth={2.2} fill="none" aria-hidden="true" />
  </svg>;
}
