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

import { LIT_SOURCE_NAME } from "./litSourceUrls";
export {
  alphaxivPaperUrl,
  doiFrom,
  isStandardArxivId,
  LIT_SOURCE_NAME,
  litSourceLabel,
  paperUrl,
} from "./litSourceUrls";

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
