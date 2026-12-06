import type { DiscoveryScope, LiteratureHit, LiteratureSource } from "../api";
import type { WorkflowDraftInput, WorkflowTask } from "../workflow/model";
import type { DisciplineCategory } from "./disciplinesData";

const SOURCE_LABELS: Record<LiteratureSource, string> = {
  alphaxiv: "arXiv",
  openalex: "OpenAlex",
  biorxiv: "bioRxiv",
  pubmed: "PubMed",
  semanticscholar: "Semantic Scholar",
  huggingface: "Hugging Face Papers",
  europepmc: "Europe PMC",
  dblp: "DBLP",
  crossref: "Crossref",
  core: "CORE",
  unpaywall: "Unpaywall",
};

function paperDirectUrl(source: LiteratureSource, id: string): string {
  if (id.startsWith("http://") || id.startsWith("https://")) return id;
  if (source === "alphaxiv") return `https://arxiv.org/abs/${id}`;
  if (source === "pubmed") return `https://pubmed.ncbi.nlm.nih.gov/${id}/`;
  if (source === "huggingface") return `https://huggingface.co/papers/${id}`;
  if (source === "semanticscholar") return `https://www.semanticscholar.org/paper/${id}`;
  if (source === "openalex") return `https://openalex.org/${id}`;
  if (source === "crossref" || source === "unpaywall" || source === "biorxiv") {
    return `https://doi.org/${id}`;
  }
  return id;
}

export function paperSelectionKey(paper: Pick<LiteratureHit, "source" | "id">): string {
  return `${paper.source}:${paper.id}`;
}

export function pickDiverseSources(papers: LiteratureHit[], limit = 4): LiteratureHit[] {
  const deduped: LiteratureHit[] = [];
  const seenKeys = new Set<string>();
  for (const paper of papers) {
    const key = paperSelectionKey(paper);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      deduped.push(paper);
    }
  }

  const picked: LiteratureHit[] = [];
  const pickedKeys = new Set<string>();
  const seenSources = new Set<string>();

  for (const paper of deduped) {
    if (picked.length >= limit) break;
    if (!seenSources.has(paper.source)) {
      seenSources.add(paper.source);
      picked.push(paper);
      pickedKeys.add(paperSelectionKey(paper));
    }
  }

  for (const paper of deduped) {
    if (picked.length >= limit) break;
    const key = paperSelectionKey(paper);
    if (!pickedKeys.has(key)) {
      picked.push(paper);
      pickedKeys.add(key);
    }
  }

  return picked;
}

export function buildComparePrompt(papers: LiteratureHit[], query?: string): string {
  const header = query?.trim()
    ? `请围绕研究主题「${query.trim()}」，对以下 ${papers.length} 篇选定论文进行横向对比与综合研判：`
    : `请对以下 ${papers.length} 篇选定论文进行横向对比与综合研判：`;

  const items = papers.map((paper, idx) => {
    const authors =
      paper.authors && paper.authors.length > 0
        ? paper.authors.slice(0, 4).join(", ") + (paper.authors.length > 4 ? " 等" : "")
        : "未知作者";
    const meta = [
      `来源：${SOURCE_LABELS[paper.source] ?? paper.source}`,
      paper.publicationDate ? `日期：${paper.publicationDate}` : null,
      paper.venue ? `发表：${paper.venue}` : null,
      paper.citations !== undefined ? `引用：${paper.citations}` : null,
    ]
      .filter(Boolean)
      .join(" | ");
    const links = [
      `原文：${paperDirectUrl(paper.source, paper.id)}`,
      paper.oaUrl ? `OA全文：${paper.oaUrl}` : null,
      paper.githubRepo ? `源码：${paper.githubRepo}` : null,
    ]
      .filter(Boolean)
      .join(" | ");
    const summary = (paper.tldr || paper.abstract || "").replace(/\s+/g, " ").trim().slice(0, 320);

    return [
      `[${idx + 1}] ${paper.title}`,
      `- 作者：${authors}`,
      `- 元信息：${meta}`,
      `- 链接：${links}`,
      summary ? `- 摘要：${summary}${summary.length >= 320 ? "…" : ""}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  });

  return [
    header,
    "",
    ...items,
    "",
    "请输出：",
    "1. 一张 Markdown 横向对比表（核心问题、方法/架构创新、评测基准与数据集、主要实验结论、开源与局限性）；",
    "2. 各篇论文之间的继承、互补或分歧关系；",
    "3. 基于以上文献的下一步研究切入点与优先精读建议。",
  ].join("\n");
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "paper";
}

export function paperToMarkdownContent(paper: LiteratureHit): string {
  const lines: string[] = [
    `# ${paper.title}`,
    "",
    `- **来源**: ${SOURCE_LABELS[paper.source] ?? paper.source} (${paper.id})`,
    `- **原文链接**: ${paperDirectUrl(paper.source, paper.id)}`,
  ];
  if (paper.publicationDate) lines.push(`- **发表日期**: ${paper.publicationDate}`);
  if (paper.authors && paper.authors.length > 0) {
    lines.push(`- **作者**: ${paper.authors.join(", ")}`);
  }
  if (paper.venue) lines.push(`- **期刊/会议**: ${paper.venue}`);
  if (paper.citations !== undefined) lines.push(`- **引用数**: ${paper.citations}`);
  if (paper.doi) lines.push(`- **DOI**: ${paper.doi}`);
  if (paper.arxivId) lines.push(`- **arXiv**: ${paper.arxivId}`);
  if (paper.oaUrl) lines.push(`- **开放全文**: ${paper.oaUrl}`);
  if (paper.githubRepo) lines.push(`- **开源仓库**: ${paper.githubRepo}`);
  if (paper.topics && paper.topics.length > 0) {
    lines.push(`- **主题标签**: ${paper.topics.join(", ")}`);
  }
  if (paper.tldr) {
    lines.push("", "## TL;DR", "", paper.tldr);
  }
  if (paper.abstract) {
    lines.push("", "## 摘要 (Abstract)", "", paper.abstract);
  }
  lines.push("");
  return lines.join("\n");
}

export function paperToMarkdownFile(paper: LiteratureHit): File {
  const slug = sanitizeSlug(paper.title);
  const content = paperToMarkdownContent(paper);
  return new File([content], `papers/${slug}.md`, { type: "text/markdown" });
}

export interface DisciplineRadarPreset {
  id: string;
  label: Exclude<DisciplineCategory, "全部"> | "AI / Agent 前沿";
  query: string;
  scope: DiscoveryScope;
  description: string;
}

export const DISCIPLINE_RADAR_PRESETS: DisciplineRadarPreset[] = [
  {
    id: "ai-agent",
    label: "AI / Agent 前沿",
    query: "coding agent harness LLM",
    scope: "ai",
    description: "代码智能体、工具调用与评测体系",
  },
  {
    id: "embodied",
    label: "具身智能",
    query: "embodied AI robotics world model",
    scope: "ai",
    description: "机器人具身操作、世界模型与仿真迁移",
  },
  {
    id: "compute-grid",
    label: "算电协同",
    query: "data center power grid scheduling optimization",
    scope: "engineering",
    description: "智算中心能源调度与算力电力协同",
  },
  {
    id: "industrial",
    label: "工业优化",
    query: "industrial process optimization surrogate model",
    scope: "engineering",
    description: "复杂流程优化与工业机理建模",
  },
  {
    id: "safety",
    label: "安全对抗",
    query: "LLM agent safety red teaming alignment",
    scope: "ai",
    description: "智能体越狱防御与多模态安全对齐",
  },
  {
    id: "trustworthy",
    label: "可信科研",
    query: "scientific reasoning verification hallucination",
    scope: "ai",
    description: "科研事实核验与可信推理评估",
  },
  {
    id: "precision-health",
    label: "精准健康",
    query: "protein design multimodal biomedical",
    scope: "biomed",
    description: "蛋白设计、生物医学多模态与精准诊疗",
  },
];

const GENERIC_PROJECT_NAMES = new Set([
  "default",
  "test",
  "demo",
  "project",
  "new project",
  "untitled",
  "新建项目",
  "默认项目",
  "测试",
]);

export function deriveProjectRadarQuery(projectName?: string | null): string {
  const trimmed = (projectName ?? "").trim();
  if (!trimmed || trimmed.length < 2) return "agent harness LLM";
  if (GENERIC_PROJECT_NAMES.has(trimmed.toLowerCase())) return "agent harness LLM";
  return trimmed;
}

export type PaperCategoryKind = "survey" | "benchmark" | "method";

export function classifyPaperType(paper: Pick<LiteratureHit, "title" | "abstract" | "topics">): PaperCategoryKind {
  const titleLower = paper.title.toLowerCase();
  const absLower = paper.abstract.toLowerCase();
  const combined = `${titleLower} ${absLower} ${(paper.topics ?? []).join(" ").toLowerCase()}`;
  if (
    /\b(survey|review|taxonomy|overview|roadmap|state of the art|systematic review)\b/.test(titleLower)
    || /\b(a comprehensive survey|systematic literature review)\b/.test(combined)
  ) {
    return "survey";
  }
  if (
    /\b(benchmark|dataset|eval|evaluation|leaderboard|suite|corpus)\b/.test(titleLower)
    || /\b(we introduce a benchmark|evaluation benchmark|evaluation suite|evaluation harness)\b/.test(combined)
  ) {
    return "benchmark";
  }
  return "method";
}

const TOP_VENUES: { pattern: RegExp; badge: string }[] = [
  { pattern: /\bnature\b/i, badge: "Nature 系列" },
  { pattern: /\bscience\b/i, badge: "Science 系列" },
  { pattern: /\bcell\b/i, badge: "Cell 系列" },
  { pattern: /\blancet\b|\bnew england journal of medicine\b|\bnejm\b/i, badge: "医学顶刊" },
  { pattern: /\bneurips\b|\badvances in neural information processing systems\b/i, badge: "NeurIPS (CCF-A)" },
  { pattern: /\bicml\b|\binternational conference on machine learning\b/i, badge: "ICML (CCF-A)" },
  { pattern: /\biclr\b|\binternational conference on learning representations\b/i, badge: "ICLR" },
  { pattern: /\bcvpr\b|\biccv\b|\beccv\b/i, badge: "CVPR/ICCV" },
  { pattern: /\bacl\b|\bemnlp\b|\bnaacl\b/i, badge: "ACL/EMNLP" },
  { pattern: /\baaai\b|\bijcai\b/i, badge: "AAAI/IJCAI (CCF-A)" },
  { pattern: /\bkdd\b|\bwww\b|\bsigir\b|\bsigmod\b|\bvldb\b/i, badge: "KDD/WWW/DB (CCF-A)" },
  { pattern: /\bsosp\b|\bosdi\b|\bnsdi\b|\bsigcomm\b|\bicse\b|\bfse\b|\base\b/i, badge: "OSDI/ICSE (CCF-A)" },
  { pattern: /\btpami\b|\bpami\b|\bjmlr\b|\bieee transactions\b/i, badge: "IEEE Trans / JMLR" },
];

export function detectTopVenueBadge(venue?: string | null): string | null {
  if (!venue?.trim()) return null;
  const trimmed = venue.trim();
  for (const entry of TOP_VENUES) {
    if (entry.pattern.test(trimmed)) return entry.badge;
  }
  return null;
}

function makeCiteKey(paper: LiteratureHit): string {
  const firstAuthor = (paper.authors?.[0] ?? "author").split(/\s+/).pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "author";
  const year = paper.publicationDate?.slice(0, 4) || "2026";
  const firstWord = paper.title
    .split(/\s+/)
    .find((w) => w.length >= 3 && /^[a-z0-9]/i.test(w))
    ?.toLowerCase()
    .replace(/[^a-z0-9]/g, "") || "paper";
  return `${firstAuthor}${year}${firstWord}`;
}

export function formatBibtex(paper: LiteratureHit): string {
  const key = makeCiteKey(paper);
  const year = paper.publicationDate?.slice(0, 4) || "2026";
  const authors = paper.authors && paper.authors.length > 0 ? paper.authors.join(" and ") : "Unknown Author";
  const venue = paper.venue || SOURCE_LABELS[paper.source] || paper.source;
  const fields: string[] = [
    `  title = {${paper.title}}`,
    `  author = {${authors}}`,
    `  year = {${year}}`,
    paper.venue && paper.venue !== "arXiv" ? `  booktitle = {${venue}}` : `  journal = {arXiv preprint}`,
    paper.arxivId ? `  eprint = {${paper.arxivId}}` : "",
    paper.doi ? `  doi = {${paper.doi}}` : "",
    `  url = {${paperDirectUrl(paper.source, paper.id)}}`,
  ].filter(Boolean);
  return `@article{${key},\n${fields.join(",\n")}\n}`;
}

export function formatGbt7714(paper: LiteratureHit): string {
  const authors =
    paper.authors && paper.authors.length > 0
      ? paper.authors.slice(0, 3).join(", ") + (paper.authors.length > 3 ? ", 等" : "")
      : "佚名";
  const year = paper.publicationDate?.slice(0, 4) || "2026";
  const venue = paper.venue || SOURCE_LABELS[paper.source] || paper.source;
  const tag = paper.arxivId ? "[EB/OL]" : "[J/OL]";
  const url = paperDirectUrl(paper.source, paper.id);
  const doiPart = paper.doi ? ` DOI:${paper.doi}.` : "";
  return `${authors}. ${paper.title}${tag}. ${venue}, ${year}.${doiPart} ${url}`;
}

export function buildDeepReadPrompt(paper: LiteratureHit): string {
  const links = [
    `原文：${paperDirectUrl(paper.source, paper.id)}`,
    paper.oaUrl ? `PDF/OA：${paper.oaUrl}` : null,
    paper.githubRepo ? `源码：${paper.githubRepo}` : null,
  ]
    .filter(Boolean)
    .join(" | ");
  return [
    `请对论文《${paper.title}》进行深度精读与拆解：`,
    `- 作者：${paper.authors?.join(", ") || "未知"}`,
    `- 发表信息：${paper.publicationDate || "未知日期"} | ${paper.venue || SOURCE_LABELS[paper.source]}`,
    `- 链接：${links}`,
    paper.abstract ? `\n摘要参考：\n${paper.abstract.slice(0, 800)}` : "",
    "\n请围绕研究动机、核心方法/数学建模、实验设置与消融结果、关键局限性与可复现切入点输出结构化精读笔记。",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildBriefFollowUpPrompt(query: string, briefText: string): string {
  return [
    `基于此前「${query || "学术主题"}」的研究简报结论，请继续深入分析：`,
    "",
    briefText.slice(0, 2000),
    "",
    "请补充关键方法之间的定量对比细节，并给出下一步可落地验证的研究假设与实验方案。",
  ].join("\n");
}

export function briefToMarkdownFile(query: string, briefText: string): File {
  const slug = sanitizeSlug(query || "research-brief");
  const content = `# 研究简报：${query || "文献综述"}\n\n${briefText}\n`;
  return new File([content], `briefs/${slug}-brief.md`, { type: "text/markdown" });
}

export function buildTopicRadarWorkflow(query: string, scope: DiscoveryScope): WorkflowDraftInput {
  const cleanQuery = query.trim();
  const scopeLabel =
    scope === "ai" ? "AI / 计算机" : scope === "biomed" ? "生物医学" : scope === "engineering" ? "工程与系统" : "全学科";
  const tasks: WorkflowTask[] = [
    {
      id: "radar-fetch",
      role: "as-asset-auditor",
      brief: `检索主题「${cleanQuery}」（学科范围：${scopeLabel}）在 arXiv 与 OpenAlex 的最新增量论文，核验开放全文、开源仓库与核心作者元信息。`,
      dependsOn: [],
      outputs: ["radar/new_papers.md"],
    },
    {
      id: "radar-analyze",
      role: "as-result-analyst",
      brief: `对比「${cleanQuery}」近期新工作与已有奠基工作的差异、评测基准变化与性能/成本增益，筛选值得精读的高价值文献。`,
      dependsOn: ["radar-fetch"],
      outputs: ["radar/trend_delta.md"],
    },
    {
      id: "radar-brief",
      role: "as-evidence-writer",
      brief: `汇总「${cleanQuery}」本期增量速读简报（带可追溯编号、开源代码链接与精读建议），生成可归档简报文档。`,
      dependsOn: ["radar-analyze"],
      outputs: ["radar/weekly_digest.md"],
      gateDownstream: true,
    },
  ];
  return {
    name: `主题追踪：${cleanQuery.slice(0, 24)}`,
    objective: `持续追踪「${cleanQuery}」（${scopeLabel}）最新学术进展并产出增量速读简报`,
    summary: `围绕「${cleanQuery}」建立自动化文献追踪、差异分析与简报归档流水线。`,
    workflow: "custom",
    tasks,
    positions: {
      "radar-fetch": { x: 0, y: 0 },
      "radar-analyze": { x: 280, y: 0 },
      "radar-brief": { x: 560, y: 0 },
    },
    viewport: null,
    frames: [],
  };
}

export interface DisambiguationOption {
  scope: DiscoveryScope;
  label: string;
  count: number;
}

export function detectDisambiguationOptions(
  query: string,
  papers: LiteratureHit[],
): DisambiguationOption[] {
  if (!query.trim() || papers.length < 4) return [];
  let aiCount = 0;
  let biomedCount = 0;
  let engCount = 0;

  for (const p of papers) {
    const text = `${p.title} ${p.abstract} ${(p.topics ?? []).join(" ")}`.toLowerCase();
    if (
      p.source === "huggingface"
      || p.source === "dblp"
      || /\b(llm|agent|language model|coding|software|benchmark|neural|transformer|robotics)\b/.test(text)
    ) {
      aiCount += 1;
    } else if (
      p.source === "pubmed"
      || p.source === "europepmc"
      || p.source === "biorxiv"
      || /\b(patient|clinical|tumor|cancer|immune|protein|cell|gene|therapy|medical)\b/.test(text)
    ) {
      biomedCount += 1;
    } else if (
      /\b(wire harness|wiring harness|automotive|power grid|manufacturing|circuit|mechanical|satellite)\b/.test(text)
    ) {
      engCount += 1;
    }
  }

  const options: DisambiguationOption[] = [];
  if (aiCount > 0) options.push({ scope: "ai", label: "仅看 AI / Agent 计算机", count: aiCount });
  if (biomedCount > 0) options.push({ scope: "biomed", label: "包含生物医学研究", count: biomedCount });
  if (engCount > 0) options.push({ scope: "engineering", label: "工业工程与硬件线束", count: engCount });
  return options.length >= 2 ? options : [];
}
