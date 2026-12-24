// Brand marks + command parsing for the literature sources, used to render
// Discovery and `orx paper` tool calls in chat as a real search ("Searching
// OpenAlex for …") instead of a raw shell line. The official SVGs are inlined
// at build time via `?raw` (no external asset — the UI is rust-embedded and
// CSP-locked) and shown in a small white tile so the black marks (OpenAlex,
// bioRxiv) stay visible in dark mode and every source reads uniformly. PubMed's
// is a placeholder mark until the official one is added.

import arxivSvg from "../assets/lit-sources/arxiv.svg";
import biorxivSvg from "../assets/lit-sources/biorxiv.svg";
import coreSvg from "../assets/lit-sources/core.svg";
import crossrefSvg from "../assets/lit-sources/crossref.svg";
import dblpSvg from "../assets/lit-sources/dblp.svg";
import europepmcSvg from "../assets/lit-sources/europepmc.svg";
import huggingfaceSvg from "../assets/lit-sources/huggingface.svg";
import openalexSvg from "../assets/lit-sources/openalex.svg";
import pubmedSvg from "../assets/lit-sources/pubmed.svg";
import semanticscholarSvg from "../assets/lit-sources/semanticscholar.svg";
import unpaywallSvg from "../assets/lit-sources/unpaywall.svg";
import type { LitSource } from "../orxCommand";
export { parseOrxLit, type LitSource, type OrxLitCall } from "../orxCommand";

export const LIT_SOURCE_NAME: Record<LitSource, string> = {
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

const LIT_SOURCE_SVG: Record<LitSource, string> = {
  alphaxiv: arxivSvg,
  openalex: openalexSvg,
  biorxiv: biorxivSvg,
  pubmed: pubmedSvg,
  semanticscholar: semanticscholarSvg,
  huggingface: huggingfaceSvg,
  europepmc: europepmcSvg,
  dblp: dblpSvg,
  crossref: crossrefSvg,
  core: coreSvg,
  unpaywall: unpaywallSvg,
};

/** `decorative` when the source name is already shown as adjacent text (Settings
 * rows); otherwise the logo carries the source name for screen readers. */
export function LitSourceLogo({
  source,
  size = 16,
  decorative = false,
  className = "",
}: {
  source: LitSource;
  size?: number;
  decorative?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`lit-logo flex-none inline-flex items-center justify-center p-[1.5px] box-border bg-white rounded-[3px] shadow-logo [&_img]:w-full [&_img]:h-full [&_img]:block ${className}`}
      style={{ width: size, height: size }}
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": LIT_SOURCE_NAME[source] })}
    >
      <img src={LIT_SOURCE_SVG[source]} alt="" aria-hidden="true" className="w-full h-full block" />
    </span>
  );
}

/** Bare DOI (`10.<registrant>/<suffix>`) out of an id or URL, or null. Strips a
 * trailing bioRxiv/medRxiv content-URL suffix (`v2`, `v2.full`, `v2.full.pdf`)
 * so the DOI resolves on doi.org, while preserving versioned DOIs from other
 * registrars (e.g. Research Square `.../v1`, TechRxiv `.../v1`, Preprints `.v1`). */
export function doiFrom(id: string): string | null {
  const s = id.trim().replace(/^https?:\/\/doi\.org\//i, "").replace(/^doi:/i, "");
  const m = s.match(/10\.\d+\/[^\s?#]+/);
  if (!m) return null;
  const bare = m[0].replace(/[.,)]+$/, "");
  const isBiorxivContentUrl = /(?:biorxiv|medrxiv)\.org\/content\//i.test(id);
  const isBiorxivVersionedDoi = /^10\.1101\/.*\dv\d+(?:\.[a-z][a-z-]*)*$/i.test(bare);
  if (isBiorxivContentUrl || isBiorxivVersionedDoi) {
    return bare.replace(/v\d+(\.[a-z][a-z-]*)*$/i, "");
  }
  return bare;
}

function stripAlphaxivId(id: string): string {
  const s = id.trim();
  const stripped = s
    .split(/[?#]/)[0]
    .replace(/\/+$/, "")
    .replace(/^https?:\/\/(?:www\.)?(?:arxiv|alphaxiv)\.org\/(?:abs|pdf|overview|html)\//i, "")
    .replace(/^arxiv:/i, "")
    .replace(/\.(pdf|md)$/i, "");
  return stripped || s;
}

/** True only for canonical arXiv ids (new `YYMM.NNNN[N][vN]` or old
 * `archive[.XX]/YYMMNNN[vN]`). Excludes alphaXiv native slugs (e.g.
 * `2612.diffusion-transformer-kv-quantization`) and OSF-style prefixes
 * (`psyarxiv:2u7h4`, `socarxiv:wbfqd`). */
export function isStandardArxivId(id: string): boolean {
  const s = stripAlphaxivId(id);
  return (
    /^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(s) ||
    /^[a-z-]+(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?$/i.test(s)
  );
}

/** Public URL for an `alphaxiv`-sourced hit: canonical arXiv ids open on
 * `arxiv.org/abs/...`; alphaXiv-hosted slugs and external preprint prefixes
 * (`psyarxiv:...`, `socarxiv:...`) open on `www.alphaxiv.org/abs/...` while
 * preserving `:` in the path. */
export function alphaxivPaperUrl(id: string): string {
  const raw = stripAlphaxivId(id);
  if (isStandardArxivId(raw)) {
    const encodedPath = raw.split("/").map(encodeURIComponent).join("/");
    return `https://arxiv.org/abs/${encodedPath}`;
  }
  const encodedPath = raw
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ":"))
    .join("/");
  return `https://www.alphaxiv.org/abs/${encodedPath}`;
}

/** Display label for a hit's source badge, distinguishing non-arXiv items
 * returned by the alphaXiv aggregator (e.g. PsyArXiv, SocArXiv, alphaXiv). */
export function litSourceLabel(source: LitSource, id?: string): string {
  if (source === "alphaxiv" && id) {
    const bare = stripAlphaxivId(id);
    if (isStandardArxivId(bare)) return "arXiv";
    const colonIdx = bare.indexOf(":");
    if (colonIdx > 0) {
      const prefix = bare.slice(0, colonIdx).toLowerCase();
      if (prefix === "psyarxiv") return "PsyArXiv";
      if (prefix === "socarxiv") return "SocArXiv";
      if (prefix === "edarxiv") return "EdArXiv";
      if (prefix === "engrxiv") return "engrXiv";
      if (prefix === "bioarxiv" || prefix === "biorxiv") return "bioRxiv";
      if (prefix === "medarxiv" || prefix === "medrxiv") return "medRxiv";
    }
    return "alphaXiv";
  }
  return LIT_SOURCE_NAME[source];
}

/** The public page to open for a fetched paper, on its own source: arXiv for
 * canonical arXiv ids, alphaXiv for alphaXiv slugs/federated preprints, the
 * resolving DOI (→ bioRxiv) for bioRxiv, the DOI or the OpenAlex work page
 * for OpenAlex, and the PubMed record for a PMID. */
export function paperUrl(source: LitSource, id: string): string {
  const s = id.trim();
  if (source === "alphaxiv") {
    return alphaxivPaperUrl(s);
  }
  if (source === "huggingface") {
    const last = s.split(/[?#]/)[0].split("/").pop() || s;
    const arxivId = last.replace(/v\d+$/i, "");
    return `https://huggingface.co/papers/${encodeURIComponent(arxivId)}`;
  }
  if (source === "semanticscholar") {
    const doi = doiFrom(s);
    if (doi) return `https://doi.org/${doi}`;
    if (isStandardArxivId(s)) {
      return `https://arxiv.org/abs/${encodeURIComponent(s.replace(/v\d+$/i, ""))}`;
    }
    return `https://www.semanticscholar.org/paper/${encodeURIComponent(s)}`;
  }
  if (source === "europepmc") {
    const doi = doiFrom(s);
    if (/^PMC\d+$/i.test(s)) return `https://europepmc.org/articles/${encodeURIComponent(s.toUpperCase())}`;
    if (doi) return `https://doi.org/${doi}`;
    if (/^\d{1,9}$/.test(s)) return `https://europepmc.org/article/MED/${s}`;
    return `https://europepmc.org/search?query=${encodeURIComponent(s)}`;
  }
  if (source === "dblp") {
    if (/^https?:\/\//i.test(s)) return s;
    const doi = doiFrom(s);
    if (doi) return `https://doi.org/${doi}`;
    return `https://dblp.org/search?q=${encodeURIComponent(s)}`;
  }
  if (source === "core") {
    const doi = doiFrom(s);
    if (doi) return `https://doi.org/${doi}`;
    if (isStandardArxivId(s)) {
      return `https://arxiv.org/abs/${encodeURIComponent(s.replace(/v\d+$/i, ""))}`;
    }
    return `https://core.ac.uk/works/${encodeURIComponent(s)}`;
  }
  if (source === "crossref" || source === "unpaywall") {
    const doi = doiFrom(s);
    if (doi) return `https://doi.org/${doi}`;
  }
  if (source === "pubmed") {
    const path = s.split(/[?#]/)[0];
    const pmid = /^pmid:/i.test(path) ? path.slice(5).trim() : path.replace(/\/+$/, "").split("/").pop();
    if (pmid && /^\d{1,9}$/.test(pmid)) return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  }
  const doi = doiFrom(s);
  if (doi) return `https://doi.org/${doi}`;
  if (source === "openalex") {
    const wid = s.split("/").pop() || s;
    return `https://openalex.org/${encodeURIComponent(wid)}`;
  }
  return `https://doi.org/${s}`;
}
