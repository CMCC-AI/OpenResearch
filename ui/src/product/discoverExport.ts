import { m } from "../paraglide/messages.js";
import type {
  DeterministicBrief,
  DiscoveryScope,
  GraphEdge,
  GraphNode,
  LiteratureHit,
  LiteratureSource,
  PaperGraph,
} from "../api";
import type { DiscoverGraphExtrasSnapshot } from "./discoverHistoryStore";
import { formatBatchBibtex, paperSelectionKey } from "./discoverWorkflows.ts";

export interface ExportPalette {
  background: string;
  surface: string;
  text: string;
  subtext: string;
  muted: string;
  border: string;
  borderVariant: string;
  primary: string;
  primarySubtle: string;
  accentBlue: string;
  accentBlueSubtle: string;
  accentGreen: string;
  accentGreenSubtle: string;
  accentAmber: string;
  accentAmberSubtle: string;
  accentPurple: string;
  accentPurpleSubtle: string;
  backdrop: string;
}

const FALLBACK_PALETTE: ExportPalette = {
  background: "white",
  surface: "whitesmoke",
  text: "midnightblue",
  subtext: "dimgray",
  muted: "slategray",
  border: "lightgray",
  borderVariant: "gainsboro",
  primary: "royalblue",
  primarySubtle: "aliceblue",
  accentBlue: "steelblue",
  accentBlueSubtle: "aliceblue",
  accentGreen: "seagreen",
  accentGreenSubtle: "honeydew",
  accentAmber: "darkorange",
  accentAmberSubtle: "cornsilk",
  accentPurple: "rebeccapurple",
  accentPurpleSubtle: "lavender",
  backdrop: "whitesmoke",
};

const SOURCE_LABELS: Record<LiteratureSource, string> = {
  alphaxiv: "arXiv",
  openalex: "OpenAlex",
  biorxiv: "bioRxiv",
  pubmed: "PubMed",
  semanticscholar: "Semantic Scholar",
  huggingface: "HF Papers",
  europepmc: "Europe PMC",
  dblp: "DBLP",
  crossref: "Crossref",
  core: "CORE",
  unpaywall: "Unpaywall",
};

const SCOPE_LABELS: Record<DiscoveryScope, string> = {
  get all() { return m.disc_scope_all(); },
  get ai() { return m.disc_scope_ai(); },
  get biomed() { return m.disc_scope_biomed(); },
  get engineering() { return m.disc_scope_eng(); },
};

function readCssVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

export function resolveExportPalette(): ExportPalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return FALLBACK_PALETTE;
  }
  try {
    const cs = getComputedStyle(document.documentElement);
    return {
      background: readCssVar(cs, "--background", FALLBACK_PALETTE.background),
      surface: readCssVar(cs, "--surface", FALLBACK_PALETTE.surface),
      text: readCssVar(cs, "--text", FALLBACK_PALETTE.text),
      subtext: readCssVar(cs, "--subtext", FALLBACK_PALETTE.subtext),
      muted: readCssVar(cs, "--muted", FALLBACK_PALETTE.muted),
      border: readCssVar(cs, "--border", FALLBACK_PALETTE.border),
      borderVariant: readCssVar(cs, "--border-variant", FALLBACK_PALETTE.borderVariant),
      primary: readCssVar(cs, "--primary", FALLBACK_PALETTE.primary),
      primarySubtle: readCssVar(cs, "--primary-subtle", FALLBACK_PALETTE.primarySubtle),
      accentBlue: readCssVar(cs, "--accent-blue", FALLBACK_PALETTE.accentBlue),
      accentBlueSubtle: readCssVar(cs, "--accent-blue-subtle", FALLBACK_PALETTE.accentBlueSubtle),
      accentGreen: readCssVar(cs, "--accent-green", FALLBACK_PALETTE.accentGreen),
      accentGreenSubtle: readCssVar(cs, "--accent-green-subtle", FALLBACK_PALETTE.accentGreenSubtle),
      accentAmber: readCssVar(cs, "--accent-amber", FALLBACK_PALETTE.accentAmber),
      accentAmberSubtle: readCssVar(cs, "--accent-amber-subtle", FALLBACK_PALETTE.accentAmberSubtle),
      accentPurple: readCssVar(cs, "--accent-purple", FALLBACK_PALETTE.accentPurple),
      accentPurpleSubtle: readCssVar(cs, "--accent-purple-subtle", FALLBACK_PALETTE.accentPurpleSubtle),
      backdrop: readCssVar(cs, "--surface", FALLBACK_PALETTE.backdrop),
    };
  } catch {
    return FALLBACK_PALETTE;
  }
}

export function sanitizeExportFilename(
  raw: string,
  fallback = "paper-discover",
): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function isSafeHttpUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

import { alphaxivPaperUrl } from "../components/litSourceUrls.ts";

export function paperLinkUrl(source: LiteratureSource, id: string): string {
  if (id.startsWith("http://") || id.startsWith("https://")) return id;
  if (source === "alphaxiv") return alphaxivPaperUrl(id);
  if (source === "pubmed") return `https://pubmed.ncbi.nlm.nih.gov/${id}/`;
  if (source === "huggingface") return `https://huggingface.co/papers/${id}`;
  if (source === "semanticscholar") return `https://www.semanticscholar.org/paper/${id}`;
  if (source === "openalex") return `https://openalex.org/${id}`;
  if (source === "crossref" || source === "unpaywall" || source === "biorxiv") {
    return `https://doi.org/${id}`;
  }
  return `https://api.core.ac.uk/v3/works/${encodeURIComponent(id)}`;
}

export function nodeExternalUrl(node: GraphNode): string | null {
  if (isSafeHttpUrl(node.url)) return node.url;
  if (node.kind === "paper" || node.kind === "anchor") {
    const url = paperLinkUrl(node.source, node.id);
    return isSafeHttpUrl(url) ? url : null;
  }
  if (node.kind === "artifact") {
    if (isSafeHttpUrl(node.githubRepo)) return node.githubRepo;
    if (isSafeHttpUrl(node.oaUrl)) return node.oaUrl;
  }
  return null;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  const words = normalized.split(" ");
  const lines: string[] = [];
  let current = "";

  const pushChunk = (chunk: string) => {
    let rest = chunk;
    while (rest.length > maxCharsPerLine) {
      if (lines.length + 1 >= maxLines) {
        lines.push(`${rest.slice(0, Math.max(1, maxCharsPerLine - 1))}…`);
        return false;
      }
      lines.push(rest.slice(0, maxCharsPerLine));
      rest = rest.slice(maxCharsPerLine);
    }
    current = rest;
    return true;
  };

  for (const word of words) {
    if (!current) {
      if (word.length > maxCharsPerLine) {
        if (!pushChunk(word)) return lines;
      } else {
        current = word;
      }
      continue;
    }
    const candidate = `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (lines.length + 1 >= maxLines) {
        lines.push(`${current.slice(0, Math.max(1, maxCharsPerLine - 1))}…`);
        return lines;
      }
      lines.push(current);
      current = "";
      if (word.length > maxCharsPerLine) {
        if (!pushChunk(word)) return lines;
      } else {
        current = word;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function exportNodeSize(kind: GraphNode["kind"]): { width: number; height: number } {
  switch (kind) {
    case "topic":
      return { width: 212, height: 74 };
    case "artifact":
      return { width: 196, height: 66 };
    case "author":
      return { width: 184, height: 48 };
    default:
      return { width: 244, height: 100 };
  }
}

export function resolveExportPositions(
  nodes: GraphNode[],
  existingPositions?: Record<string, { x: number; y: number }>,
): Record<string, { x: number; y: number }> {
  const result: Record<string, { x: number; y: number }> = {};
  const existingCount = existingPositions
    ? nodes.filter((n) => Boolean(existingPositions[n.key])).length
    : 0;

  if (existingPositions && nodes.length > 0 && existingCount >= Math.ceil(nodes.length * 0.8)) {
    let maxY = 0;
    for (const n of nodes) {
      const pos = existingPositions[n.key];
      if (pos) {
        result[n.key] = { x: pos.x, y: pos.y };
        if (pos.y > maxY) maxY = pos.y;
      }
    }
    let missingIdx = 0;
    for (const n of nodes) {
      if (!result[n.key]) {
        result[n.key] = {
          x: (missingIdx % 4) * 280,
          y: maxY + 140 + Math.floor(missingIdx / 4) * 124,
        };
        missingIdx += 1;
      }
    }
    return result;
  }

  const topics = nodes.filter((n) => n.kind === "topic");
  const corePapers = nodes
    .filter((n) => n.kind === "paper" || n.kind === "anchor")
    .sort((a, b) => a.clusterId.localeCompare(b.clusterId) || (b.citations ?? 0) - (a.citations ?? 0));
  const entities = nodes.filter((n) => n.kind === "artifact" || n.kind === "author");

  topics.forEach((n, idx) => {
    result[n.key] = { x: 0, y: idx * 105 };
  });

  const paperCols = corePapers.length > 10 ? 2 : 1;
  const colRows = Math.max(1, Math.ceil(corePapers.length / paperCols));
  corePapers.forEach((n, idx) => {
    const col = Math.floor(idx / colRows);
    const row = idx % colRows;
    result[n.key] = {
      x: 310 + col * 290,
      y: row * 126,
    };
  });

  const entityX = 310 + paperCols * 290;
  entities.forEach((n, idx) => {
    result[n.key] = { x: entityX, y: idx * 94 };
  });

  return result;
}

function edgeColors(kind: GraphEdge["kind"], palette: ExportPalette) {
  switch (kind) {
    case "cites":
      return { stroke: palette.primary, width: 2, arrow: true, dash: "" };
    case "co_cited":
      return { stroke: palette.accentBlue, width: 1.5, arrow: false, dash: "" };
    case "improves":
    case "extends":
      return { stroke: palette.accentGreen, width: 2, arrow: true, dash: "" };
    case "compares":
    case "contrasts":
      return { stroke: palette.accentPurple, width: 1.8, arrow: false, dash: "5 4" };
    case "implements":
    case "evaluates_on":
      return { stroke: palette.accentAmber, width: 1.5, arrow: true, dash: "" };
    case "authored":
    case "shared_author":
      return { stroke: palette.accentAmber, width: 1.3, arrow: false, dash: "4 4" };
    default:
      return { stroke: palette.border, width: 1.2, arrow: false, dash: "" };
  }
}

function nodeColors(node: GraphNode, palette: ExportPalette) {
  if (node.kind === "topic") {
    const isRoot = node.key === "query:root";
    return {
      fill: isRoot ? palette.primarySubtle : palette.accentBlueSubtle,
      stroke: isRoot ? palette.primary : palette.accentBlue,
      badgeFill: palette.background,
      badgeText: isRoot ? palette.primary : palette.accentBlue,
      dash: "",
      rx: 12,
    };
  }
  if (node.kind === "anchor") {
    return {
      fill: palette.surface,
      stroke: palette.primary,
      badgeFill: palette.primarySubtle,
      badgeText: palette.primary,
      dash: "5 3",
      rx: 12,
    };
  }
  if (node.kind === "artifact") {
    return {
      fill: palette.accentAmberSubtle,
      stroke: palette.accentAmber,
      badgeFill: palette.background,
      badgeText: palette.accentAmber,
      dash: "",
      rx: 12,
    };
  }
  if (node.kind === "author") {
    return {
      fill: palette.accentPurpleSubtle,
      stroke: palette.accentPurple,
      badgeFill: palette.background,
      badgeText: palette.accentPurple,
      dash: "",
      rx: 24,
    };
  }
  return {
    fill: palette.background,
    stroke: palette.border,
    badgeFill: palette.primarySubtle,
    badgeText: palette.primary,
    dash: "",
    rx: 12,
  };
}

export function buildGraphSvg({
  nodes,
  edges,
  positions,
  query,
  palette = resolveExportPalette(),
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  positions?: Record<string, { x: number; y: number }>;
  query: string;
  palette?: ExportPalette;
}): string {
  const resolvedPos = resolveExportPositions(nodes, positions);
  const nodeMap = new Map(nodes.map((n) => [n.key, n]));

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const n of nodes) {
    const p = resolvedPos[n.key] ?? { x: 0, y: 0 };
    const sz = exportNodeSize(n.kind);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + sz.width);
    maxY = Math.max(maxY, p.y + sz.height);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 640;
    maxY = 360;
  }

  const padX = 48;
  const headerH = 56;
  const padBottom = 48;
  const offsetX = padX - minX;
  const offsetY = headerH + 20 - minY;
  const width = Math.max(640, Math.ceil(maxX - minX + padX * 2));
  const height = Math.max(360, Math.ceil(maxY - minY + headerH + 20 + padBottom));

  const validEdges = edges.filter(
    (e) => e.source !== e.target && nodeMap.has(e.source) && nodeMap.has(e.target),
  );

  const markerDefs = [
    { id: "arrow-primary", color: palette.primary },
    { id: "arrow-green", color: palette.accentGreen },
    { id: "arrow-amber", color: palette.accentAmber },
    { id: "arrow-border", color: palette.border },
  ]
    .map(
      (m) =>
        `<marker id="${m.id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${escapeXml(m.color)}" /></marker>`,
    )
    .join("");

  const edgeSvg = validEdges
    .map((e) => {
      const src = nodeMap.get(e.source)!;
      const dst = nodeMap.get(e.target)!;
      const sp = resolvedPos[src.key] ?? { x: 0, y: 0 };
      const dp = resolvedPos[dst.key] ?? { x: 0, y: 0 };
      const sSize = exportNodeSize(src.kind);
      const dSize = exportNodeSize(dst.kind);
      const x1 = sp.x + offsetX + sSize.width;
      const y1 = sp.y + offsetY + sSize.height / 2;
      const x2 = dp.x + offsetX;
      const y2 = dp.y + offsetY + dSize.height / 2;
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
      const pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const st = edgeColors(e.kind, palette);
      const markerId =
        !st.arrow
          ? ""
          : e.kind === "cites"
            ? "url(#arrow-primary)"
            : e.kind === "improves" || e.kind === "extends"
              ? "url(#arrow-green)"
              : e.kind === "implements" || e.kind === "evaluates_on"
                ? "url(#arrow-amber)"
                : "url(#arrow-border)";
      const dashAttr = st.dash ? ` stroke-dasharray="${st.dash}"` : "";
      const markerAttr = markerId ? ` marker-end="${markerId}"` : "";
      const midX = ((x1 + x2) / 2).toFixed(1);
      const midY = ((y1 + y2) / 2 - 4).toFixed(1);
      const labelEl = e.label
        ? `<text x="${midX}" y="${midY}" text-anchor="middle" font-size="10" fill="${escapeXml(palette.subtext)}">${escapeXml(e.label)}</text>`
        : "";
      return `<g><path d="${pathD}" fill="none" stroke="${escapeXml(st.stroke)}" stroke-width="${st.width}" stroke-opacity="0.82"${dashAttr}${markerAttr} />${labelEl}</g>`;
    })
    .join("\n");

  const nodeSvg = nodes
    .map((n) => {
      const p = resolvedPos[n.key] ?? { x: 0, y: 0 };
      const sz = exportNodeSize(n.kind);
      const x = p.x + offsetX;
      const y = p.y + offsetY;
      const nc = nodeColors(n, palette);
      const badgeLabel =
        n.kind === "topic"
          ? n.key === "query:root"
            ? m.disc_node_root()
            : m.disc_node_topic()
          : n.kind === "anchor"
            ? m.disc_node_anchor()
            : n.kind === "artifact"
              ? n.artifactType === "benchmark"
                ? m.disc_node_benchmark()
                : n.artifactType === "method"
                  ? m.disc_node_method()
                  : m.disc_node_repo()
              : n.kind === "author"
                ? m.disc_node_author()
                : n.paperIndex !== undefined
                  ? `[${n.paperIndex + 1}] ${SOURCE_LABELS[n.source] ?? n.source}`
                  : SOURCE_LABELS[n.source] ?? n.source;

      const titleLines = wrapLines(n.title, n.kind === "paper" || n.kind === "anchor" ? 28 : 22, 2);
      const metaParts: string[] = [];
      if (n.year) metaParts.push(n.year);
      if (n.citations !== undefined) metaParts.push(m.disc_count_citations({ count: n.citations }));
      if (n.hasCode) metaParts.push(m.disc_has_code());
      if (n.hasOa) metaParts.push("OA");
      if (n.count !== undefined && metaParts.length === 0) metaParts.push(m.disc_count_papers({ count: n.count }));

      const titleText = titleLines
        .map(
          (line, idx) =>
            `<text x="${(x + 12).toFixed(1)}" y="${(y + (n.kind === "author" ? 28 : 42) + idx * 16).toFixed(1)}" font-size="12" font-weight="600" fill="${escapeXml(palette.text)}">${escapeXml(line)}</text>`,
        )
        .join("");

      const dashAttr = nc.dash ? ` stroke-dasharray="${nc.dash}"` : "";
      const headerLine =
        n.kind === "author"
          ? ""
          : `<text x="${(x + 12).toFixed(1)}" y="${(y + 20).toFixed(1)}" font-size="10.5" font-weight="600" fill="${escapeXml(nc.badgeText)}">${escapeXml(badgeLabel)}</text>`;
      const metaLine =
        metaParts.length > 0 && n.kind !== "author"
          ? `<text x="${(x + 12).toFixed(1)}" y="${(y + sz.height - 11).toFixed(1)}" font-size="10" fill="${escapeXml(palette.muted)}">${escapeXml(metaParts.join(" · "))}</text>`
          : "";

      const cardBody = `<g><title>${escapeXml(n.title)}</title><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${sz.width}" height="${sz.height}" rx="${nc.rx}" fill="${escapeXml(nc.fill)}" stroke="${escapeXml(nc.stroke)}" stroke-width="1.5"${dashAttr} />${headerLine}${titleText}${metaLine}</g>`;
      const url = nodeExternalUrl(n);
      if (url) {
        return `<a href="${escapeXml(url)}" target="_blank" rel="noopener noreferrer">${cardBody}</a>`;
      }
      return cardBody;
    })
    .join("\n");

  const headerTitle = query.trim() ? m.disc_graph_title_q({ query: query.trim() }) : m.disc_graph_title();
  const statsText = m.disc_graph_stats({ nodes: nodes.length, edges: validEdges.length });

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif">`,
    `<defs>${markerDefs}</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${escapeXml(palette.background)}" />`,
    `<text x="${padX}" y="28" font-size="16" font-weight="700" fill="${escapeXml(palette.text)}">${escapeXml(headerTitle)}</text>`,
    `<text x="${padX}" y="46" font-size="11.5" fill="${escapeXml(palette.muted)}">${escapeXml(statsText)}</text>`,
    `<line x1="${padX}" y1="${headerH}" x2="${width - padX}" y2="${headerH}" stroke="${escapeXml(palette.borderVariant)}" stroke-width="1" />`,
    edgeSvg,
    nodeSvg,
    `</svg>`,
  ].join("\n");
}

export async function renderSvgToPngBlob(
  svgMarkup: string,
  backgroundColor = "white",
  scale = 2,
): Promise<Blob> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    throw new Error(m.disc_export_no_bitmap());
  }
  const widthMatch = /width="(\d+)"/.exec(svgMarkup);
  const heightMatch = /height="(\d+)"/.exec(svgMarkup);
  const svgW = widthMatch ? Number.parseInt(widthMatch[1], 10) : 1200;
  const svgH = heightMatch ? Number.parseInt(heightMatch[1], 10) : 800;

  const maxDim = 4096;
  const effectiveScale = Math.min(scale, maxDim / Math.max(1, svgW, svgH));
  const outW = Math.max(1, Math.round(svgW * effectiveScale));
  const outH = Math.max(1, Math.round(svgH * effectiveScale));

  const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(m.disc_export_svg_failed()));
      image.src = url;
    });

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(m.disc_export_no_ctx());
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error(m.disc_export_png_failed()));
      }, "image/png");
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function escapeMermaidText(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/"/g, "'")
    .replace(/[<>{}|`]/g, " ");
}

export function buildGraphMermaid({
  nodes,
  edges,
  query,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  query?: string;
}): string {
  const limitedNodes = nodes.slice(0, 80);
  const nodeIds = new Map<string, string>();
  limitedNodes.forEach((n, idx) => {
    nodeIds.set(n.key, `N${idx}`);
  });

  const lines: string[] = [
    "flowchart LR",
    `  %% ${escapeMermaidText(query || m.disc_graph_title())}`,
  ];

  const groups: { title: string; kinds: GraphNode["kind"][] }[] = [
    { title: m.disc_mermaid_topics(), kinds: ["topic"] },
    { title: m.disc_mermaid_papers(), kinds: ["paper"] },
    { title: m.disc_mermaid_anchors(), kinds: ["anchor"] },
    { title: m.disc_mermaid_artifacts(), kinds: ["artifact", "author"] },
  ];

  for (const grp of groups) {
    const grpNodes = limitedNodes.filter((n) => grp.kinds.includes(n.kind));
    if (grpNodes.length === 0) continue;
    lines.push(`  subgraph ${escapeMermaidText(grp.title)}`);
    for (const n of grpNodes) {
      const id = nodeIds.get(n.key)!;
      const prefix = n.paperIndex !== undefined ? `[${n.paperIndex + 1}] ` : "";
      const title = escapeMermaidText(n.title).slice(0, 64);
      if (n.kind === "topic") {
        lines.push(`    ${id}(["${prefix}${title}"])`);
      } else if (n.kind === "anchor") {
        lines.push(`    ${id}[/"${title}"/]`);
      } else {
        lines.push(`    ${id}["${prefix}${title}"]`);
      }
    }
    lines.push("  end");
  }

  const seenEdge = new Set<string>();
  for (const e of edges) {
    const sId = nodeIds.get(e.source);
    const tId = nodeIds.get(e.target);
    if (!sId || !tId || sId === tId) continue;
    const dedup = `${sId}->${tId}:${e.kind}`;
    if (seenEdge.has(dedup)) continue;
    seenEdge.add(dedup);
    const arrow =
      e.kind === "co_cited" || e.kind === "compares" || e.kind === "contrasts" || e.kind === "shared_author"
        ? "-.->"
        : "-->";
    if (e.label) {
      lines.push(`  ${sId} ${arrow}|"${escapeMermaidText(e.label)}"| ${tId}`);
    } else {
      lines.push(`  ${sId} ${arrow} ${tId}`);
    }
  }

  for (const n of limitedNodes) {
    const id = nodeIds.get(n.key)!;
    const url = nodeExternalUrl(n);
    if (url) {
      lines.push(`  click ${id} "${url}" _blank`);
    }
  }

  return lines.join("\n");
}

function mergeNodesAndEdges(
  graph?: PaperGraph | null,
  graphExtras?: DiscoverGraphExtrasSnapshot | null,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodeMap = new Map<string, GraphNode>();
  const edgeMap = new Map<string, GraphEdge>();
  for (const n of graph?.nodes ?? []) nodeMap.set(n.key, n);
  for (const n of graphExtras?.extraNodes ?? []) {
    if (!nodeMap.has(n.key)) nodeMap.set(n.key, n);
  }
  for (const e of graph?.edges ?? []) edgeMap.set(e.id, e);
  for (const e of graphExtras?.extraEdges ?? []) {
    if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
  }
  return {
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
  };
}

export function buildResearchBundleMarkdown({
  query,
  scope = "all",
  papers,
  graph,
  graphExtras,
  summary,
  briefText,
  batchTldrMap = {},
}: {
  query: string;
  scope?: DiscoveryScope;
  papers: LiteratureHit[];
  graph?: PaperGraph | null;
  graphExtras?: DiscoverGraphExtrasSnapshot | null;
  summary?: DeterministicBrief | null;
  briefText?: string;
  batchTldrMap?: Record<string, string>;
}): string {
  const exportedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
  const { nodes, edges } = mergeNodesAndEdges(graph, graphExtras);
  const lines: string[] = [
    m.disc_pack_title({ query: query.trim() || m.disc_pack_default_topic() }),
    "",
    m.disc_pack_scope({ scope: SCOPE_LABELS[scope] }),
    m.disc_pack_count({ count: papers.length }),
    m.disc_pack_time({ time: exportedAt }),
  ];
  if (summary) {
    lines.push(
      m.disc_pack_oa_code({ oa: summary.openAccessCount, code: summary.openSourceCount }),
    );
  }
  lines.push("");

  if (briefText && briefText.trim()) {
    lines.push(m.disc_pack_sec1(), "", briefText.trim(), "");
  }

  const anchors = summary?.anchors ?? [];
  if (summary && (summary.clusters.length > 0 || anchors.length > 0)) {
    lines.push(m.disc_pack_sec2(), "");
    if (summary.clusters.length > 0) {
      lines.push(m.disc_pack_sec2_clusters(), "");
      for (const c of summary.clusters) {
        lines.push(`- **${c.label}** (${m.disc_count_papers({ count: c.count })})`);
      }
      lines.push("");
    }
    if (anchors.length > 0) {
      lines.push(m.disc_pack_sec2_anchors(), "");
      for (const anchor of anchors.slice(0, 6)) {
        const meta = [
          anchor.year ? `${anchor.year}` : null,
          anchor.citations !== undefined ? m.disc_pack_total_cit({ count: anchor.citations }) : null,
          m.disc_pack_anchor_cited_by({ count: anchor.citedByCount }),
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(`- [${anchor.title}](https://openalex.org/${anchor.id})（${meta}）`);
      }
      lines.push("");
    }
  }

  if (nodes.length > 0) {
    lines.push(
      m.disc_pack_sec3(),
      "",
      "```mermaid",
      buildGraphMermaid({ nodes, edges, query }),
      "```",
      "",
    );
  }

  if (papers.length > 0) {
    lines.push(m.disc_pack_sec4(), "");
    papers.forEach((paper, idx) => {
      const key = paperSelectionKey(paper);
      const url = paperLinkUrl(paper.source, paper.id);
      const meta = [
        SOURCE_LABELS[paper.source] ?? paper.source,
        paper.publicationDate ?? null,
        paper.venue ?? null,
        paper.citations !== undefined ? m.disc_count_citations({ count: paper.citations }) : null,
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`### [${idx + 1}] [${paper.title}](${url})`, "");
      lines.push(m.disc_pack_meta_line({ meta }));
      if (paper.authors && paper.authors.length > 0) {
        lines.push(m.disc_pack_authors_line({ authors: paper.authors.join(", ") }));
      }
      const links = [
        paper.oaUrl ? `[${m.disc_open_access()}](${paper.oaUrl})` : null,
        paper.githubRepo ? `[${m.disc_github_code()}](${paper.githubRepo})` : null,
        paper.projectUrl ? `[${m.disc_project_page()}](${paper.projectUrl})` : null,
      ].filter(Boolean);
      if (links.length > 0) {
        lines.push(m.disc_pack_links_line({ links: links.join(" | ") }));
      }
      const zhTldr = batchTldrMap[key];
      if (zhTldr) {
        lines.push(m.disc_pack_tldr_line({ tldr: zhTldr }));
      } else if (paper.tldr) {
        lines.push(`- **TL;DR**: ${paper.tldr}`);
      }
      if (paper.abstract) {
        lines.push("", `> ${paper.abstract.replace(/\s+/g, " ").trim()}`);
      }
      lines.push("");
    });

    lines.push(
      m.disc_pack_sec5(),
      "",
      "```bibtex",
      formatBatchBibtex(papers),
      "```",
      "",
    );
  }

  return lines.join("\n");
}

function escapeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

export function buildInteractiveDiscoverHtml({
  query,
  scope = "all",
  papers,
  graph,
  graphExtras,
  positions,
  summary,
  briefText = "",
  batchTldrMap = {},
  palette = resolveExportPalette(),
}: {
  query: string;
  scope?: DiscoveryScope;
  papers: LiteratureHit[];
  graph?: PaperGraph | null;
  graphExtras?: DiscoverGraphExtrasSnapshot | null;
  positions?: Record<string, { x: number; y: number }>;
  summary?: DeterministicBrief | null;
  briefText?: string;
  batchTldrMap?: Record<string, string>;
  palette?: ExportPalette;
}): string {
  const { nodes, edges } = mergeNodesAndEdges(graph, graphExtras);
  const resolvedPositions = resolveExportPositions(nodes, positions);
  const bibtexAll = papers.length > 0 ? formatBatchBibtex(papers) : "";

  const payload = {
    query: query.trim() || m.disc_html_default_q(),
    scopeLabel: SCOPE_LABELS[scope],
    exportedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
    nodes: nodes.map((n) => ({
      ...n,
      externalUrl: nodeExternalUrl(n),
    })),
    edges,
    positions: resolvedPositions,
    summary: summary ?? null,
    briefText: briefText.trim(),
    papers: papers.map((p, idx) => ({
      index: idx,
      key: paperSelectionKey(p),
      source: p.source,
      sourceLabel: SOURCE_LABELS[p.source] ?? p.source,
      id: p.id,
      title: p.title,
      abstract: p.abstract,
      tldr: p.tldr ?? "",
      zhTldr: batchTldrMap[paperSelectionKey(p)] ?? "",
      publicationDate: p.publicationDate ?? "",
      authors: p.authors ?? [],
      venue: p.venue ?? "",
      citations: p.citations,
      oaUrl: isSafeHttpUrl(p.oaUrl) ? p.oaUrl : "",
      githubRepo: isSafeHttpUrl(p.githubRepo) ? p.githubRepo : "",
      projectUrl: isSafeHttpUrl(p.projectUrl) ? p.projectUrl : "",
      externalUrl: paperLinkUrl(p.source, p.id),
      topics: p.topics ?? [],
    })),
    bibtexAll,
  };

  const titleSafe = escapeXml(payload.query);
  const jsonPayload = escapeJsonForScriptTag(payload);

  const clientScript = `(function () {
  var raw = document.querySelector(".orx-payload").textContent;
  var data = JSON.parse(raw);

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeUrl(u) {
    if (!u) return "";
    return /^https?:\\/\\//i.test(u) ? u : "";
  }

  var state = {
    tab: data.nodes.length > 0 ? "graph" : (data.briefText ? "brief" : "list"),
    selectedKey: null,
    layers: { topic: true, paper: true, anchor: true, artifact: true, author: true },
    listQuery: "",
    zoom: 1,
    panX: 32,
    panY: 32,
    dragging: false,
    dragStartX: 0,
    dragStartY: 0,
    basePanX: 32,
    basePanY: 32
  };

  var nodeMap = {};
  data.nodes.forEach(function (n) { nodeMap[n.key] = n; });

  var tabsEl = document.querySelector(".orx-tabs");
  var graphSec = document.querySelector(".orx-sec-graph");
  var briefSec = document.querySelector(".orx-sec-brief");
  var listSec = document.querySelector(".orx-sec-list");

  function renderTabs() {
    var btns = [];
    if (data.nodes.length > 0) {
      btns.push({ id: "graph", label: ${JSON.stringify(m.disc_html_tab_graph())} + " (" + data.nodes.length + ")" });
    }
    if (data.briefText) {
      btns.push({ id: "brief", label: ${JSON.stringify(m.disc_html_tab_brief())} });
    }
    btns.push({ id: "list", label: ${JSON.stringify(m.disc_html_tab_list())} + " (" + data.papers.length + ")" });
    tabsEl.innerHTML = btns.map(function (b) {
      var cls = "orx-tab" + (state.tab === b.id ? " is-active" : "");
      return '<button type="button" class="' + cls + '" data-tab="' + b.id + '">' + esc(b.label) + '</button>';
    }).join("");
    graphSec.hidden = state.tab !== "graph";
    briefSec.hidden = state.tab !== "brief";
    listSec.hidden = state.tab !== "list";
  }

  tabsEl.addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-tab]");
    if (!btn) return;
    state.tab = btn.getAttribute("data-tab");
    renderTabs();
  });

  function nodeSize(kind) {
    if (kind === "topic") return { w: 212, h: 72 };
    if (kind === "artifact") return { w: 196, h: 64 };
    if (kind === "author") return { w: 184, h: 46 };
    return { w: 244, h: 98 };
  }

  function renderLayersBar() {
    var labels = [
      { k: "topic", l: ${JSON.stringify(m.disc_mermaid_topics())} },
      { k: "paper", l: ${JSON.stringify(m.disc_node_paper())} },
      { k: "anchor", l: ${JSON.stringify(m.disc_node_anchor())} },
      { k: "artifact", l: ${JSON.stringify(m.disc_node_artifact_group())} },
      { k: "author", l: ${JSON.stringify(m.disc_node_author())} }
    ];
    var counts = { topic: 0, paper: 0, anchor: 0, artifact: 0, author: 0 };
    data.nodes.forEach(function (n) { counts[n.kind] = (counts[n.kind] || 0) + 1; });
    var bar = document.querySelector(".orx-layer-bar");
    bar.innerHTML = labels.map(function (item) {
      var active = state.layers[item.k];
      return '<button type="button" class="orx-pill' + (active ? " is-active" : "") + '" data-layer="' + item.k + '">' +
        esc(item.l) + " (" + (counts[item.k] || 0) + ")</button>";
    }).join("");
  }

  document.querySelector(".orx-layer-bar").addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-layer]");
    if (!btn) return;
    var k = btn.getAttribute("data-layer");
    state.layers[k] = !state.layers[k];
    renderLayersBar();
    renderGraph();
  });

  function fitGraph() {
    var stage = document.querySelector(".orx-stage");
    var visible = data.nodes.filter(function (n) { return state.layers[n.kind]; });
    if (!visible.length || !stage) return;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    visible.forEach(function (n) {
      var p = data.positions[n.key] || { x: 0, y: 0 };
      var s = nodeSize(n.kind);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + s.w);
      maxY = Math.max(maxY, p.y + s.h);
    });
    var rect = stage.getBoundingClientRect();
    var vw = Math.max(400, rect.width - 40);
    var vh = Math.max(300, rect.height - 40);
    var gw = Math.max(100, maxX - minX);
    var gh = Math.max(100, maxY - minY);
    var zoom = Math.min(1.15, Math.max(0.25, Math.min(vw / gw, vh / gh)));
    state.zoom = zoom;
    state.panX = (rect.width - gw * zoom) / 2 - minX * zoom;
    state.panY = (rect.height - gh * zoom) / 2 - minY * zoom;
    applyViewport();
  }

  function applyViewport() {
    var vp = document.querySelector(".orx-viewport");
    if (vp) {
      vp.setAttribute("transform", "translate(" + state.panX.toFixed(1) + " " + state.panY.toFixed(1) + ") scale(" + state.zoom.toFixed(3) + ")");
    }
  }

  function renderDetailPanel() {
    var panel = document.querySelector(".orx-detail");
    var n = state.selectedKey ? nodeMap[state.selectedKey] : null;
    if (!n) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    var paper = typeof n.paperIndex === "number" ? data.papers[n.paperIndex] : null;
    var linked = [];
    data.edges.forEach(function (e) {
      if (e.source === n.key && nodeMap[e.target]) linked.push({ node: nodeMap[e.target], rel: e.label || e.kind });
      else if (e.target === n.key && nodeMap[e.source]) linked.push({ node: nodeMap[e.source], rel: e.label || e.kind });
    });

    var linksHtml = "";
    var extUrl = safeUrl(n.externalUrl);
    var oaUrl = safeUrl(n.oaUrl || (paper && paper.oaUrl));
    var ghUrl = safeUrl(n.githubRepo || (paper && paper.githubRepo));
    var projUrl = safeUrl(paper && paper.projectUrl);
    var anchors = [];
    if (extUrl) anchors.push('<a class="orx-btn orx-btn-primary" href="' + esc(extUrl) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_open_paper())} + '</a>');
    if (oaUrl) anchors.push('<a class="orx-btn" href="' + esc(oaUrl) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_open_access())} + '</a>');
    if (ghUrl) anchors.push('<a class="orx-btn" href="' + esc(ghUrl) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_github_code())} + '</a>');
    if (projUrl) anchors.push('<a class="orx-btn" href="' + esc(projUrl) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_project_page())} + '</a>');
    if (paper) anchors.push('<button type="button" class="orx-btn" data-jump-paper="' + paper.index + '">[' + (paper.index + 1) + ']</button>');
    if (anchors.length) linksHtml = '<div class="orx-detail-actions">' + anchors.join("") + '</div>';

    var meta = [];
    if (n.year) meta.push(esc(n.year));
    if (typeof n.citations === "number") meta.push(n.citations + " cit.");
    if (n.venue) meta.push(esc(n.venue));
    if (n.clusterLabel) meta.push(esc(n.clusterLabel));

    var summaryText = (paper && paper.zhTldr) || n.tldr || n.abstractText || (paper && paper.abstract) || "";
    var authorsText = (n.authors && n.authors.length ? n.authors.join(", ") : (paper && paper.authors ? paper.authors.join(", ") : ""));

    panel.innerHTML =
      '<div class="orx-detail-head">' +
        '<span class="orx-badge">' + esc(n.kind) + '</span>' +
        '<button type="button" class="orx-close" aria-label="' + ${JSON.stringify(m.disc_close())} + '">&times;</button>' +
      '</div>' +
      '<h3 class="orx-detail-title">' + esc(n.title) + '</h3>' +
      (authorsText ? '<p class="orx-detail-authors">' + esc(authorsText) + '</p>' : '') +
      (meta.length ? '<p class="orx-detail-meta">' + meta.join(" · ") + '</p>' : '') +
      (summaryText ? '<p class="orx-detail-abs">' + esc(summaryText) + '</p>' : '') +
      linksHtml +
      (linked.length ? '<div class="orx-linked"><div class="orx-linked-title">' + ${JSON.stringify(m.disc_html_linked_nodes())} + ' (' + linked.length + ')</div>' +
        linked.slice(0, 12).map(function (item) {
          return '<button type="button" class="orx-linked-btn" data-focus-node="' + esc(item.node.key) + '"><span class="orx-linked-rel">' + esc(item.rel) + '</span> ' + esc(item.node.title) + '</button>';
        }).join("") +
      '</div>' : '');
  }

  document.querySelector(".orx-detail").addEventListener("click", function (ev) {
    if (ev.target.closest(".orx-close")) {
      state.selectedKey = null;
      renderGraph();
      renderDetailPanel();
      return;
    }
    var focusBtn = ev.target.closest("[data-focus-node]");
    if (focusBtn) {
      state.selectedKey = focusBtn.getAttribute("data-focus-node");
      renderGraph();
      renderDetailPanel();
      return;
    }
    var jumpBtn = ev.target.closest("[data-jump-paper]");
    if (jumpBtn) {
      jumpToPaper(Number(jumpBtn.getAttribute("data-jump-paper")));
    }
  });

  function renderGraph() {
    var vp = document.querySelector(".orx-viewport");
    if (!vp) return;
    var visibleNodes = data.nodes.filter(function (n) { return state.layers[n.kind]; });
    var visSet = {};
    visibleNodes.forEach(function (n) { visSet[n.key] = true; });
    var visibleEdges = data.edges.filter(function (e) { return visSet[e.source] && visSet[e.target]; });

    var neighbors = {};
    if (state.selectedKey) {
      neighbors[state.selectedKey] = true;
      visibleEdges.forEach(function (e) {
        if (e.source === state.selectedKey) neighbors[e.target] = true;
        if (e.target === state.selectedKey) neighbors[e.source] = true;
      });
    }

    var edgesHtml = visibleEdges.map(function (e) {
      var s = nodeMap[e.source], d = nodeMap[e.target];
      var sp = data.positions[s.key] || { x: 0, y: 0 };
      var dp = data.positions[d.key] || { x: 0, y: 0 };
      var ss = nodeSize(s.kind), ds = nodeSize(d.kind);
      var x1 = sp.x + ss.w, y1 = sp.y + ss.h / 2;
      var x2 = dp.x, y2 = dp.y + ds.h / 2;
      var dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
      var dim = state.selectedKey && e.source !== state.selectedKey && e.target !== state.selectedKey;
      var pathD = "M " + x1 + " " + y1 + " C " + (x1 + dx) + " " + y1 + ", " + (x2 - dx) + " " + y2 + ", " + x2 + " " + y2;
      return '<path d="' + pathD + '" class="orx-edge orx-edge-' + esc(e.kind) + (dim ? " is-dim" : "") + '" />';
    }).join("");

    var nodesHtml = visibleNodes.map(function (n) {
      var p = data.positions[n.key] || { x: 0, y: 0 };
      var sz = nodeSize(n.kind);
      var dim = state.selectedKey && !neighbors[n.key];
      var sel = state.selectedKey === n.key;
      var cls = "orx-node orx-kind-" + esc(n.kind) + (sel ? " is-selected" : "") + (dim ? " is-dim" : "");
      var sub = n.paperIndex !== undefined ? "[" + (n.paperIndex + 1) + "] " + esc(n.clusterLabel) : esc(n.clusterLabel || n.kind);
      var foot = [n.year || "", typeof n.citations === "number" ? n.citations + " cit." : "", n.hasCode ? ${JSON.stringify(m.disc_html_code_short())} : "", n.hasOa ? "OA" : ""].filter(Boolean).join(" · ");
      return '<g class="' + cls + '" data-node-key="' + esc(n.key) + '" transform="translate(' + p.x + ' ' + p.y + ')">' +
        '<rect width="' + sz.w + '" height="' + sz.h + '" rx="' + (n.kind === "author" ? 22 : 12) + '" />' +
        '<foreignObject x="10" y="8" width="' + (sz.w - 20) + '" height="' + (sz.h - 16) + '">' +
          '<div xmlns="http://www.w3.org/1999/xhtml" class="orx-node-fo">' +
            '<div class="orx-node-sub">' + sub + '</div>' +
            '<div class="orx-node-title">' + esc(n.title) + '</div>' +
            (foot ? '<div class="orx-node-foot">' + esc(foot) + '</div>' : '') +
          '</div>' +
        '</foreignObject>' +
      '</g>';
    }).join("");

    vp.innerHTML = edgesHtml + nodesHtml;
    applyViewport();
  }

  var stage = document.querySelector(".orx-stage");
  if (stage) {
    stage.addEventListener("pointerdown", function (ev) {
      var nodeG = ev.target.closest("[data-node-key]");
      if (nodeG) return;
      state.dragging = true;
      state.dragStartX = ev.clientX;
      state.dragStartY = ev.clientY;
      state.basePanX = state.panX;
      state.basePanY = state.panY;
    });
    window.addEventListener("pointermove", function (ev) {
      if (!state.dragging) return;
      state.panX = state.basePanX + (ev.clientX - state.dragStartX);
      state.panY = state.basePanY + (ev.clientY - state.dragStartY);
      applyViewport();
    });
    window.addEventListener("pointerup", function () {
      state.dragging = false;
    });
    stage.addEventListener("click", function (ev) {
      var nodeG = ev.target.closest("[data-node-key]");
      if (nodeG) {
        state.selectedKey = nodeG.getAttribute("data-node-key");
      } else if (!ev.target.closest(".orx-detail") && !ev.target.closest(".orx-zoom-controls")) {
        state.selectedKey = null;
      }
      renderGraph();
      renderDetailPanel();
    });
    stage.addEventListener("wheel", function (ev) {
      ev.preventDefault();
      var factor = ev.deltaY < 0 ? 1.1 : 0.9;
      state.zoom = Math.min(2.2, Math.max(0.2, state.zoom * factor));
      applyViewport();
    }, { passive: false });
  }

  document.querySelector(".orx-zoom-controls").addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-zoom-action]");
    if (!btn) return;
    var act = btn.getAttribute("data-zoom-action");
    if (act === "in") state.zoom = Math.min(2.2, state.zoom * 1.2);
    else if (act === "out") state.zoom = Math.max(0.2, state.zoom / 1.2);
    else if (act === "fullscreen") { toggleFullscreen(); return; }
    else fitGraph();
    applyViewport();
  });

  function syncFullscreenUi() {
    var fsBtn = document.querySelector('[data-zoom-action="fullscreen"]');
    var active = Boolean(document.fullscreenElement === graphSec || graphSec.classList.contains("is-fullscreen"));
    state.fullscreen = active;
    if (fsBtn) {
      fsBtn.textContent = active ? ${JSON.stringify(m.disc_exit_fullscreen())} : ${JSON.stringify(m.disc_fullscreen())};
      fsBtn.classList.toggle("is-active", active);
    }
    requestAnimationFrame(function () { fitGraph(); });
  }

  function toggleFullscreen() {
    var isFs = Boolean(document.fullscreenElement === graphSec || graphSec.classList.contains("is-fullscreen"));
    if (!isFs) {
      graphSec.classList.add("is-fullscreen");
      if (graphSec.requestFullscreen) {
        try {
          var p = graphSec.requestFullscreen();
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
      }
      syncFullscreenUi();
    } else {
      graphSec.classList.remove("is-fullscreen");
      if (document.fullscreenElement && document.exitFullscreen) {
        try {
          var ep = document.exitFullscreen();
          if (ep && ep.catch) ep.catch(function () {});
        } catch (e) {}
      }
      syncFullscreenUi();
    }
  }

  document.addEventListener("fullscreenchange", function () {
    if (!document.fullscreenElement && graphSec.classList.contains("is-fullscreen") && state.fullscreen) {
      graphSec.classList.remove("is-fullscreen");
    }
    syncFullscreenUi();
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && graphSec.classList.contains("is-fullscreen")) {
      toggleFullscreen();
    }
  });

  function formatBriefInline(raw) {
    var s = esc(raw);
    s = s.replace(/\\u0060([^\\u0060]+)\\u0060/g, "<code>$1</code>");
    s = s.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[\\s(（])\\*([^*\\s][^*]*?[^*\\s]|[^*\\s])\\*(?=$|[\\s.,;:!?，。；：！？)）])/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    s = s.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g, function (_, label, url) {
      return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    });
    s = s.replace(/\\[(\\d+(?:\\s*[,、，;]\\s*\\d+)*)\\]/g, function (_, grp) {
      return grp.split(/[,、，;]/).map(function (numStr) {
        var n = Number(numStr.trim());
        if (!n) return "";
        return '<button type="button" class="orx-cite-btn" data-jump-paper="' + (n - 1) + '">[' + n + "]</button>";
      }).join("");
    });
    return s;
  }

  function renderBrief() {
    var box = document.querySelector(".orx-brief-body");
    if (!data.briefText) {
      box.innerHTML = "<p class=\\"orx-muted\\">' + ${JSON.stringify(m.disc_html_no_brief())} + '</p>";
      return;
    }
    var lines = data.briefText.replace(/\\r\\n?/g, "\\n").split("\\n");
    var out = [];
    var idx = 0;
    while (idx < lines.length) {
      var raw = lines[idx];
      var trimmed = raw.trim();
      if (!trimmed) { idx += 1; continue; }
      if (/^#{1,4}\\s+/.test(trimmed)) {
        var hText = trimmed.replace(/^#{1,4}\\s+/, "");
        out.push("<h4>" + formatBriefInline(hText) + "</h4>");
        idx += 1;
        continue;
      }
      if (/^\\s*>\\s?/.test(raw)) {
        var qLines = [];
        while (idx < lines.length && /^\\s*>\\s?/.test(lines[idx])) {
          qLines.push("<p>" + formatBriefInline(lines[idx].replace(/^\\s*>\\s?/, "").trim()) + "</p>");
          idx += 1;
        }
        out.push('<blockquote class="orx-quote">' + qLines.join("") + "</blockquote>");
        continue;
      }
      if (/^\\s*([-*+]|\\d+[.)])\\s+/.test(raw)) {
        var ordered = /^\\s*\\d+[.)]\\s+/.test(raw);
        var items = [];
        while (idx < lines.length && /^\\s*([-*+]|\\d+[.)])\\s+/.test(lines[idx])) {
          var isOrd = /^\\s*\\d+[.)]\\s+/.test(lines[idx]);
          if (isOrd !== ordered) break;
          items.push("<li>" + formatBriefInline(lines[idx].replace(/^\\s*([-*+]|\\d+[.)])\\s+/, "")) + "</li>");
          idx += 1;
        }
        out.push((ordered ? "<ol>" : "<ul>") + items.join("") + (ordered ? "</ol>" : "</ul>"));
        continue;
      }
      if (raw.indexOf("|") !== -1 && idx + 1 < lines.length && /^\\s*\\|?[\\s:-]+\\|[\\s|:-]*$/.test(lines[idx + 1])) {
        var splitRow = function (r) {
          var t = r.trim().replace(/^\\|/, "").replace(/\\|$/, "");
          return t.split("|").map(function (c) { return c.trim(); });
        };
        var headers = splitRow(raw);
        idx += 2;
        var tbody = [];
        while (idx < lines.length && lines[idx].trim() && lines[idx].indexOf("|") !== -1) {
          var cells = splitRow(lines[idx]);
          tbody.push("<tr>" + headers.map(function (_, cIdx) { return "<td>" + formatBriefInline(cells[cIdx] || "") + "</td>"; }).join("") + "</tr>");
          idx += 1;
        }
        out.push('<div class="orx-table-wrap"><table class="orx-table"><thead><tr>' +
          headers.map(function (h) { return "<th>" + formatBriefInline(h) + "</th>"; }).join("") +
          "</tr></thead><tbody>" + tbody.join("") + "</tbody></table></div>");
        continue;
      }
      out.push("<p>" + formatBriefInline(trimmed) + "</p>");
      idx += 1;
    }
    box.innerHTML = out.join("");
    box.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-jump-paper]");
      if (btn) jumpToPaper(Number(btn.getAttribute("data-jump-paper")));
    });
  }

  function renderPaperList() {
    var q = state.listQuery.trim().toLowerCase();
    var filtered = data.papers.filter(function (p) {
      if (!q) return true;
      return (p.title + " " + p.abstract + " " + p.zhTldr + " " + p.authors.join(" ")).toLowerCase().indexOf(q) !== -1;
    });
    var container = document.querySelector(".orx-paper-cards");
    container.innerHTML = filtered.map(function (p) {
      var links = [
        '<a href="' + esc(safeUrl(p.externalUrl)) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_open_paper())} + '</a>',
        safeUrl(p.oaUrl) ? '<a href="' + esc(safeUrl(p.oaUrl)) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_open_access())} + '</a>' : '',
        safeUrl(p.githubRepo) ? '<a href="' + esc(safeUrl(p.githubRepo)) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_github_code())} + '</a>' : '',
        safeUrl(p.projectUrl) ? '<a href="' + esc(safeUrl(p.projectUrl)) + '" target="_blank" rel="noopener noreferrer">' + ${JSON.stringify(m.disc_project_page())} + '</a>' : ''
      ].filter(Boolean).join(" · ");
      return '<article class="orx-paper-card" data-paper-idx="' + p.index + '">' +
        '<div class="orx-paper-meta"><span>[' + (p.index + 1) + '] ' + esc(p.sourceLabel) + '</span>' +
          (p.publicationDate ? '<span>' + esc(p.publicationDate) + '</span>' : '') +
          (typeof p.citations === "number" ? '<span>' + p.citations + ' cit.</span>' : '') +
          (p.venue ? '<span>' + esc(p.venue) + '</span>' : '') +
        '</div>' +
        '<h3 class="orx-paper-title"><a href="' + esc(safeUrl(p.externalUrl)) + '" target="_blank" rel="noopener noreferrer">' + esc(p.title) + '</a></h3>' +
        (p.authors.length ? '<div class="orx-paper-authors">' + esc(p.authors.slice(0, 6).join(", ")) + '</div>' : '') +
        (p.zhTldr ? '<div class="orx-paper-tldr"><strong>' + ${JSON.stringify(m.disc_html_tldr_prefix())} + '</strong>' + esc(p.zhTldr) + '</div>' : '') +
        (p.abstract ? '<p class="orx-paper-abs">' + esc(p.abstract) + '</p>' : '') +
        '<div class="orx-paper-links">' + links + '</div>' +
      '</article>';
    }).join("");
  }

  function jumpToPaper(idx) {
    state.tab = "list";
    state.listQuery = "";
    var searchInput = document.querySelector(".orx-filter-input");
    if (searchInput) searchInput.value = "";
    renderTabs();
    renderPaperList();
    var card = document.querySelector('[data-paper-idx="' + idx + '"]');
    if (card) {
      card.classList.add("is-highlight");
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(function () { card.classList.remove("is-highlight"); }, 2400);
    }
  }

  document.querySelector(".orx-filter-input").addEventListener("input", function (ev) {
    state.listQuery = ev.target.value || "";
    renderPaperList();
  });

  var copyBibBtn = document.querySelector(".orx-copy-bib");
  if (copyBibBtn) {
    if (!data.bibtexAll) copyBibBtn.hidden = true;
    copyBibBtn.addEventListener("click", function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(data.bibtexAll).then(function () {
        copyBibBtn.textContent = ${JSON.stringify(m.disc_html_copied_bib())};
        setTimeout(function () { copyBibBtn.textContent = ${JSON.stringify(m.disc_html_copy_bib())}; }, 1800);
      });
    });
  }

  renderTabs();
  renderLayersBar();
  renderGraph();
  fitGraph();
  renderBrief();
  renderPaperList();
})();`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${titleSafe} — ${escapeXml(m.disc_html_archive_title())}</title>
<style>
  :root {
    --bg: ${palette.background};
    --surface: ${palette.surface};
    --text: ${palette.text};
    --subtext: ${palette.subtext};
    --muted: ${palette.muted};
    --border: ${palette.border};
    --border-v: ${palette.borderVariant};
    --primary: ${palette.primary};
    --primary-s: ${palette.primarySubtle};
    --blue: ${palette.accentBlue};
    --blue-s: ${palette.accentBlueSubtle};
    --green: ${palette.accentGreen};
    --amber: ${palette.accentAmber};
    --amber-s: ${palette.accentAmberSubtle};
    --purple: ${palette.accentPurple};
    --purple-s: ${palette.accentPurpleSubtle};
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--surface); color: var(--text); }
  .orx-header { position: sticky; top: 0; z-index: 20; background: var(--bg); border-bottom: 1px solid var(--border-v); padding: 14px 24px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
  .orx-hgroup h1 { margin: 0; font-size: 18px; }
  .orx-hmeta { margin-top: 4px; font-size: 12px; color: var(--muted); }
  .orx-tabs { display: flex; gap: 6px; background: var(--surface); padding: 4px; border-radius: 10px; border: 1px solid var(--border-v); }
  .orx-tab { border: 0; background: transparent; color: var(--subtext); padding: 6px 12px; border-radius: 7px; font-size: 12px; cursor: pointer; }
  .orx-tab.is-active { background: var(--primary); color: var(--bg); font-weight: 600; }
  .orx-main { max-width: 1280px; margin: 18px auto; padding: 0 20px 40px; }
  .orx-card { background: var(--bg); border: 1px solid var(--border-v); border-radius: 14px; overflow: hidden; }
  .orx-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--border-v); font-size: 12px; }
  .orx-layer-bar, .orx-zoom-controls { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .orx-pill, .orx-btn { border: 1px solid var(--border-v); background: var(--surface); color: var(--subtext); border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 4px; }
  .orx-pill.is-active, .orx-btn.is-active, .orx-btn-primary { border-color: var(--primary); background: var(--primary-s); color: var(--primary); font-weight: 600; }
  .orx-stage { position: relative; height: 640px; width: 100%; background: var(--surface); cursor: grab; overflow: hidden; user-select: none; }
  .orx-stage:active { cursor: grabbing; }
  .orx-sec-graph.is-fullscreen { position: fixed; inset: 0; z-index: 9999; border-radius: 0; border: 0; display: flex; flex-direction: column; width: 100vw; height: 100vh; background: var(--bg); }
  .orx-sec-graph:fullscreen { width: 100vw; height: 100vh; display: flex; flex-direction: column; background: var(--bg); border-radius: 0; }
  .orx-sec-graph.is-fullscreen .orx-stage, .orx-sec-graph:fullscreen .orx-stage { flex: 1; height: auto; min-height: 0; }
  .orx-svg { width: 100%; height: 100%; display: block; }
  .orx-edge { fill: none; stroke: var(--border); stroke-width: 1.4; opacity: 0.82; }
  .orx-edge-cites { stroke: var(--primary); stroke-width: 2; }
  .orx-edge-co_cited { stroke: var(--blue); stroke-width: 1.5; }
  .orx-edge-improves, .orx-edge-extends { stroke: var(--green); stroke-width: 2; }
  .orx-edge-compares, .orx-edge-contrasts { stroke: var(--purple); stroke-dasharray: 5 4; }
  .orx-edge-implements, .orx-edge-evaluates_on { stroke: var(--amber); }
  .orx-edge.is-dim, .orx-node.is-dim { opacity: 0.2; }
  .orx-node { cursor: pointer; transition: opacity 0.15s; }
  .orx-node rect { fill: var(--bg); stroke: var(--border); stroke-width: 1.4; }
  .orx-kind-topic rect { fill: var(--primary-s); stroke: var(--primary); }
  .orx-kind-anchor rect { fill: var(--surface); stroke: var(--primary); stroke-dasharray: 5 3; }
  .orx-kind-artifact rect { fill: var(--amber-s); stroke: var(--amber); }
  .orx-kind-author rect { fill: var(--purple-s); stroke: var(--purple); }
  .orx-node.is-selected rect { stroke: var(--primary); stroke-width: 2.5; }
  .orx-node-fo { font-size: 11px; line-height: 1.35; overflow: hidden; height: 100%; display: flex; flex-direction: column; justify-content: space-between; }
  .orx-node-sub { font-size: 10px; color: var(--primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .orx-node-title { font-size: 11.5px; font-weight: 600; color: var(--text); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .orx-node-foot { font-size: 10px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .orx-detail { position: absolute; right: 12px; top: 12px; bottom: 12px; width: 320px; max-width: calc(100% - 24px); overflow-y: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 12px; padding: 14px; font-size: 12px; z-index: 10; }
  .orx-detail-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .orx-badge { background: var(--primary-s); color: var(--primary); padding: 2px 8px; border-radius: 999px; font-weight: 600; }
  .orx-close { border: 0; background: transparent; font-size: 18px; color: var(--muted); cursor: pointer; }
  .orx-detail-title { margin: 0; font-size: 14px; line-height: 1.4; }
  .orx-detail-authors { margin: 6px 0 0; color: var(--subtext); }
  .orx-detail-meta { margin: 6px 0 0; color: var(--muted); }
  .orx-detail-abs { margin: 10px 0 0; color: var(--subtext); line-height: 1.55; }
  .orx-detail-actions { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 6px; padding-top: 10px; border-top: 1px solid var(--border-v); }
  .orx-linked { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border-v); display: flex; flex-direction: column; gap: 4px; }
  .orx-linked-title { font-weight: 600; color: var(--text); margin-bottom: 4px; }
  .orx-linked-btn { text-align: left; border: 1px solid var(--border-v); background: var(--surface); border-radius: 8px; padding: 6px 8px; font-size: 11px; color: var(--text); cursor: pointer; }
  .orx-linked-btn:hover { border-color: var(--primary); }
  .orx-linked-rel { color: var(--primary); font-weight: 600; }
  .orx-brief-body { padding: 20px 24px; line-height: 1.7; font-size: 14px; color: var(--subtext); }
  .orx-brief-body h4 { margin: 16px 0 6px; color: var(--text); font-size: 15px; }
  .orx-brief-body p { margin: 6px 0; }
  .orx-brief-body ul, .orx-brief-body ol { margin: 6px 0; padding-left: 20px; }
  .orx-brief-body li { margin: 4px 0; }
  .orx-brief-body strong { color: var(--text); font-weight: 600; }
  .orx-brief-body code { background: var(--surface); padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  .orx-quote { margin: 10px 0; padding: 8px 12px; border-left: 2px solid var(--primary); background: var(--surface); border-radius: 8px; font-size: 12px; color: var(--subtext); }
  .orx-table-wrap { overflow-x: auto; margin: 10px 0; border: 1px solid var(--border-v); border-radius: 8px; }
  .orx-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .orx-table th, .orx-table td { padding: 6px 10px; border-bottom: 1px solid var(--border-v); text-align: left; }
  .orx-table th { background: var(--surface); color: var(--text); font-weight: 600; }
  .orx-cite-btn { border: 0; background: var(--primary-s); color: var(--primary); border-radius: 4px; padding: 0 5px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .orx-list-bar { display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; align-items: center; margin-bottom: 12px; }
  .orx-filter-input { flex: 1; min-width: 240px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); color: var(--text); font-size: 13px; }
  .orx-paper-cards { display: grid; gap: 12px; }
  .orx-paper-card { background: var(--bg); border: 1px solid var(--border-v); border-radius: 12px; padding: 16px; transition: border-color 0.2s; }
  .orx-paper-card.is-highlight { border-color: var(--primary); box-shadow: 0 0 0 2px var(--primary-s); }
  .orx-paper-meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--muted); }
  .orx-paper-title { margin: 6px 0 4px; font-size: 15px; }
  .orx-paper-title a { color: var(--text); text-decoration: none; }
  .orx-paper-title a:hover { color: var(--primary); text-decoration: underline; }
  .orx-paper-authors { font-size: 12px; color: var(--subtext); }
  .orx-paper-tldr { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: var(--primary-s); font-size: 12.5px; color: var(--text); }
  .orx-paper-abs { margin: 10px 0 0; font-size: 13px; line-height: 1.6; color: var(--subtext); }
  .orx-paper-links { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border-v); font-size: 12px; }
  .orx-paper-links a { color: var(--primary); text-decoration: none; }
  .orx-paper-links a:hover { text-decoration: underline; }
  .orx-muted { color: var(--muted); }
</style>
</head>
<body>
<header class="orx-header">
  <div class="orx-hgroup">
    <h1>${titleSafe}</h1>
    <div class="orx-hmeta">${escapeXml(m.disc_html_meta({ scope: payload.scopeLabel, papers: payload.papers.length, nodes: payload.nodes.length }))} · ${escapeXml(payload.exportedAt)}</div>
  </div>
  <nav class="orx-tabs" aria-label="${escapeXml(m.disc_html_tabs_aria())}"></nav>
</header>
<main class="orx-main">
  <section class="orx-card orx-sec-graph">
    <div class="orx-toolbar">
      <div class="orx-layer-bar"></div>
      <div class="orx-zoom-controls">
        <button type="button" class="orx-btn" data-zoom-action="in">${escapeXml(m.disc_html_zoom_in())}</button>
        <button type="button" class="orx-btn" data-zoom-action="out">${escapeXml(m.disc_html_zoom_out())}</button>
        <button type="button" class="orx-btn" data-zoom-action="fit">${escapeXml(m.disc_html_zoom_fit())}</button>
        <button type="button" class="orx-btn" data-zoom-action="fullscreen">${escapeXml(m.disc_fullscreen())}</button>
      </div>
    </div>
    <div class="orx-stage">
      <svg class="orx-svg"><g class="orx-viewport"></g></svg>
      <aside class="orx-detail" hidden></aside>
    </div>
  </section>
  <section class="orx-card orx-sec-brief" hidden>
    <div class="orx-brief-body"></div>
  </section>
  <section class="orx-sec-list" hidden>
    <div class="orx-list-bar">
      <input type="search" class="orx-filter-input" placeholder="${escapeXml(m.disc_html_filter_ph())}" />
      <button type="button" class="orx-btn orx-btn-primary orx-copy-bib">${escapeXml(m.disc_html_copy_bib())}</button>
    </div>
    <div class="orx-paper-cards"></div>
  </section>
</main>
<script type="application/json" class="orx-payload">${jsonPayload}</script>
<script>${clientScript}</script>
</body>
</html>`;
}

export function downloadBlobFile(blob: Blob, filename: string): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadTextFile(
  content: string,
  filename: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  downloadBlobFile(blob, filename);
}
