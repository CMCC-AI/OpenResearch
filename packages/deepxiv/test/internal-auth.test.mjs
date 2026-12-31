import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

const source = await readFile(new URL('../src/internal-auth.ts', import.meta.url), 'utf8');
const compiled = await transform(source, { format: 'esm', loader: 'ts' });
const mod = await import(`data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`);

const { signInternalHeaders, verifyInternalRequest } = mod;
const SECRET = 'a'.repeat(40);

test('signInternalHeaders + verifyInternalRequest round-trips UTF-8 identity', () => {
  const now = 1_750_000_000_000;
  const headers = signInternalHeaders(SECRET, {
    method: 'POST',
    pathAndQuery: '/internal/notes?paperId=2501.00001',
    identity: {
      subject: '11111111-2222-3333-4444-555555555555',
      name: '张研究员',
      role: 'admin',
    },
    now,
  });

  const verified = verifyInternalRequest(
    SECRET,
    'POST',
    '/internal/notes?paperId=2501.00001',
    headers,
    now + 5_000,
  );
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.identity, {
    subject: '11111111-2222-3333-4444-555555555555',
    name: '张研究员',
    role: 'admin',
  });
});

test('verifyInternalRequest allows anonymous signed public requests', () => {
  const now = 1_750_000_000_000;
  const headers = signInternalHeaders(SECRET, {
    method: 'GET',
    pathAndQuery: '/internal/papers?tab=hot',
    identity: null,
    now,
  });
  const verified = verifyInternalRequest(SECRET, 'GET', '/internal/papers?tab=hot', headers, now);
  assert.equal(verified.ok, true);
  assert.equal(verified.identity, null);
});

test('verifyInternalRequest rejects tampered path, forged user, expired ts, and wrong secret', () => {
  const now = 1_750_000_000_000;
  const headers = signInternalHeaders(SECRET, {
    method: 'GET',
    pathAndQuery: '/internal/library',
    identity: { subject: 'user-1', name: 'Alice', role: 'user' },
    now,
  });

  // Path tamper
  assert.equal(verifyInternalRequest(SECRET, 'GET', '/internal/notes', headers, now).ok, false);
  // Method tamper
  assert.equal(verifyInternalRequest(SECRET, 'POST', '/internal/library', headers, now).ok, false);
  // Forged user header
  assert.equal(
    verifyInternalRequest(SECRET, 'GET', '/internal/library', { ...headers, 'x-mobilesci-internal-user-id': 'user-2' }, now).ok,
    false,
  );
  // Expired timestamp (>60s)
  assert.equal(verifyInternalRequest(SECRET, 'GET', '/internal/library', headers, now + 61_000).ok, false);
  // Wrong secret
  assert.equal(verifyInternalRequest('b'.repeat(40), 'GET', '/internal/library', headers, now).ok, false);
});
