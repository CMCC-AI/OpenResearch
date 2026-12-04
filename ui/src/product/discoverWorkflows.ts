import type { DiscoveryScope, LiteratureHit, LiteratureSource } from "../api";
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
