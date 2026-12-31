// 「文献对比」纯展示逻辑：零运行时依赖（只用 type import），方便 node --test 直跑。
import type {
  ExtractionColumnDef,
  ExtractionFulltextStatusItem,
  ExtractionPaperState,
  ExtractionRecord,
  ExtractionRun,
  ExtractionRunDetail,
  LiteratureHit,
} from "./api";

export interface ValueGroup {
  value: string;
  records: ExtractionRecord[];
}

const LEGACY_FALLBACK: Record<string, (r: ExtractionRecord) => string> = {
  sample: (r) => r.sample,
  value: (r) => r.valueRaw,
  unit: (r) => r.unitRaw,
  medium: (r) => r.medium,
  method: (r) => r.method,
  technique: (r) => r.technique,
};

/** 读取一条记录某列的文本值：优先 values 对象，兼容 valuesJson 字符串与老固定字段。 */
export function recordColumnValue(record: ExtractionRecord, key: string): string {
  const fromObj = record.values && typeof record.values === "object" ? record.values[key] : undefined;
  if (typeof fromObj === "string" && fromObj.trim()) return fromObj.trim();
  if (typeof record.valuesJson === "string" && record.valuesJson.trim()) {
    try {
      const parsed = JSON.parse(record.valuesJson) as Record<string, unknown>;
      const v = parsed?.[key];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" || typeof v === "boolean") return String(v);
    } catch {
      // 非 JSON 忽略，走固定字段回落
    }
  }
  const fb = LEGACY_FALLBACK[key];
  return fb ? (fb(record) || "").trim() : "";
}

/** 把某篇论文在某一列下的记录按「不同取值」聚合，每个取值下挂所有支撑原文记录。 */
export function groupPaperColumnValues(
  records: ExtractionRecord[],
  paperId: string,
  key: string,
): ValueGroup[] {
  const groups = new Map<string, ExtractionRecord[]>();
  for (const r of records) {
    if (r.paperId !== paperId) continue;
    const value = recordColumnValue(r, key);
    if (!value) continue;
    const list = groups.get(value);
    if (list) list.push(r);
    else groups.set(value, [r]);
  }
  return Array.from(groups.entries()).map(([value, list]) => ({ value, records: list }));
}

export type CellDisplay =
  | { kind: "values"; groups: ValueGroup[] }
  | { kind: "pending" }
  | { kind: "no_fulltext"; detail: string }
  | { kind: "failed" }
  | { kind: "not_reported"; basis: string }
  | { kind: "idle" };

export function resolveCellDisplay(
  groups: ValueGroup[],
  paperState: ExtractionPaperState | undefined,
  runStatus: ExtractionRun["status"] | undefined,
): CellDisplay {
  if (groups.length > 0) return { kind: "values", groups };
  if (!runStatus) return { kind: "idle" };
  if (runStatus === "pending" || runStatus === "running") {
    if (!paperState || paperState.status === "pending") return { kind: "pending" };
  }
  if (paperState?.status === "no_fulltext") return { kind: "no_fulltext", detail: paperState.detail };
  if (paperState?.status === "failed" || runStatus === "failed") return { kind: "failed" };
  if (runStatus === "done" && paperState && (paperState.status === "fulltext" || paperState.status === "abstract")) {
    return { kind: "not_reported", basis: paperState.basis };
  }
  return { kind: "idle" };
}

export interface ChipSpec {
  label: string;
  tone: "green" | "amber" | "blue" | "muted" | "red";
}

export function chipClasses(tone: ChipSpec["tone"]): string {
  const palette: Record<ChipSpec["tone"], string> = {
    green: "bg-primary-subtle text-primary",
    amber: "bg-accent-amber-subtle text-accent-amber",
    blue: "bg-primary-subtle text-primary",
    muted: "bg-surface text-subtext",
    red: "bg-accent-red-subtle text-accent-red",
  };
  return `inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs ${palette[tone]}`;
}

/** 清单行的全文/抽取状态列：跑过任务后按逐篇结果展示，没跑时展示全文线索状态。 */
export function paperStatusChip(
  paperState: ExtractionPaperState | undefined,
  runStatus: ExtractionRun["status"] | undefined,
  fulltext: ExtractionFulltextStatusItem | undefined,
  paper: LiteratureHit,
): ChipSpec {
  if (paperState && runStatus) {
    if (paperState.status === "fulltext") return { label: "全文已抽", tone: "green" };
    if (paperState.status === "abstract") return { label: "仅摘要", tone: "amber" };
    if (paperState.status === "no_fulltext") {
      return { label: "未获取全文", tone: "muted" };
    }
    if (paperState.status === "failed") return { label: "抽取失败", tone: "red" };
    if (runStatus === "pending" || runStatus === "running") return { label: "抽取中…", tone: "blue" };
  }
  if (fulltext) {
    if (fulltext.status === "ready") return { label: "全文已就绪", tone: "green" };
    if (fulltext.status === "available" || fulltext.status === "unpaywall") {
      return { label: "有全文直链", tone: "green" };
    }
    if (fulltext.status === "maybe") return { label: "有开放链接", tone: "blue" };
    return { label: paper.abstract?.trim() ? "仅题录/摘要" : "全文未知", tone: "muted" };
  }
  if (paper.arxivId || paper.oaUrl) return { label: "有全文线索", tone: "blue" };
  return { label: "待查全文", tone: "muted" };
}

export function parseRunColumns(run: ExtractionRun | null | undefined): ExtractionColumnDef[] {
  if (!run?.columnsJson) return [];
  try {
    const parsed = JSON.parse(run.columnsJson) as ExtractionColumnDef[];
    return Array.isArray(parsed) ? parsed.filter((c) => c && c.label?.trim()) : [];
  } catch {
    return [];
  }
}

/** 任务对应的展示论文行：选中历史任务且与当前列表重叠很少时，显示该任务自己的论文名单。 */
export function resolveListPapers(
  currentPapers: LiteratureHit[],
  selectedRun: ExtractionRun | null,
  runPapers: LiteratureHit[] | undefined,
): LiteratureHit[] {
  if (!selectedRun || !runPapers || runPapers.length === 0) return currentPapers;
  if (currentPapers.length === 0) return runPapers;
  const currentIds = new Set(currentPapers.map((p) => p.id));
  const overlap = runPapers.filter((p) => currentIds.has(p.id)).length;
  if (overlap === 0 && currentPapers.length > 0) return runPapers;
  return currentPapers;
}

/** 按聚类筛选清单行：clusterByIndex 的下标必须与传入的 papers 数组一致（图谱节点 paperIndex 基于 corePapers）。 */
export function resolveClusterScope<T>(
  papers: T[],
  clusterByIndex: ReadonlyMap<number, string>,
  activeClusterId: string | null,
  clusters: ReadonlyArray<{ id: string; label: string }>,
): { papers: T[]; label: string | null } {
  if (!activeClusterId || clusterByIndex.size === 0) return { papers, label: null };
  const filtered = papers.filter((_, index) => clusterByIndex.get(index) === activeClusterId);
  if (filtered.length === 0) return { papers, label: null };
  const label = clusters.find((c) => c.id === activeClusterId)?.label ?? activeClusterId;
  return { papers: filtered, label };
}

export function defaultExtractionRequest(query: string): string {
  const q = query.trim() || "这批论文主题";
  return `从这批论文里抽取与「${q}」相关的核心指标数值、单位和关键实验/参数条件`.slice(0, 500);
}

export function paperTitleContext(papers: LiteratureHit[], limit = 12): string {
  return papers
    .slice(0, limit)
    .map((p, i) => `${i + 1}. ${p.title}`)
    .join("\n");
}

export function abstractRetryPapers(run: ExtractionRunDetail | null): LiteratureHit[] {
  if (!run || (run.status !== "done" && run.status !== "failed")) return [];
  const ids = new Set(run.paperStates?.filter((s) => s.status === "abstract").map((s) => s.paperId));
  return run.papers?.filter((paper) => ids.has(paper.id)) ?? [];
}

// Keep the original paperIndex for navigation, including after sorting or narrowing.
export function scopedGraphNodes<T extends { key: string; kind: string; paperIndex?: number; count?: number }>(
  nodes: T[], edges: { source: string; target: string }[], indices?: ReadonlySet<number>,
): T[] {
  if (!indices) return nodes;
  const keys = new Set(nodes.filter(n => n.kind === "paper" && n.paperIndex != null && indices.has(n.paperIndex)).map(n => n.key));
  const neighbors = new Map<string, Set<string>>();
  function link(from: string, to: string) {
    if (!keys.has(from)) return;
    const adjacent = neighbors.get(to) ?? new Set<string>();
    adjacent.add(from);
    neighbors.set(to, adjacent);
  }
  for (const edge of edges) {
    link(edge.source, edge.target);
    link(edge.target, edge.source);
  }
  return nodes.filter(n => n.kind === "paper" ? keys.has(n.key) : neighbors.has(n.key))
    .map(n => n.kind !== "paper" && n.count != null ? { ...n, count: neighbors.get(n.key)?.size } : n);
}
