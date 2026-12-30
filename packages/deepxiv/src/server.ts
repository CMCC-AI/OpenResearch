import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Note } from '@/types';
import { getDatabase } from '@/lib/db';
import { createPaperComment, listPaperComments } from '@/lib/comments/store';
import { resolveOpenResearchUser, updateUserInterests } from '@/lib/identity';
import {
  clearDismissedPapers,
  deleteNote,
  getUserPaperState,
  getUserPaperStates,
  listNotes,
  markPaperRead,
  setPaperPreference,
  setPaperReadingStatus,
  updateNote,
  upsertNotes,
} from '@/lib/library/store';
import { DANMAKU_CONTENT_VERSION } from '@/lib/papers/danmaku-schema';
import {
  enqueueDanmakuJob,
  processDanmakuPreprocessingJobs,
} from '@/lib/papers/danmaku-processor';
import { resolvePaperStorageFile } from '@/lib/papers/local-pdf-storage';
import {
  ARXIV_ID_RE,
  buildPaperChatContext,
  fetchArxivPaperFallback,
  ingestArxivPaperOnDemand,
  type PaperHint,
} from '@/lib/papers/on-demand';
import {
  countPapers,
  getPaperById,
  getPaperDanmakuState,
  listPapers,
  listUserLibraryPapers,
} from '@/lib/papers/store';
import { listResearchers } from '@/lib/researchers/store';
import { verifyInternalRequest, type InternalIdentity } from '@/internal-auth';

const MAX_JSON_BODY = 2 * 1024 * 1024;
const RANGE_PATTERN = /^bytes=\d*-\d*$/;
const FORWARDED_PDF_REQ_HEADERS = ['if-modified-since', 'if-none-match', 'if-range'] as const;
const FORWARDED_PDF_RES_HEADERS = [
  'accept-ranges',
  'content-length',
  'content-range',
  'etag',
  'last-modified',
] as const;

export interface DeepXivServerOptions {
  secret: string;
  inlineDanmakuProcess?: boolean;
  maxConcurrentInlineDanmaku?: number;
}

class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY) {
      throw new ApiHttpError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiHttpError(400, 'Invalid JSON body');
  }
}

interface ByteRange {
  start: number;
  end: number;
}

function parseByteRange(value: string, fileSize: number): ByteRange | null {
  const match = value.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return {
      start: Math.max(0, fileSize - suffixLength),
      end: fileSize - 1,
    };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : fileSize - 1;
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(requestedEnd)
    || start < 0
    || start >= fileSize
    || requestedEnd < start
  ) {
    return null;
  }
  return { start, end: Math.min(requestedEnd, fileSize - 1) };
}

async function serveLocalPdf(
  req: IncomingMessage,
  res: ServerResponse,
  filename: string,
): Promise<void> {
  let filePath: string;
  try {
    filePath = resolvePaperStorageFile(filename);
  } catch {
    sendJson(res, 400, { error: 'Invalid PDF filename' });
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      sendJson(res, 404, { error: 'PDF file not found' });
      return;
    }
    throw error;
  }
  if (!fileStat.isFile() || fileStat.size <= 0) {
    sendJson(res, 404, { error: 'PDF file not found' });
    return;
  }

  const rawRange = typeof req.headers.range === 'string' ? req.headers.range : '';
  const range = rawRange ? parseByteRange(rawRange, fileStat.size) : undefined;
  if (rawRange && !range) {
    res.writeHead(416, {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes */${fileStat.size}`,
    });
    res.end();
    return;
  }

  const start = range?.start ?? 0;
  const end = range?.end ?? fileStat.size - 1;
  const contentLength = end - start + 1;
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Disposition': `inline; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
    'Content-Length': String(contentLength),
    'Content-Type': 'application/pdf',
    'Last-Modified': fileStat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
  };
  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end}/${fileStat.size}`;
  }

  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath, { start, end });
  await pipeline(stream, res).catch(() => {
    stream.destroy();
  });
}

async function proxyArxivPdf(
  req: IncomingMessage,
  res: ServerResponse,
  paperId: string,
): Promise<void> {
  if (!ARXIV_ID_RE.test(paperId)) {
    sendJson(res, 400, { error: 'Invalid arXiv paper id' });
    return;
  }

  // If the paper is already cached locally, serve from local disk first.
  const existing = await getPaperById(paperId).catch(() => undefined);
  if (existing?.pdfStorageKey) {
    try {
      await serveLocalPdf(req, res, existing.pdfStorageKey);
      return;
    } catch {
      // Fall through to upstream arXiv proxy if local file was evicted.
    }
  }

  const upstreamHeaders = new Headers({
    Accept: 'application/pdf',
    'User-Agent': 'MobileSci DeepXiv PDF reader/1.0',
  });
  if (typeof req.headers.range === 'string' && RANGE_PATTERN.test(req.headers.range)) {
    upstreamHeaders.set('Range', req.headers.range);
  }
  for (const name of FORWARDED_PDF_REQ_HEADERS) {
    const val = req.headers[name];
    if (typeof val === 'string' && val) upstreamHeaders.set(name, val);
  }

  const abortController = new AbortController();
  req.once('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  try {
    const upstream = await fetch(`https://arxiv.org/pdf/${paperId}`, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(30_000)]),
    });

    if (upstream.status === 304) {
      const headers: Record<string, string> = {
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
      };
      const etag = upstream.headers.get('etag');
      const lm = upstream.headers.get('last-modified');
      if (etag) headers['ETag'] = etag;
      if (lm) headers['Last-Modified'] = lm;
      res.writeHead(304, headers);
      res.end();
      return;
    }
    if (upstream.status === 416) {
      const headers: Record<string, string> = { 'Accept-Ranges': 'bytes' };
      const cr = upstream.headers.get('content-range');
      if (cr) headers['Content-Range'] = cr;
      res.writeHead(416, headers);
      res.end();
      return;
    }
    if (upstream.status === 404) {
      sendJson(res, 404, { error: 'PDF not found' });
      return;
    }
    if (!upstream.ok || (req.method !== 'HEAD' && !upstream.body)) {
      sendJson(res, 502, { error: 'PDF is temporarily unavailable' });
      return;
    }
    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/pdf')) {
      sendJson(res, 502, { error: 'Upstream response is not a PDF' });
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${paperId}.pdf"`,
      'Cache-Control': 'public, max-age=3600, s-maxage=86400',
      'X-Content-Type-Options': 'nosniff',
    };
    for (const name of FORWARDED_PDF_RES_HEADERS) {
      const val = upstream.headers.get(name);
      if (val) headers[name] = val;
    }

    res.writeHead(upstream.status, headers);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(nodeStream, res).catch(() => {
      nodeStream.destroy();
    });
  } catch (error) {
    if (!res.headersSent) {
      const msg = error instanceof Error ? error.message : 'PDF proxy error';
      console.error('arXiv PDF proxy failed:', msg);
      sendJson(res, 502, { error: 'PDF is temporarily unavailable' });
    }
  }
}

function validNote(value: unknown): value is Note {
  if (!value || typeof value !== 'object') return false;
  const note = value as Partial<Note>;
  return (
    typeof note.id === 'string'
    && note.id.length > 0
    && note.id.length <= 200
    && typeof note.paperId === 'string'
    && typeof note.pageNumber === 'number'
    && typeof note.text === 'string'
    && typeof note.color === 'string'
    && typeof note.createdAt === 'string'
  );
}

function resolveRequestLanguage(
  req: IncomingMessage,
  url: URL,
): 'en' | 'zh-CN' {
  const header = req.headers['x-orx-locale'];
  const raw =
    (typeof header === 'string' ? header : Array.isArray(header) ? header[0] : '') ||
    url.searchParams.get('lang') ||
    '';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'en' || cleaned.startsWith('en-') || cleaned.startsWith('en_')) {
    return 'en';
  }
  return 'zh-CN';
}

function requireIdentity(
  identity: InternalIdentity | null,
  language: 'en' | 'zh-CN' = 'zh-CN',
): InternalIdentity {
  if (!identity) {
    throw new ApiHttpError(
      401,
      language === 'en' ? 'Sign in to continue' : '请登录后继续操作',
      'AUTH_REQUIRED',
    );
  }
  return identity;
}

export function createDeepXivServer(options: DeepXivServerOptions): Server {
  if (!options.secret || options.secret.length < 32) {
    throw new Error('LITERATURE_INTERNAL_SECRET must be at least 32 characters');
  }
  const inlineDanmaku = options.inlineDanmakuProcess ?? process.env.DEEPLIT_DANMAKU_INLINE_PROCESS !== 'false';
  const maxInlineDanmaku = options.maxConcurrentInlineDanmaku ?? 2;
  let activeInlineDanmaku = 0;

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    const url = new URL(rawUrl, 'http://localhost');
    const pathname = url.pathname;

    // Unauthenticated liveness/readiness endpoint
    if (method === 'GET' && pathname === '/healthz') {
      try {
        await getDatabase()`SELECT 1`;
        sendJson(res, 200, { ok: true, service: 'deepxiv' });
      } catch (error) {
        console.error('Healthcheck DB error:', error instanceof Error ? error.message : error);
        sendJson(res, 503, { ok: false, service: 'deepxiv', error: 'database_unavailable' });
      }
      return;
    }

    if (!pathname.startsWith('/internal/')) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const auth = verifyInternalRequest(options.secret, method, rawUrl, req.headers);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }
    const identity = auth.identity;
    const language = resolveRequestLanguage(req, url);

    // 1. GET /internal/papers
    if (method === 'GET' && pathname === '/internal/papers') {
      const sp = url.searchParams;
      const query = sp.get('q') || '';
      const tab = sp.get('tab') || 'hot';
      const topic = sp.get('topic') || '';
      const subject = sp.get('subject') || '';
      const days = Number(sp.get('days'));
      const sort = sp.get('sort') || 'default';
      const reqLimit = Number(sp.get('limit'));
      const reqOffset = Number(sp.get('offset'));
      const limit = Number.isSafeInteger(reqLimit) ? Math.min(100, Math.max(1, reqLimit)) : 18;
      const offset = Number.isSafeInteger(reqOffset) ? Math.max(0, reqOffset) : 0;

      if (query.length > 500 || offset > 10_000) {
        throw new ApiHttpError(400, 'Query or offset exceeds limits');
      }

      const user = identity
        ? await resolveOpenResearchUser(identity, { createIfMissing: false })
        : null;
      const userId = user?.id || '';

      const papers = await listPapers({
        query,
        tab,
        limit,
        offset,
        userId,
        interests: user?.interests,
        topic,
        subject,
        days,
        sort,
        language,
      });
      const [total, viewerStates] = await Promise.all([
        countPapers({ query, userId, topic, subject, days }),
        userId
          ? getUserPaperStates(userId, papers.map((p) => p.id))
          : Promise.resolve({}),
      ]);

      sendJson(res, 200, {
        papers,
        viewerStates,
        authenticated: Boolean(identity),
        total,
        offset,
        hasMore: offset + papers.length < total,
      });
      return;
    }

    // 2. GET /internal/assets/:filename (local PDF Range streaming)
    const assetMatch = pathname.match(/^\/internal\/assets\/([^/]+)$/);
    if ((method === 'GET' || method === 'HEAD') && assetMatch) {
      const filename = decodeURIComponent(assetMatch[1]);
      await serveLocalPdf(req, res, filename);
      return;
    }

    // 3. GET /internal/papers/:id/pdf (arXiv Range proxy or local PDF)
    const paperPdfMatch = pathname.match(/^\/internal\/papers\/([^/]+)\/pdf$/);
    if ((method === 'GET' || method === 'HEAD') && paperPdfMatch) {
      const paperId = decodeURIComponent(paperPdfMatch[1]);
      await proxyArxivPdf(req, res, paperId);
      return;
    }

    // 4. GET /internal/papers/:id/context (grounded context for platform AI Q&A)
    const contextMatch = pathname.match(/^\/internal\/papers\/([^/]+)\/context$/);
    if (method === 'GET' && contextMatch) {
      const paperId = decodeURIComponent(contextMatch[1]);
      const ctx = await buildPaperChatContext(
        paperId,
        {
          title: url.searchParams.get('title') || undefined,
          abstract: url.searchParams.get('abstract') || undefined,
        },
        language,
      );
      if (!ctx) {
        throw new ApiHttpError(404, 'Paper not found');
      }
      sendJson(res, 200, ctx);
      return;
    }

    // 5. GET & POST /internal/papers/:id/danmaku
    const danmakuMatch = pathname.match(/^\/internal\/papers\/([^/]+)\/danmaku$/);
    if (danmakuMatch) {
      const paperId = decodeURIComponent(danmakuMatch[1]);
      if (method === 'GET') {
        const state = await getPaperDanmakuState(paperId, language);
        if (!state) throw new ApiHttpError(404, 'Paper not found');
        sendJson(res, 200, state);
        return;
      }
      if (method === 'POST') {
        requireIdentity(identity, language);
        const paper = await getPaperById(paperId, { language });
        if (!paper) throw new ApiHttpError(404, 'Paper not found');
        const currentState = await getPaperDanmakuState(paperId, language);
        if (
          currentState?.status === 'ready'
          && (currentState.danmaku?.version ?? 0) >= DANMAKU_CONTENT_VERSION
        ) {
          sendJson(res, 200, currentState);
          return;
        }
        if (!process.env.QWEN_API_KEY) {
          throw new ApiHttpError(
            503,
            language === 'en'
              ? 'Danmaku generation key is not configured in this environment'
              : '当前环境未配置后台弹幕生成密钥',
            'DANMAKU_UNAVAILABLE',
          );
        }
        await enqueueDanmakuJob(paperId, {
          pdfSha256: paper.pdfSha256 || null,
          language,
        });
        if (inlineDanmaku && activeInlineDanmaku < maxInlineDanmaku) {
          activeInlineDanmaku += 1;
          void processDanmakuPreprocessingJobs(1, paperId)
            .catch((error) => {
              console.error(`On-demand danmaku generation failed for ${paperId}:`, error);
            })
            .finally(() => {
              activeInlineDanmaku = Math.max(0, activeInlineDanmaku - 1);
            });
        }
        sendJson(res, 202, { status: 'pending', canGenerate: true });
        return;
      }
    }

    // 6. POST /internal/papers/:id/ingest (on-demand register + enqueue workers)
    const ingestMatch = pathname.match(/^\/internal\/papers\/([^/]+)\/ingest$/);
    if (method === 'POST' && ingestMatch) {
      requireIdentity(identity, language);
      const paperId = decodeURIComponent(ingestMatch[1]);
      if (!ARXIV_ID_RE.test(paperId)) {
        throw new ApiHttpError(400, 'Invalid arXiv paper id');
      }
      const body = await readJsonBody<PaperHint>(req);
      const result = await ingestArxivPaperOnDemand(paperId, body, language);
      sendJson(res, 202, {
        paper: result.paper,
        inCorpus: true,
        queuedJobs: result.queuedJobs,
      });
      return;
    }

    // 7. GET /internal/papers/:id
    const paperMatch = pathname.match(/^\/internal\/papers\/([^/]+)$/);
    if (method === 'GET' && paperMatch) {
      const paperId = decodeURIComponent(paperMatch[1]);
      const paper = await getPaperById(paperId, { language });
      const user = identity
        ? await resolveOpenResearchUser(identity, { createIfMissing: false })
        : null;

      if (paper) {
        const viewerState = user ? await getUserPaperState(user.id, paper.id) : null;
        sendJson(res, 200, { paper, viewerState, inCorpus: true });
        return;
      }

      if (url.searchParams.get('resolve') === '1' && ARXIV_ID_RE.test(paperId)) {
        const fallback = await fetchArxivPaperFallback(paperId);
        if (fallback) {
          sendJson(res, 200, { paper: fallback, viewerState: null, inCorpus: false });
          return;
        }
      }

      throw new ApiHttpError(404, 'Paper not found');
    }

    // 8. /internal/library
    if (pathname === '/internal/library') {
      const iden = requireIdentity(identity, language);
      const user = await resolveOpenResearchUser(iden, { createIfMissing: true });
      if (!user)
        throw new ApiHttpError(
          401,
          language === 'en' ? 'Sign in to continue' : '请登录后继续操作',
          'AUTH_REQUIRED',
        );

      if (method === 'GET') {
        const paperId = url.searchParams.get('paperId')?.trim() || '';
        if (paperId) {
          if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'Invalid paperId');
          sendJson(res, 200, { item: await getUserPaperState(user.id, paperId) });
          return;
        }
        const reqFilter = url.searchParams.get('filter');
        const filter =
          reqFilter === 'bookmarked'
          || reqFilter === 'notes'
          || reqFilter === 'wantToRead'
          || reqFilter === 'reading'
          || reqFilter === 'completed'
            ? reqFilter
            : 'all';
        const reqLimit = Number(url.searchParams.get('limit'));
        const reqOffset = Number(url.searchParams.get('offset'));
        const limit = Number.isSafeInteger(reqLimit) ? Math.min(100, Math.max(1, reqLimit)) : 30;
        const offset = Number.isSafeInteger(reqOffset) ? Math.max(0, reqOffset) : 0;
        const result = await listUserLibraryPapers(user.id, {
          filter,
          limit,
          offset,
          language,
        });
        sendJson(res, 200, {
          ...result,
          offset,
          hasMore: offset + result.papers.length < result.total,
        });
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody<{
          paperId?: string;
          action?: 'read' | 'bookmarked' | 'liked' | 'dismissed' | 'readingStatus';
          status?: 'wantToRead' | 'reading' | 'completed';
          value?: boolean;
          lastPage?: number;
          reason?: 'not_interested' | 'already_read';
          hint?: PaperHint;
        }>(req);
        const paperId = body.paperId?.trim() || '';
        if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'Invalid paperId');

        // If user saves/reads an on-demand arXiv paper not yet in `papers`, register it first
        // so FK constraints on `user_papers` succeed seamlessly.
        const existingPaper = await getPaperById(paperId);
        if (!existingPaper) {
          await ingestArxivPaperOnDemand(paperId, body.hint || {});
        }

        if (body.action === 'read') {
          await markPaperRead(user.id, paperId, body.lastPage);
        } else if (
          body.action === 'readingStatus'
          && (body.status === 'wantToRead' || body.status === 'reading' || body.status === 'completed')
        ) {
          await setPaperReadingStatus(user.id, paperId, body.status, Boolean(body.value));
        } else if (body.action === 'bookmarked' || body.action === 'liked' || body.action === 'dismissed') {
          await setPaperPreference(
            user.id,
            paperId,
            body.action,
            Boolean(body.value),
            body.action === 'dismissed' ? body.reason : undefined,
          );
        } else {
          throw new ApiHttpError(400, 'Invalid library action');
        }
        sendJson(res, 200, { item: await getUserPaperState(user.id, paperId) });
        return;
      }

      if (method === 'DELETE') {
        if (url.searchParams.get('dismissed') !== '1') {
          throw new ApiHttpError(400, 'Invalid delete operation');
        }
        sendJson(res, 200, { restored: await clearDismissedPapers(user.id) });
        return;
      }
    }

    // 9. /internal/notes
    if (pathname === '/internal/notes') {
      const iden = requireIdentity(identity, language);
      const user = await resolveOpenResearchUser(iden, { createIfMissing: true });
      if (!user)
        throw new ApiHttpError(
          401,
          language === 'en' ? 'Sign in to continue' : '请登录后继续操作',
          'AUTH_REQUIRED',
        );

      if (method === 'GET') {
        const paperId = url.searchParams.get('paperId')?.trim() || '';
        if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'Invalid paperId');
        sendJson(res, 200, { notes: await listNotes(user.id, paperId) });
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody<{ paperId?: string; note?: Note; notes?: Note[]; hint?: PaperHint }>(req);
        const paperId = body.paperId?.trim() || '';
        if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'Invalid paperId');
        const candidates = body.note ? [body.note] : body.notes;
        if (!Array.isArray(candidates) || candidates.length === 0 || !candidates.every(validNote)) {
          throw new ApiHttpError(400, 'Invalid notes payload');
        }
        if (candidates.some((note) => note.paperId !== paperId)) {
          throw new ApiHttpError(400, 'Note paperId mismatch');
        }
        if (!(await getPaperById(paperId))) {
          await ingestArxivPaperOnDemand(paperId, body.hint || {});
        }
        sendJson(res, 200, { notes: await upsertNotes(user.id, paperId, candidates) });
        return;
      }

      if (method === 'PATCH') {
        const body = await readJsonBody<{ id?: string; note?: string }>(req);
        if (!body.id || typeof body.note !== 'string') {
          throw new ApiHttpError(400, 'Invalid note update');
        }
        const updated = await updateNote(user.id, body.id, body.note);
        sendJson(res, updated ? 200 : 404, { updated });
        return;
      }

      if (method === 'DELETE') {
        const id = url.searchParams.get('id')?.trim() || '';
        if (!id) throw new ApiHttpError(400, 'Missing note id');
        const deleted = await deleteNote(user.id, id);
        sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }
    }

    // 10. /internal/comments
    if (pathname === '/internal/comments') {
      if (method === 'GET') {
        const paperId = url.searchParams.get('paperId')?.trim() || '';
        if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'A valid paperId is required');
        sendJson(res, 200, await listPaperComments(paperId));
        return;
      }
      if (method === 'POST') {
        const iden = requireIdentity(identity);
        const user = await resolveOpenResearchUser(iden, { createIfMissing: true });
        if (!user) throw new ApiHttpError(401, '请登录后继续操作', 'AUTH_REQUIRED');
        const body = await readJsonBody<{
          paperId?: unknown;
          parentId?: unknown;
          content?: unknown;
          hint?: PaperHint;
        }>(req);
        const paperId = typeof body.paperId === 'string' ? body.paperId.trim() : '';
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : undefined;
        if (!ARXIV_ID_RE.test(paperId)) throw new ApiHttpError(400, 'Invalid paperId');
        if (!content || content.length > 5000) {
          throw new ApiHttpError(400, 'Comment must contain 1 to 5000 characters');
        }
        if (parentId && !/^\d+$/.test(parentId)) {
          throw new ApiHttpError(400, 'Invalid parentId');
        }
        if (!(await getPaperById(paperId))) {
          await ingestArxivPaperOnDemand(paperId, body.hint || {});
        }
        const comment = await createPaperComment({
          paperId,
          authorName: user.name,
          userId: user.id,
          content,
          parentId,
        });
        sendJson(res, 201, comment);
        return;
      }
    }

    // 11. /internal/researchers
    if (method === 'GET' && pathname === '/internal/researchers') {
      const sort = url.searchParams.get('sort') === 'recent' ? 'recent' : 'papers';
      const reqLimit = Number(url.searchParams.get('limit'));
      const researchers = await listResearchers({
        query: url.searchParams.get('q') || '',
        sort,
        limit: Number.isSafeInteger(reqLimit) ? reqLimit : undefined,
      });
      sendJson(res, 200, researchers);
      return;
    }

    // 12. /internal/profile (user research interests for personalized recommendations)
    if (pathname === '/internal/profile') {
      const iden = requireIdentity(identity, language);
      const user = await resolveOpenResearchUser(iden, { createIfMissing: true });
      if (!user)
        throw new ApiHttpError(
          401,
          language === 'en' ? 'Sign in to continue' : '请登录后继续操作',
          'AUTH_REQUIRED',
        );
      if (method === 'GET') {
        sendJson(res, 200, {
          userId: user.id,
          name: user.name,
          interests: user.interests,
        });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody<{ interests?: unknown }>(req);
        if (!Array.isArray(body.interests) || !body.interests.every((x) => typeof x === 'string')) {
          throw new ApiHttpError(400, 'interests must be a string array');
        }
        const interests = await updateUserInterests(user.id, body.interests);
        sendJson(res, 200, { userId: user.id, name: user.name, interests });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  return createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      if (error instanceof ApiHttpError) {
        sendJson(res, error.status, {
          error: error.code || error.message,
          message: error.message,
        });
        return;
      }
      console.error('DeepXiv API error:', error instanceof Error ? error.stack || error.message : error);
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const secret = process.env.LITERATURE_INTERNAL_SECRET || '';
  const port = Number(process.env.PORT || 3005);
  const host = process.env.HOSTNAME || '127.0.0.1';
  const server = createDeepXivServer({ secret });
  server.listen(port, host, () => {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        service: 'deepxiv-api',
        message: 'listening',
        host,
        port,
      }),
    );
  });

  const shutdown = (signal: string) => {
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), service: 'deepxiv-api', message: 'shutdown', signal }));
    server.close(() => {
      void getDatabase()
        .end({ timeout: 5 })
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}
