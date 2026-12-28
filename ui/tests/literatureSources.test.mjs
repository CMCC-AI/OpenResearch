import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { literatureSources, externalLiteratureSources } from "../src/literatureSources.ts";
import { doiFrom, paperUrl } from "../src/components/litSourceUrls.ts";

test("shared literature catalog includes all eleven adapters", () => {
  assert.deepEqual(literatureSources.map(item => item.id), [
    "alphaxiv",
    "openalex",
    "biorxiv",
    "pubmed",
    "semanticscholar",
    "huggingface",
    "europepmc",
    "dblp",
    "crossref",
    "core",
    "unpaywall",
  ]);
});

test("publisher directories use official links without becoming search adapter IDs", () => {
  assert.deepEqual(externalLiteratureSources.map(item => item.id), ["ieee", "cnki"]);
  const ids = new Set(literatureSources.map(item => item.id));
  for (const item of [...literatureSources, ...externalLiteratureSources]) {
    assert.equal(new URL(item.url).protocol, "https:");
    assert.ok(item.description.length > 0);
  }
  assert.ok(externalLiteratureSources.every(item => !ids.has(item.id)));
});

test("paperUrl preserves versioned Crossref DOIs while stripping bioRxiv content suffixes", () => {
  assert.equal(
    paperUrl("crossref", "10.21203/rs.3.rs-5351103/v1"),
    "https://doi.org/10.21203/rs.3.rs-5351103/v1",
  );
  assert.equal(
    paperUrl("crossref", "10.36227/techrxiv.174741878.85729026/v1"),
    "https://doi.org/10.36227/techrxiv.174741878.85729026/v1",
  );
  assert.equal(
    paperUrl("crossref", "10.26434/chemrxiv.15012948/v1"),
    "https://doi.org/10.26434/chemrxiv.15012948/v1",
  );
  assert.equal(
    paperUrl("crossref", "10.55415/deep-2024-0004.v1"),
    "https://doi.org/10.55415/deep-2024-0004.v1",
  );
  assert.equal(
    paperUrl("biorxiv", "https://www.biorxiv.org/content/10.1101/2023.01.01.123456v2.full.pdf"),
    "https://doi.org/10.1101/2023.01.01.123456",
  );
  assert.equal(
    doiFrom("10.1101/2023.01.01.123456v2"),
    "10.1101/2023.01.01.123456",
  );
});

test("alphaxiv adapter uses official arXiv URL and logomark", () => {
  const entry = literatureSources.find(item => item.id === "alphaxiv");
  assert.equal(entry?.name, "arXiv");
  assert.equal(entry?.url, "https://arxiv.org/");

  assert.equal(paperUrl("alphaxiv", "2401.12345"), "https://arxiv.org/abs/2401.12345");
  assert.equal(paperUrl("alphaxiv", "2401.12345v2"), "https://arxiv.org/abs/2401.12345v2");
  assert.equal(paperUrl("alphaxiv", "math/0211159"), "https://arxiv.org/abs/math/0211159");
  assert.equal(
    paperUrl("alphaxiv", "https://www.alphaxiv.org/abs/2401.12345"),
    "https://arxiv.org/abs/2401.12345",
  );
  assert.equal(
    paperUrl("alphaxiv", "https://arxiv.org/pdf/2401.12345.pdf"),
    "https://arxiv.org/abs/2401.12345",
  );
  assert.equal(paperUrl("alphaxiv", "arXiv:2401.12345"), "https://arxiv.org/abs/2401.12345");
  assert.equal(
    paperUrl("alphaxiv", "psyarxiv:2u7h4"),
    "https://www.alphaxiv.org/abs/psyarxiv:2u7h4",
  );

  const logoSource = readFileSync(new URL("../src/components/LitSourceLogo.tsx", import.meta.url), "utf8");
  assert.ok(logoSource.includes('../assets/lit-sources/arxiv.svg'));
  assert.ok(!logoSource.includes("alphaxiv.svg"));
});
