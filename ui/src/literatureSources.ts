import type { LitSource } from "./orxCommand";

export const literatureSources: { id: LitSource; name: string; description: string; url: string }[] = [
  { id: "alphaxiv", name: "arXiv", description: "发现 arXiv 论文、社区评价与全文相关片段。", url: "https://www.alphaxiv.org/" },
  { id: "openalex", name: "OpenAlex", description: "覆盖跨学科论文、作者、机构与引用关系。", url: "https://openalex.org/" },
  { id: "biorxiv", name: "bioRxiv", description: "聚焦生命科学预印本，通过 OpenAlex 检索相关文献。", url: "https://www.biorxiv.org/" },
  { id: "pubmed", name: "PubMed", description: "通过 NCBI 检索生物医学与生命科学文献、摘要及原文链接。", url: "https://pubmed.ncbi.nlm.nih.gov/" },
  { id: "semanticscholar", name: "Semantic Scholar", description: "覆盖 2 亿+ 跨学科学术论文，提供引用统计与 AI 一句话总结（TL;DR）。", url: "https://www.semanticscholar.org/" },
  { id: "huggingface", name: "HF Papers", description: "聚焦 AI 与开源前沿论文，聚合社区点赞热度、AI 摘要与 GitHub 开源仓库。", url: "https://huggingface.co/papers" },
  { id: "europepmc", name: "Europe PMC", description: "检索欧洲生物医学与生命科学文献，提供大量 Open Access 全文链接。", url: "https://europepmc.org/" },
  { id: "dblp", name: "DBLP", description: "计算机科学权威书目数据库，覆盖顶会、期刊与作者索引。", url: "https://dblp.org/" },
  { id: "crossref", name: "Crossref", description: "全球权威 DOI 注册元数据机构，提供跨出版商题录与引用统计。", url: "https://www.crossref.org/" },
  { id: "core", name: "CORE", description: "聚合全球开源仓储与高校机构库中的开放获取（OA）论文及 PDF。", url: "https://core.ac.uk/" },
  { id: "unpaywall", name: "Unpaywall", description: "定位合法开放获取论文版本与 OA PDF 直链，快速打通全文阅读。", url: "https://unpaywall.org/" },
];

// These entries open the publisher's search; they are not API search adapters.
export const externalLiteratureSources = [
  { id: "ieee", name: "IEEE Xplore", description: "面向电子、电气、通信与计算机等领域，提供期刊论文、会议论文及技术标准。", url: "https://ieeexplore.ieee.org/" },
  { id: "cnki", name: "中国知网（CNKI）", description: "中文学术文献平台，覆盖期刊论文、学位论文和会议论文等资源。", url: "https://www.cnki.net/" },
] as const;
