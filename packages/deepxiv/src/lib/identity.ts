import { randomUUID } from 'node:crypto';
import { getDatabase } from '@/lib/db';
import type { InternalIdentity } from '@/internal-auth';

export interface ResolvedDeepXivUser {
  id: string;
  name: string;
  interests: string[];
  role: 'user' | 'admin';
}

interface UserRow {
  id: string;
  name: string;
  interests: string[] | null;
  role: 'user' | 'admin';
}

function displayName(value: string): string {
  const cleaned = [...value.trim()].slice(0, 80).join('');
  return [...cleaned].length < 2 ? `${cleaned || 'MobileSci'}用户` : cleaned;
}

/**
 * Resolve an immutable MobileSci (OpenResearch) user UUID to its DeepXiv
 * internal user record via `user_identities(provider='openresearch', subject)`.
 * Preserves all existing MobileSci user libraries, bookmarks, reading progress,
 * and PDF highlight notes without merging by email.
 */
export async function resolveOpenResearchUser(
  identity: InternalIdentity,
  options: { createIfMissing?: boolean } = {},
): Promise<ResolvedDeepXivUser | null> {
  const createIfMissing = options.createIfMissing ?? true;
  const sql = getDatabase();

  const existing = await sql<UserRow[]>`
    SELECT u.id, u.name, u.interests, u.role
    FROM user_identities ui
    JOIN users u ON u.id = ui.user_id
    WHERE ui.provider = 'openresearch'
      AND ui.subject = ${identity.subject}
    LIMIT 1
  `;
  if (existing[0]) {
    const row = existing[0];
    return {
      id: row.id,
      name: row.name,
      interests: Array.isArray(row.interests) ? row.interests : [],
      role: identity.role === 'admin' ? 'admin' : row.role,
    };
  }

  if (!createIfMissing) return null;

  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`openresearch:${identity.subject}`}, 0))`;
    const again = await tx<UserRow[]>`
      SELECT u.id, u.name, u.interests, u.role
      FROM user_identities ui
      JOIN users u ON u.id = ui.user_id
      WHERE ui.provider = 'openresearch'
        AND ui.subject = ${identity.subject}
      LIMIT 1
    `;
    if (again[0]) {
      const row = again[0];
      return {
        id: row.id,
        name: row.name,
        interests: Array.isArray(row.interests) ? row.interests : [],
        role: identity.role === 'admin' ? 'admin' : row.role,
      };
    }

    const userId = randomUUID();
    const safeName = displayName(identity.name);
    await tx`
      INSERT INTO users (id, name, email, password_hash, role, last_login_at)
      VALUES (${userId}, ${safeName}, NULL, NULL, ${identity.role}, NOW())
    `;
    await tx`
      INSERT INTO user_identities (provider, subject, user_id)
      VALUES ('openresearch', ${identity.subject}, ${userId})
    `;
    return {
      id: userId,
      name: safeName,
      interests: [],
      role: identity.role,
    };
  });
}

export async function updateUserInterests(
  userId: string,
  interests: string[],
): Promise<string[]> {
  const normalized = [
    ...new Set(
      interests
        .map((item) => item.trim().slice(0, 60))
        .filter(Boolean)
        .slice(0, 12),
    ),
  ];
  const sql = getDatabase();
  const rows = await sql<{ interests: string[] | null }[]>`
    UPDATE users
    SET interests = ${sql.array(normalized)}, updated_at = NOW()
    WHERE id = ${userId}
    RETURNING interests
  `;
  return Array.isArray(rows[0]?.interests) ? rows[0].interests : normalized;
}
