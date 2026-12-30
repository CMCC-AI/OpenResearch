import { t } from "./i18n.mjs";

const ARXIV_API_ENDPOINT = "https://export.arxiv.org/api/query";
const HF_DAILY_PAPERS_ENDPOINT = "https://huggingface.co/api/daily_papers";
const OPENALEX_WORKS_ENDPOINT = "https://api.openalex.org/works";

const CODE_URL_RE =
  /https?:\/\/(?:github\.com|huggingface\.co|gitlab\.com|codeocean\.com)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?/gi;
const PROJECT_URL_RE =
  /https?:\/\/[A-Za-z0-9_.-]+\.github\.io(?:\/[A-Za-z0-9_./-]*)?/gi;

export function normalizeArxivBaseId(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  value = value.replace(/^arxiv:\s*/i, "");
  const urlMatch = /(?:arxiv\.org\/(?:abs|pdf|html|src)\/)([^?#\s]+)/i.exec(
    value,
  );
  if (urlMatch) {
    value = urlMatch[1];
  }
  value = value
    .replace(/\.pdf$/i, "")
    .replace(/[?#].*$/, "")
    .trim();
  // Modern format: YYMM.NNNNN[vN]
  const modern = /^(\d{4}\.\d{4,5})(v\d+)?$/i.exec(value);
  if (modern) {
    return {
      baseId: modern[1],
      version: modern[2] ? modern[2].toLowerCase() : "v1",
    };
  }
  // Legacy format: archive/YYMMNNN[vN]
  const legacy = /^([a-z-]+(?:\.[a-z-]+)?\/\d{7})(v\d+)?$/i.exec(value);
  if (legacy) {
    return {
      baseId: legacy[1].toLowerCase(),
      version: legacy[2] ? legacy[2].toLowerCase() : "v1",
    };
  }
  return null;
}

export function normalizePaperId(raw) {
  const arxiv = normalizeArxivBaseId(raw);
  if (arxiv)
    return { baseId: arxiv.baseId, version: arxiv.version, source: "arxiv" };
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const oaMatch = /^(?:oa:|https?:\/\/openalex\.org\/)(W\d+)$/i.exec(trimmed);
  if (oaMatch) {
    return {
      baseId: `oa:${oaMatch[1].toUpperCase()}`,
      version: "v1",
      source: "openalex",
    };
  }
  return null;
}

function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function collapseWhitespace(text) {
  return decodeXmlEntities(text).replace(/\s+/g, " ").trim();
}

export function extractCodeUrls(text) {
  const seen = new Set();
  const urls = [];
  const source = String(text || "");
  for (const re of [CODE_URL_RE, PROJECT_URL_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source)) !== null) {
      const cleaned = match[0].replace(/[.,;:!?)\]]+$/, "");
      if (seen.has(cleaned)) continue;
      seen.add(cleaned);
      urls.push(cleaned);
      if (urls.length >= 6) return urls;
    }
  }
  return urls;
}

export function classifyPaperType(title, abstract) {
  const combined = `${title} ${abstract}`.toLowerCase();
  if (/\b(survey|review|tutorial|overview of)\b/.test(combined)) {
    return "survey";
  }
  if (
    /\b(benchmark|dataset|corpus|evaluation suite|leaderboard)\b/.test(combined)
  ) {
    return "benchmark";
  }
  if (
    /\b(theorem|proof|bound|convergence|sample complexity|theoretical)\b/.test(
      combined,
    )
  ) {
    return "theory";
  }
  if (
    /\b(system|engine|runtime|scheduler|kernel|disaggregated|serving|cluster|rdma|cuda|triton|throughput|latency)\b/.test(
      combined,
    )
  ) {
    return "system";
  }
  return "method";
}

function extractFirstTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? m[1] : "";
}

export function parseArxivAtomFeed(xml) {
  const entries = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match;
  while ((match = entryRe.exec(String(xml || ""))) !== null) {
    const block = match[1];
    const idRaw = collapseWhitespace(extractFirstTag(block, "id"));
    const parsedId = normalizeArxivBaseId(idRaw);
    if (!parsedId) continue;

    const title = collapseWhitespace(extractFirstTag(block, "title"));
    const abstract = collapseWhitespace(extractFirstTag(block, "summary"));
    if (!title || !abstract) continue;

    const authors = [];
    const affiliations = [];
    const authorRe = /<author\b[^>]*>([\s\S]*?)<\/author>/gi;
    let aMatch;
    while ((aMatch = authorRe.exec(block)) !== null) {
      const name = collapseWhitespace(extractFirstTag(aMatch[1], "name"));
      if (name) authors.push(name);
      const affRe =
        /<arxiv:affiliation\b[^>]*>([\s\S]*?)<\/arxiv:affiliation>/gi;
      let affMatch;
      while ((affMatch = affRe.exec(aMatch[1])) !== null) {
        const aff = collapseWhitespace(affMatch[1]);
        if (aff && !affiliations.includes(aff) && affiliations.length < 6) {
          affiliations.push(aff);
        }
      }
    }

    const categories = [];
    const catRe = /<category\b[^>]*term="([^"]+)"/gi;
    let cMatch;
    while ((cMatch = catRe.exec(block)) !== null) {
      const cat = cMatch[1].trim();
      if (cat && !categories.includes(cat)) categories.push(cat);
    }

    const publishedRaw = collapseWhitespace(
      extractFirstTag(block, "published"),
    );
    const updatedRaw = collapseWhitespace(extractFirstTag(block, "updated"));
    const dateCandidate = (publishedRaw || updatedRaw).slice(0, 10);
    const publishedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateCandidate)
      ? dateCandidate
      : new Date().toISOString().slice(0, 10);

    const commentRaw = collapseWhitespace(
      extractFirstTag(block, "arxiv:comment"),
    );
    const codeUrls = extractCodeUrls(`${abstract} ${commentRaw}`);
    const pdfUrl = `https://arxiv.org/pdf/${parsedId.baseId}.pdf`;
    const paperType = classifyPaperType(title, abstract);

    entries.push({
      arxivBaseId: parsedId.baseId,
      latestVersion: parsedId.version,
      title,
      abstract,
      authors,
      authorsText: [...authors, ...affiliations].join(" "),
      affiliations,
      categories,
      publishedDate,
      pdfUrl,
      codeUrls,
      hasCode: codeUrls.length > 0,
      paperType,
      source: "arxiv",
      externalUrl: `https://arxiv.org/abs/${parsedId.baseId}`,
      communityUpvotes: 0,
    });
  }
  return entries;
}

export function parseHuggingFaceDailyPapers(payload) {
  if (!Array.isArray(payload)) return [];
  const entries = [];
  for (const item of payload) {
    const paper = item?.paper || item;
    const parsedId = normalizeArxivBaseId(String(paper?.id || ""));
    if (!parsedId) continue;
    const title = String(item?.title || paper?.title || "")
      .replace(/\s+/g, " ")
      .trim();
    const abstract = String(item?.summary || paper?.summary || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!title || !abstract) continue;

    const authors = Array.isArray(paper?.authors)
      ? paper.authors
          .map((a) => String(a?.name || "").trim())
          .filter(Boolean)
          .slice(0, 20)
      : [];
    const affiliations = [];
    const orgName = String(
      item?.organization?.fullname ||
        item?.organization?.name ||
        paper?.organization?.fullname ||
        "",
    ).trim();
    if (orgName) affiliations.push(orgName);

    const codeUrls = extractCodeUrls(abstract);
    const githubRepo = String(
      item?.paper?.githubRepo || item?.githubRepo || "",
    ).trim();
    if (
      githubRepo &&
      /^https?:\/\//i.test(githubRepo) &&
      !codeUrls.includes(githubRepo)
    ) {
      codeUrls.unshift(githubRepo);
    }
    const publishedRaw = String(
      item?.publishedAt || paper?.publishedAt || "",
    ).slice(0, 10);
    const publishedDate = /^\d{4}-\d{2}-\d{2}$/.test(publishedRaw)
      ? publishedRaw
      : new Date().toISOString().slice(0, 10);
    const upvotes = Math.max(
      0,
      Number(paper?.upvotes ?? item?.upvotes ?? 0) || 0,
    );

    entries.push({
      arxivBaseId: parsedId.baseId,
      latestVersion: parsedId.version,
      title,
      abstract,
      authors,
      authorsText: [...authors, ...affiliations].join(" "),
      affiliations,
      categories: [],
      publishedDate,
      pdfUrl: `https://arxiv.org/pdf/${parsedId.baseId}.pdf`,
      codeUrls: codeUrls.slice(0, 6),
      hasCode: codeUrls.length > 0,
      paperType: classifyPaperType(title, abstract),
      source: "huggingface",
      externalUrl: `https://huggingface.co/papers/${parsedId.baseId}`,
      communityUpvotes: upvotes,
    });
  }
  return entries;
}

export function reconstructOpenAlexAbstract(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== "object") return "";
  const words = [];
  for (const [token, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 4000) {
        words[pos] = token;
      }
    }
  }
  return words.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

export function parseOpenAlexWorks(payload, { fallbackCategories = [] } = {}) {
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const entries = [];
  for (const work of results) {
    const title = String(work?.title || work?.display_name || "")
      .replace(/\s+/g, " ")
      .trim();
    const abstract = reconstructOpenAlexAbstract(work?.abstract_inverted_index);
    if (!title || !abstract || abstract.length < 40) continue;

    // Try normalizing to arXiv ID if OpenAlex links one
    let parsedArxiv = null;
    if (typeof work?.ids?.arxiv === "string") {
      parsedArxiv = normalizeArxivBaseId(work.ids.arxiv);
    }
    if (!parsedArxiv && Array.isArray(work?.locations)) {
      for (const loc of work.locations) {
        const candidate =
          normalizeArxivBaseId(String(loc?.landing_page_url || "")) ||
          normalizeArxivBaseId(String(loc?.pdf_url || ""));
        if (candidate) {
          parsedArxiv = candidate;
          break;
        }
      }
    }

    const workIdMatch = /\/(W\d+)$/i.exec(String(work?.id || ""));
    if (!parsedArxiv && !workIdMatch) continue;
    const baseId = parsedArxiv
      ? parsedArxiv.baseId
      : `oa:${workIdMatch[1].toUpperCase()}`;

    const authorships = Array.isArray(work?.authorships)
      ? work.authorships
      : [];
    const authors = authorships
      .map((a) => String(a?.author?.display_name || "").trim())
      .filter(Boolean)
      .slice(0, 20);
    const affiliations = Array.from(
      new Set(
        authorships
          .flatMap((a) =>
            Array.isArray(a?.institutions)
              ? a.institutions.map((inst) =>
                  String(inst?.display_name || "").trim(),
                )
              : [],
          )
          .filter(Boolean),
      ),
    ).slice(0, 6);

    const oaPdf =
      work?.open_access?.oa_url ||
      work?.primary_location?.pdf_url ||
      work?.primary_location?.landing_page_url ||
      work?.doi ||
      work?.id ||
      "";
    const pdfUrl = parsedArxiv
      ? `https://arxiv.org/pdf/${parsedArxiv.baseId}.pdf`
      : String(oaPdf);
    const externalUrl = String(
      work?.primary_location?.landing_page_url ||
        work?.doi ||
        work?.id ||
        pdfUrl,
    );
    if (!pdfUrl) continue;

    const dateCandidate = String(work?.publication_date || "").slice(0, 10);
    const publishedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateCandidate)
      ? dateCandidate
      : new Date().toISOString().slice(0, 10);
    const codeUrls = extractCodeUrls(abstract);
    const citedBy = Math.max(0, Number(work?.cited_by_count || 0) || 0);

    entries.push({
      arxivBaseId: baseId,
      latestVersion: parsedArxiv ? parsedArxiv.version : "v1",
      title,
      abstract,
      authors,
      authorsText: [...authors, ...affiliations].join(" "),
      affiliations,
      categories: fallbackCategories.slice(0, 4),
      publishedDate,
      pdfUrl,
      codeUrls,
      hasCode: codeUrls.length > 0,
      paperType: classifyPaperType(title, abstract),
      source: parsedArxiv ? "arxiv" : "openalex",
      externalUrl,
      communityUpvotes: citedBy,
    });
  }
  return entries;
}

async function fetchSingleArxivCategory(
  category,
  { maxResults = 60, fetchImpl = fetch, timeoutMs = 15000 } = {},
) {
  const limit = Math.max(10, Math.min(120, Math.floor(maxResults)));
  const url = `${ARXIV_API_ENDPOINT}?search_query=cat:${encodeURIComponent(category)}&sortBy=submittedDate&sortOrder=descending&max_results=${limit}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        "user-agent": "MobileSci-PaperTracking/1.0 (https://mobilesci.cn)",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(
        t(
          `arXiv API (${category}) returned HTTP ${res.status}`,
          `arXiv API (${category}) 返回 HTTP ${res.status}`,
        ),
      );
    }
    const xml = await res.text();
    return parseArxivAtomFeed(xml);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchArxivByCategories(
  categories,
  { maxResults = 180, fetchImpl = fetch, timeoutMs = 20000 } = {},
) {
  const cleanCats = Array.from(
    new Set(
      (categories || [])
        .map((c) => String(c || "").trim())
        .filter((c) => /^[a-z-]+(?:\.[a-zA-Z-]+)?$/.test(c)),
    ),
  ).slice(0, 6);
  if (!cleanCats.length) return [];

  // Balanced per-category fetch so high-volume cs.CV/cs.LG do not drown out cs.RO/cs.DC/q-bio.BM
  const perCat = Math.max(
    25,
    Math.min(60, Math.ceil(maxResults / cleanCats.length)),
  );
  const byId = new Map();
  let lastError = null;
  for (let i = 0; i < cleanCats.length; i += 2) {
    const slice = cleanCats.slice(i, i + 2);
    const settled = await Promise.allSettled(
      slice.map((cat) =>
        fetchSingleArxivCategory(cat, {
          maxResults: perCat,
          fetchImpl,
          timeoutMs,
        }),
      ),
    );
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        for (const p of outcome.value) {
          if (!byId.has(p.arxivBaseId)) byId.set(p.arxivBaseId, p);
        }
      } else {
        lastError = outcome.reason;
      }
    }
  }
  if (!byId.size && lastError) throw lastError;
  return Array.from(byId.values());
}

export async function fetchHuggingFaceDailyPapers({
  limit = 100,
  fetchImpl = fetch,
  timeoutMs = 12000,
} = {}) {
  const safeLimit = Math.max(10, Math.min(100, Math.floor(limit)));
  const url = `${HF_DAILY_PAPERS_ENDPOINT}?limit=${safeLimit}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        "user-agent": "MobileSci-PaperTracking/1.0 (https://mobilesci.cn)",
        accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(
        t(
          `HuggingFace Daily Papers returned HTTP ${res.status}`,
          `HuggingFace Daily Papers 返回 HTTP ${res.status}`,
        ),
      );
    }
    const payload = await res.json();
    return parseHuggingFaceDailyPapers(payload);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchOpenAlexRecentWorks({
  keywords = [],
  categories = [],
  lookbackDays = 14,
  limit = 40,
  fetchImpl = fetch,
  timeoutMs = 12000,
} = {}) {
  const cleanKeywords = Array.from(
    new Set(
      (keywords || [])
        .map((k) => String(k || "").trim())
        .filter((k) => /^[a-z0-9][a-z0-9\s-]{2,40}$/i.test(k)),
    ),
  ).slice(0, 6);
  if (!cleanKeywords.length) return [];

  const since = new Date(Date.now() - lookbackDays * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
  const query = cleanKeywords.map((k) => `"${k}"`).join(" OR ");
  const params = new URLSearchParams({
    search: query,
    filter: `from_publication_date:${since},has_abstract:true`,
    sort: "publication_date:desc",
    "per-page": String(Math.max(10, Math.min(50, Math.floor(limit)))),
  });
  const url = `${OPENALEX_WORKS_ENDPOINT}?${params.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        "user-agent":
          "MobileSci-PaperTracking/1.0 (mailto:support@mobilesci.cn)",
        accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(
        t(
          `OpenAlex API returned HTTP ${res.status}`,
          `OpenAlex API 返回 HTTP ${res.status}`,
        ),
      );
    }
    const payload = await res.json();
    return parseOpenAlexWorks(payload, { fallbackCategories: categories });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchArxivByIds(
  baseIds,
  { fetchImpl = fetch, timeoutMs = 15000 } = {},
) {
  const cleanIds = Array.from(
    new Set(
      (baseIds || [])
        .map((id) => normalizeArxivBaseId(String(id || ""))?.baseId)
        .filter(Boolean),
    ),
  );
  if (!cleanIds.length) return [];
  const url = `${ARXIV_API_ENDPOINT}?id_list=${encodeURIComponent(cleanIds.join(","))}&max_results=${cleanIds.length}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        "user-agent": "MobileSci-PaperTracking/1.0 (https://mobilesci.cn)",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(
        t(
          `arXiv API seed paper lookup failed (HTTP ${res.status})`,
          `arXiv API 查询种子论文失败（HTTP ${res.status}）`,
        ),
      );
    }
    const xml = await res.text();
    return parseArxivAtomFeed(xml);
  } finally {
    clearTimeout(timer);
  }
}

function mergePaperRecords(existing, incoming) {
  const mergedCode = Array.from(
    new Set([...(existing.codeUrls || []), ...(incoming.codeUrls || [])]),
  ).slice(0, 6);
  const mergedAffs = Array.from(
    new Set([
      ...(existing.affiliations || []),
      ...(incoming.affiliations || []),
    ]),
  ).slice(0, 6);
  const mergedCats = Array.from(
    new Set([...(existing.categories || []), ...(incoming.categories || [])]),
  );
  const sources = new Set([existing.source, incoming.source].filter(Boolean));
  const mergedSource =
    sources.has("arxiv") && sources.has("huggingface")
      ? "arxiv+hf"
      : existing.source || incoming.source || "arxiv";
  return {
    ...existing,
    categories: mergedCats,
    affiliations: mergedAffs,
    authorsText: [...(existing.authors || []), ...mergedAffs].join(" "),
    codeUrls: mergedCode,
    hasCode: mergedCode.length > 0,
    source: mergedSource,
    externalUrl: existing.externalUrl || incoming.externalUrl || null,
    communityUpvotes: Math.max(
      Number(existing.communityUpvotes || 0),
      Number(incoming.communityUpvotes || 0),
    ),
  };
}

export async function upsertArxivPapers(
  pool,
  papers,
  { embeddings = [] } = {},
) {
  let upserted = 0;
  let embedded = 0;
  for (let i = 0; i < papers.length; i++) {
    const p = papers[i];
    const emb =
      Array.isArray(embeddings[i]) && embeddings[i].length > 0
        ? embeddings[i]
        : null;
    if (emb) embedded++;
    await pool.query(
      `INSERT INTO arxiv_papers (
         arxiv_base_id, latest_version, title, abstract, authors, authors_text,
         affiliations, categories, published_date, pdf_url, code_urls, has_code,
         paper_type, embedding, source, external_url, community_upvotes, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8::text[],$9::date,$10,$11::jsonb,$12,$13,$14::real[],$15,$16,$17,now()
       )
       ON CONFLICT (arxiv_base_id) DO UPDATE SET
         latest_version = EXCLUDED.latest_version,
         title = EXCLUDED.title,
         abstract = EXCLUDED.abstract,
         authors = CASE WHEN jsonb_array_length(EXCLUDED.authors) > 0 THEN EXCLUDED.authors ELSE arxiv_papers.authors END,
         authors_text = EXCLUDED.authors_text,
         affiliations = CASE WHEN jsonb_array_length(EXCLUDED.affiliations) > 0 THEN EXCLUDED.affiliations ELSE arxiv_papers.affiliations END,
         categories = CASE WHEN cardinality(EXCLUDED.categories) > 0 THEN EXCLUDED.categories ELSE arxiv_papers.categories END,
         code_urls = CASE WHEN jsonb_array_length(EXCLUDED.code_urls) > 0 THEN EXCLUDED.code_urls ELSE arxiv_papers.code_urls END,
         has_code = arxiv_papers.has_code OR EXCLUDED.has_code,
         paper_type = COALESCE(EXCLUDED.paper_type, arxiv_papers.paper_type),
         embedding = COALESCE(EXCLUDED.embedding, arxiv_papers.embedding),
         source = CASE
           WHEN arxiv_papers.source = EXCLUDED.source THEN arxiv_papers.source
           WHEN (arxiv_papers.source = 'arxiv' AND EXCLUDED.source = 'huggingface')
             OR (arxiv_papers.source = 'huggingface' AND EXCLUDED.source = 'arxiv')
             OR arxiv_papers.source = 'arxiv+hf'
             OR EXCLUDED.source = 'arxiv+hf' THEN 'arxiv+hf'
           ELSE arxiv_papers.source
         END,
         external_url = COALESCE(arxiv_papers.external_url, EXCLUDED.external_url),
         community_upvotes = GREATEST(arxiv_papers.community_upvotes, EXCLUDED.community_upvotes),
         updated_at = now()`,
      [
        p.arxivBaseId,
        p.latestVersion,
        p.title,
        p.abstract,
        JSON.stringify(p.authors),
        p.authorsText,
        JSON.stringify(p.affiliations),
        p.categories,
        p.publishedDate,
        p.pdfUrl,
        JSON.stringify(p.codeUrls),
        Boolean(p.hasCode),
        p.paperType || null,
        emb,
        p.source || "arxiv",
        p.externalUrl || null,
        Number(p.communityUpvotes || 0) || 0,
      ],
    );
    upserted++;
  }
  return { upserted, embedded };
}

export async function syncDailyArxivPool({
  pool,
  aiClient,
  categories,
  topicKeywords = [],
  maxResults = 180,
  batchDate = new Date().toISOString().slice(0, 10),
  fetchImpl = fetch,
}) {
  await pool.query(
    `INSERT INTO arxiv_sync_batches (batch_date, sync_status, last_synced_at)
     VALUES ($1::date, 'running', now())
     ON CONFLICT (batch_date) DO UPDATE SET
       sync_status = 'running',
       error_message = NULL,
       last_synced_at = now()`,
    [batchDate],
  );
  try {
    const [arxivRes, hfRes, oaRes] = await Promise.allSettled([
      fetchArxivByCategories(categories, { maxResults, fetchImpl }),
      fetchHuggingFaceDailyPapers({ limit: 100, fetchImpl }),
      topicKeywords.length > 0
        ? fetchOpenAlexRecentWorks({
            keywords: topicKeywords,
            categories,
            limit: 40,
            fetchImpl,
          })
        : Promise.resolve([]),
    ]);

    const arxivPapers = arxivRes.status === "fulfilled" ? arxivRes.value : [];
    const hfPapers = hfRes.status === "fulfilled" ? hfRes.value : [];
    const oaPapers = oaRes.status === "fulfilled" ? oaRes.value : [];

    if (!arxivPapers.length && !hfPapers.length && !oaPapers.length) {
      const reasons = [arxivRes, hfRes, oaRes]
        .filter((r) => r.status === "rejected")
        .map((r) => r.reason?.message || String(r.reason))
        .join("; ");
      throw new Error(
        reasons ||
          t("All paper sources returned no papers.", "所有论文源均未返回论文"),
      );
    }

    const mergedMap = new Map();
    for (const p of [...arxivPapers, ...hfPapers, ...oaPapers]) {
      if (mergedMap.has(p.arxivBaseId)) {
        mergedMap.set(
          p.arxivBaseId,
          mergePaperRecords(mergedMap.get(p.arxivBaseId), p),
        );
      } else {
        mergedMap.set(p.arxivBaseId, p);
      }
    }
    const papers = Array.from(mergedMap.values());

    let embeddings = [];
    if (aiClient?.hasEmbedding && papers.length > 0) {
      const texts = papers.map((p) => `${p.title}\n${p.abstract}`);
      embeddings = await aiClient.embedTexts(texts).catch(() => []);
    }
    const { upserted, embedded } = await upsertArxivPapers(pool, papers, {
      embeddings,
    });
    await pool.query(
      `UPDATE arxiv_sync_batches SET
         total_fetched = $2,
         new_papers = $3,
         embedded_count = $4,
         sync_status = 'completed',
         error_message = NULL,
         last_synced_at = now()
       WHERE batch_date = $1::date`,
      [batchDate, papers.length, upserted, embedded],
    );
    return {
      batchDate,
      totalFetched: papers.length,
      upserted,
      embedded,
      sources: {
        arxiv: arxivPapers.length,
        huggingface: hfPapers.length,
        openalex: oaPapers.length,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool.query(
      `UPDATE arxiv_sync_batches SET
         sync_status = 'failed',
         error_message = $2,
         last_synced_at = now()
       WHERE batch_date = $1::date`,
      [batchDate, message.slice(0, 1000)],
    );
    throw err;
  }
}

export async function resolveAndUpsertSeedPapers({
  pool,
  aiClient,
  inputs,
  fetchImpl = fetch,
}) {
  const normalized = [];
  const invalid = [];
  for (const raw of inputs || []) {
    const parsed = normalizeArxivBaseId(String(raw || ""));
    if (!parsed) {
      invalid.push(String(raw || "").trim());
    } else if (!normalized.includes(parsed.baseId)) {
      normalized.push(parsed.baseId);
    }
  }
  if (!normalized.length) {
    return { papers: [], invalid };
  }
  const existing = await pool.query(
    `SELECT arxiv_base_id, latest_version, title, abstract, authors, affiliations,
            categories, published_date::text AS published_date, pdf_url, code_urls,
            has_code, paper_type, embedding
     FROM arxiv_papers
     WHERE arxiv_base_id = ANY($1::text[])`,
    [normalized],
  );
  const byId = new Map();
  for (const row of existing.rows) {
    byId.set(row.arxiv_base_id, row);
  }
  const missing = normalized.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const fetched = await fetchArxivByIds(missing, { fetchImpl });
    let embeddings = [];
    if (aiClient?.hasEmbedding && fetched.length > 0) {
      embeddings = await aiClient
        .embedTexts(fetched.map((p) => `${p.title}\n${p.abstract}`))
        .catch(() => []);
    }
    await upsertArxivPapers(pool, fetched, { embeddings });
    for (let i = 0; i < fetched.length; i++) {
      const f = fetched[i];
      byId.set(f.arxivBaseId, {
        arxiv_base_id: f.arxivBaseId,
        latest_version: f.latestVersion,
        title: f.title,
        abstract: f.abstract,
        authors: f.authors,
        affiliations: f.affiliations,
        categories: f.categories,
        published_date: f.publishedDate,
        pdf_url: f.pdfUrl,
        code_urls: f.codeUrls,
        has_code: f.hasCode,
        paper_type: f.paperType,
      });
    }
  }
  const papers = normalized
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((row) => ({
      arxivBaseId: row.arxiv_base_id,
      latestVersion: row.latest_version,
      title: row.title,
      abstract: row.abstract,
      authors: Array.isArray(row.authors) ? row.authors : [],
      affiliations: Array.isArray(row.affiliations) ? row.affiliations : [],
      categories: Array.isArray(row.categories) ? row.categories : [],
      publishedDate: row.published_date,
      pdfUrl: row.pdf_url,
      codeUrls: Array.isArray(row.code_urls) ? row.code_urls : [],
      hasCode: Boolean(row.has_code),
      paperType: row.paper_type || null,
    }));
  const notFound = normalized.filter((id) => !byId.has(id));
  return { papers, invalid, notFound };
}
