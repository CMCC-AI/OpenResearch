import { getDatabase } from '@/lib/db';
import { Note } from '@/types';

export interface UserPaperState {
  paperId: string;
  bookmarked: boolean;
  liked: boolean;
  dismissed: boolean;
  wantToRead: boolean;
  reading: boolean;
  completed: boolean;
  lastPage: number;
  lastReadAt: string;
  noteCount: number;
}

interface UserPaperRow {
  paper_id: string;
  bookmarked: boolean;
  liked: boolean;
  dismissed: boolean;
  want_to_read: boolean;
  reading: boolean;
  completed: boolean;
  last_page: number;
  last_read_at: Date | string;
  note_count: number;
}

interface NoteRow {
  id: string;
  paper_id: string;
  kind: 'highlight' | 'standalone';
  page_number: number;
  selected_text: string;
  note: string;
  color: string;
  norm_rects: Note['normRects'];
  pdf_sha256: string | null;
  paper_version: string | null;
  created_at: Date | string;
}

function mapNote(row: NoteRow): Note {
  return {
    id: row.id,
    paperId: row.paper_id,
    pageNumber: row.page_number,
    text: row.selected_text,
    note: row.note,
    color: row.color,
    normRects: Array.isArray(row.norm_rects) ? row.norm_rects : [],
    pdfSha256: row.pdf_sha256 || undefined,
    paperVersion: row.paper_version || undefined,
    createdAt: new Date(row.created_at).toISOString(),
    kind: row.kind,
  };
}

export async function getUserPaperState(
  userId: string,
  paperId: string,
): Promise<UserPaperState | null> {
  const sql = getDatabase();
  const rows = await sql<UserPaperRow[]>`
    SELECT
      library.paper_id,
      library.bookmarked,
      library.liked,
      library.dismissed,
      library.want_to_read,
      library.reading,
      library.completed,
      library.last_page,
      library.last_read_at,
      COUNT(notes.id)::int AS note_count
    FROM user_papers library
    LEFT JOIN paper_notes notes
      ON notes.user_id = library.user_id
      AND notes.paper_id = library.paper_id
    WHERE library.user_id = ${userId}
      AND library.paper_id = ${paperId}
    GROUP BY
      library.paper_id,
      library.bookmarked,
      library.liked,
      library.dismissed,
      library.want_to_read,
      library.reading,
      library.completed,
      library.last_page,
      library.last_read_at
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    paperId: row.paper_id,
    bookmarked: row.bookmarked,
    liked: row.liked,
    dismissed: row.dismissed,
    wantToRead: row.want_to_read,
    reading: row.reading,
    completed: row.completed,
    lastPage: row.last_page,
    lastReadAt: new Date(row.last_read_at).toISOString(),
    noteCount: row.note_count,
  };
}

export async function getUserPaperStates(
  userId: string,
  paperIds: string[],
): Promise<Record<string, UserPaperState>> {
  const uniquePaperIds = [...new Set(paperIds)].slice(0, 100);
  if (uniquePaperIds.length === 0) return {};
  const sql = getDatabase();
  const rows = await sql<UserPaperRow[]>`
    SELECT
      library.paper_id,
      library.bookmarked,
      library.liked,
      library.dismissed,
      library.want_to_read,
      library.reading,
      library.completed,
      library.last_page,
      library.last_read_at,
      COUNT(notes.id)::int AS note_count
    FROM user_papers library
    LEFT JOIN paper_notes notes
      ON notes.user_id = library.user_id
      AND notes.paper_id = library.paper_id
    WHERE library.user_id = ${userId}
      AND library.paper_id = ANY(${sql.array(uniquePaperIds)}::text[])
    GROUP BY
      library.paper_id,
      library.bookmarked,
      library.liked,
      library.dismissed,
      library.want_to_read,
      library.reading,
      library.completed,
      library.last_page,
      library.last_read_at
  `;
  return Object.fromEntries(rows.map((row) => [row.paper_id, {
    paperId: row.paper_id,
    bookmarked: row.bookmarked,
    liked: row.liked,
    dismissed: row.dismissed,
    wantToRead: row.want_to_read,
    reading: row.reading,
    completed: row.completed,
    lastPage: row.last_page,
    lastReadAt: new Date(row.last_read_at).toISOString(),
    noteCount: row.note_count,
  }]));
}

export async function markPaperRead(
  userId: string,
  paperId: string,
  lastPage = 1,
): Promise<void> {
  const sql = getDatabase();
  const normalizedPage = Math.max(1, Math.min(100_000, Math.trunc(lastPage)));
  await sql`
    INSERT INTO user_papers (user_id, paper_id, last_page)
    VALUES (${userId}, ${paperId}, ${normalizedPage})
    ON CONFLICT (user_id, paper_id) DO UPDATE SET
      last_page = EXCLUDED.last_page,
      last_read_at = NOW(),
      updated_at = NOW()
  `;
}

export async function setPaperPreference(
  userId: string,
  paperId: string,
  preference: 'bookmarked' | 'liked' | 'dismissed',
  value: boolean,
  recommendationFeedback?: 'not_interested' | 'already_read',
): Promise<void> {
  const sql = getDatabase();
  if (preference === 'bookmarked') {
    await sql`
      INSERT INTO user_papers (user_id, paper_id, bookmarked, want_to_read)
      VALUES (${userId}, ${paperId}, ${value}, ${value})
      ON CONFLICT (user_id, paper_id) DO UPDATE SET
        bookmarked = EXCLUDED.bookmarked,
        want_to_read = EXCLUDED.want_to_read,
        updated_at = NOW()
    `;
    return;
  }
  if (preference === 'dismissed') {
    await sql`
      INSERT INTO user_papers (user_id, paper_id, dismissed, recommendation_feedback)
      VALUES (
        ${userId},
        ${paperId},
        ${value},
        ${value ? recommendationFeedback || 'not_interested' : null}
      )
      ON CONFLICT (user_id, paper_id) DO UPDATE SET
        dismissed = EXCLUDED.dismissed,
        recommendation_feedback = EXCLUDED.recommendation_feedback,
        updated_at = NOW()
    `;
    return;
  }
  await sql`
    INSERT INTO user_papers (user_id, paper_id, liked)
    VALUES (${userId}, ${paperId}, ${value})
    ON CONFLICT (user_id, paper_id) DO UPDATE SET
      liked = EXCLUDED.liked,
      updated_at = NOW()
  `;
}

export async function setPaperReadingStatus(
  userId: string,
  paperId: string,
  status: 'wantToRead' | 'reading' | 'completed',
  value: boolean,
): Promise<void> {
  const sql = getDatabase();
  if (status === 'wantToRead') {
    await sql`
      INSERT INTO user_papers (user_id, paper_id, want_to_read, bookmarked)
      VALUES (${userId}, ${paperId}, ${value}, ${value})
      ON CONFLICT (user_id, paper_id) DO UPDATE SET
        want_to_read = EXCLUDED.want_to_read,
        bookmarked = EXCLUDED.bookmarked,
        updated_at = NOW()
    `;
    return;
  }
  if (status === 'reading') {
    await sql`
      INSERT INTO user_papers (user_id, paper_id, reading)
      VALUES (${userId}, ${paperId}, ${value})
      ON CONFLICT (user_id, paper_id) DO UPDATE SET
        reading = EXCLUDED.reading,
        updated_at = NOW()
    `;
    return;
  }
  await sql`
    INSERT INTO user_papers (user_id, paper_id, completed)
    VALUES (${userId}, ${paperId}, ${value})
    ON CONFLICT (user_id, paper_id) DO UPDATE SET
      completed = EXCLUDED.completed,
      updated_at = NOW()
  `;
}

export async function clearDismissedPapers(userId: string): Promise<number> {
  const rows = await getDatabase()`
    UPDATE user_papers
    SET dismissed = FALSE, recommendation_feedback = NULL, updated_at = NOW()
    WHERE user_id = ${userId} AND dismissed = TRUE
    RETURNING paper_id
  `;
  return rows.length;
}

export async function listNotes(userId: string, paperId: string): Promise<Note[]> {
  const sql = getDatabase();
  const rows = await sql<NoteRow[]>`
    SELECT
      id,
      paper_id,
      kind,
      page_number,
      selected_text,
      note,
      color,
      norm_rects,
      pdf_sha256,
      paper_version,
      created_at
    FROM paper_notes
    WHERE user_id = ${userId}
      AND paper_id = ${paperId}
    ORDER BY created_at DESC, id DESC
  `;
  return rows.map(mapNote);
}

export async function upsertNotes(
  userId: string,
  paperId: string,
  notes: Note[],
): Promise<Note[]> {
  const sql = getDatabase();
  const normalized = notes.slice(0, 2_000);
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO user_papers (user_id, paper_id)
      VALUES (${userId}, ${paperId})
      ON CONFLICT (user_id, paper_id) DO UPDATE SET updated_at = NOW()
    `;
    for (const note of normalized) {
      const kind = note.kind === 'standalone' ? 'standalone' : 'highlight';
      const pageNumber = kind === 'standalone'
        ? 0
        : Math.max(1, Math.min(100_000, Math.trunc(note.pageNumber || 1)));
      await tx`
        INSERT INTO paper_notes (
          id,
          user_id,
          paper_id,
          kind,
          page_number,
          selected_text,
          note,
          color,
          norm_rects,
          pdf_sha256,
          paper_version,
          created_at
        )
        VALUES (
          ${note.id.slice(0, 200)},
          ${userId},
          ${paperId},
          ${kind},
          ${pageNumber},
          ${(note.text || '').slice(0, 20_000)},
          ${(note.note || '').slice(0, 100_000)},
          ${(note.color || '#fef08a').slice(0, 32)},
          ${tx.json(JSON.parse(JSON.stringify(note.normRects || [])))},
          ${note.pdfSha256?.slice(0, 64) || null},
          ${note.paperVersion?.slice(0, 32) || null},
          ${new Date(note.createdAt || Date.now())}
        )
        ON CONFLICT (user_id, id) DO UPDATE SET
          note = EXCLUDED.note,
          color = EXCLUDED.color,
          norm_rects = EXCLUDED.norm_rects,
          pdf_sha256 = EXCLUDED.pdf_sha256,
          paper_version = EXCLUDED.paper_version,
          updated_at = NOW()
      `;
    }
  });
  return listNotes(userId, paperId);
}

export async function updateNote(
  userId: string,
  id: string,
  note: string,
): Promise<boolean> {
  const sql = getDatabase();
  const rows = await sql`
    UPDATE paper_notes
    SET note = ${note.slice(0, 100_000)}, updated_at = NOW()
    WHERE user_id = ${userId} AND id = ${id}
    RETURNING id
  `;
  return rows.length > 0;
}

export async function deleteNote(userId: string, id: string): Promise<boolean> {
  const sql = getDatabase();
  const rows = await sql`
    DELETE FROM paper_notes
    WHERE user_id = ${userId} AND id = ${id}
    RETURNING id
  `;
  return rows.length > 0;
}
