import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import postgres from 'postgres';

const DATABASE_URL = process.env.DATABASE_URL;
const SECRET = 'test-deepxiv-internal-secret-at-least-32-chars';

test('DeepXiv HTTP API integration (migrations, identity mapping, notes, comments, PDF range)', { skip: !DATABASE_URL }, async (t) => {
  const paperDir = mkdtempSync(join(tmpdir(), 'deepxiv-papers-'));
  process.env.PAPER_STORAGE_DIR = paperDir;

  // Apply all SQL migrations against test DB (max: 1 allows BEGIN/COMMIT inside SQL files)
  const sql = postgres(DATABASE_URL, { max: 1, prepare: false, idle_timeout: 2 });
  let server = null;
  t.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (globalThis.__deeplitDatabase) {
      await globalThis.__deeplitDatabase.end({ timeout: 2 }).catch(() => {});
      globalThis.__deeplitDatabase = undefined;
    }
    await sql.end({ timeout: 2 }).catch(() => {});
    rmSync(paperDir, { recursive: true, force: true });
  });
  const migrationsDir = resolve(new URL('../db/migrations', import.meta.url).pathname);
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await sql.unsafe(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  // Seed one paper + local PDF asset
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const storageKey = '2501.00001-0123456789abcdef0123.pdf';
  writeFileSync(join(paperDir, storageKey), pdfBytes);

  await sql`
    INSERT INTO papers (id, title, abstract, authors, categories, hf_url, arxiv_url, pdf_url)
    VALUES (
      '2501.00001',
      'Test DeepXiv Paper',
      'An abstract for integration verification.',
      '[{"name":"Ada Lovelace","slug":"ada-lovelace"}]'::jsonb,
      ARRAY['cs.AI', 'cs.LG'],
      'https://huggingface.co/papers/2501.00001',
      'https://arxiv.org/abs/2501.00001',
      'https://arxiv.org/pdf/2501.00001'
    )
    ON CONFLICT (id) DO NOTHING
  `;
  await sql`
    INSERT INTO paper_assets (paper_id, asset_type, source_url, storage_provider, storage_key, sha256, size_bytes, mime_type, status, is_current)
    VALUES (
      '2501.00001',
      'pdf',
      'https://arxiv.org/pdf/2501.00001',
      'local',
      ${storageKey},
      ${'a'.repeat(64)},
      ${pdfBytes.length},
      'application/pdf',
      'ready',
      TRUE
    )
    ON CONFLICT (paper_id, asset_type, sha256) DO NOTHING
  `;

  const { createDeepXivServer } = await import('../dist/server.mjs');
  const { transform } = await import('esbuild');
  const authSrc = readFileSync(new URL('../src/internal-auth.ts', import.meta.url), 'utf8');
  const authJs = await transform(authSrc, { format: 'esm', loader: 'ts' });
  const { signInternalHeaders } = await import(`data:text/javascript;base64,${Buffer.from(authJs.code).toString('base64')}`);

  server = createDeepXivServer({ secret: SECRET, inlineDanmakuProcess: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const user = { subject: '11111111-2222-3333-4444-555555555555', name: '测试学者', role: 'user' };
  async function api(method, pathAndQuery, { identity = user, body, extraHeaders = {} } = {}) {
    const headers = {
      ...signInternalHeaders(SECRET, { method, pathAndQuery, identity }),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    };
    return fetch(`${base}${pathAndQuery}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  // Healthz
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);

  // Reject unsigned internal calls
  const unauth = await fetch(`${base}/internal/papers`);
  assert.equal(unauth.status, 401);

  // List papers
  const listRes = await api('GET', '/internal/papers?tab=hot&limit=10');
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.ok(listData.total >= 1);
  assert.equal(listData.papers[0].id, '2501.00001');

  // Paper detail & context
  const detailRes = await api('GET', '/internal/papers/2501.00001');
  assert.equal(detailRes.status, 200);
  const detailData = await detailRes.json();
  assert.equal(detailData.inCorpus, true);
  assert.equal(detailData.paper.pdfStoredLocally, true);

  const ctxRes = await api('GET', '/internal/papers/2501.00001/context');
  assert.equal(ctxRes.status, 200);
  const ctxData = await ctxRes.json();
  assert.equal(ctxData.title, 'Test DeepXiv Paper');

  // Local PDF Byte-Range 206 streaming
  const rangeRes = await api('GET', `/internal/assets/${encodeURIComponent(storageKey)}`, {
    extraHeaders: { Range: 'bytes=0-7' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-7/${pdfBytes.length}`);
  assert.equal(await rangeRes.text(), '%PDF-1.4');

  // Bookmark + reading progress + notes + comments using OpenResearch identity
  const bmRes = await api('POST', '/internal/library', {
    body: { paperId: '2501.00001', action: 'bookmarked', value: true },
  });
  assert.equal(bmRes.status, 200);
  const bmData = await bmRes.json();
  assert.equal(bmData.item.bookmarked, true);

  const noteRes = await api('POST', '/internal/notes', {
    body: {
      paperId: '2501.00001',
      note: {
        id: 'note-1',
        paperId: '2501.00001',
        pageNumber: 1,
        text: 'Important theorem',
        note: 'Verify assumptions',
        color: '#fef08a',
        normRects: [{ topRatio: 0.1, leftRatio: 0.1, widthRatio: 0.4, heightRatio: 0.03 }],
        createdAt: new Date().toISOString(),
        kind: 'highlight',
      },
    },
  });
  assert.equal(noteRes.status, 200);
  assert.equal((await noteRes.json()).notes.length, 1);

  const commentRes = await api('POST', '/internal/comments', {
    body: { paperId: '2501.00001', content: '很清晰的实验设计' },
  });
  assert.equal(commentRes.status, 201);
  const comment = await commentRes.json();
  assert.equal(comment.author.name, '测试学者');

  // Verify user_identities link uses provider='openresearch'
  const links = await sql`
    SELECT provider, subject FROM user_identities
    WHERE provider = 'openresearch' AND subject = ${user.subject}
  `;
  assert.equal(links.length, 1);
});
