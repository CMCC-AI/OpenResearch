import type { ExtractionColumnDef, ExtractionRun } from "./api";
import { parseRunColumns } from "./paperListView.ts";

// The API stores columnsJson verbatim. An appended column points to the original
// comparison, while records and citations retain their own extraction run IDs.
export interface ComparisonColumn extends ExtractionColumnDef {
  comparisonRoot?: string;
}

function template(name: string, fields: [string, string, string][]) {
  return { name, columns: fields.map(([key, label, desc]) => ({ key, label, desc })) };
}

export const templates = [
  template("综合文献调研", [
    ["question", "研究问题", "研究试图回答的具体问题或目标"],
    ["approach", "研究方法", "作者实际采用的研究设计或方法"],
    ["novelty", "创新点", "作者明确提出的新方法或新发现"],
    ["conclusion", "主要结论", "最直接回应研究问题的结果或结论"],
    ["limits", "局限性", "作者指出的局限或适用范围"],
  ]),
  template("技术方案对比", [
    ["architecture", "技术路线", "主要算法、架构或技术路径"],
    ["modules", "核心模块", "系统的关键组件及其功能"],
    ["strengths", "优势", "相对已有方案的实测优势"],
    ["drawbacks", "不足", "性能、成本或部署限制"],
    ["opensource", "开源情况", "作者公开代码的声明或仓库地址，未说明则留空"],
  ]),
  template("实验结果对比", [
    ["dataset", "数据集", "评测数据集、样本规模及划分"],
    ["baseline", "基线", "用于比较的基线方法或对照组"],
    ["metrics", "评价指标", "评测指标名称、单位和评测条件"],
    ["results", "实验结果", "主要实测结果，保留数值、单位和对应数据集"],
    ["improvement", "提升幅度", "原文报告的相对基线变化，保留比较对象和单位，不自行计算"],
  ]),
  template("研究空白分析", [
    ["solved", "已解决问题", "本研究已验证或解决的问题"],
    ["open_questions", "未解决问题", "作者明确指出尚未解决的问题"],
    ["constraints", "研究限制", "限制结论推广的样本、方法或实验条件"],
    ["future", "未来方向", "原文提出的后续研究方向"],
  ]),
  template("系统性综述", [
    ["inclusion", "纳入条件", "与纳入标准有关的研究对象、干预措施和范围"],
    ["exclusion", "排除条件", "与排除标准有关的明确依据，缺少信息不视为排除"],
    ["design", "研究设计", "研究类型、对照和随访设计"],
    ["quality", "证据质量", "有关随机化、盲法、偏倚或不确定性的证据，不自行评级"],
  ]),
  template("自定义分析", []),
];

export function comparisonGroups(runs: ExtractionRun[]) {
  const ids = new Set(runs.map((r) => r.id));
  const groups = new Map<string, ExtractionRun[]>();
  for (const run of runs) {
    const parent = (parseRunColumns(run)[0] as ComparisonColumn | undefined)?.comparisonRoot;
    const id = parent && ids.has(parent) ? parent : run.id;
    const group = groups.get(id) ?? [];
    if (run.id === id) group.unshift(run);
    else group.push(run);
    groups.set(id, group);
  }
  return Array.from(groups.values(), ([root, ...extra]) => [
    root,
    ...extra.sort((a, b) => a.createdAt - b.createdAt),
  ]);
}

export function validateColumns(columns: ExtractionColumnDef[]) {
  if (!columns.length) return "请先添加对比列";
  if (columns.length > 16) return "一次最多设置 16 列";
  const names = new Set<string>();
  const keys = new Set<string>();
  for (const column of columns) {
    const name = column.label.trim().toLowerCase();
    if (!name || name.length > 64 || !column.key.trim() || column.key.length > 64)
      return "列名需要 1 至 64 个字符";
    if (names.has(name) || keys.has(column.key)) return "该列已存在，请换一个列名";
    names.add(name);
    keys.add(column.key);
  }
  return "";
}

export function comparisonCsv(rows: string[][]) {
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row
          .map((value) => {
            const safe = /^\s*[=+@-]/.test(value) ? "'" + value : value;
            return '"' + safe.replaceAll('"', '""') + '"';
          })
          .join(","),
      )
      .join("\r\n")
  );
}
