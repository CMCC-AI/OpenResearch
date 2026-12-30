import type { ReactNode } from "react";

/** 原工作流徽标（Figma 方案 C）的背景部分：浅蓝白外框 + 浅蓝底片 + 主蓝渐变前景叠片。
 * 现在作为技能磁贴背景复用；与工作流图标各自保留语义图标。 */

export const SCHEME_C_VARIANT_COUNT = 120;
const BACK_KIND_COUNT = 10;
const FRONT_KIND_COUNT = 4;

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

export function schemeCBadgeVariant(seed: string): number {
  return mixHash(hashSeed(seed)) % SCHEME_C_VARIANT_COUNT;
}

const BACK_OFFSETS: Array<[number, number]> = [[-3.6, -3.4], [-3.8, 3.8], [4.2, -3.2]];
const BACK_ANGLES: number[][] = [
  [0, 0, 0],
  [-18, -10, 14],
  [-22, -14, 18],
  [12, -8, 20],
  [8, -12, 20],
  [0, 0, 0],
  [-18, 12, -12],
  [-10, 16, 28],
  [12, -8, 22],
  [-14, 8, 18],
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
    case 8: return <path d="M4.2 -10.2L-4.2 -10.2L-10.2 -4.2L-10.2 4.2L-4.2 10.2L10.2 4.2L10.2 -4.2Z" fill={fill} stroke={fill} strokeWidth="1.8" strokeLinejoin="round" />;
    case 9: return <path d="M0 -8.5L9.5 8L-9.5 8Z" fill={fill} stroke={fill} strokeWidth="3" strokeLinejoin="round" />;
    default: return <circle cx="0" cy="0" r="11" fill={fill} />;
  }
}

/** 渲染在 44×44 viewBox 的 SVG 内；frontScale 会把前景叠片与 children（图标）一起围绕 (24,21) 放大。 */
export function SchemeCBadgeBackground({ variant, idPrefix, frontScale = 1, children }: {
  variant: number;
  idPrefix: string;
  frontScale?: number;
  children?: ReactNode;
}) {
  const normalizedVariant = ((variant % SCHEME_C_VARIANT_COUNT) + SCHEME_C_VARIANT_COUNT) % SCHEME_C_VARIANT_COUNT;
  const gradientId = `${idPrefix}-${normalizedVariant}`;
  const shapes = badgeInnerShapes(normalizedVariant, `url(#${gradientId})`);
  const frontTransform = frontScale === 1 ? undefined : `translate(24 21) scale(${frontScale}) translate(-24 -21)`;
  return <>
    <rect width="44" height="44" rx="12" fill="#F2F7FB" />
    {shapes.back}
    <defs>
      <linearGradient id={gradientId} x1="24" y1="9" x2="24" y2="33" gradientUnits="userSpaceOnUse">
        <stop stopColor="#1560F7" />
        <stop offset="1" stopColor="#5C92FF" />
      </linearGradient>
    </defs>
    <g transform={frontTransform}>
      {shapes.front}
      {children}
    </g>
  </>;
}
