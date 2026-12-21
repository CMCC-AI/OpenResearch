import experiment01 from "../assets/case-covers/experiment-01.webp";
import experiment02 from "../assets/case-covers/experiment-02.webp";
import experiment03 from "../assets/case-covers/experiment-03.webp";
import experiment04 from "../assets/case-covers/experiment-04.webp";
import experiment05 from "../assets/case-covers/experiment-05.webp";
import experiment06 from "../assets/case-covers/experiment-06.webp";
import experiment07 from "../assets/case-covers/experiment-07.webp";
import experiment08 from "../assets/case-covers/experiment-08.webp";
import experiment09 from "../assets/case-covers/experiment-09.webp";
import experiment10 from "../assets/case-covers/experiment-10.webp";

import review01 from "../assets/case-covers/review-01.webp";
import review02 from "../assets/case-covers/review-02.webp";
import review03 from "../assets/case-covers/review-03.webp";
import review04 from "../assets/case-covers/review-04.webp";
import review05 from "../assets/case-covers/review-05.webp";
import review06 from "../assets/case-covers/review-06.webp";
import review07 from "../assets/case-covers/review-07.webp";
import review08 from "../assets/case-covers/review-08.webp";
import review09 from "../assets/case-covers/review-09.webp";
import review10 from "../assets/case-covers/review-10.webp";

import reproduction01 from "../assets/case-covers/reproduction-01.webp";
import reproduction02 from "../assets/case-covers/reproduction-02.webp";
import reproduction03 from "../assets/case-covers/reproduction-03.webp";
import reproduction04 from "../assets/case-covers/reproduction-04.webp";
import reproduction05 from "../assets/case-covers/reproduction-05.webp";
import reproduction06 from "../assets/case-covers/reproduction-06.webp";
import reproduction07 from "../assets/case-covers/reproduction-07.webp";
import reproduction08 from "../assets/case-covers/reproduction-08.webp";
import reproduction09 from "../assets/case-covers/reproduction-09.webp";
import reproduction10 from "../assets/case-covers/reproduction-10.webp";

import analysis01 from "../assets/case-covers/analysis-01.webp";
import analysis02 from "../assets/case-covers/analysis-02.webp";
import analysis03 from "../assets/case-covers/analysis-03.webp";
import analysis04 from "../assets/case-covers/analysis-04.webp";
import analysis05 from "../assets/case-covers/analysis-05.webp";
import analysis06 from "../assets/case-covers/analysis-06.webp";
import analysis07 from "../assets/case-covers/analysis-07.webp";
import analysis08 from "../assets/case-covers/analysis-08.webp";
import analysis09 from "../assets/case-covers/analysis-09.webp";
import analysis10 from "../assets/case-covers/analysis-10.webp";

import ideation01 from "../assets/case-covers/ideation-01.webp";
import ideation02 from "../assets/case-covers/ideation-02.webp";
import ideation03 from "../assets/case-covers/ideation-03.webp";
import ideation04 from "../assets/case-covers/ideation-04.webp";
import ideation05 from "../assets/case-covers/ideation-05.webp";
import ideation06 from "../assets/case-covers/ideation-06.webp";
import ideation07 from "../assets/case-covers/ideation-07.webp";
import ideation08 from "../assets/case-covers/ideation-08.webp";
import ideation09 from "../assets/case-covers/ideation-09.webp";
import ideation10 from "../assets/case-covers/ideation-10.webp";

import computation01 from "../assets/case-covers/computation-01.webp";
import computation02 from "../assets/case-covers/computation-02.webp";
import computation03 from "../assets/case-covers/computation-03.webp";
import computation04 from "../assets/case-covers/computation-04.webp";
import computation05 from "../assets/case-covers/computation-05.webp";
import computation06 from "../assets/case-covers/computation-06.webp";
import computation07 from "../assets/case-covers/computation-07.webp";
import computation08 from "../assets/case-covers/computation-08.webp";
import computation09 from "../assets/case-covers/computation-09.webp";
import computation10 from "../assets/case-covers/computation-10.webp";

export type CaseCoverTagId =
  | "experiment"
  | "review"
  | "reproduction"
  | "analysis"
  | "ideation"
  | "computation";

export type CaseCoverStyle = "diagram" | "isometric";

export interface CaseCoverTag {
  id: CaseCoverTagId;
  label: string;
  categoryPreset: string;
}

export interface CaseCoverPreset {
  id: string;
  label: string;
  tag: CaseCoverTagId;
  style: CaseCoverStyle;
  src: string;
}

export const CASE_COVER_TAGS: CaseCoverTag[] = [
  { id: "experiment", label: "科研实践", categoryPreset: "科研实践" },
  { id: "review", label: "文献综述", categoryPreset: "文献综述" },
  { id: "reproduction", label: "实验复现", categoryPreset: "实验复现" },
  { id: "analysis", label: "数据分析", categoryPreset: "数据分析" },
  { id: "ideation", label: "课题构思", categoryPreset: "课题构思" },
  { id: "computation", label: "数值仿真", categoryPreset: "数值仿真" },
];

export const CASE_COVER_PRESETS: CaseCoverPreset[] = [
  // 科研实践 / 科学实验 (10)
  { id: "preset:experiment", label: "实验全流程看板", tag: "experiment", style: "diagram", src: experiment01 },
  { id: "preset:experiment-2", label: "多组变量对照实验", tag: "experiment", style: "diagram", src: experiment02 },
  { id: "preset:experiment-3", label: "微流控反应监测", tag: "experiment", style: "diagram", src: experiment03 },
  { id: "preset:experiment-4", label: "训练与消融实验板", tag: "experiment", style: "diagram", src: experiment04 },
  { id: "preset:experiment-5", label: "光谱与材料表征图", tag: "experiment", style: "diagram", src: experiment05 },
  { id: "preset:experiment-6", label: "2.5D 立体实验台账", tag: "experiment", style: "isometric", src: experiment06 },
  { id: "preset:experiment-7", label: "2.5D 自动化微孔实验", tag: "experiment", style: "isometric", src: experiment07 },
  { id: "preset:experiment-8", label: "2.5D 多卡算力实验群", tag: "experiment", style: "isometric", src: experiment08 },
  { id: "preset:experiment-9", label: "2.5D 精密光学测试台", tag: "experiment", style: "isometric", src: experiment09 },
  { id: "preset:experiment-10", label: "2.5D 交叉验证实验盘", tag: "experiment", style: "isometric", src: experiment10 },

  // 文献综述 (10)
  { id: "preset:review", label: "时间轴综述脉络", tag: "review", style: "diagram", src: review01 },
  { id: "preset:review-2", label: "多维方法对比矩阵", tag: "review", style: "diagram", src: review02 },
  { id: "preset:review-3", label: "文献引文网络图谱", tag: "review", style: "diagram", src: review03 },
  { id: "preset:review-4", label: "系统筛选漏斗流程", tag: "review", style: "diagram", src: review04 },
  { id: "preset:review-5", label: "跨学科主题共现图", tag: "review", style: "diagram", src: review05 },
  { id: "preset:review-6", label: "2.5D 悬浮文献档案堆", tag: "review", style: "isometric", src: review06 },
  { id: "preset:review-7", label: "2.5D 三层知识图谱塔", tag: "review", style: "isometric", src: review07 },
  { id: "preset:review-8", label: "2.5D 证据链审阅桌面", tag: "review", style: "isometric", src: review08 },
  { id: "preset:review-9", label: "2.5D 学科演进阶梯卡", tag: "review", style: "isometric", src: review09 },
  { id: "preset:review-10", label: "2.5D 跨论文对比工作台", tag: "review", style: "isometric", src: review10 },

  // 实验复现 (10)
  { id: "preset:reproduction", label: "2.5D 复现台账工作台", tag: "reproduction", style: "isometric", src: reproduction01 },
  { id: "preset:reproduction-2", label: "双曲线一致度对标", tag: "reproduction", style: "diagram", src: reproduction02 },
  { id: "preset:reproduction-3", label: "代码数据结论闭环", tag: "reproduction", style: "diagram", src: reproduction03 },
  { id: "preset:reproduction-4", label: "多种子稳定性验证", tag: "reproduction", style: "diagram", src: reproduction04 },
  { id: "preset:reproduction-5", label: "基线指标对照柱图", tag: "reproduction", style: "diagram", src: reproduction05 },
  { id: "preset:reproduction-6", label: "2.5D 镜像双卡校验台", tag: "reproduction", style: "isometric", src: reproduction06 },
  { id: "preset:reproduction-7", label: "2.5D 容器环境复现栈", tag: "reproduction", style: "isometric", src: reproduction07 },
  { id: "preset:reproduction-8", label: "2.5D 消融复现矩阵板", tag: "reproduction", style: "isometric", src: reproduction08 },
  { id: "preset:reproduction-9", label: "2.5D 多指标雷达复现盘", tag: "reproduction", style: "isometric", src: reproduction09 },
  { id: "preset:reproduction-10", label: "端到端审计档案", tag: "reproduction", style: "diagram", src: reproduction10 },

  // 数据分析 (10)
  { id: "preset:analysis", label: "趋势面积与柱状综合", tag: "analysis", style: "diagram", src: analysis01 },
  { id: "preset:analysis-2", label: "多维聚类散点分布", tag: "analysis", style: "diagram", src: analysis02 },
  { id: "preset:analysis-3", label: "相关性热力矩阵板", tag: "analysis", style: "diagram", src: analysis03 },
  { id: "preset:analysis-4", label: "概率分布与小提琴图", tag: "analysis", style: "diagram", src: analysis04 },
  { id: "preset:analysis-5", label: "多维度桑基流向图", tag: "analysis", style: "diagram", src: analysis05 },
  { id: "preset:analysis-6", label: "2.5D 立体数据洞察台", tag: "analysis", style: "isometric", src: analysis06 },
  { id: "preset:analysis-7", label: "2.5D 时序预测置信带", tag: "analysis", style: "isometric", src: analysis07 },
  { id: "preset:analysis-8", label: "2.5D 高维降维投影台", tag: "analysis", style: "isometric", src: analysis08 },
  { id: "preset:analysis-9", label: "2.5D 因果推断路径台", tag: "analysis", style: "isometric", src: analysis09 },
  { id: "preset:analysis-10", label: "2.5D 多组学结构表征盘", tag: "analysis", style: "isometric", src: analysis10 },

  // 课题构思 (10)
  { id: "preset:ideation", label: "中心放射课题构思网", tag: "ideation", style: "diagram", src: ideation01 },
  { id: "preset:ideation-2", label: "假设演进思维分支树", tag: "ideation", style: "diagram", src: ideation02 },
  { id: "preset:ideation-3", label: "研究空白四象限图", tag: "ideation", style: "diagram", src: ideation03 },
  { id: "preset:ideation-4", label: "跨学科灵感交汇图", tag: "ideation", style: "diagram", src: ideation04 },
  { id: "preset:ideation-5", label: "创新可行性气泡矩阵", tag: "ideation", style: "diagram", src: ideation05 },
  { id: "preset:ideation-6", label: "2.5D 立体灵感卡片墙", tag: "ideation", style: "isometric", src: ideation06 },
  { id: "preset:ideation-7", label: "2.5D 问题拆解阶梯塔", tag: "ideation", style: "isometric", src: ideation07 },
  { id: "preset:ideation-8", label: "2.5D 多方案探索罗盘", tag: "ideation", style: "isometric", src: ideation08 },
  { id: "preset:ideation-9", label: "2.5D 实验蓝图设计台", tag: "ideation", style: "isometric", src: ideation09 },
  { id: "preset:ideation-10", label: "2.5D 创新概念演化轨", tag: "ideation", style: "isometric", src: ideation10 },

  // 数值仿真 (10)
  { id: "preset:computation", label: "矩阵求解与双波面板", tag: "computation", style: "diagram", src: computation01 },
  { id: "preset:computation-2", label: "有限元网格应力云图", tag: "computation", style: "diagram", src: computation02 },
  { id: "preset:computation-3", label: "流体力学绕流流线场", tag: "computation", style: "diagram", src: computation03 },
  { id: "preset:computation-4", label: "微分方程相空间轨线", tag: "computation", style: "diagram", src: computation04 },
  { id: "preset:computation-5", label: "张量计算与神经架构", tag: "computation", style: "diagram", src: computation05 },
  { id: "preset:computation-6", label: "2.5D 立体场仿真工作台", tag: "computation", style: "isometric", src: computation06 },
  { id: "preset:computation-7", label: "2.5D 多物理场耦合层", tag: "computation", style: "isometric", src: computation07 },
  { id: "preset:computation-8", label: "2.5D 分子动力学晶格台", tag: "computation", style: "isometric", src: computation08 },
  { id: "preset:computation-9", label: "2.5D 算电协同调度拓扑", tag: "computation", style: "isometric", src: computation09 },
  { id: "preset:computation-10", label: "2.5D 高性能求解器面板", tag: "computation", style: "isometric", src: computation10 },
];

const PRESET_MAP = new Map(CASE_COVER_PRESETS.map((preset) => [preset.id, preset.src]));
const PRESETS_BY_TAG = new Map<CaseCoverTagId, CaseCoverPreset[]>(
  CASE_COVER_TAGS.map((tag) => [tag.id, CASE_COVER_PRESETS.filter((preset) => preset.tag === tag.id)]),
);

function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function inferCaseCoverTag(item: { category?: string; title?: string }): CaseCoverTagId | null {
  const source = `${item.category ?? ""} ${item.title ?? ""}`;
  if (/综述|文献|survey|review/i.test(source)) return "review";
  if (/构思|idea|假设|灵感|探索|proposal|ideation/i.test(source)) return "ideation";
  if (/数据|统计|预测|回归|实证|分析|analysis|forecast/i.test(source)) return "analysis";
  if (/仿真|计算|算法|架构|模型|数值|simulation|compute/i.test(source)) return "computation";
  if (/复现|reproduction/i.test(source)) return "reproduction";
  if (/实验|测试|实践|benchmark|experiment/i.test(source)) return "experiment";
  return null;
}

export function pickAutoCaseCover(item: { id?: string; category?: string; title?: string }, index: number): string {
  const key = item.id?.trim() || item.title?.trim() || "";
  const seed = key ? fnv1aHash(key) : Math.abs(index);
  const tag = inferCaseCoverTag(item);
  const pool = (tag ? PRESETS_BY_TAG.get(tag) : undefined) ?? CASE_COVER_PRESETS;
  return pool[seed % pool.length].src;
}

export function resolveCaseCoverSrc(
  base: string,
  item: { id: string; cover?: string | null; category?: string; title?: string },
  index: number,
  admin = false,
): string {
  const cover = item.cover?.trim();
  if (cover && PRESET_MAP.has(cover)) {
    return PRESET_MAP.get(cover)!;
  }
  if (cover?.startsWith("asset:") && base) {
    const assetName = cover.slice("asset:".length);
    const trimmed = base.replace(/\/$/, "");
    const prefix = trimmed.endsWith("/api/platform-gateway") ? trimmed : `${trimmed}/api/platform`;
    return `${prefix}/${admin ? "admin/cases" : "cases"}/${encodeURIComponent(item.id)}/assets?name=${encodeURIComponent(assetName)}`;
  }
  return pickAutoCaseCover(item, index);
}
