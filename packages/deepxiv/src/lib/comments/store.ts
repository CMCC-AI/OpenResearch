import { getDatabase } from '@/lib/db';
import type { Comment } from '@/types';

interface CommentRow {
  id: string;
  paper_id: string;
  parent_id: string | null;
  author_name: string;
  user_id: string | null;
  content: string;
  likes_count: number;
  created_at: Date | string;
}

function mapComment(row: CommentRow): Comment {
  return {
    id: String(row.id),
    paperId: row.paper_id,
    author: { name: row.author_name, userId: row.user_id || undefined },
    content: row.content,
    createdAt: new Date(row.created_at).toISOString(),
    likes: row.likes_count,
    replies: [],
  };
}

export async function listPaperComments(paperId: string): Promise<Comment[]> {
  const sql = getDatabase();
  const rows = await sql<CommentRow[]>`
    SELECT
      id,
      paper_id,
      parent_id,
      author_name,
      user_id,
      content,
      likes_count,
      created_at
    FROM paper_comments
    WHERE paper_id = ${paperId}
    ORDER BY created_at ASC, id ASC
  `;

  const comments = new Map<string, Comment>();
  const roots: Comment[] = [];

  for (const row of rows) {
    comments.set(String(row.id), mapComment(row));
  }

  for (const row of rows) {
    const comment = comments.get(String(row.id));
    if (!comment) continue;

    if (row.parent_id) {
      const parent = comments.get(String(row.parent_id));
      if (parent) {
        parent.replies = [...(parent.replies || []), comment];
        continue;
      }
    }
    roots.push(comment);
  }

  return roots.reverse();
}

export async function createPaperComment(input: {
  paperId: string;
  authorName: string;
  content: string;
  parentId?: string;
  userId?: string;
}): Promise<Comment> {
  const sql = getDatabase();
  const rows = await sql<CommentRow[]>`
    INSERT INTO paper_comments (
      paper_id,
      parent_id,
      author_name,
      user_id,
      content
    )
    VALUES (
      ${input.paperId},
      ${input.parentId || null},
      ${input.authorName},
      ${input.userId || null},
      ${input.content}
    )
    RETURNING
      id,
      paper_id,
      parent_id,
      author_name,
      user_id,
      content,
      likes_count,
      created_at
  `;

  return mapComment(rows[0]);
}
