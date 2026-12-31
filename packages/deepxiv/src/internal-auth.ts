import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const HEADER_TS = 'x-mobilesci-internal-ts';
export const HEADER_SIG = 'x-mobilesci-internal-sig';
export const HEADER_USER_ID = 'x-mobilesci-internal-user-id';
export const HEADER_USER_NAME = 'x-mobilesci-internal-user-name';
export const HEADER_USER_ROLE = 'x-mobilesci-internal-user-role';

const MAX_SKEW_MS = 60_000;
const UUID_OR_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface InternalIdentity {
  subject: string;
  name: string;
  role: 'user' | 'admin';
}

export function encodeHeaderText(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

export function decodeHeaderText(encoded: string): string {
  if (!encoded) return '';
  return Buffer.from(encoded, 'base64url').toString('utf8');
}

function signaturePayload(input: {
  ts: string;
  method: string;
  pathAndQuery: string;
  userId: string;
  userNameB64: string;
  userRole: string;
}): string {
  return [
    input.ts,
    input.method.toUpperCase(),
    input.pathAndQuery,
    input.userId,
    input.userNameB64,
    input.userRole,
  ].join('\n');
}

export function computeInternalSignature(
  secret: string,
  input: {
    ts: string;
    method: string;
    pathAndQuery: string;
    userId: string;
    userNameB64: string;
    userRole: string;
  },
): string {
  return createHmac('sha256', secret)
    .update(signaturePayload(input))
    .digest('hex');
}

export function signInternalHeaders(
  secret: string,
  input: {
    method: string;
    pathAndQuery: string;
    identity?: InternalIdentity | null;
    now?: number;
  },
): Record<string, string> {
  const ts = String(input.now ?? Date.now());
  const userId = input.identity?.subject?.trim() || '';
  const userNameB64 = input.identity?.name ? encodeHeaderText(input.identity.name) : '';
  const userRole = input.identity?.role === 'admin' ? 'admin' : userId ? 'user' : '';
  const sig = computeInternalSignature(secret, {
    ts,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    userId,
    userNameB64,
    userRole,
  });
  const headers: Record<string, string> = {
    [HEADER_TS]: ts,
    [HEADER_SIG]: sig,
  };
  if (userId) {
    headers[HEADER_USER_ID] = userId;
    headers[HEADER_USER_NAME] = userNameB64;
    headers[HEADER_USER_ROLE] = userRole;
  }
  return headers;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const raw = headers[name];
  if (Array.isArray(raw)) return raw[0]?.trim() || '';
  return typeof raw === 'string' ? raw.trim() : '';
}

export type VerifyResult =
  | { ok: true; identity: InternalIdentity | null }
  | { ok: false; status: number; error: string };

export function verifyInternalRequest(
  secret: string,
  method: string,
  pathAndQuery: string,
  headers: IncomingHttpHeaders,
  now = Date.now(),
): VerifyResult {
  if (!secret || secret.length < 32) {
    return { ok: false, status: 500, error: 'Internal auth secret is not configured' };
  }
  const ts = headerValue(headers, HEADER_TS);
  const sig = headerValue(headers, HEADER_SIG);
  if (!ts || !sig || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { ok: false, status: 401, error: 'Missing or invalid internal authentication' };
  }
  const tsNum = Number(ts);
  if (!Number.isSafeInteger(tsNum) || Math.abs(now - tsNum) > MAX_SKEW_MS) {
    return { ok: false, status: 401, error: 'Expired internal authentication timestamp' };
  }

  const userId = headerValue(headers, HEADER_USER_ID);
  const userNameB64 = headerValue(headers, HEADER_USER_NAME);
  const userRole = headerValue(headers, HEADER_USER_ROLE);

  if (userId && !UUID_OR_ID_RE.test(userId)) {
    return { ok: false, status: 400, error: 'Invalid internal user id' };
  }
  if (userRole && userRole !== 'user' && userRole !== 'admin') {
    return { ok: false, status: 400, error: 'Invalid internal user role' };
  }

  const expected = computeInternalSignature(secret, {
    ts,
    method,
    pathAndQuery,
    userId,
    userNameB64,
    userRole,
  });
  const actualBuf = Buffer.from(sig.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, status: 401, error: 'Invalid internal signature' };
  }

  if (!userId) {
    return { ok: true, identity: null };
  }

  let decodedName = '';
  try {
    decodedName = decodeHeaderText(userNameB64).trim();
  } catch {
    decodedName = '';
  }

  return {
    ok: true,
    identity: {
      subject: userId,
      name: decodedName || '用户',
      role: userRole === 'admin' ? 'admin' : 'user',
    },
  };
}
