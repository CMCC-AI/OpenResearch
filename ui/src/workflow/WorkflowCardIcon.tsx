import {
  BookOpen, ChartColumn, CodeXml, FileText, FlaskConical, Presentation,
  Play, Search, ShieldCheck, Workflow,
} from "lucide-react";
import type { ReactNode } from "react";

/** 工作流卡片徽标：沿用 Figma 方案 C 的浅蓝白底 + 浅蓝叠片
 *  + 主蓝渐变 + 白色图形；外框统一为方案 C 的浅蓝圆角方块，内部蓝白叠片提供 8 种造型轮换，
 *  内部白色小图标按流程名称语义匹配，让卡片之间能一眼区分。
 *  纯函数组件、渐变 id 由 seed 确定性生成：不用 useId，兼容测试直接调用与多实例同页。 */

type Icon = typeof Workflow;

// 与 CapabilityTile 的工作流用途规则保持一致：具体用途在前，通用兜底在后。
const WORKFLOW_GLYPH_RULES: Array<[RegExp, Icon]> = [
  [/排版|格式|format|layout/, FileText],
  [/组会|讲稿|讲解|汇报|演示|复现|presentation|slide|report/, Presentation],
  [/代谢|靶向|定量|实验|assay|experiment|protocol/, FlaskConical],
  [/数据|统计|分析|绘图|图表|data|stat|analytics|table|表格/, ChartColumn],
  [/把关|审稿|评审|校验|gate/, ShieldCheck],
  [/文献|综述|论文|paper|literature|review|survey/, BookOpen],
  [/检索|搜索|search|discover/, Search],
  [/代码|仓库|code|repo|git/, CodeXml],
  [/执行|运行|automation|schedule|定时|自动/, Play],
];

export const WORKFLOW_BADGE_VARIANT_COUNT = 8;

/** djb2：与 CapabilityTile 相同的稳定哈希。 */
function hashSeed(seed: string): number {
  let hash = 5381;
  for (let index = 0; index < seed.length; index += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(index)) >>> 0;
  }
  return hash;
}

export function workflowBadgeVariant(seed: string): number {
  return hashSeed(seed) % WORKFLOW_BADGE_VARIANT_COUNT;
}

/** 外框固定一致；内叠片都在 44×44 内留白边，前景主体落在 (24,21) 附近容纳白色小图标。 */
const BADGE_OUTER = <rect width="44" height="44" rx="12" fill="#F2F7FB" />;

function badgeInnerShapes(variant: number, gradientFill: string): { back: ReactNode; front: ReactNode } {
  switch (variant) {
    case 1: // 圆角方块 + 圆角方块
      return {
        back: <rect x="8" y="12" width="22" height="22" rx="6" fill="#A9C6FF" transform="rotate(-12 19 23)" />,
        front: <rect x="13" y="10" width="22" height="22" rx="6" fill={gradientFill} />,
      };
    case 2: // 浅蓝圆 + 蓝圆角方块
      return {
        back: <circle cx="20" cy="23" r="11.5" fill="#A9C6FF" />,
        front: <rect x="13" y="10" width="22" height="22" rx="7" fill={gradientFill} />,
      };
    case 3: // 浅蓝圆角方块 + 蓝圆
      return {
        back: <rect x="8" y="12" width="22" height="22" rx="6" fill="#A9C6FF" />,
        front: <circle cx="24" cy="21" r="11.5" fill={gradientFill} />,
      };
    case 4: // 胶囊 + 胶囊
      return {
        back: <rect x="7" y="14" width="23" height="18" rx="9" fill="#A9C6FF" transform="rotate(-12 18.5 23)" />,
        front: <rect x="12.5" y="11" width="23" height="20" rx="10" fill={gradientFill} />,
      };
    case 5: // 浅蓝菱形块 + 蓝圆
      return {
        back: <rect x="10" y="13" width="19" height="19" rx="5" fill="#A9C6FF" transform="rotate(45 19.5 22.5)" />,
        front: <circle cx="24" cy="21" r="11.5" fill={gradientFill} />,
      };
    case 6: // 浅蓝圆 + 蓝圆角六边形
      return {
        back: <circle cx="20" cy="23" r="11.5" fill="#A9C6FF" />,
        front: <path d="M24 8.2 35.1 14.6V27.4L24 33.8 12.9 27.4V14.6Z" fill={gradientFill} stroke={gradientFill} strokeWidth="2" strokeLinejoin="round" />,
      };
    case 7: // 大小双圆叠片簇 + 蓝圆
      return {
        back: <><circle cx="18" cy="25" r="10" fill="#A9C6FF" /><circle cx="16" cy="14" r="5" fill="#A9C6FF" /></>,
        front: <circle cx="24.5" cy="21.5" r="11.5" fill={gradientFill} />,
      };
    default: // 方案 C 原款：浅蓝圆 + 蓝圆
      return {
        back: <circle cx="20" cy="23" r="12" fill="#A9C6FF" />,
        front: <circle cx="24" cy="21" r="12" fill={gradientFill} />,
      };
  }
}

export function WorkflowCardIcon({ name, seed, variant }: { name: string; seed?: string; variant?: number }) {
  const variantIndex = variant ?? workflowBadgeVariant(seed ?? name);
  const normalizedVariant = ((variantIndex % WORKFLOW_BADGE_VARIANT_COUNT) + WORKFLOW_BADGE_VARIANT_COUNT) % WORKFLOW_BADGE_VARIANT_COUNT;
  const gradientId = `wf-card-grad-${normalizedVariant}-${hashSeed(seed ?? name).toString(36)}`;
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

