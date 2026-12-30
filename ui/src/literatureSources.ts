import { m } from "./paraglide/messages.js";
import type { LitSource } from "./orxCommand";

export const literatureSources: { id: LitSource; name: string; readonly description: string; url: string }[] = [
  { id: "alphaxiv", name: "arXiv", get description() { return m.lit_src_alphaxiv_desc(); }, url: "https://arxiv.org/" },
  { id: "openalex", name: "OpenAlex", get description() { return m.lit_src_openalex_desc(); }, url: "https://openalex.org/" },
  { id: "biorxiv", name: "bioRxiv", get description() { return m.lit_src_biorxiv_desc(); }, url: "https://www.biorxiv.org/" },
  { id: "pubmed", name: "PubMed", get description() { return m.lit_src_pubmed_desc(); }, url: "https://pubmed.ncbi.nlm.nih.gov/" },
  { id: "semanticscholar", name: "Semantic Scholar", get description() { return m.lit_src_semanticscholar_desc(); }, url: "https://www.semanticscholar.org/" },
  { id: "huggingface", name: "HF Papers", get description() { return m.lit_src_huggingface_desc(); }, url: "https://huggingface.co/papers" },
  { id: "europepmc", name: "Europe PMC", get description() { return m.lit_src_europepmc_desc(); }, url: "https://europepmc.org/" },
  { id: "dblp", name: "DBLP", get description() { return m.lit_src_dblp_desc(); }, url: "https://dblp.org/" },
  { id: "crossref", name: "Crossref", get description() { return m.lit_src_crossref_desc(); }, url: "https://www.crossref.org/" },
  { id: "core", name: "CORE", get description() { return m.lit_src_core_desc(); }, url: "https://core.ac.uk/" },
  { id: "unpaywall", name: "Unpaywall", get description() { return m.lit_src_unpaywall_desc(); }, url: "https://unpaywall.org/" },
];

// These entries open the publisher's search; they are not API search adapters.
export const externalLiteratureSources = [
  { id: "ieee", name: "IEEE Xplore", get description() { return m.lit_ext_ieee_desc(); }, url: "https://ieeexplore.ieee.org/" },
  { id: "cnki", get name() { return m.lit_ext_cnki_name(); }, get description() { return m.lit_ext_cnki_desc(); }, url: "https://www.cnki.net/" },
] as const;
