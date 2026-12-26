import { getDatabase } from '@/lib/db';
import type { Researcher } from '@/types';

interface AuthorPaperRow {
  paper_id: string;
  paper_title: string;
  published_at: Date | string | null;
  categories: string[];
  author: Record<string, unknown>;
}

function normalizedSlug(name: string, candidate?: unknown): string {
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim().toLowerCase();
  }

  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export async function listResearchers(options: {
  query?: string;
  sort?: 'papers' | 'recent';
  limit?: number;
} = {}): Promise<Researcher[]> {
  const sql = getDatabase();
  const rows = await sql<AuthorPaperRow[]>`
    SELECT
      p.id AS paper_id,
      p.title AS paper_title,
      p.published_at,
      p.categories,
      author.value AS author
    FROM papers p
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(p.authors) = 'array' THEN p.authors
        ELSE '[]'::jsonb
      END
    ) AS author(value)
    WHERE NULLIF(BTRIM(author.value->>'name'), '') IS NOT NULL
    ORDER BY p.published_at DESC NULLS LAST, p.id DESC
  `;

  const researchers = new Map<string, {
    researcher: Researcher;
    paperIds: Set<string>;
    topics: Set<string>;
  }>();

  for (const row of rows) {
    const name = typeof row.author.name === 'string'
      ? row.author.name.trim()
      : '';
    if (!name) continue;

    const slug = normalizedSlug(name, row.author.slug);
    const key = slug || name.toLocaleLowerCase();
    const existing = researchers.get(key);
    const publishedAt = row.published_at
      ? new Date(row.published_at).toISOString().slice(0, 10)
      : undefined;

    if (!existing) {
      researchers.set(key, {
        researcher: {
          id: key,
          name,
          slug,
          paperCount: 0,
          topics: [],
          latestPaperAt: publishedAt,
          latestPaperId: row.paper_id,
          latestPaperTitle: row.paper_title,
        },
        paperIds: new Set(),
        topics: new Set(),
      });
    }

    const entry = researchers.get(key);
    if (!entry) continue;
    entry.paperIds.add(row.paper_id);
    row.categories.forEach((category) => entry.topics.add(category));
  }

  const query = options.query?.trim().toLocaleLowerCase() || '';
  const limit = Math.min(500, Math.max(1, options.limit || 200));
  const result = [...researchers.values()].map(({ researcher, paperIds, topics }) => ({
    ...researcher,
    paperCount: paperIds.size,
    topics: [...topics].slice(0, 8),
  })).filter((researcher) => (
    !query
    || researcher.name.toLocaleLowerCase().includes(query)
    || researcher.topics.some((topic) => topic.toLocaleLowerCase().includes(query))
  ));

  result.sort((a, b) => {
    if (options.sort === 'recent') {
      return (b.latestPaperAt || '').localeCompare(a.latestPaperAt || '')
        || b.paperCount - a.paperCount;
    }
    return b.paperCount - a.paperCount
      || (b.latestPaperAt || '').localeCompare(a.latestPaperAt || '');
  });

  return result.slice(0, limit);
}
