import { m } from "../paraglide/messages.js";
import type {
  AnchorHighlight,
  BuildGraphResponse,
  DiscoveryScope,
  GraphEdge,
  GraphNode,
  LiteratureHit,
  LiteratureSource,
  SemanticClusterItem,
} from "../api";
import { alphaxivPaperUrl } from "../components/litSourceUrls.ts";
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
  if (source === "alphaxiv") return alphaxivPaperUrl(id);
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
    ? m.disc_wf_compare_hdr_q({ query: query.trim(), count: papers.length })
    : m.disc_wf_compare_hdr({ count: papers.length });

  const items = papers.map((paper, idx) => {
    const authors =
      paper.authors && paper.authors.length > 0
        ? paper.authors.slice(0, 4).join(", ") + (paper.authors.length > 4 ? m.disc_wf_et_al() : "")
        : m.disc_wf_unknown_authors();
    const meta = [
      m.disc_wf_source({ source: SOURCE_LABELS[paper.source] ?? paper.source }),
      paper.publicationDate ? m.disc_wf_date({ date: paper.publicationDate }) : null,
      paper.venue ? m.disc_wf_venue({ venue: paper.venue }) : null,
      paper.citations !== undefined ? m.disc_wf_citations({ count: paper.citations }) : null,
    ]
      .filter(Boolean)
      .join(" | ");
    const links = [
      m.disc_wf_url({ url: paperDirectUrl(paper.source, paper.id) }),
      paper.oaUrl ? m.disc_wf_oa({ url: paper.oaUrl }) : null,
      paper.githubRepo ? m.disc_wf_code({ url: paper.githubRepo }) : null,
    ]
      .filter(Boolean)
      .join(" | ");
    const summary = (paper.tldr || paper.abstract || "").replace(/\s+/g, " ").trim().slice(0, 320);

    return [
      `[${idx + 1}] ${paper.title}`,
      `- ${m.disc_wf_authors({ authors })}`,
      `- ${m.disc_wf_meta({ meta })}`,
      `- ${m.disc_wf_links({ links })}`,
      summary ? `- ${m.disc_wf_abstract({ abs: `${summary}${summary.length >= 320 ? "…" : ""}` })}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  });

  return [
    header,
    "",
    ...items,
    "",
    m.disc_wf_compare_out(),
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
    m.disc_wf_md_source({ source: SOURCE_LABELS[paper.source] ?? paper.source, id: paper.id }),
    m.disc_wf_md_url({ url: paperDirectUrl(paper.source, paper.id) }),
  ];
  if (paper.publicationDate) lines.push(m.disc_wf_md_date({ date: paper.publicationDate }));
  if (paper.authors && paper.authors.length > 0) {
    lines.push(m.disc_wf_md_authors({ authors: paper.authors.join(", ") }));
  }
  if (paper.venue) lines.push(m.disc_wf_md_venue({ venue: paper.venue }));
  if (paper.citations !== undefined) lines.push(m.disc_wf_md_citations({ count: paper.citations }));
  if (paper.doi) lines.push(`- **DOI**: ${paper.doi}`);
  if (paper.arxivId) lines.push(`- **arXiv**: ${paper.arxivId}`);
  if (paper.oaUrl) lines.push(m.disc_wf_md_oa({ url: paper.oaUrl }));
  if (paper.githubRepo) lines.push(m.disc_wf_md_code({ url: paper.githubRepo }));
  if (paper.topics && paper.topics.length > 0) {
    lines.push(m.disc_wf_md_topics({ topics: paper.topics.join(", ") }));
  }
  if (paper.tldr) {
    lines.push("", "## TL;DR", "", paper.tldr);
  }
  if (paper.abstract) {
    lines.push("", m.disc_wf_md_abstract(), "", paper.abstract);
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
  label: Exclude<DisciplineCategory, "all"> | string;
  query: string;
  scope: DiscoveryScope;
  description: string;
}

export const DISCIPLINE_RADAR_PRESETS: DisciplineRadarPreset[] = [
  {
    id: "ai-agent",
    get label() { return m.disc_wf_preset_ai_label(); },
    query: "coding agent harness LLM",
    scope: "ai",
    get description() { return m.disc_wf_preset_ai_desc(); },
  },
  {
    id: "embodied",
    get label() { return m.disc_wf_preset_embodied_label(); },
    query: "embodied AI robotics world model",
    scope: "ai",
    get description() { return m.disc_wf_preset_embodied_desc(); },
  },
  {
    id: "compute-grid",
    get label() { return m.disc_wf_preset_grid_label(); },
    query: "data center power grid scheduling optimization",
    scope: "engineering",
    get description() { return m.disc_wf_preset_grid_desc(); },
  },
  {
    id: "industrial",
    get label() { return m.disc_wf_preset_ind_label(); },
    query: "industrial process optimization surrogate model",
    scope: "engineering",
    get description() { return m.disc_wf_preset_ind_desc(); },
  },
  {
    id: "safety",
    get label() { return m.disc_wf_preset_safety_label(); },
    query: "LLM agent safety red teaming alignment",
    scope: "ai",
    get description() { return m.disc_wf_preset_safety_desc(); },
  },
  {
    id: "trustworthy",
    get label() { return m.disc_wf_preset_trust_label(); },
    query: "scientific reasoning verification hallucination",
    scope: "ai",
    get description() { return m.disc_wf_preset_trust_desc(); },
  },
  {
    id: "precision-health",
    get label() { return m.disc_wf_preset_health_label(); },
    query: "protein design multimodal biomedical",
    scope: "biomed",
    get description() { return m.disc_wf_preset_health_desc(); },
  },
];

const GENERIC_PROJECT_NAMES = new Set([
  "default",
  "test",
  "demo",
  "project",
  "new project",
  "untitled",
  "\u65b0\u5efa\u9879\u76ee", // i18n-legacy-cjk
  "\u9ed8\u8ba4\u9879\u76ee", // i18n-legacy-cjk
  "\u6d4b\u8bd5", // i18n-legacy-cjk
]);

export function deriveProjectRadarQuery(projectName?: string | null): string {
  const trimmed = (projectName ?? "").trim();
  if (!trimmed || trimmed.length < 2) return "agent harness LLM";
  if (GENERIC_PROJECT_NAMES.has(trimmed.toLowerCase())) return "agent harness LLM";
  return trimmed;
}

export type PaperCategoryKind = "survey" | "benchmark" | "method";

function extractAbstractEdgeSentences(abstractText: string): string {
  const sentences = abstractText
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
  if (sentences.length <= 3) return sentences.join(" ").toLowerCase();
  return [...sentences.slice(0, 2), sentences[sentences.length - 1]].join(" ").toLowerCase();
}

export function classifyPaperType(
  paper: Pick<LiteratureHit, "title" | "abstract" | "topics" | "venue">,
): PaperCategoryKind {
  const titleLower = paper.title.toLowerCase();
  const venueLower = (paper.venue ?? "").toLowerCase();
  const edgeLower = extractAbstractEdgeSentences(paper.abstract);

  const isConsumerReview = /\b(dog harness|led harness|no pull|radpaws|pet|buying guide|product review)\b/.test(
    `${titleLower} ${edgeLower}`,
  );
  if (isConsumerReview) {
    return "method";
  }

  const hasSurveyVenue =
    /\b(annual review|computing surveys|communications surveys|nature reviews|trends in )\b/.test(venueLower);
  const hasExplicitSurveyTitle =
    /\b(survey|taxonomy|roadmap|state[- ]of[- ]the[- ]art|systematic review|scoping review|literature review|meta-analysis|narrative review|critical review|umbrella review|mini-?review)\b/.test(
      titleLower,
    )
    || /\b(?:a|an|the|annual|comprehensive|systematic|scoping|narrative|critical)\s+review\b|\breview\s+(?:of|on)\b|:\s*a\s+review\b/.test(
      titleLower,
    );
  const hasSurveySelfClaim =
    /\b(this|our|the present)\s+(?:paper\s+(?:presents|provides)\s+a\s+)?(?:comprehensive\s+|systematic\s+|scoping\s+|narrative\s+|critical\s+)?(survey|literature review|systematic review|scoping review|taxonomy|meta-analysis)\b/.test(
      edgeLower,
    )
    || /\bwe\s+(present|provide|conduct|offer|compile)\s+a\s+(?:comprehensive\s+|systematic\s+|first\s+|unified\s+)?(survey|review|taxonomy|overview)\b/.test(
      edgeLower,
    )
    || /\bin\s+this\s+(survey|review)\b/.test(edgeLower)
    || /\bwe\s+survey\s+(?:recent|existing|the|current)\b/.test(edgeLower)
    || /\bthis\s+survey\b/.test(edgeLower);

  if (hasSurveyVenue || hasExplicitSurveyTitle || hasSurveySelfClaim) {
    return "survey";
  }

  const hasBenchTitle =
    /\b(benchmark|benchmarks|leaderboard|testbed|evaluation\s+(?:suite|benchmark|framework|dataset)|challenge\s+dataset)\b/.test(
      titleLower,
    )
    || (/(?:^|[\s:\-/])bench(?:$|[\s:\-/])/.test(titleLower)
      && !/\b(workbench|bench-to-bedside|lab bench)\b/.test(titleLower))
    || (/\b(dataset|corpus)\b/.test(titleLower) && !/\bon\s+the\s+[a-z0-9_-]+\s+dataset\b/.test(titleLower));

  const hasBenchmarkSelfIntro =
    /\bwe\s+(introduce|present|propose|release|construct|build|create|curate|design|develop)\s+(?:[a-z0-9_-]+\s+){0,3}(benchmark|evaluation\s+suite|benchmark\s+suite|dataset|leaderboard|testbed)\b/.test(
      edgeLower,
    )
    || /\b(this\s+paper|we)\s+(introduces?|presents?|proposes?)\s+[a-z0-9_-]*-?bench\b/.test(edgeLower)
    || /\bis\s+a\s+(?:new\s+|novel\s+|first\s+|large-scale\s+|comprehensive\s+|open\s+)?(benchmark|evaluation\s+suite|dataset|leaderboard)\b/.test(
      edgeLower,
    );

  if (hasBenchTitle || hasBenchmarkSelfIntro) {
    return "benchmark";
  }
  return "method";
}

const TOP_VENUES: { pattern: RegExp; badge: string }[] = [
  { pattern: /\bnature\b/i, get badge() { return m.disc_badge_nature(); } },
  { pattern: /\bscience\b/i, get badge() { return m.disc_badge_science(); } },
  { pattern: /\bcell\b/i, get badge() { return m.disc_badge_cell(); } },
  { pattern: /\blancet\b|\bnew england journal of medicine\b|\bnejm\b/i, get badge() { return m.disc_badge_med(); } },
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
      ? paper.authors.slice(0, 3).join(", ") + (paper.authors.length > 3 ? m.disc_wf_et_al() : "")
      : m.disc_wf_unknown_anon();
  const year = paper.publicationDate?.slice(0, 4) || "2026";
  const venue = paper.venue || SOURCE_LABELS[paper.source] || paper.source;
  const tag = paper.arxivId ? "[EB/OL]" : "[J/OL]";
  const url = paperDirectUrl(paper.source, paper.id);
  const doiPart = paper.doi ? ` DOI:${paper.doi}.` : "";
  return `${authors}. ${paper.title}${tag}. ${venue}, ${year}.${doiPart} ${url}`;
}

export function buildDeepReadPrompt(paper: LiteratureHit): string {
  const links = [
    m.disc_wf_url({ url: paperDirectUrl(paper.source, paper.id) }),
    paper.oaUrl ? `PDF/OA：${paper.oaUrl}` : null,
    paper.githubRepo ? m.disc_wf_code({ url: paper.githubRepo }) : null,
  ]
    .filter(Boolean)
    .join(" | ");
  return [
    m.disc_wf_deep_title({ title: paper.title }),
    `- ${m.disc_wf_authors({ authors: paper.authors?.join(", ") || m.disc_wf_unknown_anon() })}`,
    m.disc_wf_deep_venue({ date: paper.publicationDate || m.disc_wf_unknown_date(), venue: paper.venue || SOURCE_LABELS[paper.source] }),
    `- ${m.disc_wf_links({ links })}`,
    paper.abstract ? m.disc_wf_deep_ref({ abs: paper.abstract.slice(0, 800) }) : "",
    m.disc_wf_deep_ask(),
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildBriefFollowUpPrompt(query: string, briefText: string): string {
  return [
    m.disc_wf_followup_hdr({ query: query || m.disc_pack_default_topic() }),
    "",
    briefText.slice(0, 2000),
    "",
    m.disc_wf_followup_ask(),
  ].join("\n");
}

export function briefToMarkdownFile(query: string, briefText: string): File {
  const slug = sanitizeSlug(query || "research-brief");
  const content = m.disc_wf_brief_md({ query: query || m.disc_pack_default_topic(), text: briefText });
  return new File([content], `briefs/${slug}-brief.md`, { type: "text/markdown" });
}

export function buildTopicRadarWorkflow(query: string, scope: DiscoveryScope): WorkflowDraftInput {
  const cleanQuery = query.trim();
  const scopeLabel =
    scope === "ai" ? m.disc_scope_ai() : scope === "biomed" ? m.disc_scope_biomed() : scope === "engineering" ? m.disc_scope_eng() : m.disc_scope_all();
  const tasks: WorkflowTask[] = [
    {
      id: "radar-fetch",
      role: "as-asset-auditor",
      brief: m.disc_wf_topic_brief1({ query: cleanQuery, scope: scopeLabel }),
      dependsOn: [],
      outputs: ["radar/new_papers.md"],
    },
    {
      id: "radar-analyze",
      role: "as-result-analyst",
      brief: m.disc_wf_topic_brief2({ query: cleanQuery }),
      dependsOn: ["radar-fetch"],
      outputs: ["radar/trend_delta.md"],
    },
    {
      id: "radar-brief",
      role: "as-evidence-writer",
      brief: m.disc_wf_topic_brief3({ query: cleanQuery }),
      dependsOn: ["radar-analyze"],
      outputs: ["radar/weekly_digest.md"],
      gateDownstream: true,
    },
  ];
  return {
    name: m.disc_wf_track_name({ query: cleanQuery.slice(0, 24) }),
    objective: m.disc_wf_track_obj({ query: cleanQuery, scope: scopeLabel }),
    summary: m.disc_wf_track_sum({ query: cleanQuery }),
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
  let otherCount = 0;

  for (const p of papers) {
    const text = `${p.title} ${p.abstract} ${(p.topics ?? []).join(" ")}`.toLowerCase();
    if (
      p.source === "huggingface"
      || p.source === "dblp"
      || p.source === "alphaxiv"
      || /\b(llm|agent|language model|coding|software|benchmark|neural|transformer|robotics)\b/.test(text)
    ) {
      aiCount += 1;
    } else if (
      p.source === "pubmed"
      || p.source === "europepmc"
      || p.source === "biorxiv"
      || /\b(patient|clinical|tumor|cancer|immune|protein|cell|gene|therapy|medical|rehabilitation)\b/.test(text)
    ) {
      biomedCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const options: DisambiguationOption[] = [];
  if (aiCount > 0) options.push({ scope: "ai", label: m.disc_scope_ai_only(), count: aiCount });
  if (biomedCount > 0) options.push({ scope: "biomed", label: m.disc_scope_biomed(), count: biomedCount });
  if (otherCount > 0) options.push({ scope: "engineering", label: m.disc_scope_eng_other(), count: otherCount });
  return options.length >= 2 ? options : [];
}

export function formatBatchBibtex(papers: LiteratureHit[]): string {
  return papers.map((paper) => formatBibtex(paper)).join("\n\n");
}

export function starterRoadmapToMarkdownFile(
  query: string,
  anchors: AnchorHighlight[],
  starterPapers: LiteratureHit[],
): File {
  const slug = sanitizeSlug(query || "reading-roadmap");
  const lines: string[] = [
    m.disc_wf_starter_title({ query: query || m.disc_pack_default_topic() }),
    "",
  ];
  if (anchors.length > 0) {
    lines.push(m.disc_wf_starter_anchors(), "");
    for (const anchor of anchors) {
      lines.push(
        `- **${anchor.title}** (${anchor.year ?? m.disc_wf_unknown_year()}, ${m.disc_wf_starter_cited_by({ count: anchor.citedByCount })}) — https://openalex.org/${anchor.id}`,
      );
    }
    lines.push("");
  }
  if (starterPapers.length > 0) {
    lines.push(m.disc_wf_starter_papers(), "");
    for (const paper of starterPapers) {
      lines.push(
        `- **${paper.title}** (${paper.publicationDate ?? m.disc_wf_unknown_date()}) — ${paperDirectUrl(paper.source, paper.id)}`,
      );
    }
    lines.push("");
  }
  return new File([lines.join("\n")], `roadmap/${slug}-roadmap.md`, { type: "text/markdown" });
}

export function applySemanticClustersToGraph(
  graphData: BuildGraphResponse,
  semanticClusters: SemanticClusterItem[],
  query?: string,
): BuildGraphResponse {
  if (semanticClusters.length === 0) return graphData;

  const baseNodes = graphData.graph.nodes.filter((n) => n.kind !== "topic");
  const baseEdges = graphData.graph.edges.filter((e) => e.kind !== "belongs_to");
  const paperNodesByIndex = new Map<number, GraphNode>();
  const updatedNodes = baseNodes.map((node) => {
    const copy = { ...node };
    if (copy.paperIndex !== undefined) {
      paperNodesByIndex.set(copy.paperIndex, copy);
    }
    return copy;
  });

  const newTopicNodes: GraphNode[] = [];
  const newEdges: GraphEdge[] = [];
  const clusters = semanticClusters.map((cluster) => {
    const repKeys: string[] = [];
    for (const idx of cluster.paperIndices) {
      const node = updatedNodes.find((n) => n.paperIndex === idx);
      if (node) {
        node.clusterId = cluster.id;
        node.clusterLabel = cluster.label;
        if (repKeys.length < 3) repKeys.push(node.key);
      }
    }
    const topicKey = `topic:${cluster.id}`;
    newTopicNodes.push({
      key: topicKey,
      source: "openalex",
      id: cluster.id,
      title: cluster.label,
      clusterId: cluster.id,
      clusterLabel: cluster.label,
      kind: "topic",
      hasCode: false,
      hasOa: false,
      count: cluster.count,
    });
    for (const idx of cluster.paperIndices) {
      const targetNode = paperNodesByIndex.get(idx);
      if (targetNode) {
        newEdges.push({
          id: `topic-paper-${cluster.id}-${idx}`,
          source: topicKey,
          target: targetNode.key,
          kind: "belongs_to",
          weight: 1,
        });
      }
    }
    return {
      id: cluster.id,
      label: cluster.label,
      count: cluster.count,
      representativeKeys: repKeys,
      paperIndices: cluster.paperIndices,
    };
  });

  const qLabel = query?.trim();
  const nonOther = clusters.filter((c) => c.id !== "other");
  if (qLabel && nonOther.length >= 2) {
    newTopicNodes.unshift({
      key: "query:root",
      source: "openalex",
      id: qLabel,
      title: qLabel,
      clusterId: "root",
      clusterLabel: m.disc_node_topic(),
      kind: "topic",
      hasCode: false,
      hasOa: false,
      count: graphData.summary.totalPapers,
    });
    for (const c of nonOther) {
      newEdges.push({
        id: `root-topic-${c.id}`,
        source: "query:root",
        target: `topic:${c.id}`,
        kind: "belongs_to",
        weight: 2,
        label: m.disc_edge_subtopic(),
      });
    }
  }

  return {
    graph: {
      nodes: [...updatedNodes, ...newTopicNodes],
      edges: [...baseEdges, ...newEdges],
      clusters,
    },
    summary: {
      ...graphData.summary,
      clusters,
      clusterMode: "llm",
    },
  };
}
